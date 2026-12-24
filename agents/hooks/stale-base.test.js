import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY, fetchEnv, git as hookGit, staleBase, withLock } from "./stale-base.js";

const HOOK = join(import.meta.dir, "stale-base.js");
// Every git call here, the hook's included, ignores the developer's global and system config.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
delete ENV.GIT_SSH_COMMAND;
delete ENV.GIT_SSH;
const roots = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function git(cwd, ...args) {
  const result = spawnSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, env: ENV, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(cwd, name) {
  writeFileSync(join(cwd, `${name}.txt`), name);
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", name);
  return git(cwd, "rev-parse", "HEAD");
}

// A main checkout of origin, a linked worktree on a new branch cut from its local main (as T3's
// delegate_task and `claude --worktree` do), and an upstream clone that pushes to origin.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "stale-base-"));
  roots.push(root);
  git(root, "init", "-q", "--bare", "origin.git");
  git(root, "clone", "-q", "origin.git", "upstream");
  const upstream = join(root, "upstream");
  commit(upstream, "first");
  git(upstream, "push", "-q", "origin", "HEAD:main");
  git(root, "clone", "-q", "origin.git", "main");
  const main = join(root, "main");
  const tree = join(root, "tree");
  git(main, "worktree", "add", "-q", "-b", "t3/child", tree);
  const advance = (name = "next") => {
    const sha = commit(upstream, name);
    git(upstream, "push", "-q", "origin", "HEAD:main");
    return sha;
  };
  return { root, main, tree, advance };
}

const GIT_TIMEOUT = 30_000;
const check = (cwd, options) => staleBase(cwd, { env: ENV, ...options });

