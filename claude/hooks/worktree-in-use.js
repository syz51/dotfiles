// Detects active local processes and active T3 Code threads bound to a git worktree path so
// `git worktree remove <path>` refuses to delete a worktree while another session still uses it
// (dotfiles-423, board-feedback-650, -651, -1519).
//
// Two independent checks run on each `git worktree remove` target:
//   1. Active local processes via `lsof -n -P -a -d cwd -FpRcn`, excluding the caller's own
//      process tree (ancestors and descendants of `callerPid`, bridged with `ps` when needed).
//   2. Active T3 Code threads/runs via read-only `bun:sqlite` against `~/.t3/userdata/statev2.sqlite`
//      (or `$T3CODE_HOME/userdata/statev2.sqlite`) if present, excluding `callerThreadId`.
//
// Both checks fail open with a warning if the check itself errors, while staying independent so
// an error in one check never prevents the other check from refusing an active worktree.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { expands } from "./shell.js";

const CASE_INSENSITIVE = process.platform === "darwin";
const ACTIVE_RUN_STATUSES = "'queued', 'preparing', 'starting', 'running', 'waiting'";
const ACTIVE_TURN_STATUSES = "'starting', 'running', 'waiting'";
const LSOF_TIMEOUT_MS = 5000;
const PS_TIMEOUT_MS = 2000;
const SQLITE_BUSY_TIMEOUT_MS = 1000;
const MAX_REPORTED_ITEMS = 8;

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function expandHome(rawPath, home = homedir()) {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return join(home, rawPath.slice(2));
  return rawPath;
}

function normalizePath(p, caseInsensitive = CASE_INSENSITIVE) {
  const clean = stripTrailingSlashes(p);
  return caseInsensitive ? clean.toLowerCase() : clean;
}

/**
 * Resolves `rawPath` to a canonical absolute path, following symlinks on the path itself or its
 * nearest existing ancestor so macOS `/tmp` <-> `/private/tmp` and symlinked worktrees match.
 */
export function canonicalPath(rawPath, baseDir = "/", home = homedir()) {
  const expanded = expandHome(rawPath, home);
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
  try {
    return stripTrailingSlashes(realpathSync(abs));
  } catch {
    // Walk up until an existing ancestor can be canonicalized with realpathSync.
    let cur = abs;
    const missing = [];
    while (true) {
      const parent = dirname(cur);
      missing.push(cur.slice(parent === "/" ? 1 : parent.length + 1));
      if (parent === cur) return stripTrailingSlashes(abs);
      cur = parent;
      try {
        const realBase = stripTrailingSlashes(realpathSync(cur));
        const suffix = missing.reverse().filter(Boolean).join("/");
        if (!suffix) return realBase;
        return realBase === "/" ? `/${suffix}` : `${realBase}/${suffix}`;
      } catch {
        // Keep walking up.
      }
    }
  }
}

/** Whether `candidatePath` is equal to or inside `targetPath`. Never matches `/` as target. */
export function isAtOrUnder(candidatePath, targetPath, { caseInsensitive = CASE_INSENSITIVE } = {}) {
  if (!candidatePath || !targetPath) return false;
  const normCandidate = normalizePath(candidatePath, caseInsensitive);
  const normTarget = normalizePath(targetPath, caseInsensitive);
  if (!normTarget || normTarget === "/") return false;
  return normCandidate === normTarget || normCandidate.startsWith(`${normTarget}/`);
}

/**
 * Parses arguments after `git worktree`. Returns `null` if not `git worktree remove`, or
 * `{ help, targets }` where `targets` are the positional `<worktree>` arguments.
 */
export function parseWorktreeRemoveTargets(args) {
  if (!Array.isArray(args) || args[0] !== "remove") return null;
  const targets = [];
  let afterDash = false;
  for (const arg of args.slice(1)) {
    if (!afterDash && arg === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-h" || (arg.length >= 4 && "--help".startsWith(arg))) {
        return { help: true, targets: [] };
      }
      // `git worktree remove` only accepts boolean flags (`-f`, `--force`, `--no-force`);
      // none take a separate value argument.
      continue;
    }
    targets.push(arg);
  }
  return { help: false, targets };
}

