import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCallerProcessTree,
  canonicalPath,
  createWorktreeInUseChecker,
  defaultBoardDaemonDbPath,
  defaultListBoardActiveWorktrees,
  defaultListProcessCwds,
  defaultListT3ActiveWorktrees,
  defaultT3StateDbPath,
  isAtOrUnder,
  parseLsofCwdOutput,
  parsePsParentsOutput,
  parseWorktreeRemoveTargets,
  resolveLsofBinary,
  resolveWorktreeTarget,
} from "./worktree-in-use.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-in-use-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("parseWorktreeRemoveTargets", () => {
  test("extracts target paths across force flags and argument orders", () => {
    expect(parseWorktreeRemoveTargets(["remove", "/wt/a"])).toEqual({ help: false, targets: ["/wt/a"] });
    expect(parseWorktreeRemoveTargets(["remove", "--force", "/wt/a"])).toEqual({ help: false, targets: ["/wt/a"] });
    expect(parseWorktreeRemoveTargets(["remove", "-f", "/wt/a"])).toEqual({ help: false, targets: ["/wt/a"] });
    expect(parseWorktreeRemoveTargets(["remove", "-ff", "/wt/a"])).toEqual({ help: false, targets: ["/wt/a"] });
    expect(parseWorktreeRemoveTargets(["remove", "/wt/a", "--force"])).toEqual({ help: false, targets: ["/wt/a"] });
    expect(parseWorktreeRemoveTargets(["remove", "--no-force", "/wt/a"])).toEqual({ help: false, targets: ["/wt/a"] });
    expect(parseWorktreeRemoveTargets(["remove", "-f", "--", "-weird-wt"])).toEqual({ help: false, targets: ["-weird-wt"] });
    expect(parseWorktreeRemoveTargets(["remove"])).toEqual({ help: false, targets: [] });
  });

  test("marks help invocations as read-only and ignores other git worktree subcommands", () => {
    expect(parseWorktreeRemoveTargets(["remove", "-h"])).toEqual({ help: true, targets: [] });
    expect(parseWorktreeRemoveTargets(["remove", "--help"])).toEqual({ help: true, targets: [] });
    expect(parseWorktreeRemoveTargets(["remove", "--hel"])).toEqual({ help: true, targets: [] });
    expect(parseWorktreeRemoveTargets(["list"])).toBeNull();
    expect(parseWorktreeRemoveTargets(["add", "/wt/new", "branch"])).toBeNull();
    expect(parseWorktreeRemoveTargets(["prune"])).toBeNull();
    expect(parseWorktreeRemoveTargets(["move", "/wt/a", "/wt/b"])).toBeNull();
    expect(parseWorktreeRemoveTargets([])).toBeNull();
  });
});

describe("path matching and target resolution", () => {
  test("isAtOrUnder matches exact and nested paths without prefix collisions", () => {
    expect(isAtOrUnder("/wt/a", "/wt/a", { caseInsensitive: false })).toBe(true);
    expect(isAtOrUnder("/wt/a/", "/wt/a", { caseInsensitive: false })).toBe(true);
    expect(isAtOrUnder("/wt/a/sub/dir", "/wt/a", { caseInsensitive: false })).toBe(true);
    expect(isAtOrUnder("/wt/ab", "/wt/a", { caseInsensitive: false })).toBe(false);
    expect(isAtOrUnder("/wt/a-2", "/wt/a", { caseInsensitive: false })).toBe(false);
    expect(isAtOrUnder("/wt/A/sub", "/wt/a", { caseInsensitive: true })).toBe(true);
    expect(isAtOrUnder("/wt/A/sub", "/wt/a", { caseInsensitive: false })).toBe(false);
    expect(isAtOrUnder("/anything", "/", { caseInsensitive: false })).toBe(false);
  });

  test("canonicalPath resolves symlinks and non-existent leaf paths", () => {
    const realDir = join(root, "real-wt");
    const linkDir = join(root, "link-wt");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);
    expect(canonicalPath(linkDir)).toBe(realDir);
    expect(canonicalPath(join(linkDir, "missing", "child"))).toBe(join(realDir, "missing", "child"));
  });

  test("resolveWorktreeTarget handles absolute, relative, ~, suffix match (even when a non-worktree path exists), globs, and dynamic expansions", () => {
    const wtDir = join(root, "repo-wt-unique");
    const repoDir = join(root, "repo-with-same-name-folder");
    const nonWorktreeFolder = join(repoDir, "repo-wt-unique");
    mkdirSync(wtDir, { recursive: true });
    mkdirSync(nonWorktreeFolder, { recursive: true });
    const fakeGit = (_dir, args) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return `worktree ${repoDir}\nHEAD aaa\n\nworktree ${wtDir}\nHEAD bbb\n`;
      }
      return undefined;
    };

    expect(resolveWorktreeTarget(wtDir, undefined, fakeGit)).toBe(wtDir);
    expect(resolveWorktreeTarget("./repo-wt-unique", root, fakeGit)).toBe(wtDir);
    expect(resolveWorktreeTarget("~/wt", "/other", fakeGit, { home: root })).toBe(join(root, "wt"));
    // Unique suffix match via `git worktree list --porcelain` when not directly in cwd.
    expect(resolveWorktreeTarget("repo-wt-unique", "/elsewhere", fakeGit)).toBe(wtDir);
    // Non-worktree folder with the same name in `dir` must not shadow the registered worktree suffix match.
    expect(resolveWorktreeTarget("repo-wt-unique", repoDir, fakeGit)).toBe(wtDir);
    // Relative path with unknown dir, shell expansion, globs, or find -exec `{}` cannot be statically resolved.
    expect(resolveWorktreeTarget("relative-wt", undefined, fakeGit)).toBeNull();
    expect(resolveWorktreeTarget("$WORKTREE", root, fakeGit)).toBeNull();
    expect(resolveWorktreeTarget("/wt/t3-*", root, fakeGit)).toBeNull();
    expect(resolveWorktreeTarget("/wt/t3-?", root, fakeGit)).toBeNull();
    expect(resolveWorktreeTarget("/wt/t3-[0-9]", root, fakeGit)).toBeNull();
    expect(resolveWorktreeTarget("{}", root, fakeGit)).toBeNull();
  });
});