describe("staleBase", () => {
  test("a fresh worktree whose base is behind origin is told to fast-forward, and is not changed", () => {
    const { tree, advance } = setup();
    const before = git(tree, "rev-parse", "HEAD");
    advance("a");
    const tip = advance("b");
    expect(check(tree)).toBe(`This worktree starts behind: its branch t3/child has no commits of its own and is 2 commit(s) behind origin/main (${tip.slice(0, 12)}). Before the first edit, run \`git merge --ff-only origin/main\`, unless the task asks for this older base.`);
    expect(git(tree, "rev-parse", "HEAD")).toBe(before);
    // The fetch updated only the remote-tracking ref, so the advice works as given.
    git(tree, "merge", "--ff-only", "-q", "origin/main");
    expect(check(tree)).toBeUndefined();
  }, GIT_TIMEOUT);

  test("a worktree at origin's tip has no note", () => {
    const { tree } = setup();
    expect(check(tree)).toBeUndefined();
  }, GIT_TIMEOUT);

  test("a main checkout is left to config-sync, even when behind", () => {
    const { main, advance } = setup();
    advance();
    expect(check(main)).toBeUndefined();
  }, GIT_TIMEOUT);

  test("a branch with commits of its own is a chosen base and has no note", () => {
    const { tree, advance } = setup();
    commit(tree, "mine");
    advance();
    expect(check(tree)).toBeUndefined();
  }, GIT_TIMEOUT);

  test("a failed fetch falls back to the last fetched ref, and says so", () => {
    const { root, tree, advance } = setup();
    git(tree, "remote", "set-url", "origin", join(root, "gone.git"));
    expect(check(tree)).toBeUndefined();
    git(tree, "remote", "set-url", "origin", join(root, "origin.git"));
    const tip = advance();
    git(tree, "fetch", "-q", "origin");
    git(tree, "remote", "set-url", "origin", join(root, "gone.git"));
    advance("later");
    expect(check(tree)).toMatch(new RegExp(`is 1 commit\\(s\\) behind origin/main \\(${tip.slice(0, 12)}\\) \\(as last fetched: this session's fetch failed or timed out\\)\\.`));
  }, GIT_TIMEOUT);

  test("a hung fetch is cut off at the timeout and the session goes on", () => {
    const { tree, advance } = setup();
    advance();
    // An ssh remote whose ssh command hangs stands in for an unreachable network. The fake ssh
    // records its pid: the timeout stops git, not its ssh, so the test stops it.
    git(tree, "remote", "set-url", "origin", "ssh://example.invalid/repo.git");
    const pidFile = join(tree, "..", "ssh-pid");
    git(tree, "config", "core.sshCommand", `echo $$ >${pidFile}; exec sleep 30;`);
    const started = Date.now();
    try {
      expect(check(tree, { fetchTimeout: 300 })).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      if (existsSync(pidFile)) try {
        process.kill(Number(readFileSync(pidFile, "utf8")));
      } catch {
        // Already gone.
      }
    }
  }, GIT_TIMEOUT);

  test("ssh gives up connecting within the fetch timeout, without prompting", () => {
    const { tree, advance } = setup();
    advance();
    git(tree, "remote", "set-url", "origin", "ssh://example.invalid/repo.git");
    const log = join(tree, "..", "ssh-args");
    git(tree, "config", "core.sshCommand", `echo >${log}`);
    check(tree, { fetchTimeout: 2_500 });
    expect(readFileSync(log, "utf8")).toMatch(/^-o BatchMode=yes -o ConnectTimeout=3 /);
  }, GIT_TIMEOUT);

  test("a worktree with tracked changes has started work on its base and has no note", () => {
    const { tree, advance } = setup();
    advance();
    writeFileSync(join(tree, "first.txt"), "edited");
    expect(check(tree)).toBeUndefined();
  }, GIT_TIMEOUT);

  test("a branch that tracks local main, as `git worktree add --track` sets, is compared with origin", () => {
    const { main, root, advance } = setup();
    const tree = join(root, "tracked");
    git(main, "worktree", "add", "-q", "--track", "-b", "t3/tracked", tree, "main");
    expect(git(tree, "config", "--get", "branch.t3/tracked.remote")).toBe(".");
    advance();
    expect(check(tree)).toMatch(/its branch t3\/tracked has no commits of its own and is 1 commit\(s\) behind origin\/main/);
  }, GIT_TIMEOUT);

  test("a branch that tracks another branch, such as a release branch, has no note", () => {
    const { tree, root, advance } = setup();
    const upstream = join(root, "upstream");
    git(upstream, "push", "-q", "origin", "HEAD:release");
    git(tree, "fetch", "-q", "origin");
    git(tree, "branch", "-q", "--set-upstream-to", "origin/release");
    advance();
    expect(check(tree)).toBeUndefined();
  }, GIT_TIMEOUT);

  test("a narrow remote.origin.fetch still updates origin's default branch", () => {
    const { tree, main, advance } = setup();
    git(main, "config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other");
    advance("a");
    const tip = advance("b");
    expect(check(tree)).toMatch(new RegExp(`is 2 commit\\(s\\) behind origin/main \\(${tip.slice(0, 12)}\\)\\. `));
  }, GIT_TIMEOUT);

  test("without origin/HEAD, main still counts as the default branch", () => {
    const { tree, main, advance } = setup();
    git(main, "remote", "set-head", "origin", "-d");
    advance();
    expect(check(tree)).toMatch(/is 1 commit\(s\) behind origin\/main/);
  }, GIT_TIMEOUT);

  test("a detached HEAD is named as such", () => {
    const { tree, advance } = setup();
    git(tree, "checkout", "-q", "--detach");
    advance();
    expect(check(tree)).toMatch(/^This worktree starts behind: its detached HEAD has no commits of its own/);
  }, GIT_TIMEOUT);

  test("a folder outside git, or a worktree with no remote, is ignored", () => {
    const root = mkdtempSync(join(tmpdir(), "stale-base-"));
    roots.push(root);
    expect(check(root)).toBeUndefined();
    git(root, "init", "-q", "solo");
    commit(join(root, "solo"), "first");
    git(join(root, "solo"), "worktree", "add", "-q", "-b", "child", join(root, "solo-tree"));
    expect(check(join(root, "solo-tree"))).toBeUndefined();
  }, GIT_TIMEOUT);
  test("the fetch never prompts or hangs: git's prompt is off, ssh runs in batch mode and stops connecting in time", () => {
    const { main } = setup();
    expect(fetchEnv(main, ENV)).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=4" });
    git(main, "config", "core.sshCommand", "ssh -i key");
    expect(fetchEnv(main, ENV).GIT_SSH_COMMAND).toBe("ssh -i key -o BatchMode=yes -o ConnectTimeout=4");
    expect(fetchEnv(main, { ...ENV, GIT_SSH_COMMAND: "myssh" }).GIT_SSH_COMMAND).toBe("myssh -o BatchMode=yes -o ConnectTimeout=4");
    expect(fetchEnv(main, ENV, { connectTimeoutMs: 2_500 }).GIT_SSH_COMMAND).toBe("ssh -i key -o BatchMode=yes -o ConnectTimeout=3");
    expect(fetchEnv(main, { ...ENV, GIT_SSH: "/custom/ssh" }).GIT_SSH_COMMAND).toBeUndefined();
  }, GIT_TIMEOUT);

  test("withLock serializes in the common git dir, returns BUSY when held, and clears stale locks", () => {
    const { main, tree } = setup();
    const lockPath = join(main, ".git", "stale-base.lock");
    expect(withLock(tree, ENV, () => {
      expect(existsSync(lockPath)).toBe(true);
      return "ran";
    })).toBe("ran");
    expect(existsSync(lockPath)).toBe(false);

    // An active lock held past waitMs returns BUSY without deleting it.
    mkdirSync(lockPath);
    try {
      expect(withLock(tree, ENV, () => "should-not-run", 150)).toBe(BUSY);
      expect(existsSync(lockPath)).toBe(true);

      // A stale lock older than 120s is removed and acquired.
      const old = new Date(Date.now() - 180_000);
      utimesSync(lockPath, old, old);
      expect(withLock(tree, ENV, () => "recovered", 500)).toBe("recovered");
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(lockPath, { recursive: true, force: true });
    }

    // Outside git, withLock returns undefined and hookGit reports ok: false.
    const outside = mkdtempSync(join(tmpdir(), "stale-base-outside-"));
    roots.push(outside);
    expect(withLock(outside, ENV, () => "nope")).toBeUndefined();
    expect(hookGit(outside, ["rev-parse", "--git-dir"], { env: ENV }).ok).toBe(false);
  }, GIT_TIMEOUT);
});
describe("hook process", () => {
  const run = (input) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: "utf8", env: ENV });
  const runAsync = (input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], { env: ENV });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", (status) => resolve({ status, stdout }));
    child.stdin.end(JSON.stringify(input));
  });

  // T3 starts several delegate threads at once; unlocked, their fetches of one ref fail each other.
  test("sessions starting together in sibling worktrees all fetch, and the lock is released", async () => {
    const { main, root, tree, advance } = setup();
    const trees = [tree, ...[1, 2, 3].map((n) => {
      const path = join(root, `tree${n}`);
      git(main, "worktree", "add", "-q", "-b", `t3/child${n}`, path);
      return path;
    })];
    const tip = advance();
    const results = await Promise.all(trees.map((cwd) => runAsync({ hook_event_name: "SessionStart", source: "startup", cwd })));
    expect(results.map((result) => result.status)).toEqual([0, 0, 0, 0]);
    for (const result of results) {
      expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toMatch(new RegExp(`behind origin/main \\(${tip.slice(0, 12)}\\)\\. Before`));
    }
    expect(existsSync(join(main, ".git", "stale-base.lock"))).toBe(false);
  }, GIT_TIMEOUT);

  test("gives Claude the note as SessionStart context and exits 0", () => {
    const { tree, advance } = setup();
    advance();
    const result = run({ hook_event_name: "SessionStart", source: "startup", cwd: tree });
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    expect(output.hookEventName).toBe("SessionStart");
    expect(output.additionalContext).toMatch(/^This worktree starts behind/);
  }, GIT_TIMEOUT);

  test("prints nothing when current, and bad input is a non-blocking error", () => {
    const { tree } = setup();
    const quiet = run({ hook_event_name: "SessionStart", source: "startup", cwd: tree });
    expect([quiet.status, quiet.stdout]).toEqual([0, ""]);
    const bad = spawnSync(process.execPath, [HOOK], { input: "not json", encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/JSON/);
  }, GIT_TIMEOUT);
});