function parseWorktreeListPorcelain(output) {
  if (typeof output !== "string" || !output) return [];
  const paths = [];
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      const wt = line.slice("worktree ".length).trim();
      if (wt) paths.push(wt);
    }
  }
  return paths;
}

/**
 * Resolves a `<worktree>` argument to `git worktree remove` to a canonical absolute path, or
 * `null` when it cannot be resolved statically (e.g., shell expansion, globs, `find -exec` `{}`
 * placeholder, or relative path with unknown `dir`). Matches git's `find_worktree()` order:
 * exact match against `git worktree list --porcelain` first, then unique-suffix match even if a
 * non-worktree file or directory with the same name exists in `dir`.
 */
export function resolveWorktreeTarget(rawTarget, dir, git, { home = homedir() } = {}) {
  if (typeof rawTarget !== "string" || !rawTarget) return null;
  if (expands(rawTarget) || /[*?[]/.test(rawTarget) || rawTarget.includes("{}")) return null;
  const expanded = expandHome(rawTarget, home);
  let candidate;
  if (isAbsolute(expanded)) {
    candidate = resolve(expanded);
  } else if (dir !== undefined) {
    candidate = resolve(dir, expanded);
  } else {
    return null;
  }

  const canonicalCandidate = canonicalPath(candidate, "/", home);

  if (dir !== undefined && typeof git === "function") {
    const porcelain = git(dir, ["worktree", "list", "--porcelain"]);
    const worktrees = parseWorktreeListPorcelain(porcelain);
    if (worktrees.length > 0) {
      const canonicalWorktrees = worktrees.map((wt) => canonicalPath(wt, "/", home));
      const normCandidate = normalizePath(canonicalCandidate);
      const exact = canonicalWorktrees.find((wt) => normalizePath(wt) === normCandidate);
      if (exact !== undefined) return exact;

      const stripped = rawTarget.replace(/^(?:\.\/)+/, "");
      const needle = normalizePath(stripped);
      if (needle && needle !== "/") {
        const matches = canonicalWorktrees.filter((wt) => {
          const normWt = normalizePath(wt);
          return normWt === needle || normWt.endsWith(`/${needle}`);
        });
        if (matches.length === 1) return matches[0];
      }
    }
  }

  return canonicalCandidate;
}

/**
 * Parses `lsof -F` output (supporting `p`, `R`, `c`, `f`, `n` fields) into
 * `{ pid, ppid, command, cwd }` records for `cwd` file descriptors.
 */
export function parseLsofCwdOutput(stdout) {
  if (typeof stdout !== "string" || !stdout) return [];
  const entries = [];
  let current = null;
  let currentFd = null;

  const flush = () => {
    if (current && Number.isInteger(current.pid) && current.pid > 0 && current.cwd) {
      entries.push(current);
    }
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      flush();
      const pid = Number.parseInt(value, 10);
      current = Number.isInteger(pid) && pid > 0
        ? { pid, ppid: undefined, command: "", cwd: undefined }
        : null;
      currentFd = null;
    } else if (!current) {
      continue;
    } else if (tag === "R") {
      const ppid = Number.parseInt(value, 10);
      if (Number.isInteger(ppid) && ppid >= 0) current.ppid = ppid;
    } else if (tag === "c") {
      current.command = value;
    } else if (tag === "f") {
      currentFd = value;
    } else if (tag === "n") {
      if ((currentFd === "cwd" || currentFd === null) && current.cwd === undefined && value.startsWith("/")) {
        current.cwd = value;
      }
    }
  }
  flush();
  return entries;
}

/** Parses `ps -Ao pid=,ppid=,comm=` output into a `Map<pid, { ppid, command }>`. */
export function parsePsParentsOutput(stdout) {
  const map = new Map();
  if (typeof stdout !== "string" || !stdout) return map;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const ppid = Number.parseInt(match[2], 10);
    const command = match[3].trim();
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) {
      map.set(pid, { ppid, command });
    }
  }
  return map;
}