describe("lsof and ps parsers and process tree exclusion", () => {
  test("parseLsofCwdOutput parses -FpRcn and minimal -Fpn outputs while ignoring non-cwd fds", () => {
    const full = [
      "p101",
      "R100",
      "czsh",
      "fcwd",
      "n/Users/me/worktrees/wt-1",
      "ftxt",
      "n/bin/zsh",
      "p202",
      "cclaude",
      "fcwd",
      "n/Users/me/My Worktree (2)/sub",
      "",
    ].join("\n");
    expect(parseLsofCwdOutput(full)).toEqual([
      { pid: 101, ppid: 100, command: "zsh", cwd: "/Users/me/worktrees/wt-1" },
      { pid: 202, ppid: undefined, command: "claude", cwd: "/Users/me/My Worktree (2)/sub" },
    ]);

    const minimal = ["p303", "fcwd", "n/wt/a", "p404", "n/wt/b"].join("\n");
    expect(parseLsofCwdOutput(minimal)).toEqual([
      { pid: 303, ppid: undefined, command: "", cwd: "/wt/a" },
      { pid: 404, ppid: undefined, command: "", cwd: "/wt/b" },
    ]);
  });

  test("parsePsParentsOutput extracts pid, ppid, and command", () => {
    const out = [
      "  100     1 /Applications/T3 Code.app/Contents/MacOS/T3 Code",
      "  200   100 agy",
      "  300   200 zsh",
    ].join("\n");
    const map = parsePsParentsOutput(out);
    expect(map.get(100)).toEqual({ ppid: 1, command: "/Applications/T3 Code.app/Contents/MacOS/T3 Code" });
    expect(map.get(200)).toEqual({ ppid: 100, command: "agy" });
    expect(map.get(300)).toEqual({ ppid: 200, command: "zsh" });
  });

  test("buildCallerProcessTree excludes caller, ancestors, and descendants, but never siblings", () => {
    // 1 -> 10 (T3) -> 20 (caller agy) -> 30 (hook) -> 40 (lsof)
    //              -> 50 (other agy) -> 60 (other zsh)
    const ppidMap = new Map([
      [10, 1],
      [20, 10],
      [30, 20],
      [40, 30],
      [50, 10],
      [60, 50],
    ]);
    const tree = buildCallerProcessTree(30, ppidMap);
    expect([...tree].sort((a, b) => a - b)).toEqual([10, 20, 30, 40]);
    expect(tree.has(50)).toBe(false);
    expect(tree.has(60)).toBe(false);
    expect(tree.has(1)).toBe(false);
  });
});

