import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOW_ONCE_TTL_MS,
  classifyFileTool,
  consumeAllowOnce,
  extractFilePathArg,
  findFileWriteViolation,
  grantAllowOnce,
  isFixtureRelPath,
  isSecretFilename,
  parseWorktreePaths,
  resolveRealPath,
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

  test("parses T3 and Claude Code worktree container paths including nested worktrees", () => {
    const t3Root = "/Users/me/.t3/worktrees";
    expect(parseWorktreePaths("/Users/me/.t3/worktrees/hilbert-polya/feat-wrong/src/a.py", t3Root)).toEqual([
      {
        kind: "t3",
        containerRoot: "/Users/me/.t3/worktrees/hilbert-polya",
        worktreeDir: "/Users/me/.t3/worktrees/hilbert-polya/feat-wrong",
        worktreeName: "feat-wrong",
        relPath: "src/a.py",
      },
    ]);

    expect(parseWorktreePaths("/work/app/.claude/worktrees/agent-1/lib/x.ts", t3Root)).toEqual([
      {
        kind: "claude",
        containerRoot: "/work/app/.claude/worktrees",
        worktreeDir: "/work/app/.claude/worktrees/agent-1",
        worktreeName: "agent-1",
        relPath: "lib/x.ts",
      },
    ]);

    expect(
      parseWorktreePaths("/Users/me/.t3/worktrees/app/wt-1/.claude/worktrees/phantom/file.ts", t3Root),
    ).toHaveLength(2);

    if (process.platform === "darwin") {
      expect(parseWorktreePaths("/work/app/.Claude/Worktrees/phantom/file.ts", t3Root)).toHaveLength(1);
    }
  });
});

describe("guard-file-writes Parts A, B, and C against real filesystems and git repos", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guard-file-writes-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const t3Root = join(home, ".t3", "worktrees");
  const grantFile = join(root, "grants.json");
  mkdirSync(t3Root, { recursive: true });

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

  const opts = (extra = {}) => ({
    home,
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
        findFileWriteViolation({ toolName: "write_file", filePath: join(claudeWtA, "new.ts"), cwd: claudeWtA }, opts()),
      ).toBeUndefined();
      expect(
        findFileWriteViolation({ toolName: "write_file", filePath: join(externalDir, "plain.txt"), cwd: t3WtA }, opts()),
      ).toBeUndefined();
      // Writing to a real existing worktree when cwd is outside that worktrees root passes Part A and Part B
      expect(
        findFileWriteViolation({ toolName: "edit_file", filePath: join(t3WtA, "README.md"), cwd: externalDir }, opts()),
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
  });

  describe("CLI subprocess (Claude Code hook + allow-once subcommand)", () => {
    const isolatedTmp = join(root, "hook-tmpdir");
    mkdirSync(isolatedTmp, { recursive: true });
    const runHook = (payload) =>
      spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: { ...GIT_ENV, HOME: home, TMPDIR: isolatedTmp },
      });

    test("blocks Part A, Part B, and Part C with exit 2 and allows legitimate writes with exit 0", () => {
      // Part A: phantom sibling
      const partA = runHook({
        tool_name: "Write",
        tool_input: { file_path: join(t3RepoContainer, "phantom-cli", "a.ts") },
        cwd: t3WtA,
      });
      expect(partA.status).toBe(2);
      expect(partA.stderr).toContain("Blocked by the guard-file-writes hook:");
      expect(partA.stderr).toContain("not an existing git worktree");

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
    });
  });
});
