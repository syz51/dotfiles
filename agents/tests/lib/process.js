// Child processes with a deadline, a shared output bound and an isolated environment.
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { SESSION_VARIABLE } from "../../bin/session-env.js";

// A test's child `claude` must start as a fresh session, so it drops the parent session's
// variables (SESSION_VARIABLE). Test and benchmark sessions stay off the shared work board: agents/hooks/board-hook.sh
// skips the board with AGENT_BOARD_HOOKS=off. An override can turn it back on.
export function childEnv(base, overrides = {}) {
  const env = Object.fromEntries(Object.entries(base).filter(([name]) => !SESSION_VARIABLE.test(name)));
  return { ...env, AGENT_BOARD_HOOKS: "off", ...overrides };
}

// Process ids descending from pid, from one snapshot of the process table. A child that
// started its own process group (as nested runProcess calls do) is outside pid's group,
// so killing the group alone would leave it running.
// A failed snapshot finds none.
export function descendants(pid) {
  let table;
  try {
    table = processTable();
  } catch {
    return [];
  }
  return below(table, [pid]);
}

const TABLE_MAX_BUFFER = 16 * 1024 * 1024;

// One snapshot of the process table: pid -> { ppid, pgid, zombie, started, command }.
// started (the start time) tells a process from a later one that reuses its pid. A zombie
// has exited and waits only for its parent to collect its status.
function processTable() {
  const run = () => spawnSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="], {
    encoding: "utf8",
    maxBuffer: TABLE_MAX_BUFFER,
    env: { ...process.env, LC_ALL: "C" },
  });
  let table = run();
  // Under heavy process churn on macOS, ps can fail transiently with empty stderr or EAGAIN.
  if ((table.error?.code === "EAGAIN" || (table.status !== 0 && !table.error && !table.stderr.trim()))) table = run();
  if (table.error || table.status !== 0) {
    const detail = [
      table.status !== null && table.status !== 0 ? `exit ${table.status}` : null,
      table.signal ? `signal ${table.signal}` : null,
      table.error?.message ?? null,
      table.stderr?.trim() || null,
    ].filter(Boolean).join(": ");
    throw new Error(`ps failed: ${detail}`);
  }
  const processes = new Map();
  for (const line of table.stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    if (match)
      processes.set(Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), zombie: match[4].startsWith("Z"), started: match[5], command: match[6] });
  }
  return processes;
}

// Every process in table descending from one of pids.
function below(table, pids) {
  const children = new Map();
  for (const [child, { ppid }] of table) children.set(ppid, [...(children.get(ppid) ?? []), child]);
  const found = [];
  for (let queue = [...pids]; queue.length;) for (const child of children.get(queue.shift()) ?? []) {
    found.push(child);
    queue.push(child);
  }
  return found;
}

// Adds to tracked (pid -> start time) every process descending from pid now. Polled while
// pid runs, it keeps the processes a session started, such as background tasks, findable
// after the session exits, when they no longer descend from it.
export function trackDescendants(pid, tracked) {
  const table = processTable();
  for (const child of below(table, [pid])) tracked.set(child, table.get(child).started);
}

const PROC_UNAVAILABLE_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EINVAL", "ESRCH"]);

// Reads /proc/<pid>/cwd links from procRoot (Linux procfs). Returns a Map of pid -> cwd,
// or null when procRoot is missing, unmounted, or unreadable so callers can fall back to lsof.
function procCwds(procRoot) {
  if (!procRoot) return null;
  // Require our own /proc/<pid>/cwd link so an unmounted empty /proc directory falls back to lsof.
  try {
    readlinkSync(join(procRoot, String(process.pid), "cwd"));
  } catch (error) {
    if (PROC_UNAVAILABLE_CODES.has(error.code)) return null;
    throw error;
  }
  let entries;
  try {
    entries = readdirSync(procRoot);
  } catch (error) {
    if (PROC_UNAVAILABLE_CODES.has(error.code)) return null;
    throw error;
  }
  const cwds = new Map();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      cwds.set(Number(entry), readlinkSync(join(procRoot, entry, "cwd")));
    } catch (error) {
      // Processes owned by other users, kernel threads, or processes that exited since
      // readdirSync cannot be read and are skipped, just as lsof skips them.
      if (PROC_UNAVAILABLE_CODES.has(error.code)) continue;
      throw error;
    }
  }
  return cwds;
}