describe("resolveLsofBinary and defaultListProcessCwds", () => {
  test("resolveLsofBinary prefers PATH over fallbacks, skips non-executable/directory fallbacks, and falls back to bare lsof when absent", () => {
    const binDir = join(root, "lsof-path-bin");
    const fallbackDir = join(root, "lsof-fallback-bin");
    const dirNamedLsof = join(fallbackDir, "dir-lsof");
    const nonExecLsof = join(fallbackDir, "non-exec-lsof");
    const execFallback = join(fallbackDir, "lsof");
    const pathLsof = join(binDir, "lsof");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(dirNamedLsof, { recursive: true });
    writeFileSync(nonExecLsof, "#!/bin/sh\nexit 0\n");
    chmodSync(nonExecLsof, 0o644);
    writeFileSync(execFallback, "#!/bin/sh\nexit 0\n");
    chmodSync(execFallback, 0o755);
    writeFileSync(pathLsof, "#!/bin/sh\nexit 0\n");
    chmodSync(pathLsof, 0o755);

    // PATH entry wins over fallback
    expect(resolveLsofBinary({
      env: { PATH: binDir },
      fallbackPaths: [execFallback],
    })).toBe(pathLsof);

    // Stripped or empty PATH falls back to first executable regular file, skipping missing/dir/non-exec
    expect(resolveLsofBinary({
      env: { PATH: "/nonexistent-path-dir" },
      fallbackPaths: [join(fallbackDir, "missing"), dirNamedLsof, nonExecLsof, execFallback],
    })).toBe(execFallback);
    expect(resolveLsofBinary({
      env: { PATH: "" },
      fallbackPaths: [execFallback],
    })).toBe(execFallback);
    expect(resolveLsofBinary({
      env: {},
      fallbackPaths: [execFallback],
    })).toBe(execFallback);

    // When neither PATH nor any fallback has an executable lsof, return "lsof" so spawn surfaces ENOENT
    expect(resolveLsofBinary({
      env: { PATH: "/nonexistent-path-dir" },
      fallbackPaths: [join(fallbackDir, "missing"), dirNamedLsof, nonExecLsof],
    })).toBe("lsof");
  });

  test("defaultListProcessCwds uses fallback binary when PATH lacks lsof, prefers PATH when present, and propagates missing-binary errors", () => {
    const emptyBinDir = join(root, "lsof-empty-bin");
    const pathBinDir = join(root, "lsof-override-bin");
    const fallbackBinDir = join(root, "lsof-fallback-exec");
    mkdirSync(emptyBinDir, { recursive: true });
    mkdirSync(pathBinDir, { recursive: true });
    mkdirSync(fallbackBinDir, { recursive: true });

    const fallbackLsof = join(fallbackBinDir, "lsof");
    writeFileSync(
      fallbackLsof,
      "#!/bin/sh\nprintf 'p412\\nR100\\ncfallback-lsof\\nfcwd\\nn/wt/from-fallback\\n'\n",
    );
    chmodSync(fallbackLsof, 0o755);

    const pathLsof = join(pathBinDir, "lsof");
    writeFileSync(
      pathLsof,
      "#!/bin/sh\nprintf 'p512\\nR100\\ncpath-lsof\\nfcwd\\nn/wt/from-path\\n'\n",
    );
    chmodSync(pathLsof, 0o755);

    // Stripped PATH without lsof falls back to fallbackLsof
    expect(defaultListProcessCwds({
      env: { PATH: emptyBinDir },
      fallbackPaths: [fallbackLsof],
    })).toEqual([
      { pid: 412, ppid: 100, command: "fallback-lsof", cwd: "/wt/from-fallback" },
    ]);

    // PATH override takes precedence over fallback
    expect(defaultListProcessCwds({
      env: { PATH: pathBinDir },
      fallbackPaths: [fallbackLsof],
    })).toEqual([
      { pid: 512, ppid: 100, command: "path-lsof", cwd: "/wt/from-path" },
    ]);

    // Neither PATH nor fallback has lsof -> throws lsof failed error
    expect(() => defaultListProcessCwds({
      env: { PATH: emptyBinDir },
      fallbackPaths: [join(fallbackBinDir, "does-not-exist")],
    })).toThrow(/lsof failed:/);
  });

  test.if(existsSync("/usr/sbin/lsof") && !Bun.which("lsof", { PATH: "/usr/bin:/bin" }))("defaultListProcessCwds falls back to /usr/sbin/lsof when /usr/sbin is absent from PATH", () => {
    const strippedEnv = { ...process.env, PATH: "/usr/bin:/bin" };
    expect(resolveLsofBinary({ env: strippedEnv })).toBe("/usr/sbin/lsof");
    const entries = defaultListProcessCwds({ env: strippedEnv });
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some((entry) => entry.pid === process.pid)).toBe(true);
  });
});