/** Lists active processes and their cwds using `lsof -n -P -a -d cwd -FpRcn`. Throws on failure. */
export function defaultListProcessCwds() {
  const result = spawnSync("lsof", ["-n", "-P", "-a", "-d", "cwd", "-FpRcn"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: LSOF_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw new Error(`lsof failed: ${result.error.message}`);
  if (result.signal) throw new Error(`lsof was stopped by ${result.signal}`);
  const entries = parseLsofCwdOutput(result.stdout ?? "");
  if (result.status !== 0 && entries.length === 0) {
    const firstErr = (result.stderr ?? "").trim().split("\n")[0];
    throw new Error(`lsof exited ${result.status}${firstErr ? `: ${firstErr}` : ""}`);
  }
  return entries;
}

/** Best-effort parent-PID and command table from `ps -Ao pid=,ppid=,comm=`. */
export function defaultListProcessParents() {
  const result = spawnSync("ps", ["-Ao", "pid=,ppid=,comm="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: PS_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.signal || result.status !== 0) return new Map();
  return parsePsParentsOutput(result.stdout ?? "");
}

/**
 * Computes the caller's own process tree: `callerPid`, all of its ancestors (walking up `ppidMap`
 * while `pid > 1`), and all of its descendants (e.g., `lsof`/`ps` spawned by the hook itself).
 * Sibling processes (such as another session under the same T3 Code server or terminal) are NOT
 * included.
 */
export function buildCallerProcessTree(callerPid, ppidMap) {
  const excluded = new Set();
  if (!Number.isInteger(callerPid) || callerPid <= 0) return excluded;

  // Walk ancestors: callerPid -> ppid -> pppid -> ... (stop before PID 1).
  let cur = callerPid;
  while (Number.isInteger(cur) && cur > 1 && !excluded.has(cur)) {
    excluded.add(cur);
    const parent = ppidMap.get(cur);
    if (!Number.isInteger(parent) || parent <= 1) break;
    cur = parent;
  }

  // Walk descendants of callerPid via BFS.
  const childrenByParent = new Map();
  for (const [pid, ppid] of ppidMap.entries()) {
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    let list = childrenByParent.get(ppid);
    if (!list) {
      list = [];
      childrenByParent.set(ppid, list);
    }
    list.push(pid);
  }
  const queue = [callerPid];
  while (queue.length > 0) {
    const next = queue.shift();
    const children = childrenByParent.get(next);
    if (!children) continue;
    for (const child of children) {
      if (!excluded.has(child)) {
        excluded.add(child);
        queue.push(child);
      }
    }
  }

  return excluded;
}

export function defaultT3StateDbPath({ home = homedir(), env = process.env } = {}) {
  const t3Home = env?.T3CODE_HOME || join(home, ".t3");
  return join(t3Home, "userdata", "statev2.sqlite");
}

/**
 * Reads active T3 Code threads bound to a worktree from `statev2.sqlite` in read-only mode.
 * Returns `[]` cleanly when the database file does not exist; throws if it exists but cannot
 * be opened or queried so the caller can fail open with a warning.
 */
export function defaultListT3ActiveWorktrees({ dbPath, home = homedir(), env = process.env } = {}) {
  const file = dbPath !== undefined ? dbPath : defaultT3StateDbPath({ home, env });
  if (!file || !existsSync(file)) return [];

  const db = new Database(file, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    const tables = new Set(
      db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    );
    const byThread = new Map();
    const record = (row, fallbackStatus) => {
      if (!row || typeof row.thread_id !== "string" || !row.thread_id) return;
      if (typeof row.worktree_path !== "string" || !row.worktree_path.trim()) return;
      if (byThread.has(row.thread_id)) return;
      byThread.set(row.thread_id, {
        threadId: row.thread_id,
        status: typeof row.status === "string" && row.status ? row.status : fallbackStatus,
        title: typeof row.title === "string" ? row.title : "",
        worktreePath: row.worktree_path.trim(),
      });
    };

    if (tables.has("orchestration_v2_projection_threads")) {
      if (tables.has("orchestration_v2_projection_runs")) {
        const rows = db.query(`
          SELECT DISTINCT r.thread_id, r.status, t.title,
            json_extract(t.payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_runs r
          JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
          WHERE r.status IN (${ACTIVE_RUN_STATUSES})
            AND t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
        `).all();
        for (const row of rows) record(row, "running");
      }

      if (tables.has("orchestration_v2_projection_provider_turns")) {
        const rows = db.query(`
          SELECT DISTINCT p.thread_id, p.status, t.title,
            json_extract(t.payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_provider_turns p
          JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
          WHERE p.status IN (${ACTIVE_TURN_STATUSES})
            AND t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
        `).all();
        for (const row of rows) record(row, "running");
      }

      if (tables.has("orchestration_v2_projection_provider_threads")) {
        const rows = db.query(`
          SELECT DISTINCT pt.thread_id,
            CASE WHEN pt.status = 'active' THEN 'active' ELSE 'pending_background_tasks' END AS status,
            t.title,
            json_extract(t.payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_provider_threads pt
          JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
          WHERE (
            pt.status = 'active'
            OR (CASE WHEN json_valid(pt.payload_json)
              THEN json_array_length(pt.payload_json, '$.pendingBackgroundTasks') > 0
              ELSE 0 END)
          )
            AND t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
        `).all();
        for (const row of rows) record(row, "active");
      }

      if (tables.has("orchestration_v2_projection_subagents")) {
        const rows = db.query(`
          SELECT DISTINCT s.child_thread_id AS thread_id, s.status, t.title,
            json_extract(t.payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_subagents s
          JOIN orchestration_v2_projection_threads t ON t.thread_id = s.child_thread_id
          WHERE s.status IN (${ACTIVE_TURN_STATUSES})
            AND s.child_thread_id IS NOT NULL
            AND t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
        `).all();
        for (const row of rows) record(row, "running");
      }

      if (tables.has("orchestration_v2_projection_runtime_requests")) {
        const rows = db.query(`
          SELECT DISTINCT rr.thread_id, 'pending_request' AS status, t.title,
            json_extract(t.payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_runtime_requests rr
          JOIN orchestration_v2_projection_threads t ON t.thread_id = rr.thread_id
          WHERE rr.status = 'pending'
            AND t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.worktreePath') IS NOT NULL
        `).all();
        for (const row of rows) record(row, "pending_request");
      }
    }

    if (tables.has("projection_threads")) {
      if (tables.has("projection_thread_sessions")) {
        const rows = db.query(`
          SELECT DISTINCT t.thread_id, s.status, t.title, t.worktree_path
          FROM projection_threads t
          JOIN projection_thread_sessions s ON s.thread_id = t.thread_id
          WHERE (s.status IN (${ACTIVE_TURN_STATUSES}) OR s.active_turn_id IS NOT NULL)
            AND t.deleted_at IS NULL
            AND t.worktree_path IS NOT NULL
        `).all();
        for (const row of rows) record(row, "running");
      }

      if (tables.has("provider_session_runtime")) {
        const rows = db.query(`
          SELECT DISTINCT t.thread_id, r.status, t.title, t.worktree_path
          FROM projection_threads t
          JOIN provider_session_runtime r ON r.thread_id = t.thread_id
          WHERE r.status IN (${ACTIVE_TURN_STATUSES})
            AND t.deleted_at IS NULL
            AND t.worktree_path IS NOT NULL
        `).all();
        for (const row of rows) record(row, "running");
      }
    }

    return [...byThread.values()];
  } finally {
    db.close();
  }
}

function formatProcessList(processes, canonicalTarget, caseInsensitive = CASE_INSENSITIVE) {
  const shown = processes.slice(0, MAX_REPORTED_ITEMS).map((proc) => {
    const cmd = proc.command || "unknown";
    const normTarget = normalizePath(canonicalTarget, caseInsensitive);
    const normCwd = normalizePath(proc.canonicalCwd, caseInsensitive);
    const at = normCwd === normTarget ? "" : `, cwd \`${proc.canonicalCwd}\``;
    return `PID ${proc.pid} (${cmd}${at})`;
  });
  if (processes.length > MAX_REPORTED_ITEMS) {
    shown.push(`and ${processes.length - MAX_REPORTED_ITEMS} more`);
  }
  return shown.join(", ");
}

function formatThreadList(threads) {
  const shown = threads.slice(0, MAX_REPORTED_ITEMS).map((thread) => {
    const status = thread.status || "active";
    return `\`${thread.threadId}\` (${status})`;
  });
  if (threads.length > MAX_REPORTED_ITEMS) {
    shown.push(`and ${threads.length - MAX_REPORTED_ITEMS} more`);
  }
  return shown.join(", ");
}

/**
 * Creates a per-invocation worktree-in-use checker that caches `lsof`, `ps`, and T3 SQLite
 * results across multiple `git worktree remove` commands in one shell invocation.
 */
export function createWorktreeInUseChecker(options = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const callerPid = options.callerPid ?? process.pid;
  const callerPpid = options.callerPpid !== undefined
    ? options.callerPpid
    : (callerPid === process.pid ? process.ppid : undefined);
  const callerThreadId = options.callerThreadId !== undefined
    ? options.callerThreadId
    : (env?.T3CODE_THREAD_ID || undefined);
  const listProcessCwds = options.listProcessCwds ?? defaultListProcessCwds;
  // Only fall back to live `ps` when using real `lsof` (or explicitly passed), so unit tests
  // with mocked `listProcessCwds` never collide with real host PIDs.
  const listProcessParents = options.listProcessParents !== undefined
    ? options.listProcessParents
    : (options.listProcessCwds === undefined ? defaultListProcessParents : null);
  const listT3ActiveWorktrees = options.listT3ActiveWorktrees
    ?? (() => defaultListT3ActiveWorktrees({ dbPath: options.t3StateDbPath, home, env }));
  const onWarning = typeof options.onWarning === "function" ? options.onWarning : () => {};
  const caseInsensitive = options.caseInsensitive ?? CASE_INSENSITIVE;

  let cachedProcesses;
  let processError;
  let processWarned = false;
  let cachedParents;
  let cachedThreads;
  let threadError;
  let threadWarned = false;

  const getProcesses = () => {
    if (cachedProcesses !== undefined || processError !== undefined) return cachedProcesses;
    try {
      const raw = listProcessCwds();
      if (!Array.isArray(raw)) throw new Error("process cwd check returned non-array result");
      cachedProcesses = raw
        .filter((entry) => entry && Number.isInteger(entry.pid) && entry.pid > 0 && typeof entry.cwd === "string" && entry.cwd)
        .map((entry) => ({
          pid: entry.pid,
          ppid: Number.isInteger(entry.ppid) && entry.ppid >= 0 ? entry.ppid : undefined,
          command: typeof entry.command === "string" ? entry.command : "",
          cwd: entry.cwd,
          canonicalCwd: canonicalPath(entry.cwd, "/", home),
        }));
      return cachedProcesses;
    } catch (error) {
      processError = error instanceof Error ? error : new Error(String(error));
      return undefined;
    }
  };

  const getParents = () => {
    if (cachedParents !== undefined) return cachedParents;
    if (typeof listProcessParents !== "function") {
      cachedParents = new Map();
      return cachedParents;
    }
    try {
      const result = listProcessParents();
      cachedParents = result instanceof Map ? result : new Map();
    } catch {
      cachedParents = new Map();
    }
    return cachedParents;
  };

  const getThreads = () => {
    if (cachedThreads !== undefined || threadError !== undefined) return cachedThreads;
    try {
      const raw = listT3ActiveWorktrees();
      if (!Array.isArray(raw)) throw new Error("T3 active threads check returned non-array result");
      cachedThreads = raw
        .filter((entry) => entry && typeof entry.threadId === "string" && entry.threadId && typeof entry.worktreePath === "string" && entry.worktreePath)
        .map((entry) => ({
          threadId: entry.threadId,
          status: typeof entry.status === "string" && entry.status ? entry.status : "running",
          title: typeof entry.title === "string" ? entry.title : "",
          worktreePath: entry.worktreePath,
          canonicalWorktreePath: canonicalPath(entry.worktreePath, "/", home),
        }));
      return cachedThreads;
    } catch (error) {
      threadError = error instanceof Error ? error : new Error(String(error));
      return undefined;
    }
  };

  return {
    warn(message) {
      onWarning(message);
    },
    check(targetPath) {
      const canonicalTarget = canonicalPath(targetPath, "/", home);
      if (normalizePath(canonicalTarget, caseInsensitive) === "/") return undefined;

      let blockingProcesses = [];
      const processes = getProcesses();
      if (processError) {
        if (!processWarned) {
          processWarned = true;
          onWarning(
            `Warning (guard-main-checkout): could not check active processes for \`git worktree remove\` (${canonicalTarget}): ${processError.message}; allowing command unless another check blocks (fail open).`,
          );
        }
      } else if (processes) {
        const matching = processes.filter((entry) =>
          isAtOrUnder(entry.canonicalCwd, canonicalTarget, { caseInsensitive }),
        );
        if (matching.length > 0) {
          const ppidMap = new Map();
          for (const entry of processes) {
            if (entry.ppid !== undefined) ppidMap.set(entry.pid, entry.ppid);
          }
          if (callerPpid !== undefined && !ppidMap.has(callerPid)) {
            ppidMap.set(callerPid, callerPpid);
          }
          let excluded = buildCallerProcessTree(callerPid, ppidMap);
          let remaining = matching.filter((entry) => !excluded.has(entry.pid));

          if (remaining.length > 0 && typeof listProcessParents === "function") {
            const parents = getParents();
            if (parents.size > 0) {
              for (const [pid, info] of parents.entries()) {
                if (!ppidMap.has(pid)) ppidMap.set(pid, info.ppid);
              }
              excluded = buildCallerProcessTree(callerPid, ppidMap);
              remaining = matching
                .filter((entry) => !excluded.has(entry.pid))
                .map((entry) => {
                  if (entry.command) return entry;
                  const info = parents.get(entry.pid);
                  return info?.command ? { ...entry, command: info.command } : entry;
                });
            }
          }
          blockingProcesses = remaining;
        }
      }

      let blockingThreads = [];
      const threads = getThreads();
      if (threadError) {
        if (!threadWarned) {
          threadWarned = true;
          onWarning(
            `Warning (guard-main-checkout): could not check active T3 threads for \`git worktree remove\` (${canonicalTarget}): ${threadError.message}; allowing command unless another check blocks (fail open).`,
          );
        }
      } else if (threads) {
        blockingThreads = threads.filter((entry) => {
          if (callerThreadId && entry.threadId === callerThreadId) return false;
          return isAtOrUnder(entry.canonicalWorktreePath, canonicalTarget, { caseInsensitive });
        });
      }

      if (blockingProcesses.length === 0 && blockingThreads.length === 0) return undefined;

      const reasons = [];
      if (blockingProcesses.length > 0) {
        reasons.push(`running process(es): ${formatProcessList(blockingProcesses, canonicalTarget, caseInsensitive)}`);
      }
      if (blockingThreads.length > 0) {
        reasons.push(`active T3 thread(s): ${formatThreadList(blockingThreads)}`);
      }
      return (
        `worktree \`${canonicalTarget}\` is still in use by ${reasons.join(" and ")}. ` +
        "Leave this worktree in place for later cleanup once those sessions finish."
      );
    },
  };
}