// Processes, other than this one, working inside dir or naming it in their command line,
// plus those in tracked (see trackDescendants) still running and their descendants: what
// a session left running in a fixture. dir must be a real path, as /proc/<pid>/cwd and
// lsof report working directories resolved. Returns [{ pid, pgid, command }], without
// zombies, which have already exited.
export function processesUnder(dir, { tracked = new Map(), procRoot = "/proc" } = {}) {
  const inside = (path) => path === dir || path.startsWith(`${dir}/`);
  const matchesDir = (path) => inside(path)
    || (path.endsWith(" (deleted)") && inside(path.slice(0, -" (deleted)".length)));
  const pids = new Set();
  const cwds = procCwds(procRoot);
  if (cwds) {
    for (const [id, cwd] of cwds) if (matchesDir(cwd)) pids.add(id);
  } else {
    // lsof exits 1 when it could not inspect some processes; its output still counts.
    const lsof = spawnSync("lsof", ["-nP", "-d", "cwd", "-Fpn"], { encoding: "utf8", maxBuffer: TABLE_MAX_BUFFER });
    if (lsof.error) throw lsof.error;
    let pid;
    for (const line of lsof.stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && matchesDir(line.slice(1))) pids.add(pid);
    }
  }
  const table = processTable();
  for (const [id, { command }] of table) if (command.includes(dir)) pids.add(id);
  const live = [...tracked].filter(([id, started]) => table.get(id)?.started === started).map(([id]) => id);
  for (const id of [...live, ...below(table, live)]) pids.add(id);
  pids.delete(process.pid);
  // A process that exited between the two snapshots is not in the table: it is gone.
  return [...pids].filter((id) => table.has(id) && !table.get(id).zombie)
    .map((id) => ({ pid: id, pgid: table.get(id).pgid, command: table.get(id).command }));
}