describe("defaultListBoardActiveWorktrees", () => {
  test("defaultBoardDaemonDbPath respects BOARD_HOME (expanding ~ and trimming whitespace) and defaults to ~/.local/share/agent-board/state/daemon.db", () => {
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: {} })).toBe(
      "/Users/alice/.local/share/agent-board/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "" } })).toBe(
      "/Users/alice/.local/share/agent-board/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "   \t\n  " } })).toBe(
      "/Users/alice/.local/share/agent-board/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "/custom/board" } })).toBe(
      "/custom/board/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "  /custom/board  " } })).toBe(
      "/custom/board/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "~" } })).toBe(
      "/Users/alice/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: " ~ " } })).toBe(
      "/Users/alice/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "~/custom-board" } })).toBe(
      "/Users/alice/custom-board/state/daemon.db",
    );
    expect(defaultBoardDaemonDbPath({ home: "/Users/alice", env: { BOARD_HOME: "  ~/custom-board  " } })).toBe(
      "/Users/alice/custom-board/state/daemon.db",
    );
  });

  test("discovers daemon.db via tilde-prefixed BOARD_HOME and falls back to default when blank", () => {
    const fakeHome = join(root, "tilde-board-home");
    const customStateDir = join(fakeHome, "custom-board", "state");
    const defaultStateDir = join(fakeHome, ".local", "share", "agent-board", "state");
    mkdirSync(customStateDir, { recursive: true });
    mkdirSync(defaultStateDir, { recursive: true });

    const seed = (dbFile, runId, wtPath) => {
      const db = new Database(dbFile);
      db.run(`
        CREATE TABLE local_runs (
          run_id TEXT PRIMARY KEY,
          task_id TEXT,
          kind TEXT,
          runner TEXT,
          session_id TEXT,
          worktree_path TEXT,
          state TEXT NOT NULL,
          meta_json TEXT
        );
      `);
      db.query(
        "INSERT INTO local_runs (run_id, task_id, kind, runner, session_id, worktree_path, state, meta_json) VALUES (?, 'dotfiles-1148', 'worker', 'acp', 's1', ?, 'running', NULL)",
      ).run(runId, wtPath);
      db.close();
    };

    seed(join(customStateDir, "daemon.db"), "run-tilde", "/wt/tilde-board");
    seed(join(defaultStateDir, "daemon.db"), "run-default", "/wt/default-board");

    const fromTilde = defaultListBoardActiveWorktrees({
      home: fakeHome,
      env: { BOARD_HOME: " ~/custom-board " },
    });
    expect(fromTilde.map((e) => e.runId)).toEqual(["run-tilde"]);

    const fromBlank = defaultListBoardActiveWorktrees({
      home: fakeHome,
      env: { BOARD_HOME: "   " },
    });
    expect(fromBlank.map((e) => e.runId)).toEqual(["run-default"]);
  });

  test("returns [] cleanly when daemon.db does not exist", () => {
    expect(defaultListBoardActiveWorktrees({ dbPath: join(root, "no-daemon.db") })).toEqual([]);
  });

  test("throws when daemon.db exists but is corrupt", () => {
    const corrupt = join(root, "corrupt-daemon.db");
    writeFileSync(corrupt, "not a sqlite database");
    expect(() => defaultListBoardActiveWorktrees({ dbPath: corrupt })).toThrow();
  });

  test("reads active local_runs (intent/starting/running) with aliases and active worktrees while ignoring terminal states", () => {
    const dbFile = join(root, "daemon.db");
    const db = new Database(dbFile);
    db.run(`
      CREATE TABLE local_runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT,
        board TEXT NOT NULL,
        kind TEXT NOT NULL,
        runner TEXT NOT NULL,
        session_id TEXT,
        worktree_path TEXT,
        branch TEXT,
        cost_units INTEGER NOT NULL DEFAULT 2,
        pid INTEGER,
        state TEXT NOT NULL,
        lease_expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        meta_json TEXT
      );
      CREATE TABLE local_run_session_aliases (
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, run_id)
      );
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        repo_slug TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        base TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
    `);

    const insertRun = db.query(`
      INSERT INTO local_runs (run_id, task_id, board, kind, runner, session_id, worktree_path, state, created_at, updated_at, meta_json)
      VALUES (?, ?, 'dotfiles', 'worker', 'acp', ?, ?, ?, 1, 1, ?)
    `);
    insertRun.run("run-intent", "dotfiles-1", "sess-intent", "/wt/board-intent", "intent", null);
    insertRun.run("run-starting", "dotfiles-2", "sess-starting", "/wt/board-starting", "starting", JSON.stringify({ previous_session_ids: ["prev-s1"] }));
    insertRun.run("run-running", "dotfiles-3", "sess-running", "/wt/board-running", "running", null);
    insertRun.run("run-finished", "dotfiles-4", "sess-finished", "/wt/board-finished", "finished", null);
    insertRun.run("run-failed", "dotfiles-5", "sess-failed", "/wt/board-failed", "failed", null);
    insertRun.run("run-cancelled", "dotfiles-6", "sess-cancelled", "/wt/board-cancelled", "cancelled", null);
    insertRun.run("run-orphaned", "dotfiles-7", "sess-orphaned", "/wt/board-orphaned", "orphaned", null);
    db.run("INSERT INTO local_run_session_aliases VALUES ('alias-s2', 'run-running', 1)");

    const insertWt = db.query(`
      INSERT INTO worktrees (id, repo_slug, repo_root, path, branch, base, status, created_at, last_used_at)
      VALUES (?, 'github.com-syz51-dotfiles', '/repo', ?, 'b', 'origin/main', ?, 1, 1)
    `);
    insertWt.run("github.com-syz51-dotfiles/run-running", "/wt/board-running", "active");
    insertWt.run("github.com-syz51-dotfiles/wt-orphan-active", "/wt/board-wt-only", "active");
    insertWt.run("github.com-syz51-dotfiles/wt-released", "/wt/board-released", "released");
    insertWt.run("github.com-syz51-dotfiles/wt-dirty", "/wt/board-dirty", "dirty_skipped");
    insertWt.run("github.com-syz51-dotfiles/wt-kept", "/wt/board-kept", "kept");
    db.close();

    const active = defaultListBoardActiveWorktrees({ dbPath: dbFile });
    const runs = active.filter((e) => e.kind === "run");
    const wts = active.filter((e) => e.kind === "worktree");
    expect(runs.map((r) => r.runId).sort()).toEqual(["run-intent", "run-running", "run-starting"]);
    expect(runs.find((r) => r.runId === "run-starting").sessionAliases).toEqual(["prev-s1"]);
    expect(runs.find((r) => r.runId === "run-running").sessionAliases).toEqual(["alias-s2"]);
    expect(wts.map((w) => w.worktreeId).sort()).toEqual([
      "github.com-syz51-dotfiles/run-running",
      "github.com-syz51-dotfiles/wt-orphan-active",
    ]);
  });
});

