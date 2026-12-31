import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ALLOW_ONCE_TTL_MS,
  classifyFileTool,
  consumeAllowOnce,
  defaultBoardWorktreesRoot,
  extractFilePathArg,
  findFileWriteViolation,
  grantAllowOnce,
  isFixtureRelPath,
  isScratchPath,
  isSecretFilename,
  parseWorktreePaths,
  resolveRealPath,
  resolveWorktreeRoots,
  runGit,
} from "./guard-file-writes.js";

const HOOK = join(import.meta.dir, "guard-file-writes.js");
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function runGitChecked(cwd, ...args) {
  const res = spawnSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

describe("guard-file-writes helpers", () => {
  test("classifies Claude Code and Antigravity file write/edit tools", () => {
    for (const tool of ["Write", "write_file", "write_to_file"]) {
      expect(classifyFileTool(tool), tool).toBe("write");
    }
    for (const tool of ["Edit", "edit_file", "replace_file_content", "multi_replace_file_content", "sed_file"]) {
      expect(classifyFileTool(tool), tool).toBe("edit");
    }
    for (const tool of ["Read", "read_file", "Bash", "run_command", ""]) {
      expect(classifyFileTool(tool), tool).toBeNull();
    }
  });

  test("extracts file path arguments across Claude Code and Antigravity schemas", () => {
    expect(extractFilePathArg({ file_path: "/a/b.ts" })).toBe("/a/b.ts");
    expect(extractFilePathArg({ Path: "/a/b.ts" })).toBe("/a/b.ts");
    expect(extractFilePathArg({ path: "/a/b.ts" })).toBe("/a/b.ts");
    expect(extractFilePathArg({ TargetFile: "/a/b.ts" })).toBe("/a/b.ts");
    expect(extractFilePathArg({ AbsolutePath: "/a/b.ts" })).toBe("/a/b.ts");
    expect(extractFilePathArg({ target_file: "/a/b.ts" })).toBe("/a/b.ts");
    expect(extractFilePathArg({ CommandLine: "echo hi" })).toBeNull();
    expect(extractFilePathArg(null)).toBeNull();
  });

  test("matches secret-like filenames and excludes .env.example and ordinary code files", () => {
    for (const name of ["token", "TOKEN", "cert.pem", "TLS.PEM", "private.key", "server.KEY", ".env", ".env.local", ".env.production", ".envrc"]) {
      expect(isSecretFilename(name), name).toBe(true);
    }
    for (const name of [".env.example", ".ENV.EXAMPLE", "token.ts", "tokenizer.js", "key.ts", "pem.md", "env.js", "README.md"]) {
      expect(isSecretFilename(name), name).toBe(false);
    }
  });

  test("recognizes explicit test fixture directories without exempting ordinary test folders", () => {
    for (const rel of [
      "tests/fixtures/dummy.pem",
      "test/fixture/server.key",
      "src/__fixtures__/token",
      "crates/foo/testdata/.env",
      "spec/test-data/cert.pem",
      "pkg/test_data/private.key",
      "app/test-fixtures/token",
      "app/test_fixtures/.env.local",
      "fixtures/sample.pem",
    ]) {
      expect(isFixtureRelPath(rel), rel).toBe(true);
    }
    for (const rel of ["tests/.env", "test/token", "src/server.key", "agent-desktop/token", ".env"]) {
      expect(isFixtureRelPath(rel), rel).toBe(false);
    }
  });

  test("defaultBoardWorktreesRoot respects BOARD_HOME and defaults to ~/.local/share/agent-board/worktrees", () => {
    expect(defaultBoardWorktreesRoot({ home: "/Users/me", env: {} })).toBe(
      "/Users/me/.local/share/agent-board/worktrees",
    );
    expect(defaultBoardWorktreesRoot({ home: "/Users/me", env: { BOARD_HOME: "   " } })).toBe(
      "/Users/me/.local/share/agent-board/worktrees",
    );
    expect(defaultBoardWorktreesRoot({ home: "/Users/me", env: { BOARD_HOME: " /custom/board " } })).toBe(
      "/custom/board/worktrees",
    );
  });

  test("parses T3, agent-board, and Claude Code worktree container paths including nested worktrees", () => {
    const t3Root = "/Users/me/.t3/worktrees";
    const boardRoot = "/Users/me/.local/share/agent-board/worktrees";
    expect(parseWorktreePaths("/Users/me/.t3/worktrees/hilbert-polya/feat-wrong/src/a.py", t3Root, boardRoot)).toEqual([
      {
        kind: "t3",
        containerRoot: "/Users/me/.t3/worktrees/hilbert-polya",
        worktreeDir: "/Users/me/.t3/worktrees/hilbert-polya/feat-wrong",
        worktreeName: "feat-wrong",
        relPath: "src/a.py",
      },
    ]);

    expect(
      parseWorktreePaths(
        "/Users/me/.local/share/agent-board/worktrees/github.com-syz51-dotfiles/run-abc123/agents/hooks/x.js",
        t3Root,
        boardRoot,
      ),
    ).toEqual([
      {
        kind: "board",
        containerRoot: "/Users/me/.local/share/agent-board/worktrees/github.com-syz51-dotfiles",
        worktreeDir: "/Users/me/.local/share/agent-board/worktrees/github.com-syz51-dotfiles/run-abc123",
        worktreeName: "run-abc123",
        relPath: "agents/hooks/x.js",
      },
    ]);

    // Dot-prefixed internal directories under $BOARD_HOME/worktrees (e.g., .build-cache) are not repo containers
    expect(
      parseWorktreePaths("/Users/me/.local/share/agent-board/worktrees/.build-cache/cargo/file.txt", t3Root, boardRoot),
    ).toEqual([]);

    // Deduplicates if t3Root and boardRoot point to the same directory
    expect(
      parseWorktreePaths("/Users/me/.t3/worktrees/app/wt-1/a.ts", t3Root, t3Root),
    ).toHaveLength(1);

    expect(parseWorktreePaths("/work/app/.claude/worktrees/agent-1/lib/x.ts", t3Root, boardRoot)).toEqual([
      {
        kind: "claude",
        containerRoot: "/work/app/.claude/worktrees",
        worktreeDir: "/work/app/.claude/worktrees/agent-1",
        worktreeName: "agent-1",
        relPath: "lib/x.ts",
      },
    ]);

    expect(
      parseWorktreePaths("/Users/me/.t3/worktrees/app/wt-1/.claude/worktrees/phantom/file.ts", t3Root, boardRoot),
    ).toHaveLength(2);

    expect(
      parseWorktreePaths(
        "/Users/me/.local/share/agent-board/worktrees/github.com-syz51-dotfiles/run-1/.claude/worktrees/phantom/file.ts",
        t3Root,
        boardRoot,
      ),
    ).toHaveLength(2);

    if (process.platform === "darwin") {
      expect(parseWorktreePaths("/work/app/.Claude/Worktrees/phantom/file.ts", t3Root, boardRoot)).toHaveLength(1);
      expect(
        parseWorktreePaths(
          "/Users/me/.local/share/Agent-Board/Worktrees/github.com-syz51-dotfiles/run-1/file.ts",
          t3Root,
          boardRoot,
        ),
      ).toHaveLength(1);
    }

    // Extra cockpit worktree roots (e.g. Orca ~/.orca/worktrees and ~/orca/workspaces)
    const orcaRoots = ["/Users/me/.orca/worktrees", "/Users/me/orca/workspaces"];
    expect(
      parseWorktreePaths("/Users/me/.orca/worktrees/vps/wt-1/src/a.ts", t3Root, boardRoot, orcaRoots),
    ).toEqual([
      {
        kind: "cockpit",
        containerRoot: "/Users/me/.orca/worktrees/vps",
        worktreeDir: "/Users/me/.orca/worktrees/vps/wt-1",
        worktreeName: "wt-1",
        relPath: "src/a.ts",
      },
    ]);
    expect(
      parseWorktreePaths("/Users/me/orca/workspaces/vps/wt-2/lib/b.ts", t3Root, boardRoot, orcaRoots),
    ).toEqual([
      {
        kind: "cockpit",
        containerRoot: "/Users/me/orca/workspaces/vps",
        worktreeDir: "/Users/me/orca/workspaces/vps/wt-2",
        worktreeName: "wt-2",
        relPath: "lib/b.ts",
      },
    ]);

    // Duplicate board root in extraWorktreeRoots never re-enables dot-prefixed internal directories
    expect(
      parseWorktreePaths("/Users/me/.local/share/agent-board/worktrees/.build-cache/cargo/file.txt", t3Root, boardRoot, [boardRoot]),
    ).toEqual([]);
  });

  test("resolveWorktreeRoots loads active cockpit-paths.toml roots, honors T3CODE_HOME/BOARD_HOME, and preserves overrides", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "gfw-resolve-roots-")));
    try {
      const fakeHome = join(tmp, "home");
      const customT3 = join(tmp, "custom-t3");
      const customBoard = join(tmp, "custom-board");
      mkdirSync(fakeHome, { recursive: true });

      // Default fallback: orca enabled + core board root (t3 disabled by default)
      expect(resolveWorktreeRoots({ home: fakeHome, env: {} })).toEqual({
        t3WorktreesRoot: null,
        boardWorktreesRoot: join(fakeHome, ".local", "share", "agent-board", "worktrees"),
        extraWorktreeRoots: [join(fakeHome, "orca", "workspaces")],
      });

      // T3CODE_HOME and BOARD_HOME env vars (with t3 opted in via overlay)
      const t3OnOverlay = join(tmp, "t3-on.local.toml");
      writeFileSync(t3OnOverlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
      expect(resolveWorktreeRoots({ home: fakeHome, env: { T3CODE_HOME: customT3, BOARD_HOME: customBoard, COCKPIT_PATHS_LOCAL: t3OnOverlay } })).toEqual({
        t3WorktreesRoot: join(customT3, "worktrees"),
        boardWorktreesRoot: join(customBoard, "worktrees"),
        extraWorktreeRoots: [join(fakeHome, "orca", "workspaces")],
      });

      // Tilde-prefixed T3CODE_HOME expands against home (when t3 opted in)
      expect(resolveWorktreeRoots({ home: fakeHome, env: { T3CODE_HOME: "~/alt-t3", COCKPIT_PATHS_LOCAL: t3OnOverlay } })).toEqual({
        t3WorktreesRoot: join(fakeHome, "alt-t3", "worktrees"),
        boardWorktreesRoot: join(fakeHome, ".local", "share", "agent-board", "worktrees"),
        extraWorktreeRoots: [join(fakeHome, "orca", "workspaces")],
      });

      // Host overlay enabling orca with multiple worktree roots (plus disabling t3) and filtering overly broad roots
      const overlayPath = join(tmp, "cockpit-paths.local.toml");
      writeFileSync(
        overlayPath,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "t3"',
          "enabled = false",
          "[[cockpits]]",
          'id = "orca"',
          "enabled = true",
          'worktree_roots = ["~/.orca/worktrees", "~/orca/workspaces", "~", "/"]',
          "",
        ].join("\n"),
      );
      expect(resolveWorktreeRoots({ home: fakeHome, env: { COCKPIT_PATHS_LOCAL: overlayPath } })).toEqual({
        t3WorktreesRoot: null,
        boardWorktreesRoot: join(fakeHome, ".local", "share", "agent-board", "worktrees"),
        extraWorktreeRoots: [join(fakeHome, ".orca", "worktrees"), join(fakeHome, "orca", "workspaces")],
      });

      // Explicit overrides preserve custom paths and null-disabling while keeping other enabled cockpit roots
      expect(
        resolveWorktreeRoots({
          home: fakeHome,
          env: { COCKPIT_PATHS_LOCAL: overlayPath },
          t3WorktreesRoot: join(customT3, "worktrees"),
          boardWorktreesRoot: null,
        }),
      ).toEqual({
        t3WorktreesRoot: join(customT3, "worktrees"),
        boardWorktreesRoot: null,
        extraWorktreeRoots: [join(fakeHome, ".orca", "worktrees"), join(fakeHome, "orca", "workspaces")],
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("isScratchPath anchors exemptions to home and enabled cockpit-paths.toml userdata bases", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "gfw-scratch-")));
    try {
      const fakeHome = join(tmp, "home");
      const customT3 = join(tmp, "custom-t3");
      mkdirSync(fakeHome, { recursive: true });

      const cliScratch = join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", ".env");
      const t3Scratch = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "h1", "brain", "conv-1", "scratch", ".env");
      const customT3Scratch = join(customT3, "userdata", "providers", "antigravity", "h1", "brain", "conv-1", "scratch", ".env");
      const orcaAgyScratch = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "s1", "brain", "c1", "scratch", ".env");
      const orcaUserdataScratch = join(fakeHome, ".orca", "userdata", "providers", "antigravity", "h1", "brain", "c1", "scratch", ".env");
      const inRepoGemini = join(fakeHome, "Developer", "vps", ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", ".env");
      const inRepoT3 = join(tmp, "repo", ".t3", "userdata", "providers", "antigravity", "h1", "brain", "conv-1", "scratch", ".env");
      const nonScratchBrain = join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-1", "notes", "plan.md");

      // Default (orca enabled, t3 disabled; legacy ~/.orca/userdata is not registered)
      expect(isScratchPath(cliScratch, [], { home: fakeHome, env: {} })).toBe(true);
      expect(isScratchPath(t3Scratch, [], { home: fakeHome, env: {} })).toBe(false);
      expect(isScratchPath(customT3Scratch, [], { home: fakeHome, env: { T3CODE_HOME: customT3 } })).toBe(true);
      expect(isScratchPath(orcaAgyScratch, [], { home: fakeHome, env: {} })).toBe(true);
      expect(isScratchPath(orcaUserdataScratch, [], { home: fakeHome, env: {} })).toBe(false);
      expect(isScratchPath(inRepoGemini, [], { home: fakeHome, env: {} })).toBe(false);
      expect(isScratchPath(inRepoT3, [], { home: fakeHome, env: {} })).toBe(false);
      expect(isScratchPath(nonScratchBrain, [], { home: fakeHome, env: {} })).toBe(false);

      // Disable orca via cockpit-paths.local.toml
      const disableOrcaPath = join(tmp, "orca-off.local.toml");
      writeFileSync(
        disableOrcaPath,
        'schema_version = 1\n[[cockpits]]\nid = "orca"\nenabled = false\n',
      );
      expect(isScratchPath(orcaAgyScratch, [], { home: fakeHome, env: { COCKPIT_PATHS_LOCAL: disableOrcaPath } })).toBe(false);

      // Enable orca and disable t3 via cockpit-paths.local.toml
      const overlayPath = join(tmp, "orca.local.toml");
      writeFileSync(
        overlayPath,
        'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = false\n[[cockpits]]\nid = "orca"\nenabled = true\n',
      );
      const orcaEnv = { COCKPIT_PATHS_LOCAL: overlayPath };
      expect(isScratchPath(orcaAgyScratch, [], { home: fakeHome, env: orcaEnv })).toBe(true);
      expect(isScratchPath(orcaUserdataScratch, [], { home: fakeHome, env: orcaEnv })).toBe(false);
      expect(isScratchPath(cliScratch, [], { home: fakeHome, env: orcaEnv })).toBe(true);
      expect(isScratchPath(t3Scratch, [], { home: fakeHome, env: orcaEnv })).toBe(false);
      expect(isScratchPath(inRepoGemini, [], { home: fakeHome, env: orcaEnv })).toBe(false);
      expect(isScratchPath(inRepoT3, [], { home: fakeHome, env: orcaEnv })).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("guard-file-writes Parts A, B, and C against real filesystems and git repos", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guard-file-writes-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const t3Root = join(home, ".t3", "worktrees");
  const defaultBoardRoot = join(home, ".local", "share", "agent-board", "worktrees");
  const customBoardHome = join(root, "custom-board-home");
  const customBoardRoot = join(customBoardHome, "worktrees");
  const grantFile = join(root, "grants.json");
  mkdirSync(t3Root, { recursive: true });
  mkdirSync(defaultBoardRoot, { recursive: true });
  mkdirSync(customBoardRoot, { recursive: true });

  // Main checkout + linked worktrees (T3 layout + Claude layout)
  const devDir = join(root, "Developer");
  const mainRepo = join(devDir, "vps");
  mkdirSync(devDir, { recursive: true });
  runGitChecked(root, "init", "-q", mainRepo);
  mkdirSync(join(mainRepo, "docs", "agent-ops"), { recursive: true });
  mkdirSync(join(mainRepo, "tests", "fixtures"), { recursive: true });
  writeFileSync(join(mainRepo, ".gitignore"), "/ignored-dir/\n.env.ignored\n");
  writeFileSync(join(mainRepo, "README.md"), "hello\n");
  writeFileSync(join(mainRepo, "docs", "agent-ops", "fleet.md"), "fleet\n");
  runGitChecked(mainRepo, "add", ".");
  runGitChecked(mainRepo, "commit", "-q", "-m", "initial");

  // Two real T3 worktrees for `vps`
  const t3RepoContainer = join(t3Root, "vps");
  mkdirSync(t3RepoContainer, { recursive: true });
  const t3WtA = join(t3RepoContainer, "feat-b2-1-w53b-gh-hermi-a578c67f75808b02");
  const t3WtB = join(t3RepoContainer, "t3-sibling-other");
  runGitChecked(mainRepo, "worktree", "add", "-q", t3WtA, "-b", "feat-a");
  runGitChecked(mainRepo, "worktree", "add", "-q", t3WtB, "-b", "feat-b");

  // Pre-existing orphaned phantom directory (exists on disk, no .git entry)
  const existingPhantom = join(t3RepoContainer, "feat-b2-1-w53b-existing-phantom");
  mkdirSync(existingPhantom, { recursive: true });

  // Two real Claude worktrees inside mainRepo/.claude/worktrees
  const claudeWtContainer = join(mainRepo, ".claude", "worktrees");
  mkdirSync(claudeWtContainer, { recursive: true });
  const claudeWtA = join(claudeWtContainer, "agent-a");
  const claudeWtB = join(claudeWtContainer, "agent-b");
  runGitChecked(mainRepo, "worktree", "add", "-q", claudeWtA, "-b", "claude-a");
  runGitChecked(mainRepo, "worktree", "add", "-q", claudeWtB, "-b", "claude-b");

  // Two real daemon-managed board worktrees under default ~/.local/share/agent-board/worktrees/<repo-slug>/<id>
  const boardRepoContainer = join(defaultBoardRoot, "github.com-syz51-vps");
  mkdirSync(boardRepoContainer, { recursive: true });
  const boardWtA = join(boardRepoContainer, "run-aaaa1111");
  const boardWtB = join(boardRepoContainer, "run-bbbb2222");
  runGitChecked(mainRepo, "worktree", "add", "-q", boardWtA, "-b", "board-a");
  runGitChecked(mainRepo, "worktree", "add", "-q", boardWtB, "-b", "board-b");

  // Pre-existing orphaned phantom directory under default board worktrees (no .git entry)
  const existingBoardPhantom = join(boardRepoContainer, "run-orphaned-phantom");
  mkdirSync(existingBoardPhantom, { recursive: true });

  // Internal .build-cache directory under default board worktrees
  const boardBuildCache = join(defaultBoardRoot, ".build-cache", "cargo");
  mkdirSync(boardBuildCache, { recursive: true });

  // Two real daemon-managed board worktrees under custom $BOARD_HOME/worktrees/<repo-slug>/<id>
  const customBoardRepoContainer = join(customBoardRoot, "github.com-syz51-vps");
  mkdirSync(customBoardRepoContainer, { recursive: true });
  const customBoardWtA = join(customBoardRepoContainer, "run-custom-a");
  const customBoardWtB = join(customBoardRepoContainer, "run-custom-b");
  runGitChecked(mainRepo, "worktree", "add", "-q", customBoardWtA, "-b", "custom-board-a");
  runGitChecked(mainRepo, "worktree", "add", "-q", customBoardWtB, "-b", "custom-board-b");

  // Separate config repo with symlink `~/.config/local -> ~/Developer/vps/docs/agent-ops`
  const configRepo = join(home, ".config");
  runGitChecked(root, "init", "-q", configRepo);
  writeFileSync(join(configRepo, ".gitignore"), "/local\n/agent-desktop/\n");
  writeFileSync(join(configRepo, "init.lua"), "-- cfg\n");
  runGitChecked(configRepo, "add", ".");
  runGitChecked(configRepo, "commit", "-q", "-m", "cfg");
  symlinkSync(join(mainRepo, "docs", "agent-ops"), join(configRepo, "local"));

  // Repo with claude.mainCheckout=allow
  const allowedMainRepo = join(devDir, "allowed-main");
  runGitChecked(root, "init", "-q", allowedMainRepo);
  writeFileSync(join(allowedMainRepo, "notes.md"), "ok\n");
  runGitChecked(allowedMainRepo, "add", ".");
  runGitChecked(allowedMainRepo, "commit", "-q", "-m", "init");
  runGitChecked(allowedMainRepo, "config", "claude.mainCheckout", "allow");

  // Scratch repo inside a dedicated temp root
  const scratchRoot = join(root, "scratch-tmp");
  const scratchRepo = join(scratchRoot, "demo");
  mkdirSync(scratchRoot, { recursive: true });
  runGitChecked(root, "init", "-q", scratchRepo);
  writeFileSync(join(scratchRepo, "a.txt"), "a\n");
  runGitChecked(scratchRepo, "add", ".");
  runGitChecked(scratchRepo, "commit", "-q", "-m", "init");

  // Symlinks pointing into linked worktree and dangling symlinks
  const externalDir = join(root, "external");
  mkdirSync(externalDir, { recursive: true });
  const linkToMainNew = join(externalDir, "dangling-main-new.md");
  symlinkSync(join(mainRepo, "docs", "brand-new.md"), linkToMainNew);
  const linkToWtDir = join(externalDir, "link-to-wt");
  symlinkSync(t3WtA, linkToWtDir);
  const linkToWtToken = join(externalDir, "dangling-wt-token");
  symlinkSync(join(t3WtA, "token"), linkToWtToken);
  const linkToPhantom = join(externalDir, "link-to-phantom");
  symlinkSync(join(t3RepoContainer, "untruncated-phantom", "src", "x.py"), linkToPhantom);
  const linkToBoardPhantom = join(externalDir, "link-to-board-phantom");
  symlinkSync(join(boardRepoContainer, "run-phantom-symlink", "src", "y.ts"), linkToBoardPhantom);

  const opts = (extra = {}) => ({
    home,
    env: {},
    t3WorktreesRoot: t3Root,
    tempRoots: [scratchRoot],
    grantFile,
    ...extra,
  });

  describe("resolveRealPath", () => {
    test("resolves symlinks before .. and falls back to nearest existing ancestor for new paths", () => {
      expect(resolveRealPath(join(configRepo, "local", "new-dir", "file.md"), "/", home)).toBe(
        join(mainRepo, "docs", "agent-ops", "new-dir", "file.md"),
      );
      expect(resolveRealPath(`${configRepo}/local/../readme.md`, "/", home)).toBe(
        join(mainRepo, "docs", "readme.md"),
      );
      expect(resolveRealPath(linkToMainNew, "/", home)).toBe(join(mainRepo, "docs", "brand-new.md"));
      expect(resolveRealPath("~/.config/local/fleet.md", "/", home)).toBe(
        join(mainRepo, "docs", "agent-ops", "fleet.md"),
      );
      // Missing segment followed by `..` resumes symlink traversal instead of staying lexical
      expect(resolveRealPath(`${configRepo}/no-such/../local/fleet.md`, "/", home)).toBe(
        join(mainRepo, "docs", "agent-ops", "fleet.md"),
      );
      expect(resolveRealPath(`${configRepo}/no-such/sub/../../local/fleet.md`, "/", home)).toBe(
        join(mainRepo, "docs", "agent-ops", "fleet.md"),
      );
    });
  });

  describe("Part A — Sibling / phantom worktree paths", () => {
    test("denies writes to non-existent phantom sibling directory under ~/.t3/worktrees with corrected path", () => {
      const attempted = join(t3RepoContainer, "feat-b2-1-w53b-gh-hermitian-untruncated", "src", "foo.py");
      const reason = findFileWriteViolation({ toolName: "write_file", filePath: attempted, cwd: t3WtA }, opts());
      expect(reason).toBeDefined();
      expect(reason).toContain(attempted);
      expect(reason).toContain("not an existing git worktree");
      expect(reason).toContain(t3WtA);
      expect(reason).toContain(join(t3WtA, "src", "foo.py"));
    });

    test("denies writes to pre-existing non-git phantom sibling directory (no .git entry)", () => {
      const attempted = join(existingPhantom, "docs", "plan.md");
      const reason = findFileWriteViolation({ toolName: "Write", filePath: attempted, cwd: t3WtA }, opts());
      expect(reason).toBeDefined();
      expect(reason).toContain(existingPhantom);
      expect(reason).toContain(join(t3WtA, "docs", "plan.md"));
    });

    test("denies writes/edits targeting a different existing sibling T3 worktree", () => {
      const attempted = join(t3WtB, "README.md");
      for (const toolName of ["edit_file", "write_file", "Edit", "Write"]) {
        const reason = findFileWriteViolation({ toolName, filePath: attempted, cwd: t3WtA }, opts());
        expect(reason, toolName).toBeDefined();
        expect(reason).toContain(attempted);
        expect(reason).toContain(t3WtB);
        expect(reason).toContain(t3WtA);
        expect(reason).toContain(join(t3WtA, "README.md"));
      }
    });

    test("denies relative traversal out of active worktree into phantom or sibling worktree", () => {
      const relPhantom = "../phantom-dir/new.txt";
      const reasonA = findFileWriteViolation({ toolName: "write_file", filePath: relPhantom, cwd: t3WtA }, opts());
      expect(reasonA).toContain("not an existing git worktree");
      expect(reasonA).toContain(join(t3WtA, "new.txt"));

      const relSibling = "../t3-sibling-other/README.md";
      const reasonB = findFileWriteViolation({ toolName: "edit_file", filePath: relSibling, cwd: t3WtA }, opts());
      expect(reasonB).toContain("differs from your session's active worktree");
      expect(reasonB).toContain(join(t3WtA, "README.md"));
    });

    test("denies phantom and sibling paths under <repo>/.claude/worktrees/<dir>", () => {
      const claudePhantom = join(claudeWtContainer, "phantom-agent", "src", "app.ts");
      const reasonPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: claudePhantom, cwd: claudeWtA },
        opts(),
      );
      expect(reasonPhantom).toContain("not an existing git worktree");
      expect(reasonPhantom).toContain(claudeWtA);
      expect(reasonPhantom).toContain(join(claudeWtA, "src", "app.ts"));

      const claudeSibling = join(claudeWtB, "README.md");
      const reasonSibling = findFileWriteViolation(
        { toolName: "edit_file", filePath: claudeSibling, cwd: claudeWtA },
        opts(),
      );
      expect(reasonSibling).toContain(claudeWtB);
      expect(reasonSibling).toContain(claudeWtA);
      expect(reasonSibling).toContain(join(claudeWtA, "README.md"));
    });

    test("denies symlink pointing into a phantom worktree", () => {
      const reason = findFileWriteViolation({ toolName: "write_file", filePath: linkToPhantom, cwd: t3WtA }, opts());
      expect(reason).toContain("not an existing git worktree");
      expect(reason).toContain(join(t3WtA, "src", "x.py"));
    });

    test("denies phantom and sibling paths under default ~/.local/share/agent-board/worktrees/<repo-slug>/<dir>", () => {
      const attemptedPhantom = join(boardRepoContainer, "run-aaaa1111-truncated", "src", "foo.ts");
      const reasonPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: attemptedPhantom, cwd: boardWtA },
        opts(),
      );
      expect(reasonPhantom).toBeDefined();
      expect(reasonPhantom).toContain(attemptedPhantom);
      expect(reasonPhantom).toContain("not an existing git worktree");
      expect(reasonPhantom).toContain(boardWtA);
      expect(reasonPhantom).toContain(join(boardWtA, "src", "foo.ts"));

      const reasonExistingPhantom = findFileWriteViolation(
        { toolName: "Write", filePath: join(existingBoardPhantom, "docs", "plan.md"), cwd: boardWtA },
        opts(),
      );
      expect(reasonExistingPhantom).toContain(existingBoardPhantom);
      expect(reasonExistingPhantom).toContain(join(boardWtA, "docs", "plan.md"));

      const attemptedSibling = join(boardWtB, "README.md");
      for (const toolName of ["edit_file", "write_file", "Edit", "Write"]) {
        const reasonSibling = findFileWriteViolation(
          { toolName, filePath: attemptedSibling, cwd: boardWtA },
          opts(),
        );
        expect(reasonSibling, toolName).toBeDefined();
        expect(reasonSibling).toContain(attemptedSibling);
        expect(reasonSibling).toContain(boardWtB);
        expect(reasonSibling).toContain(boardWtA);
        expect(reasonSibling).toContain(join(boardWtA, "README.md"));
      }

      // Relative traversal out of active board worktree into phantom or sibling board worktree
      const relPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: "../run-phantom-rel/new.txt", cwd: boardWtA },
        opts(),
      );
      expect(relPhantom).toContain("not an existing git worktree");
      expect(relPhantom).toContain(join(boardWtA, "new.txt"));

      const relSibling = findFileWriteViolation(
        { toolName: "edit_file", filePath: "../run-bbbb2222/README.md", cwd: boardWtA },
        opts(),
      );
      expect(relSibling).toContain("differs from your session's active worktree");
      expect(relSibling).toContain(join(boardWtA, "README.md"));

      // Symlink pointing into a phantom board worktree
      const symlinkPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: linkToBoardPhantom, cwd: boardWtA },
        opts(),
      );
      expect(symlinkPhantom).toContain("not an existing git worktree");
      expect(symlinkPhantom).toContain(join(boardWtA, "src", "y.ts"));

      // Nested .claude/worktrees phantom inside a board worktree
      const nestedPhantom = findFileWriteViolation(
        {
          toolName: "write_file",
          filePath: join(boardWtA, ".claude", "worktrees", "phantom-sub", "a.ts"),
          cwd: boardWtA,
        },
        opts(),
      );
      expect(nestedPhantom).toContain("not an existing git worktree");
    });

    test("respects custom $BOARD_HOME, tilde BOARD_HOME, and explicit boardWorktreesRoot overrides", () => {
      const envOpts = opts({ env: { BOARD_HOME: customBoardHome } });
      const customPhantom = join(customBoardRepoContainer, "run-phantom", "src", "a.ts");
      const reasonPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: customPhantom, cwd: customBoardWtA },
        envOpts,
      );
      expect(reasonPhantom).toContain("not an existing git worktree");
      expect(reasonPhantom).toContain(join(customBoardWtA, "src", "a.ts"));

      const reasonSibling = findFileWriteViolation(
        { toolName: "edit_file", filePath: join(customBoardWtB, "README.md"), cwd: customBoardWtA },
        envOpts,
      );
      expect(reasonSibling).toContain(customBoardWtB);
      expect(reasonSibling).toContain(join(customBoardWtA, "README.md"));

      // Legitimate write inside own custom $BOARD_HOME worktree is allowed
      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(customBoardWtA, "new.ts"), cwd: customBoardWtA },
          envOpts,
        ),
      ).toBeUndefined();

      // Explicit boardWorktreesRoot overrides env.BOARD_HOME
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(customBoardWtB, "README.md"), cwd: customBoardWtA },
          opts({ boardWorktreesRoot: customBoardRoot }),
        ),
      ).toContain(customBoardWtB);

      // Explicit boardWorktreesRoot: null disables board worktree sibling/phantom check
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(boardWtB, "README.md"), cwd: boardWtA },
          opts({ boardWorktreesRoot: null }),
        ),
      ).toBeUndefined();

      // Tilde-prefixed BOARD_HOME expands against home
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(boardWtB, "README.md"), cwd: boardWtA },
          opts({ env: { BOARD_HOME: "~/.local/share/agent-board" } }),
        ),
      ).toContain(boardWtB);
    });

    test("respects T3CODE_HOME and enabled cockpit-paths.toml worktree_roots (including Orca and custom roots)", () => {
      // Custom T3CODE_HOME worktrees
      const customT3Home = join(root, "custom-t3-home");
      const customT3RepoContainer = join(customT3Home, "worktrees", "vps");
      mkdirSync(customT3RepoContainer, { recursive: true });
      const customT3WtA = join(customT3RepoContainer, "wt-t3-a");
      const customT3WtB = join(customT3RepoContainer, "wt-t3-b");
      runGitChecked(mainRepo, "worktree", "add", "-q", customT3WtA, "-b", "custom-t3-a");
      runGitChecked(mainRepo, "worktree", "add", "-q", customT3WtB, "-b", "custom-t3-b");

      const t3OnOverlay = join(root, "custom-t3-on.local.toml");
      writeFileSync(t3OnOverlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
      const t3EnvOpts = opts({ t3WorktreesRoot: undefined, env: { T3CODE_HOME: customT3Home, COCKPIT_PATHS_LOCAL: t3OnOverlay } });
      const t3Phantom = findFileWriteViolation(
        { toolName: "write_file", filePath: join(customT3RepoContainer, "wt-phantom", "src", "a.ts"), cwd: customT3WtA },
        t3EnvOpts,
      );
      expect(t3Phantom).toContain("not an existing git worktree");
      expect(t3Phantom).toContain(join(customT3WtA, "src", "a.ts"));

      const t3Sibling = findFileWriteViolation(
        { toolName: "edit_file", filePath: join(customT3WtB, "README.md"), cwd: customT3WtA },
        t3EnvOpts,
      );
      expect(t3Sibling).toContain(customT3WtB);
      expect(t3Sibling).toContain(join(customT3WtA, "README.md"));

      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(customT3WtA, "src", "ok.ts"), cwd: customT3WtA },
          t3EnvOpts,
        ),
      ).toBeUndefined();

      // Explicit t3WorktreesRoot: null disables T3CODE_HOME worktree check
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(customT3WtB, "README.md"), cwd: customT3WtA },
          opts({ t3WorktreesRoot: null, env: { T3CODE_HOME: customT3Home } }),
        ),
      ).toBeUndefined();

      // Orca default (~/.orca/worktrees) and custom (~/orca/workspaces) worktree roots
      const orcaDefaultContainer = join(home, ".orca", "worktrees", "vps");
      const orcaCustomContainer = join(home, "orca", "workspaces", "vps");
      mkdirSync(orcaDefaultContainer, { recursive: true });
      mkdirSync(orcaCustomContainer, { recursive: true });
      const orcaWtA = join(orcaDefaultContainer, "orca-a");
      const orcaWtB = join(orcaDefaultContainer, "orca-b");
      const orcaWsA = join(orcaCustomContainer, "ws-a");
      const orcaWsB = join(orcaCustomContainer, "ws-b");
      runGitChecked(mainRepo, "worktree", "add", "-q", orcaWtA, "-b", "orca-a");
      runGitChecked(mainRepo, "worktree", "add", "-q", orcaWtB, "-b", "orca-b");
      runGitChecked(mainRepo, "worktree", "add", "-q", orcaWsA, "-b", "orca-ws-a");
      runGitChecked(mainRepo, "worktree", "add", "-q", orcaWsB, "-b", "orca-ws-b");

      // Disabled by default: Part A does not flag Orca sibling worktree
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(orcaWtB, "README.md"), cwd: orcaWtA },
          opts({ t3WorktreesRoot: undefined }),
        ),
      ).toBeUndefined();

      // Enable Orca with both ~/.orca/worktrees and ~/orca/workspaces (and disable t3)
      const orcaOverlay = join(root, "orca-worktrees.local.toml");
      writeFileSync(
        orcaOverlay,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "t3"',
          "enabled = false",
          "[[cockpits]]",
          'id = "orca"',
          "enabled = true",
          'worktree_roots = ["~/.orca/worktrees", "~/orca/workspaces"]',
          "",
        ].join("\n"),
      );
      const orcaOpts = opts({ t3WorktreesRoot: undefined, env: { COCKPIT_PATHS_LOCAL: orcaOverlay } });

      // Blocks phantom & sibling under ~/.orca/worktrees
      const orcaPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: join(orcaDefaultContainer, "orca-phantom", "src", "x.ts"), cwd: orcaWtA },
        orcaOpts,
      );
      expect(orcaPhantom).toContain("not an existing git worktree");
      expect(orcaPhantom).toContain(join(orcaWtA, "src", "x.ts"));

      const orcaSibling = findFileWriteViolation(
        { toolName: "edit_file", filePath: join(orcaWtB, "README.md"), cwd: orcaWtA },
        orcaOpts,
      );
      expect(orcaSibling).toContain(orcaWtB);
      expect(orcaSibling).toContain(join(orcaWtA, "README.md"));

      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(orcaWtA, "src", "ok.ts"), cwd: orcaWtA },
          orcaOpts,
        ),
      ).toBeUndefined();

      // Blocks phantom & sibling under custom ~/orca/workspaces
      const wsPhantom = findFileWriteViolation(
        { toolName: "write_file", filePath: join(orcaCustomContainer, "ws-phantom", "lib", "y.ts"), cwd: orcaWsA },
        orcaOpts,
      );
      expect(wsPhantom).toContain("not an existing git worktree");
      expect(wsPhantom).toContain(join(orcaWsA, "lib", "y.ts"));

      const wsSibling = findFileWriteViolation(
        { toolName: "edit_file", filePath: join(orcaWsB, "README.md"), cwd: orcaWsA },
        orcaOpts,
      );
      expect(wsSibling).toContain(orcaWsB);
      expect(wsSibling).toContain(join(orcaWsA, "README.md"));

      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(orcaWsA, "lib", "ok.ts"), cwd: orcaWsA },
          orcaOpts,
        ),
      ).toBeUndefined();

      // Disabled t3 cockpit is no longer enforced when t3WorktreesRoot is not overridden
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(t3WtB, "README.md"), cwd: t3WtA },
          orcaOpts,
        ),
      ).toBeUndefined();
    });

    test("allows legitimate writes/edits inside the session's own worktree and normal non-worktree paths", () => {
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(t3WtA, "new-sub", "file.ts"), cwd: t3WtA }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(t3WtA, "README.md"), cwd: join(t3WtA, "docs") },
          opts(),
        ),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(boardWtA, "new-sub", "file.ts"), cwd: boardWtA }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(boardWtA, "README.md"), cwd: join(boardWtA, "docs") },
          opts(),
        ),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(claudeWtA, "new.ts"), cwd: claudeWtA }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(externalDir, "plain.txt"), cwd: t3WtA }, opts()),
      ).toBeUndefined();
      // Internal .build-cache directory under $BOARD_HOME/worktrees is not treated as a phantom worktree
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(boardBuildCache, "cache.txt"), cwd: boardWtA }, opts()),
      ).toBeUndefined();
      // Writing to a real existing worktree when cwd is outside that worktrees root passes Part A and Part B
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(t3WtA, "README.md"), cwd: externalDir }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(boardWtA, "README.md"), cwd: externalDir }, opts()),
      ).toBeUndefined();
    });
  });

  describe("Part B — Shared main checkouts & symlinks", () => {
    test("denies direct edits and writes to tracked or new non-gitignored files in a shared main checkout", () => {
      for (const [toolName, target] of [
        ["edit_file", join(mainRepo, "README.md")],
        ["Edit", join(mainRepo, "docs", "agent-ops", "fleet.md")],
        ["write_file", join(mainRepo, "new-dir", "new-file.md")],
        ["Write", join(mainRepo, "untracked.txt")],
        ["replace_file_content", join(mainRepo, "README.md")],
        ["multi_replace_file_content", join(mainRepo, "README.md")],
        ["sed_file", join(mainRepo, "README.md")],
      ]) {
        const reason = findFileWriteViolation({ toolName, filePath: target, cwd: mainRepo }, opts());
        expect(reason, `${toolName} ${target}`).toBeDefined();
        expect(reason).toContain(mainRepo);
        expect(reason).toContain("shared main checkout");
        expect(reason).toContain("worktree");
        expect(reason).toContain("allow-once");
        expect(reason).toContain("do not set `git config claude.mainCheckout allow`");
      }
    });

    test("denies direct edits to .git/config in a shared main checkout", () => {
      const reason = findFileWriteViolation(
        { toolName: "edit_file", filePath: join(mainRepo, ".git", "config"), cwd: mainRepo },
        opts(),
      );
      expect(reason).toBeDefined();
      expect(reason).toContain("shared main checkout");
    });

    test("denies edits and writes through symlinks resolving into a shared main checkout (including new files and dangling symlinks)", () => {
      // ~/.config/local/fleet.md -> ~/Developer/vps/docs/agent-ops/fleet.md (even though /local is gitignored in ~/.config!)
      const viaSymlinkTracked = join(configRepo, "local", "fleet.md");
      const reasonTracked = findFileWriteViolation(
        { toolName: "edit_file", filePath: viaSymlinkTracked, cwd: configRepo },
        opts(),
      );
      expect(reasonTracked).toBeDefined();
      expect(reasonTracked).toContain(join(mainRepo, "docs", "agent-ops", "fleet.md"));
      expect(reasonTracked).toContain(viaSymlinkTracked);
      expect(reasonTracked).toContain(mainRepo);

      // New file inside a not-yet-created subdir behind the symlink
      const viaSymlinkNew = join(configRepo, "local", "sub", "fresh.md");
      const reasonNew = findFileWriteViolation(
        { toolName: "write_file", filePath: viaSymlinkNew, cwd: configRepo },
        opts(),
      );
      expect(reasonNew).toBeDefined();
      expect(reasonNew).toContain(join(mainRepo, "docs", "agent-ops", "sub", "fresh.md"));
      expect(reasonNew).toContain(mainRepo);

      // Dangling symlink into a main checkout
      const reasonDangling = findFileWriteViolation(
        { toolName: "write_file", filePath: linkToMainNew, cwd: externalDir },
        opts(),
      );
      expect(reasonDangling).toBeDefined();
      expect(reasonDangling).toContain(join(mainRepo, "docs", "brand-new.md"));

      // Missing segment + `..` before a gitignored symlink still resolves into the shared main checkout
      const reasonBacktrack = findFileWriteViolation(
        { toolName: "edit_file", filePath: `${configRepo}/no-such/../local/fleet.md`, cwd: configRepo },
        opts(),
      );
      expect(reasonBacktrack).toBeDefined();
      expect(reasonBacktrack).toContain("shared main checkout");
      expect(reasonBacktrack).toContain(mainRepo);
    });

    test("allows writes in a git submodule inside a linked worktree while still blocking submodules inside a shared main checkout", () => {
      const subOrigin = join(root, "sub-origin");
      runGitChecked(root, "init", "-q", subOrigin);
      writeFileSync(join(subOrigin, "lib.ts"), "export const v = 1;\n");
      runGitChecked(subOrigin, "add", ".");
      runGitChecked(subOrigin, "commit", "-q", "-m", "sub init");

      const parentMain = join(devDir, "parent-with-sub");
      runGitChecked(root, "init", "-q", parentMain);
      writeFileSync(join(parentMain, "README.md"), "parent\n");
      runGitChecked(parentMain, "add", ".");
      runGitChecked(parentMain, "commit", "-q", "-m", "parent init");
      runGitChecked(parentMain, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "deps/sub");
      runGitChecked(parentMain, "commit", "-q", "-m", "add submodule");

      const parentWt = join(t3Root, "parent-with-sub", "wt-sub");
      runGitChecked(parentMain, "worktree", "add", "-q", parentWt, "-b", "feat-sub");
      runGitChecked(parentWt, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");

      // Submodule inside linked worktree: Part B allows normal edits, Part C still blocks unignored secrets
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(parentWt, "deps", "sub", "lib.ts"), cwd: parentWt }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(parentWt, "deps", "sub", ".env"), cwd: parentWt }, opts()),
      ).toContain("unignored secret-like file");

      // Submodule inside shared main checkout: Part B still denies
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(parentMain, "deps", "sub", "lib.ts"), cwd: parentMain },
          opts(),
        ),
      ).toContain("shared main checkout");
    });

    test("allows gitignored files, linked worktrees, temp/scratch repos, and claude.mainCheckout=allow repos", () => {
      // Gitignored inside shared main checkout (even if dir doesn't exist yet)
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(mainRepo, "ignored-dir", "notes.txt"), cwd: mainRepo }, opts()),
      ).toBeUndefined();
      // Linked worktree (direct and via symlink)
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(t3WtA, "README.md"), cwd: t3WtA }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(linkToWtDir, "README.md"), cwd: t3WtA }, opts()),
      ).toBeUndefined();
      // Repo inside tempRoots
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(scratchRepo, "a.txt"), cwd: scratchRepo }, opts()),
      ).toBeUndefined();
      // Per-repo git config claude.mainCheckout=allow
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(allowedMainRepo, "notes.md"), cwd: allowedMainRepo }, opts()),
      ).toBeUndefined();
    });

    test("narrow allow-once override permits exactly one edit to the granted resolved path and expires by TTL", () => {
      const target = join(mainRepo, "docs", "agent-ops", "fleet.md");
      const viaSymlink = join(configRepo, "local", "fleet.md");
      const otherFile = join(mainRepo, "README.md");
      const t0 = 1_700_000_000_000;

      // Grant using symlink path -> resolves canonically to target
      grantAllowOnce(viaSymlink, { cwd: configRepo, home, grantFile, now: t0 });

      // Other file in the same main checkout is still denied
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: otherFile, cwd: mainRepo }, opts({ now: t0 + 1000 })),
      ).toContain("shared main checkout");

      // Exact granted file passes once (even via direct path)
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: target, cwd: mainRepo }, opts({ now: t0 + 1000 })),
      ).toBeUndefined();

      // Second edit to the same file is denied again because the grant was consumed
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: target, cwd: mainRepo }, opts({ now: t0 + 2000 })),
      ).toContain("shared main checkout");

      // Expired grant is denied
      grantAllowOnce(target, { cwd: mainRepo, home, grantFile, now: t0 });
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: target, cwd: mainRepo },
          opts({ now: t0 + ALLOW_ONCE_TTL_MS + 1 }),
        ),
      ).toContain("shared main checkout");
      expect(consumeAllowOnce(target, { grantFile, now: t0 + ALLOW_ONCE_TTL_MS + 1 })).toBe(false);
    });
  });

  describe("Part C — Unignored secret-like filenames across repo checkouts", () => {
    test("denies creating unignored secret-like filenames inside linked worktrees and main checkouts (direct and via symlink)", () => {
      for (const secretName of ["token", "cert.pem", "private.key", ".env", ".env.local", ".env.production"]) {
        for (const [label, target, cwd] of [
          ["linked worktree", join(t3WtA, secretName), t3WtA],
          ["main checkout", join(mainRepo, secretName), mainRepo],
          ["allowed main checkout", join(allowedMainRepo, secretName), allowedMainRepo],
        ]) {
          for (const toolName of ["write_file", "write_to_file", "Write"]) {
            const reason = findFileWriteViolation({ toolName, filePath: target, cwd }, opts());
            expect(reason, `${label} ${toolName} ${secretName}`).toBeDefined();
            expect(reason).toContain("unignored secret-like file");
            expect(reason).toContain(".gitignore");
          }
        }
      }

      // Via symlink into linked worktree (directory symlink and dangling file symlink)
      const viaDirSymlink = findFileWriteViolation(
        { toolName: "write_file", filePath: join(linkToWtDir, "api.key"), cwd: externalDir },
        opts(),
      );
      expect(viaDirSymlink).toContain("unignored secret-like file");
      expect(viaDirSymlink).toContain(".gitignore");

      const viaDanglingSymlink = findFileWriteViolation(
        { toolName: "write_file", filePath: linkToWtToken, cwd: externalDir },
        opts(),
      );
      expect(viaDanglingSymlink).toContain("unignored secret-like file");
      expect(viaDanglingSymlink).toContain(".gitignore");

      // Non-fixture tests/ directory is still blocked
      const testsEnv = findFileWriteViolation(
        { toolName: "write_file", filePath: join(t3WtA, "tests", ".env"), cwd: t3WtA },
        opts(),
      );
      expect(testsEnv).toContain("unignored secret-like file");
    });

    test("allow-once does NOT bypass Part C secret filename guard", () => {
      const target = join(mainRepo, ".env.local");
      const t0 = 1_700_000_000_000;
      grantAllowOnce(target, { cwd: mainRepo, home, grantFile, now: t0 });
      const reason = findFileWriteViolation({ toolName: "write_file", filePath: target, cwd: mainRepo }, opts({ now: t0 + 100 }));
      expect(reason).toContain("unignored secret-like file");
      expect(reason).toContain(".gitignore");
    });

    test("allows .env.example, gitignored secret paths, temp/scratch roots, and explicit test fixtures", () => {
      // .env.example
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(t3WtA, ".env.example"), cwd: t3WtA }, opts()),
      ).toBeUndefined();

      // Gitignored secret paths in both main checkout and linked worktree
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(configRepo, "agent-desktop", "token"), cwd: configRepo }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(mainRepo, "ignored-dir", "private.key"), cwd: mainRepo }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(t3WtA, ".env.ignored"), cwd: t3WtA }, opts()),
      ).toBeUndefined();

      // Temp / scratch roots (including agent brain scratch path)
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(scratchRepo, "token"), cwd: scratchRepo }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation(
          {
            toolName: "write_file",
            filePath: join(home, ".t3", "userdata", "providers", "antigravity", "abc", "brain", "conv-1", "scratch", ".env"),
            cwd: t3WtA,
          },
          opts(),
        ),
      ).toBeUndefined();

      // Explicit test fixtures inside linked worktree
      for (const fixtureRel of [
        "tests/fixtures/dummy.pem",
        "testdata/server.key",
        "__fixtures__/token",
        "src/test-fixtures/.env",
        "spec/test_data/cert.pem",
      ]) {
        expect(
          findFileWriteViolation({ toolName: "write_file", filePath: join(t3WtA, fixtureRel), cwd: t3WtA }, opts()),
          fixtureRel,
        ).toBeUndefined();
      }

      // Ordinary edit_file in linked worktree is not blocked by Part C
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(t3WtA, ".env"), cwd: t3WtA }, opts()),
      ).toBeUndefined();
    });

    test("exempts enabled Orca conversation scratch paths while refusing in-repo /.gemini/.../brain/<id>/scratch/ bypasses", () => {
      // In-repo scratch-like paths must NEVER bypass Part B (shared main checkout) or Part C (unignored secrets)
      const inMainGemini = join(mainRepo, ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", "README.md");
      const inMainT3 = join(mainRepo, ".t3", "userdata", "providers", "antigravity", "h1", "brain", "conv-1", "scratch", "README.md");
      const inWtGeminiSecret = join(t3WtA, ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", ".env");
      const inWtT3Secret = join(t3WtA, ".t3", "userdata", "providers", "antigravity", "h1", "brain", "conv-1", "scratch", "token");

      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: inMainGemini, cwd: mainRepo }, opts()),
      ).toContain("shared main checkout");
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: inMainT3, cwd: mainRepo }, opts()),
      ).toContain("shared main checkout");
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: inWtGeminiSecret, cwd: t3WtA }, opts()),
      ).toContain("unignored secret-like file");
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: inWtT3Secret, cwd: t3WtA }, opts()),
      ).toContain("unignored secret-like file");

      // Even a repo living under ~/Developer/in-home-repo cannot spoof ~/.gemini/.../brain/<id>/scratch/
      const inHomeRepo = join(home, "Developer", "in-home-repo");
      mkdirSync(dirname(inHomeRepo), { recursive: true });
      runGitChecked(root, "init", "-q", inHomeRepo);
      writeFileSync(join(inHomeRepo, "README.md"), "in-home\n");
      runGitChecked(inHomeRepo, "add", ".");
      runGitChecked(inHomeRepo, "commit", "-q", "-m", "init");
      expect(
        findFileWriteViolation(
          {
            toolName: "write_file",
            filePath: join(inHomeRepo, ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", ".env"),
            cwd: inHomeRepo,
          },
          opts(),
        ),
      ).toContain("unignored secret-like file");

      // Orca conversation scratch repo under ~/Library/Application Support/orca/agy-sessions/<id>/brain/<conv>/scratch
      const orcaScratchRepo = join(
        home,
        "Library",
        "Application Support",
        "orca",
        "agy-sessions",
        "sess-1",
        "brain",
        "conv-1",
        "scratch",
        "scratch-clone",
      );
      mkdirSync(orcaScratchRepo, { recursive: true });
      runGitChecked(root, "init", "-q", orcaScratchRepo);
      writeFileSync(join(orcaScratchRepo, "README.md"), "orca scratch\n");
      runGitChecked(orcaScratchRepo, "add", ".");
      runGitChecked(orcaScratchRepo, "commit", "-q", "-m", "init");

      // When Orca is disabled via cockpit-paths.local.toml, Orca scratch repo is NOT exempted from Part B / Part C
      const orcaOffOverlay = join(root, "orca-off.local.toml");
      writeFileSync(
        orcaOffOverlay,
        'schema_version = 1\n[[cockpits]]\nid = "orca"\nenabled = false\n',
      );
      const orcaOffOpts = opts({ env: { COCKPIT_PATHS_LOCAL: orcaOffOverlay } });
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(orcaScratchRepo, "README.md"), cwd: orcaScratchRepo },
          orcaOffOpts,
        ),
      ).toContain("shared main checkout");
      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(orcaScratchRepo, ".env"), cwd: orcaScratchRepo },
          orcaOffOpts,
        ),
      ).toContain("unignored secret-like file");

      // By default (Orca enabled) and with Orca-only overlay, Orca conversation scratch IS exempted
      const orcaOverlay = join(root, "orca-scratch.local.toml");
      writeFileSync(
        orcaOverlay,
        'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = false\n[[cockpits]]\nid = "orca"\nenabled = true\n',
      );
      const orcaOpts = opts({ t3WorktreesRoot: undefined, env: { COCKPIT_PATHS_LOCAL: orcaOverlay } });
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(orcaScratchRepo, "README.md"), cwd: orcaScratchRepo },
          opts(),
        ),
      ).toBeUndefined();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(orcaScratchRepo, "README.md"), cwd: orcaScratchRepo },
          orcaOpts,
        ),
      ).toBeUndefined();
      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(orcaScratchRepo, ".env"), cwd: orcaScratchRepo },
          orcaOpts,
        ),
      ).toBeUndefined();

      // Symlink inside Orca scratch pointing out to mainRepo or linked worktree secret is still blocked
      const linkOutMain = join(orcaScratchRepo, "escape-main.md");
      symlinkSync(join(mainRepo, "README.md"), linkOutMain);
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: linkOutMain, cwd: orcaScratchRepo }, orcaOpts),
      ).toContain("shared main checkout");
      const linkOutSecret = join(orcaScratchRepo, "escape-secret");
      symlinkSync(join(t3WtA, ".env"), linkOutSecret);
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: linkOutSecret, cwd: orcaScratchRepo }, orcaOpts),
      ).toContain("unignored secret-like file");
    });
  });

  describe("Lazy isGitIgnored and conservative linked-worktree fast-path", () => {
    function makeGitSpy() {
      const calls = [];
      const git = (dir, args) => {
        calls.push({ dir, subcmd: args[0], args });
        return runGit(dir, args);
      };
      return { calls, git };
    }

    test("avoids git spawns on linked-worktree edit_file, non-secret write_file, and fixture writes", () => {
      for (const [toolName, target, cwd] of [
        ["edit_file", join(t3WtA, "README.md"), t3WtA],
        ["edit_file", join(t3WtA, ".env"), t3WtA],
        ["write_file", join(t3WtA, "new-sub", "file.ts"), t3WtA],
        ["write_file", join(t3WtA, ".env.example"), t3WtA],
        ["write_file", join(t3WtA, "tests", "fixtures", "dummy.pem"), t3WtA],
        ["edit_file", join(boardWtA, "README.md"), boardWtA],
        ["write_file", join(boardWtA, "new-sub", "file.ts"), boardWtA],
        ["edit_file", join(claudeWtA, "README.md"), claudeWtA],
        ["write_file", join(claudeWtA, "new-file.ts"), claudeWtA],
      ]) {
        const { calls, git } = makeGitSpy();
        expect(findFileWriteViolation({ toolName, filePath: target, cwd }, opts({ git })), `${toolName} ${target}`).toBeUndefined();
        expect(calls.map((c) => c.subcmd), `${toolName} ${target}`).toEqual([]);
      }
    });

    test("runs only check-ignore for non-fixture secret writes in linked worktrees", () => {
      const unignored = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(t3WtA, ".env"), cwd: t3WtA }, opts({ git: unignored.git })),
      ).toContain("unignored secret-like file");
      expect(unignored.calls.map((c) => c.subcmd)).toEqual(["check-ignore"]);

      const ignored = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(t3WtA, ".env.ignored"), cwd: t3WtA }, opts({ git: ignored.git })),
      ).toBeUndefined();
      expect(ignored.calls.map((c) => c.subcmd)).toEqual(["check-ignore"]);
    });

    test("memoizes isGitIgnored across Parts C and B in shared main checkouts and skips it inside .git/", () => {
      // Gitignored secret in main checkout: Part C checks once, Part B reuses memoized true
      const ignoredSecret = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(mainRepo, ".env.ignored"), cwd: mainRepo },
          opts({ git: ignoredSecret.git }),
        ),
      ).toBeUndefined();
      expect(ignoredSecret.calls.filter((c) => c.subcmd === "check-ignore")).toHaveLength(1);
      expect(ignoredSecret.calls.map((c) => c.subcmd)).toEqual(["rev-parse", "check-ignore"]);

      // Unignored secret in main checkout: Part C blocks after 1 check-ignore without running git config
      const unignoredSecret = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(mainRepo, ".env.local"), cwd: mainRepo },
          opts({ git: unignoredSecret.git }),
        ),
      ).toContain("unignored secret-like file");
      expect(unignoredSecret.calls.map((c) => c.subcmd)).toEqual(["rev-parse", "check-ignore"]);

      // Fixture secret in main checkout: Part C skips, Part B still checks check-ignore once and blocks
      const fixtureInMain = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "write_file", filePath: join(mainRepo, "tests", "fixtures", "dummy.pem"), cwd: mainRepo },
          opts({ git: fixtureInMain.git }),
        ),
      ).toContain("shared main checkout");
      expect(fixtureInMain.calls.filter((c) => c.subcmd === "check-ignore")).toHaveLength(1);

      // Direct .git/config edit in main checkout: insideGitDir=true never calls check-ignore
      const insideGitDir = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(mainRepo, ".git", "config"), cwd: mainRepo },
          opts({ git: insideGitDir.git }),
        ),
      ).toContain("shared main checkout");
      expect(insideGitDir.calls.filter((c) => c.subcmd === "check-ignore")).toHaveLength(0);
    });

    test("falls back to git rev-parse on uncertain layouts while keeping check-ignore lazy and never misclassifying main checkouts or submodules", () => {
      // 1. Linked worktree with config.worktree -> falls back to rev-parse, still skips check-ignore on edit / non-secret write
      const wtConfig = join(t3RepoContainer, "wt-config-worktree");
      runGitChecked(mainRepo, "worktree", "add", "-q", wtConfig, "-b", "feat-wt-config");
      const wtConfigGitDir = runGitChecked(wtConfig, "rev-parse", "--path-format=absolute", "--git-dir");
      writeFileSync(join(wtConfigGitDir, "config.worktree"), "# worktree config\n");

      const spyEdit = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(wtConfig, "README.md"), cwd: wtConfig }, opts({ git: spyEdit.git })),
      ).toBeUndefined();
      expect(spyEdit.calls.map((c) => c.subcmd)).toEqual(["rev-parse"]);

      const spyWrite = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(wtConfig, "new.ts"), cwd: wtConfig }, opts({ git: spyWrite.git })),
      ).toBeUndefined();
      expect(spyWrite.calls.map((c) => c.subcmd)).toEqual(["rev-parse"]);

      const spySecret = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(wtConfig, ".env"), cwd: wtConfig }, opts({ git: spySecret.git })),
      ).toContain("unignored secret-like file");
      expect(spySecret.calls.map((c) => c.subcmd)).toEqual(["rev-parse", "check-ignore"]);

      // 2. GIT_CEILING_DIRECTORIES env var forces rev-parse fallback, still skips check-ignore
      const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
      process.env.GIT_CEILING_DIRECTORIES = root;
      try {
        const spyEnv = makeGitSpy();
        expect(
          findFileWriteViolation({ toolName: "edit_file", filePath: join(t3WtA, "README.md"), cwd: t3WtA }, opts({ git: spyEnv.git })),
        ).toBeUndefined();
        expect(spyEnv.calls.map((c) => c.subcmd)).toEqual(["rev-parse"]);
      } finally {
        if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      }

      // 3. Symlinked .git file in a linked worktree falls back to rev-parse and still skips check-ignore
      const wtSymlinkDotGit = join(t3RepoContainer, "wt-symlink-dotgit");
      runGitChecked(mainRepo, "worktree", "add", "-q", wtSymlinkDotGit, "-b", "feat-wt-symlink");
      const movedDotGit = join(root, "moved-dotgit-file");
      renameSync(join(wtSymlinkDotGit, ".git"), movedDotGit);
      symlinkSync(movedDotGit, join(wtSymlinkDotGit, ".git"));
      const spySymlink = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(wtSymlinkDotGit, "README.md"), cwd: wtSymlinkDotGit },
          opts({ git: spySymlink.git }),
        ),
      ).toBeUndefined();
      expect(spySymlink.calls.map((c) => c.subcmd)).toEqual(["rev-parse"]);

      // 4. Separate-git-dir main checkout has a `.git` file (not a directory) and must still be blocked as shared main checkout
      const sepGitDir = join(root, "separate-main.git");
      const sepMain = join(devDir, "separate-main");
      runGitChecked(root, "init", "-q", `--separate-git-dir=${sepGitDir}`, sepMain);
      writeFileSync(join(sepMain, "README.md"), "sep\n");
      runGitChecked(sepMain, "add", ".");
      runGitChecked(sepMain, "commit", "-q", "-m", "sep init");
      const spySep = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(sepMain, "README.md"), cwd: sepMain }, opts({ git: spySep.git })),
      ).toContain("shared main checkout");
      expect(spySep.calls.map((c) => c.subcmd)).toContain("rev-parse");

      // 5. Bare repo linked worktree uses fast-path with 0 git spawns on edit_file and still enforces Part C
      const bareRepo = join(devDir, "bare-origin.git");
      runGitChecked(root, "clone", "--bare", "-q", mainRepo, bareRepo);
      const bareWt = join(t3Root, "bare-origin", "wt-bare");
      mkdirSync(join(t3Root, "bare-origin"), { recursive: true });
      runGitChecked(bareRepo, "worktree", "add", "-q", bareWt, "-b", "feat-bare");
      const spyBareEdit = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(bareWt, "README.md"), cwd: bareWt }, opts({ git: spyBareEdit.git })),
      ).toBeUndefined();
      expect(spyBareEdit.calls.map((c) => c.subcmd)).toEqual([]);
      const spyBareSecret = makeGitSpy();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(bareWt, ".env"), cwd: bareWt }, opts({ git: spyBareSecret.git })),
      ).toContain("unignored secret-like file");
      expect(spyBareSecret.calls.map((c) => c.subcmd)).toEqual(["check-ignore"]);

      // 6. Submodule inside linked worktree falls back cleanly with no check-ignore on edit_file; submodule in main checkout still blocked
      const subOrigin2 = join(root, "sub-origin-2");
      runGitChecked(root, "init", "-q", subOrigin2);
      writeFileSync(join(subOrigin2, "lib.ts"), "export const v = 2;\n");
      runGitChecked(subOrigin2, "add", ".");
      runGitChecked(subOrigin2, "commit", "-q", "-m", "sub2 init");

      const parentMain2 = join(devDir, "parent-sub-spy");
      runGitChecked(root, "init", "-q", parentMain2);
      writeFileSync(join(parentMain2, "README.md"), "p2\n");
      runGitChecked(parentMain2, "add", ".");
      runGitChecked(parentMain2, "commit", "-q", "-m", "p2 init");
      runGitChecked(parentMain2, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin2, "deps/sub");
      runGitChecked(parentMain2, "commit", "-q", "-m", "add sub2");

      const parentWt2 = join(t3Root, "parent-sub-spy", "wt-sub2");
      runGitChecked(parentMain2, "worktree", "add", "-q", parentWt2, "-b", "feat-sub2");
      runGitChecked(parentWt2, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");

      const spySubWt = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(parentWt2, "deps", "sub", "lib.ts"), cwd: parentWt2 },
          opts({ git: spySubWt.git }),
        ),
      ).toBeUndefined();
      expect(spySubWt.calls.filter((c) => c.subcmd === "check-ignore")).toHaveLength(0);

      const spySubMain = makeGitSpy();
      expect(
        findFileWriteViolation(
          { toolName: "edit_file", filePath: join(parentMain2, "deps", "sub", "lib.ts"), cwd: parentMain2 },
          opts({ git: spySubMain.git }),
        ),
      ).toContain("shared main checkout");
      expect(spySubMain.calls.filter((c) => c.subcmd === "rev-parse").length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("CLI subprocess (Claude Code hook + allow-once subcommand)", () => {
    const isolatedTmp = join(root, "hook-tmpdir");
    mkdirSync(isolatedTmp, { recursive: true });
    const runHook = (payload, extraEnv = {}) => {
      const env = { ...GIT_ENV, HOME: home, TMPDIR: isolatedTmp, ...extraEnv };
      for (const key of ["BOARD_HOME", "T3CODE_HOME", "COCKPIT_PATHS_CONFIG", "COCKPIT_PATHS_LOCAL"]) {
        if (!(key in extraEnv)) delete env[key];
      }
      return spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env,
      });
    };

    test("blocks Part A, Part B, and Part C with exit 2 and allows legitimate writes with exit 0", () => {
      // Part A: phantom sibling (T3 opted in via overlay)
      const cliT3Overlay = join(root, "cli-t3-on.local.toml");
      writeFileSync(cliT3Overlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
      const partA = runHook({
        tool_name: "Write",
        tool_input: { file_path: join(t3RepoContainer, "phantom-cli", "a.ts") },
        cwd: t3WtA,
      }, { COCKPIT_PATHS_LOCAL: cliT3Overlay });
      expect(partA.status).toBe(2);
      expect(partA.stderr).toContain("Blocked by the guard-file-writes hook:");
      expect(partA.stderr).toContain("not an existing git worktree");

      // Part A: phantom & sibling under default ~/.local/share/agent-board/worktrees and custom $BOARD_HOME
      const partABoardDefault = runHook({
        tool_name: "Write",
        tool_input: { file_path: join(boardRepoContainer, "run-phantom-cli", "a.ts") },
        cwd: boardWtA,
      });
      expect(partABoardDefault.status).toBe(2);
      expect(partABoardDefault.stderr).toContain("not an existing git worktree");
      expect(partABoardDefault.stderr).toContain(join(boardWtA, "a.ts"));

      const partABoardCustom = runHook(
        {
          tool_name: "Edit",
          tool_input: { file_path: join(customBoardWtB, "README.md") },
          cwd: customBoardWtA,
        },
        { BOARD_HOME: customBoardHome },
      );
      expect(partABoardCustom.status).toBe(2);
      expect(partABoardCustom.stderr).toContain(customBoardWtB);
      expect(partABoardCustom.stderr).toContain(join(customBoardWtA, "README.md"));

      const okBoardCustom = runHook(
        {
          tool_name: "Write",
          tool_input: { file_path: join(customBoardWtA, "src", "ok.ts") },
          cwd: customBoardWtA,
        },
        { BOARD_HOME: customBoardHome },
      );
      expect(okBoardCustom.status).toBe(0);

      // Part B: symlink into shared main checkout
      const partB = runHook({
        tool_name: "Edit",
        tool_input: { file_path: join(configRepo, "local", "fleet.md") },
        cwd: configRepo,
      });
      expect(partB.status).toBe(2);
      expect(partB.stderr).toContain("shared main checkout");
      expect(partB.stderr).toContain(mainRepo);

      // Part B allow-once via CLI grants exactly one edit even when allow-once and hook use different TMPDIRs
      const grantTmp = join(root, "grant-tmpdir");
      mkdirSync(grantTmp, { recursive: true });
      const grantRes = spawnSync(process.execPath, [HOOK, "allow-once", join(configRepo, "local", "fleet.md")], {
        encoding: "utf8",
        env: { ...GIT_ENV, HOME: home, TMPDIR: grantTmp },
      });
      expect(grantRes.status).toBe(0);
      expect(grantRes.stdout).toContain("Authorized one edit/write");

      const afterGrant = runHook({
        tool_name: "Edit",
        tool_input: { file_path: join(configRepo, "local", "fleet.md") },
        cwd: configRepo,
      });
      expect(afterGrant.status).toBe(0);

      const secondAfterGrant = runHook({
        tool_name: "Edit",
        tool_input: { file_path: join(configRepo, "local", "fleet.md") },
        cwd: configRepo,
      });
      expect(secondAfterGrant.status).toBe(2);

      // Part C: unignored secret in linked worktree
      const partC = runHook({
        tool_name: "Write",
        tool_input: { file_path: join(t3WtA, "token") },
        cwd: t3WtA,
      });
      expect(partC.status).toBe(2);
      expect(partC.stderr).toContain("unignored secret-like file");
      expect(partC.stderr).toContain(".gitignore");

      // Allowed: normal write in own linked worktree + gitignored secret
      const okWt = runHook({
        tool_name: "Write",
        tool_input: { file_path: join(t3WtA, "src", "ok.ts") },
        cwd: t3WtA,
      });
      expect(okWt.status).toBe(0);
      const okIgnored = runHook({
        tool_name: "Write",
        tool_input: { file_path: join(configRepo, "agent-desktop", "token") },
        cwd: configRepo,
      });
      expect(okIgnored.status).toBe(0);

      // Part C: in-repo /.gemini/.../brain/<id>/scratch/.env cannot bypass via CLI
      const inRepoScratchBypass = runHook({
        tool_name: "Write",
        tool_input: {
          file_path: join(t3WtA, ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", ".env"),
        },
        cwd: t3WtA,
      });
      expect(inRepoScratchBypass.status).toBe(2);
      expect(inRepoScratchBypass.stderr).toContain("unignored secret-like file");

      // Part A via CLI with real macOS Orca worktree root (~/orca/workspaces)
      const cliOrcaOverlay = join(root, "cli-orca.local.toml");
      writeFileSync(
        cliOrcaOverlay,
        'schema_version = 1\n[[cockpits]]\nid = "orca"\nenabled = true\n',
      );
      const cliOrcaContainer = join(home, "orca", "workspaces", "cli-vps");
      mkdirSync(cliOrcaContainer, { recursive: true });
      const cliOrcaWt = join(cliOrcaContainer, "wt-cli-orca");
      runGitChecked(mainRepo, "worktree", "add", "-q", cliOrcaWt, "-b", "cli-orca-a");

      const partAOrcaCli = runHook(
        {
          tool_name: "Write",
          tool_input: { file_path: join(cliOrcaContainer, "wt-cli-orca-phantom", "src", "a.ts") },
          cwd: cliOrcaWt,
        },
        { COCKPIT_PATHS_LOCAL: cliOrcaOverlay },
      );
      expect(partAOrcaCli.status).toBe(2);
      expect(partAOrcaCli.stderr).toContain("not an existing git worktree");
      expect(partAOrcaCli.stderr).toContain(join(cliOrcaWt, "src", "a.ts"));
    });
  });
});