// Processes still under dir once graceMs has passed (see processesUnder, which also gets
// tracked), then killed: what a session left behind, given its own children time to
// finish exiting. Returns each process found, once, in the order found.
// A leftover can fork after the snapshot, such as a loop starting its next write, and its
// child would then outlive the kill. So each leftover's whole process group dies with it,
// except this process's own group, and the scan repeats until it finds none; a process
// still found after killMs of rounds throws. A process gone by the time it is signalled is
// skipped, and so is a group with a member not ours to signal.
export async function stopLeftovers(dir, { graceMs = 3000, pollMs = 100, killMs = 15_000, tracked } = {}) {
  const pause = () => new Promise((resolve) => setTimeout(resolve, pollMs));
  let left = processesUnder(dir, { tracked });
  for (const deadline = Date.now() + graceMs; left.length && Date.now() < deadline; left = processesUnder(dir, { tracked }))
    await pause();
  const found = new Map();
  const ownGroup = processTable().get(process.pid).pgid;
  for (const deadline = Date.now() + killMs; left.length; left = processesUnder(dir, { tracked })) {
    if (Date.now() >= deadline)
      throw new Error(`Processes under ${dir} still ran ${killMs} ms after being killed:\n${left.map(({ pid, command }) => `${pid} ${command}`).join("\n")}`);
    for (const leftover of left) {
      if (!found.has(leftover.pid)) found.set(leftover.pid, leftover);
      if (leftover.pgid > 1 && leftover.pgid !== ownGroup)
        try {
          process.kill(-leftover.pgid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
        }
      try {
        process.kill(leftover.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    await pause();
  }
  return [...found.values()];
}

// Runs argv in its own process group. Resolves with the exit status and UTF-8 output;
// rejects on a spawn error, on the deadline, on signal abort or when stdout and stderr
// together exceed maxBytes, killing every descendant (including tracked detached ones)
// and their whole process groups, so processes in nested groups and those that outlive
// their intermediate parent die too.
// A rejection carries the output captured so far as error.stdout and error.stderr.
// input, when given, is written to stdin, which is then closed; otherwise stdin is empty.
// interact, instead, holds stdin open for a conversation: it is called once with stdin and
// returns a listener that gets stdout as text, chunk by chunk; it must end stdin itself.
// track, a Map, gets the child's descendants every trackMs while it runs (see
// trackDescendants), so those that outlive it can be waited for or killed on abort.
export function runProcess(argv, { cwd, env, timeout = 180_000, maxBytes = 32 * 1024 * 1024, input, interact, track, trackMs = 250, signal } = {}) {
  if (input !== undefined && interact) throw new Error("runProcess takes input or interact, not both");
  const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error(`Process aborted: ${argv[0]}`));
  if (signal?.aborted) return Promise.reject(Object.assign(abortError(), { stdout: "", stderr: "" }));
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const piped = input !== undefined || !!interact;
    const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: [piped ? "pipe" : "ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let size = 0;
    let failure;
    // A child that exits without reading its input makes the write fail with EPIPE,
    // which is harmless; any other write error fails the run.
    if (piped)
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") failure ??= error;
      });
    if (input !== undefined) child.stdin.end(input);
    // Kills once: later chunks past the bound must not rescan the process table. Kills
    // child's process group, every current descendant and its process group, and every
    // live tracked descendant (including detached ones whose intermediate parent exited)
    // and its process group. A target that is gone (ESRCH) or not ours to signal (EPERM,
    // such as a pid reused by another user since the snapshot) is skipped, so the
    // remaining kills always run.
    let killed = false;
    let timer;
    let tracker;
    const kill = () => {
      if (killed) return;
      killed = true;
      clearTimeout(timer);
      clearInterval(tracker);
      let table;
      try {
        table = processTable();
      } catch {
        // Fall through to killing the child's own process group below.
      }
      const targets = new Set();
      const groups = new Set();
      if (table) {
        const ownGroup = table.get(process.pid)?.pgid;
        if (child.pid) for (const pid of below(table, [child.pid])) targets.add(pid);
        if (track) {
          const live = [...track].filter(([id, started]) => table.get(id)?.started === started).map(([id]) => id);
          for (const pid of [...live, ...below(table, live)]) targets.add(pid);
        }
        targets.delete(process.pid);
        for (const pid of targets) {
          const pgid = table.get(pid)?.pgid;
          if (pgid && pgid > 1 && pgid !== ownGroup && pgid !== child.pid) groups.add(pgid);
        }
      }
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      for (const pgid of groups)
        try {
          process.kill(-pgid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
        }
      for (const pid of targets)
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
        }
    };
    timer = setTimeout(() => {
      failure ??= new Error(`Process timeout after ${timeout} ms: ${argv[0]}`);
      kill();
    }, timeout);
    const poll = () => {
      try {
        trackDescendants(child.pid, track);
      } catch (error) {
        failure ??= error;
        kill();
      }
    };
    tracker = track && child.pid && setInterval(poll, trackMs);
    if (tracker) poll();
    const onAbort = () => {
      failure ??= abortError();
      kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // A listener, or an interact call, that throws fails the run like any other failure;
    // once the run has failed, the listener gets no more output.
    let listen;
    try {
      listen = interact?.(child.stdin);
    } catch (error) {
      failure ??= error;
      kill();
    }
    // Keeps a character split across chunks whole in the listener's text.
    const decoder = new TextDecoder();
    for (const [stream, chunks] of [[child.stdout, out], [child.stderr, err]])
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          failure ??= new Error(`Output bound of ${maxBytes} bytes exceeded: ${argv[0]}`);
          kill();
        } else {
          chunks.push(Buffer.from(chunk));
          if (listen && !failure && stream === child.stdout)
            try {
              listen(decoder.decode(chunk, { stream: true }));
            } catch (error) {
              failure ??= error;
              kill();
            }
        }
      });
    child.on("error", (error) => {
      clearTimeout(timer);
      clearInterval(tracker);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code, signalName) => {
      clearTimeout(timer);
      clearInterval(tracker);
      signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      if (failure) reject(Object.assign(failure, { stdout, stderr }));
      else resolve({ code, signal: signalName, stdout, stderr, durationMs: Date.now() - started });
    });
  });
}