describe("defaultListT3ActiveWorktrees", () => {
  test("defaultT3StateDbPath respects T3CODE_HOME (expanding ~ and trimming whitespace) and defaults to ~/.t3/userdata/statev2.sqlite", () => {
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: {} })).toBe(
      "/Users/alice/.t3/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "" } })).toBe(
      "/Users/alice/.t3/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "   \t\n  " } })).toBe(
      "/Users/alice/.t3/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "/custom/t3" } })).toBe(
      "/custom/t3/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "  /custom/t3  " } })).toBe(
      "/custom/t3/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "~" } })).toBe(
      "/Users/alice/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: " ~ " } })).toBe(
      "/Users/alice/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "~/custom-t3" } })).toBe(
      "/Users/alice/custom-t3/userdata/statev2.sqlite",
    );
    expect(defaultT3StateDbPath({ home: "/Users/alice", env: { T3CODE_HOME: "  ~/custom-t3  " } })).toBe(
      "/Users/alice/custom-t3/userdata/statev2.sqlite",
    );
  });

  test("discovers statev2.sqlite via tilde-prefixed T3CODE_HOME and falls back to default when blank", () => {
    const fakeHome = join(root, "tilde-t3-home");
    const customUserdata = join(fakeHome, "custom-t3", "userdata");
    const defaultUserdata = join(fakeHome, ".t3", "userdata");
    mkdirSync(customUserdata, { recursive: true });
    mkdirSync(defaultUserdata, { recursive: true });

    const seed = (dbFile, threadId, wtPath) => {
      const db = new Database(dbFile);
      db.run(`
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          deleted_at TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          status TEXT NOT NULL
        );
      `);
      db.query(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, title, deleted_at, payload_json) VALUES (?, 'Tilde test', NULL, ?)",
      ).run(threadId, JSON.stringify({ worktreePath: wtPath }));
      db.query("INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, status) VALUES ('r1', ?, 'running')").run(threadId);
      db.close();
    };

    seed(join(customUserdata, "statev2.sqlite"), "t-tilde", "/wt/tilde-t3");
    seed(join(defaultUserdata, "statev2.sqlite"), "t-default", "/wt/default-t3");

    const fromTilde = defaultListT3ActiveWorktrees({
      home: fakeHome,
      env: { T3CODE_HOME: " ~/custom-t3 " },
    });
    expect(fromTilde.map((e) => e.threadId)).toEqual(["t-tilde"]);

    const fromBlank = defaultListT3ActiveWorktrees({
      home: fakeHome,
      env: { T3CODE_HOME: "   " },
    });
    expect(fromBlank.map((e) => e.threadId)).toEqual(["t-default"]);
  });

  test("returns [] cleanly when statev2.sqlite does not exist", () => {
    expect(defaultListT3ActiveWorktrees({ dbPath: join(root, "does-not-exist.sqlite") })).toEqual([]);
  });

  test("throws when statev2.sqlite exists but is corrupt", () => {
    const corrupt = join(root, "corrupt.sqlite");
    writeFileSync(corrupt, "not a sqlite database");
    expect(() => defaultListT3ActiveWorktrees({ dbPath: corrupt })).toThrow();
  });

  test("reads active v2 runs, turns, provider threads, and pending runtime requests", () => {
    const dbFile = join(root, "v2.sqlite");
    const db = new Database(dbFile);
    db.run(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        deleted_at TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_turns (
        provider_turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT PRIMARY KEY,
        thread_id TEXT,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_runtime_requests (
        runtime_request_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_subagents (
        subagent_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        child_thread_id TEXT,
        status TEXT NOT NULL
      );
    `);

    const insertThread = db.query(
      "INSERT INTO orchestration_v2_projection_threads (thread_id, title, deleted_at, payload_json) VALUES (?, ?, ?, ?)",
    );
    insertThread.run("t-run", "Running task", null, JSON.stringify({ worktreePath: "/wt/running" }));
    insertThread.run("t-done", "Finished task", null, JSON.stringify({ worktreePath: "/wt/done" }));
    insertThread.run("t-deleted", "Deleted task", "2026-12-01T00:00:00Z", JSON.stringify({ worktreePath: "/wt/deleted" }));
    insertThread.run("t-turn", "Turn waiting", null, JSON.stringify({ worktreePath: "/wt/turn" }));
    insertThread.run("t-bg", "Pending bg task", null, JSON.stringify({ worktreePath: "/wt/bg" }));
    insertThread.run("t-req", "Pending approval", null, JSON.stringify({ worktreePath: "/wt/req" }));
    insertThread.run("t-sub", "Running subagent", null, JSON.stringify({ worktreePath: "/wt/sub" }));
    insertThread.run("t-sub-done", "Finished subagent", null, JSON.stringify({ worktreePath: "/wt/sub-done" }));

    db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't-run', 'running')");
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 't-done', 'completed')");
    db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('r3', 't-deleted', 'running')");
    db.run("INSERT INTO orchestration_v2_projection_provider_turns VALUES ('pt1', 't-turn', 'waiting')");
    db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pth1', 't-bg', 'idle', '{\"pendingBackgroundTasks\":[\"bg1\"]}')");
    db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pth2', 't-done', 'idle', '{\"pendingBackgroundTasks\":[]}')");
    db.run("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('rr1', 't-req', 'pending')");
    db.run("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('rr2', 't-done', 'resolved')");
    db.run("INSERT INTO orchestration_v2_projection_subagents VALUES ('sub1', 't-parent', 't-sub', 'running')");
    db.run("INSERT INTO orchestration_v2_projection_subagents VALUES ('sub2', 't-parent', 't-sub-done', 'completed')");
    db.close();

    const active = defaultListT3ActiveWorktrees({ dbPath: dbFile });
    const byId = new Map(active.map((entry) => [entry.threadId, entry]));
    expect([...byId.keys()].sort()).toEqual(["t-bg", "t-req", "t-run", "t-sub", "t-turn"]);
    expect(byId.get("t-run")).toMatchObject({ status: "running", worktreePath: "/wt/running" });
    expect(byId.get("t-turn")).toMatchObject({ status: "waiting", worktreePath: "/wt/turn" });
    expect(byId.get("t-bg")).toMatchObject({ status: "pending_background_tasks", worktreePath: "/wt/bg" });
    expect(byId.get("t-req")).toMatchObject({ status: "pending_request", worktreePath: "/wt/req" });
    expect(byId.get("t-sub")).toMatchObject({ status: "running", worktreePath: "/wt/sub" });
  });

  test("reads legacy v1 projection_threads + projection_thread_sessions", () => {
    const dbFile = join(root, "v1.sqlite");
    const db = new Database(dbFile);
    db.run(`
      CREATE TABLE projection_threads (
        thread_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        worktree_path TEXT,
        deleted_at TEXT
      );
      CREATE TABLE projection_thread_sessions (
        thread_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        active_turn_id TEXT
      );
    `);
    db.run("INSERT INTO projection_threads VALUES ('legacy-active', 'Active', '/wt/legacy', NULL)");
    db.run("INSERT INTO projection_threads VALUES ('legacy-idle', 'Idle', '/wt/legacy-idle', NULL)");
    db.run("INSERT INTO projection_thread_sessions VALUES ('legacy-active', 'running', 'turn-1')");
    db.run("INSERT INTO projection_thread_sessions VALUES ('legacy-idle', 'idle', NULL)");
    db.close();

    expect(defaultListT3ActiveWorktrees({ dbPath: dbFile })).toEqual([
      { threadId: "legacy-active", status: "running", title: "Active", worktreePath: "/wt/legacy" },
    ]);
  });
});

describe("createWorktreeInUseChecker", () => {
  test("refuses when another process uses the worktree and allows caller tree or unused paths", () => {
    const checker = createWorktreeInUseChecker({
      callerPid: 300,
      callerPpid: 200,
      callerThreadId: "thread-self",
      listProcessCwds: () => [
        { pid: 200, ppid: 100, command: "agy", cwd: "/wt/own" },
        { pid: 300, ppid: 200, command: "bun", cwd: "/wt/own" },
        { pid: 301, ppid: 300, command: "lsof", cwd: "/wt/own" },
        { pid: 400, ppid: 100, command: "zsh", cwd: "/wt/other/sub" },
      ],
      listT3ActiveWorktrees: () => [
        { threadId: "thread-self", status: "running", title: "Self", worktreePath: "/wt/own" },
      ],
    });

    // Only caller process tree & caller thread -> allowed
    expect(checker.check("/wt/own")).toBeUndefined();
    // Unused worktree -> allowed
    expect(checker.check("/wt/unused")).toBeUndefined();
    // Sibling process in subdirectory -> refused naming PID, command, and subdir cwd
    const reason = checker.check("/wt/other");
    expect(reason).toContain("PID 400 (zsh, cwd `/wt/other/sub`)");
    expect(reason).toContain("Leave this worktree in place");
  });

  test("bridges missing intermediate ancestor via ps parent map and backfills command name", () => {
    const checker = createWorktreeInUseChecker({
      callerPid: 300,
      callerPpid: 250,
      listProcessCwds: () => [
        // 200 is an ancestor via root-owned 250 (omitted by lsof)
        { pid: 200, ppid: undefined, command: "", cwd: "/wt/own" },
        // 500 is unrelated and lacks a command name in minimal -Fpn lsof output
        { pid: 500, ppid: undefined, command: "", cwd: "/wt/other" },
      ],
      listProcessParents: () => new Map([
        [250, { ppid: 200, command: "sudo" }],
        [200, { ppid: 1, command: "claude" }],
        [500, { ppid: 1, command: "nvim" }],
      ]),
      listT3ActiveWorktrees: () => [],
    });

    expect(checker.check("/wt/own")).toBeUndefined();
    const reason = checker.check("/wt/other");
    expect(reason).toContain("PID 500 (nvim)");
  });

  test("refuses active T3 thread bound to target even with zero active processes, and combines both when present", () => {
    const checker = createWorktreeInUseChecker({
      callerPid: 300,
      callerPpid: 200,
      callerThreadId: "thread-parent",
      listProcessCwds: () => [
        { pid: 777, ppid: 1, command: "agy", cwd: "/wt/both" },
      ],
      listT3ActiveWorktrees: () => [
        { threadId: "mcp:dc3c2494", status: "running", title: "Child", worktreePath: "/wt/t3-only" },
        { threadId: "mcp:9999", status: "waiting", title: "Both", worktreePath: "/wt/both" },
        { threadId: "thread-parent", status: "running", title: "Self", worktreePath: "/wt/parent" },
      ],
    });

    const t3Only = checker.check("/wt/t3-only");
    expect(t3Only).toContain("active T3 thread(s): `mcp:dc3c2494` (running)");
    expect(t3Only).not.toContain("running process");

    const both = checker.check("/wt/both");
    expect(both).toContain("PID 777 (agy)");
    expect(both).toContain("`mcp:9999` (waiting)");

    expect(checker.check("/wt/parent")).toBeUndefined();
  });

  test("fails open with warning on check error while keeping the other check independent", () => {
    const warnings = [];
    const checker = createWorktreeInUseChecker({
      callerPid: 300,
      listProcessCwds: () => {
        throw new Error("lsof ENOENT");
      },
      listT3ActiveWorktrees: () => [
        { threadId: "mcp:active", status: "running", title: "Active", worktreePath: "/wt/busy" },
      ],
      onWarning: (msg) => warnings.push(msg),
    });

    // Clean path with failed lsof -> allowed with warning
    expect(checker.check("/wt/free")).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("lsof ENOENT");
    expect(warnings[0]).toContain("fail open");

    // Busy T3 worktree is STILL refused even though lsof failed (and warning is emitted only once)
    const busy = checker.check("/wt/busy");
    expect(busy).toContain("`mcp:active` (running)");
    expect(warnings).toHaveLength(1);

    // Reverse: SQLite fails, lsof still refuses busy path and allows free path with warning
    const dbWarnings = [];
    const dbFailChecker = createWorktreeInUseChecker({
      callerPid: 300,
      listProcessCwds: () => [{ pid: 888, ppid: 1, command: "claude", cwd: "/wt/proc-busy" }],
      listT3ActiveWorktrees: () => {
        throw new Error("database disk image is malformed");
      },
      onWarning: (msg) => dbWarnings.push(msg),
    });

    expect(dbFailChecker.check("/wt/proc-free")).toBeUndefined();
    expect(dbWarnings).toHaveLength(1);
    expect(dbWarnings[0]).toContain("database disk image is malformed");
    expect(dbFailChecker.check("/wt/proc-busy")).toContain("PID 888 (claude)");
  });

  test("caches lsof, board daemon, and T3 queries across multiple checks in one invocation", () => {
    let procCalls = 0;
    let boardCalls = 0;
    let t3Calls = 0;
    const checker = createWorktreeInUseChecker({
      callerPid: 300,
      listProcessCwds: () => {
        procCalls += 1;
        return [];
      },
      listBoardActiveWorktrees: () => {
        boardCalls += 1;
        return [];
      },
      listT3ActiveWorktrees: () => {
        t3Calls += 1;
        return [];
      },
    });
    expect(checker.check("/wt/a")).toBeUndefined();
    expect(checker.check("/wt/b")).toBeUndefined();
    expect(procCalls).toBe(1);
    expect(boardCalls).toBe(1);
    expect(t3Calls).toBe(1);
  });

  test("checks daemon.db first without ~/.t3/ present, excludes caller run/session, deduplicates with optional statev2.sqlite, and fails open independently", () => {
    const checker = createWorktreeInUseChecker({
      callerPid: 300,
      callerPpid: 200,
      callerThreadId: "antigravity:conv-self",
      callerRunId: "run-self",
      listProcessCwds: () => [],
      listBoardActiveWorktrees: () => [
        { kind: "run", runId: "run-self", sessionId: "conv-self", sessionAliases: [], taskId: "dotfiles-1", status: "running", worktreePath: "/wt/own" },
        { kind: "worktree", worktreeId: "repo/run-self", runId: "run-self", status: "active", worktreePath: "/wt/own" },
        { kind: "run", runId: "run-other", sessionId: "mcp:shared-session", sessionAliases: ["alias-prev"], taskId: "dotfiles-2", status: "running", worktreePath: "/wt/shared" },
        { kind: "worktree", worktreeId: "repo/run-other", runId: "run-other", status: "active", worktreePath: "/wt/shared" },
        { kind: "worktree", worktreeId: "repo/wt-only", runId: "", status: "active", worktreePath: "/wt/wt-only" },
      ],
      listT3ActiveWorktrees: () => [
        // Same session as run-other -> deduplicated to board run entry
        { threadId: "mcp:shared-session", status: "running", title: "Shared", worktreePath: "/wt/shared" },
        // Interactive T3-only thread -> still blocks as optional fallback
        { threadId: "mcp:interactive-only", status: "waiting", title: "Interactive", worktreePath: "/wt/t3-only" },
      ],
    });

    // Caller's own board run + worktree -> allowed
    expect(checker.check("/wt/own")).toBeUndefined();
    // Active board run on /wt/shared -> blocked once via board run (not duplicated with T3 thread or worktree row)
    const shared = checker.check("/wt/shared");
    expect(shared).toContain("active board run(s)/worktree(s): `run-other` (running, task dotfiles-2)");
    expect(shared).not.toContain("active T3 thread");
    expect(shared).not.toContain("worktree `repo/run-other`");
    // Active daemon worktree without a local_runs row -> blocked
    expect(checker.check("/wt/wt-only")).toContain("worktree `repo/wt-only` (active)");
    // Interactive T3-only thread -> still blocked via optional fallback
    expect(checker.check("/wt/t3-only")).toContain("active T3 thread(s): `mcp:interactive-only` (waiting)");

    // Corrupt daemon.db fails open with warning while still allowing T3/lsof checks to block
    const boardWarnings = [];
    const boardFailChecker = createWorktreeInUseChecker({
      callerPid: 300,
      listProcessCwds: () => [],
      listBoardActiveWorktrees: () => {
        throw new Error("daemon.db malformed");
      },
      listT3ActiveWorktrees: () => [
        { threadId: "mcp:fallback", status: "running", title: "Fallback", worktreePath: "/wt/t3-busy" },
      ],
      onWarning: (msg) => boardWarnings.push(msg),
    });
    expect(boardFailChecker.check("/wt/free")).toBeUndefined();
    expect(boardWarnings).toHaveLength(1);
    expect(boardWarnings[0]).toContain("daemon.db malformed");
    expect(boardFailChecker.check("/wt/t3-busy")).toContain("`mcp:fallback` (running)");
    expect(boardWarnings).toHaveLength(1);

    // Without ~/.t3/ (missing statev2.sqlite), daemon.db still enforces full protection with zero warnings
    const noT3Warnings = [];
    const noT3Checker = createWorktreeInUseChecker({
      callerPid: 300,
      listProcessCwds: () => [],
      listBoardActiveWorktrees: () => [
        { kind: "run", runId: "run-acp-only", sessionId: "conv-acp", sessionAliases: [], taskId: "dotfiles-1088", status: "running", worktreePath: "/wt/acp-live" },
      ],
      t3StateDbPath: join(root, "missing-t3", "statev2.sqlite"),
      onWarning: (msg) => noT3Warnings.push(msg),
    });
    expect(noT3Checker.check("/wt/acp-live")).toContain("`run-acp-only` (running, task dotfiles-1088)");
    expect(noT3Warnings).toEqual([]);
  });

  test("skips T3 SQLite scraping when t3 is disabled in cockpit-paths.toml and normalizes Orca/Herdr caller sessions", () => {
    const orcaHome = join(root, "orca-only-home");
    mkdirSync(join(orcaHome, ".local", "state", "agents"), { recursive: true });
    mkdirSync(join(orcaHome, ".t3", "userdata"), { recursive: true });
    writeFileSync(
      join(orcaHome, ".local", "state", "agents", "cockpit-paths.local.toml"),
      'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = false\n[[cockpits]]\nid = "orca"\nenabled = true\n',
    );
    // Corrupt statev2.sqlite on disk must NOT be opened when t3 is disabled in cockpit-paths.toml!
    writeFileSync(join(orcaHome, ".t3", "userdata", "statev2.sqlite"), "corrupt-unused-t3-db");

    const warnings = [];
    const checker = createWorktreeInUseChecker({
      home: orcaHome,
      env: { HOME: orcaHome, ORCA_AGENT_SESSION_ID: "orca-self-1" },
      callerPid: 300,
      listProcessCwds: () => [],
      listBoardActiveWorktrees: () => [
        { kind: "run", runId: "run-self", sessionId: "orca:orca-self-1", sessionAliases: [], taskId: "dotfiles-1", status: "running", worktreePath: "/wt/orca-self" },
        { kind: "run", runId: "run-peer", sessionId: "herdr:herdr-peer-2", sessionAliases: [], taskId: "dotfiles-2", status: "running", worktreePath: "/wt/herdr-peer" },
      ],
      onWarning: (msg) => warnings.push(msg),
    });

    expect(checker.check("/wt/orca-self")).toBeUndefined();
    expect(checker.check("/wt/herdr-peer")).toContain("`run-peer` (running, task dotfiles-2)");
    expect(warnings).toEqual([]);
  });
});
