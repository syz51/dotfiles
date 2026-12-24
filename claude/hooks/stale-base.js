// SessionStart hook (startup), wired for Antigravity (gemini/hooks.json via
// gemini/hooks/run-hook.js) and Claude Code (claude/settings.json). A worktree cut from a
// local default branch, such as a T3 delegate_task worktree, can start releases behind
// origin. In a clean linked worktree whose HEAD has no commits of its own, this fetches
// origin's default branch with a short timeout and, when HEAD is behind it, tells the
// session to fast-forward before the first edit. It never changes the worktree. It stays
// quiet in a main checkout, with tracked changes, on a branch with its own commits or
// another upstream, and when nothing newer is known. A crash is a non-blocking hook error.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

// Every session that starts in a worktree may wait for the lock and the fetch, within the
// 10-second hook timeout in hooks.json / settings.json.
const FETCH_TIMEOUT_MS = 4_000;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 120_000;
const READ_TIMEOUT_MS = 2_000;

// A local git call. A timeout counts as a failed call; any other spawn error (no git) throws.
export function git(cwd, args, { env = process.env, timeout = READ_TIMEOUT_MS } = {}) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, timeout });
  if (result.error && result.error.code !== "ETIMEDOUT") throw result.error;
  return { ok: result.status === 0, timedOut: Boolean(result.error), out: (result.stdout ?? "").trim(), err: (result.stderr ?? "").trim() };
}

/** The environment for a fetch: git and ssh fail instead of prompting, and ssh stops connecting in time. */
export function fetchEnv(cwd, env = process.env, { connectTimeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const out = { ...env, GIT_TERMINAL_PROMPT: "0" };
  if (!env.GIT_SSH) {
    const ssh = env.GIT_SSH_COMMAND || git(cwd, ["config", "--get", "core.sshCommand"], { env }).out || "ssh";
    // A fetch timeout stops git but not its ssh, so ssh also gives up connecting on its own.
    out.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes -o ConnectTimeout=${Math.ceil(connectTimeoutMs / 1000)}`;
  }
  return out;
}

// Returned by withLock when another run held the lock for longer than waitMs.
export const BUSY = Symbol("busy");

// Runs work() holding a lock in the repository's common git folder, shared by its worktrees,
// so concurrent fetches of one ref do not fail each other.
export function withLock(cwd, env, work, waitMs = LOCK_WAIT_MS) {
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { env });
  if (!common.ok) return undefined;
  const lock = join(common.out, "stale-base.lock");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let age;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (age > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
    else if (Date.now() > deadline) return BUSY;
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** A note for the session when the worktree at `cwd` starts behind origin's default branch, or undefined. */
export function staleBase(cwd, { env = process.env, fetchTimeout = FETCH_TIMEOUT_MS } = {}) {
  const run = (args, options = {}) => git(cwd, args, { env, timeout: READ_TIMEOUT_MS, ...options });
  const isAncestor = (ref) => run(["merge-base", "--is-ancestor", "HEAD", ref]).ok;
  const dirs = run(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (!dirs.ok) return undefined;
  const [gitDir, commonDir] = dirs.out.split("\n");
  // A main checkout: config-sync keeps its default branch current.
  if (gitDir === commonDir) return undefined;
  if (!run(["rev-parse", "--verify", "--quiet", "HEAD"]).ok) return undefined;
  // Edits already made mean work started on this base: a fast-forward would mix upstream in.
  if (run(["status", "--porcelain", "--untracked-files=no"]).out) return undefined;
  const branch = run(["symbolic-ref", "--quiet", "--short", "HEAD"]).out;
  const upstreamRemote = branch ? run(["config", "--get", `branch.${branch}.remote`]).out : "";
  const upstreamMerge = branch ? run(["config", "--get", `branch.${branch}.merge`]).out : "";
  // "." is a local upstream, such as main for `git worktree add --track`; compare with origin.
  const remote = upstreamRemote && upstreamRemote !== "." ? upstreamRemote : "origin";
  if (!run(["remote", "get-url", remote]).ok) return undefined;
  const prefix = `refs/remotes/${remote}/`;
  const remoteHead = run(["symbolic-ref", "--quiet", `${prefix}HEAD`]).out;
  const defaultBranch = remoteHead.startsWith(prefix)
    ? remoteHead.slice(prefix.length)
    : ["main", "master"].find((name) => run(["rev-parse", "--verify", "--quiet", `${prefix}${name}`]).ok);
  if (!defaultBranch) return undefined;
  // A branch that tracks a release or stacked base branch is not meant to follow the default.
  if (upstreamMerge && upstreamMerge !== `refs/heads/${defaultBranch}`) return undefined;
  const target = `${remote}/${defaultBranch}`;
  const targetRef = `${prefix}${defaultBranch}`;
  // Commits of its own mean a chosen base, such as a parent's unpushed work: skip the fetch.
  if (run(["rev-parse", "--verify", "--quiet", targetRef]).ok && !isAncestor(targetRef)) return undefined;
  // Sessions that start together take turns on one lock: concurrent fetches of one ref fail
  // each other. An explicit refspec updates the ref whatever remote.*.fetch says.
  const fetched = withLock(cwd, env, () => run(
    ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${defaultBranch}:${targetRef}`],
    { env: fetchEnv(cwd, env, { connectTimeoutMs: fetchTimeout }), timeout: fetchTimeout },
  ), LOCK_WAIT_MS);
  if (!run(["rev-parse", "--verify", "--quiet", targetRef]).ok || !isAncestor(targetRef)) return undefined;
  const behind = Number(run(["rev-list", "--count", `HEAD..${targetRef}`]).out);
  if (!behind) return undefined;
  const tip = run(["rev-parse", "--short=12", targetRef]).out;
  const here = branch ? `branch ${branch}` : "detached HEAD";
  const source = fetched !== BUSY && fetched?.ok ? "" : ` (as last fetched: this session's fetch failed or timed out)`;
  return `This worktree starts behind: its ${here} has no commits of its own and is ${behind} commit(s) behind ${target} (${tip})${source}. Before the first edit, run \`git merge --ff-only ${target}\`, unless the task asks for this older base.`;
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const note = staleBase(input.cwd ?? process.cwd());
  if (note) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } }));
}
