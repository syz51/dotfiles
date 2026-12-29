#!/usr/bin/env bun
/**
 * agent-schedule: Native macOS launchd scheduler and headless agy-run executor.
 *
 * Replaces T3 Code scheduled_tasks for recurring general agent routines:
 *   - Loads job definitions from a TOML config (host-local or private overlay)
 *   - Generates and manages per-job LaunchAgent plists (StartCalendarInterval / StartInterval)
 *   - Runs each job inside a fresh git worktree (with optional init script and automatic cleanup)
 *   - Invokes headless `agy-run` (default: gemini-4-neon, high reasoning effort, full-access)
 *   - Writes durable Trail Rule records (events.jsonl, per-run JSON artifacts, state.json)
 *   - Sends failure alerts via macOS notification + zero-token `board ask` (auto-withdrawn on recovery)
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SESSION_VARIABLE } from "../../agents/bin/session-env.js";
import { hostId } from "../../agents/factory/lib/host.js";

export const DEFAULT_LABEL_PREFIX = "com.syz51.agent-schedule";
export const DEFAULT_MODEL = "gemini-4-neon";
export const DEFAULT_EFFORT = "high";
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_ALERT_BOARD = "dotfiles";
export const DEFAULT_RETENTION_RUNS = 30;
export const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
export const BOARD_ALREADY_CLOSED_RE = /already\s+(?:closed|answered|withdrawn|resolved)|not\s+open/i;
export const AGY_TIMEOUT_EXIT_CODE = 124;
export const GIT_FETCH_RETRY_BACKOFFS_MS = [5_000, 15_000, 30_000];
export const TRANSIENT_GIT_FETCH_ERROR_RE = new RegExp(
  [
    "could not resolve host(?:name)?",
    "nodename nor servname provided",
    "temporary failure in name resolution",
    "name or service not known",
    "\\b(?:getaddrinfo|gaierror|eai_again|eai_noname)\\b",
    "network is unreachable",
    "no route to host",
    "connection (?:timed out|refused|reset by (?:peer|\\S+ port \\d+)|closed by (?:remote host|\\S+ port \\d+))",
    "operation timed out",
    "timed out",
    "broken pipe",
    "kex_exchange_identification:",
    "ssh_exchange_identification:",
    "banner exchange:",
    "the remote end hung up unexpectedly",
    "early eof",
    "(?:failed|unable|couldn't) to connect to",
    "couldn't connect to server",
    "(?:recv|send) failure",
    "rpc failed",
    "ssl_connect",
    "ssl_read",
    "gnutls_handshake",
    "openssl ssl_",
    "libressl",
    "schannel",
    "tls handshake",
    "unexpected eof while reading",
    "http/2 stream \\d+ was not closed cleanly",
    "the requested url returned error: (?:429|500|502|503|504)\\b",
    "status code (?:429|500|502|503|504)\\b",
    "(?:internal server error|bad gateway|service unavailable|gateway timeout)",
  ].join("|"),
  "i",
);

export function expandHome(target, home = homedir()) {
  if (typeof target !== "string") return "";
  if (target === "~") return home;
  if (target.startsWith("~/")) return join(home, target.slice(2));
  return target;
}

export function defaultStateDir(home = homedir(), env = process.env) {
  if (env.AGENT_SCHEDULE_STATE_DIR) return resolve(expandHome(env.AGENT_SCHEDULE_STATE_DIR, home));
  return join(home, ".local", "state", "agent-schedules");
}

export function defaultDataDir(home = homedir(), env = process.env) {
  if (env.AGENT_SCHEDULE_DATA_DIR) return resolve(expandHome(env.AGENT_SCHEDULE_DATA_DIR, home));
  return join(home, ".local", "share", "agent-schedules");
}

export function defaultConfigPath(home = homedir(), env = process.env) {
  if (env.AGENT_SCHEDULE_CONFIG) return resolve(expandHome(env.AGENT_SCHEDULE_CONFIG, home));
  const localShare = join(defaultDataDir(home, env), "schedules.toml");
  if (existsSync(localShare)) return localShare;
  const privateOverlay = join(home, ".config", "local", "agent-schedules.toml");
  if (existsSync(privateOverlay)) return privateOverlay;
  return localShare;
}

export function defaultLaunchAgentsDir(home = homedir(), env = process.env) {
  if (env.AGENT_SCHEDULE_LAUNCH_AGENTS) return resolve(expandHome(env.AGENT_SCHEDULE_LAUNCH_AGENTS, home));
  return join(home, "Library", "LaunchAgents");
}

export function defaultSearchPath(home = homedir()) {
  return [
    join(home, ".cargo", "bin"),
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
}

export function jobLabel(jobId, labelPrefix = DEFAULT_LABEL_PREFIX) {
  return `${labelPrefix}.${jobId}`;
}

export function plistPathForLabel(label, { home = homedir(), env = process.env } = {}) {
  return join(defaultLaunchAgentsDir(home, env), `${label}.plist`);
}

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Build a host-qualified `script:<name>` board agent identity whose native part is <= 40 chars
 * so agent-board preserves it as a readable handle without hashing.
 */
export function buildBoardAgent(jobId, env = process.env) {
  const host = hostId(env)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18) || "mac";
  const prefix = "sched-";
  const suffix = `-${host}`;
  const maxSlug = 40 - prefix.length - suffix.length;
  let slug = String(jobId).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  if (slug.length > maxSlug) {
    const hash = createHash("sha256").update(slug).digest("hex").slice(0, 6);
    slug = `${slug.slice(0, Math.max(1, maxSlug - 7)).replace(/-+$/, "")}-${hash}`;
  }
  return `script:${prefix}${slug}${suffix}`;
}

function cleanRuntimeEnv(env = process.env, { home = homedir(), boardAgent = null } = {}) {
  const dropExact = new Set([
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "AI_AGENT",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GEMINI_HOME",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
    "AGY_RUN_POLICY_FILE",
    "AGY_RUN_ACTIVE",
    "AGENT_BOARD_HOOKS",
    "ANTIGRAVITY_CONVERSATION_ID",
    "BOARD_RUN_ID",
    "BOARD_SESSION_ID",
  ]);
  const dropPrefix = ["CLAUDE_", "T3CODE_", "T3_", "AGY_ACP_"];
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (SESSION_VARIABLE.test(k) || dropExact.has(k) || dropPrefix.some((p) => k.startsWith(p))) {
      continue;
    }
    out[k] = v;
  }
  out.HOME = home;
  out.PATH = env.PATH ? `${defaultSearchPath(home)}:${env.PATH}` : defaultSearchPath(home);
  if (boardAgent) {
    out.BOARD_AGENT = boardAgent;
  } else {
    delete out.BOARD_AGENT;
  }
  return out;
}

function parseInteger(value, name) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer`);
  }
  return value;
}

export function validateSchedule(rawSchedule, jobId) {
  if (!rawSchedule || typeof rawSchedule !== "object" || Array.isArray(rawSchedule)) {
    throw new Error(`job "${jobId}": missing [job.schedule] table`);
  }
  const hasInterval = rawSchedule.every_seconds !== undefined;
  const hasCalendar =
    rawSchedule.hour !== undefined ||
    rawSchedule.minute !== undefined ||
    rawSchedule.weekdays !== undefined ||
    rawSchedule.day !== undefined ||
    rawSchedule.days !== undefined;

  if (hasInterval && hasCalendar) {
    throw new Error(
      `job "${jobId}": schedule cannot combine every_seconds with hour/minute/weekdays/day/days`,
    );
  }
  if (!hasInterval && !hasCalendar) {
    throw new Error(`job "${jobId}": schedule must specify every_seconds or hour/minute`);
  }
  if (hasInterval) {
    const secs = parseInteger(rawSchedule.every_seconds, `job "${jobId}": schedule.every_seconds`);
    if (secs < 60) {
      throw new Error(`job "${jobId}": schedule.every_seconds must be >= 60`);
    }
    return { type: "interval", everySeconds: secs };
  }

  const hour = parseInteger(rawSchedule.hour, `job "${jobId}": schedule.hour`);
  const minute =
    rawSchedule.minute === undefined
      ? 0
      : parseInteger(rawSchedule.minute, `job "${jobId}": schedule.minute`);
  if (hour < 0 || hour > 23) throw new Error(`job "${jobId}": schedule.hour must be 0..23`);
  if (minute < 0 || minute > 59) throw new Error(`job "${jobId}": schedule.minute must be 0..59`);

  if (rawSchedule.day !== undefined && rawSchedule.days !== undefined) {
    throw new Error(`job "${jobId}": schedule cannot combine day and days`);
  }
  if (
    rawSchedule.weekdays !== undefined &&
    (rawSchedule.day !== undefined || rawSchedule.days !== undefined)
  ) {
    throw new Error(`job "${jobId}": schedule cannot combine weekdays with day/days`);
  }

  let weekdays = null;
  if (rawSchedule.weekdays !== undefined) {
    if (!Array.isArray(rawSchedule.weekdays) || rawSchedule.weekdays.length === 0) {
      throw new Error(`job "${jobId}": schedule.weekdays must be a non-empty array of integers 0..7`);
    }
    const seen = new Set();
    weekdays = [];
    for (const wd of rawSchedule.weekdays) {
      const n = parseInteger(wd, `job "${jobId}": schedule.weekdays entry`);
      if (n < 0 || n > 7) throw new Error(`job "${jobId}": schedule.weekdays entry must be 0..7`);
      const normalized = n === 7 ? 0 : n;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        weekdays.push(normalized);
      }
    }
  }

  let days = null;
  if (rawSchedule.day !== undefined) {
    const d = parseInteger(rawSchedule.day, `job "${jobId}": schedule.day`);
    if (d < 1 || d > 31) throw new Error(`job "${jobId}": schedule.day must be 1..31`);
    days = [d];
  } else if (rawSchedule.days !== undefined) {
    if (!Array.isArray(rawSchedule.days) || rawSchedule.days.length === 0) {
      throw new Error(`job "${jobId}": schedule.days must be a non-empty array of integers 1..31`);
    }
    const seen = new Set();
    days = [];
    for (const dayVal of rawSchedule.days) {
      const d = parseInteger(dayVal, `job "${jobId}": schedule.days entry`);
      if (d < 1 || d > 31) throw new Error(`job "${jobId}": schedule.days entry must be 1..31`);
      if (!seen.has(d)) {
        seen.add(d);
        days.push(d);
      }
    }
  }

  return { type: "calendar", hour, minute, weekdays, days };
}

export function loadConfig(configPath, { home = homedir() } = {}) {
  const absConfig = resolve(expandHome(configPath, home));
  if (!existsSync(absConfig)) {
    throw new Error(`Schedule config not found: ${absConfig}`);
  }
  let parsed;
  try {
    parsed = Bun.TOML.parse(readFileSync(absConfig, "utf8"));
  } catch (err) {
    throw new Error(`Invalid TOML in ${absConfig}: ${err.message}`);
  }
  const defaults = parsed.defaults && typeof parsed.defaults === "object" ? parsed.defaults : {};
  const labelPrefix =
    typeof defaults.label_prefix === "string" && defaults.label_prefix.trim()
      ? defaults.label_prefix.trim()
      : DEFAULT_LABEL_PREFIX;
  const defaultModel =
    typeof defaults.model === "string" && defaults.model.trim()
      ? defaults.model.trim()
      : DEFAULT_MODEL;
  const defaultEffort =
    typeof defaults.effort === "string" && defaults.effort.trim()
      ? defaults.effort.trim().toLowerCase()
      : DEFAULT_EFFORT;
  if (!VALID_EFFORTS.has(defaultEffort)) {
    throw new Error(`defaults.effort must be one of ${[...VALID_EFFORTS].join(", ")}`);
  }
  const defaultTimeoutMs =
    defaults.timeout_ms === undefined
      ? DEFAULT_TIMEOUT_MS
      : parseInteger(defaults.timeout_ms, "defaults.timeout_ms");
  if (defaultTimeoutMs < 1000) {
    throw new Error("defaults.timeout_ms must be >= 1000");
  }
  const defaultAlertBoard =
    typeof defaults.alert_board === "string" && defaults.alert_board.trim()
      ? defaults.alert_board.trim()
      : DEFAULT_ALERT_BOARD;
  const retentionRuns =
    defaults.retention_runs === undefined
      ? DEFAULT_RETENTION_RUNS
      : parseInteger(defaults.retention_runs, "defaults.retention_runs");
  if (retentionRuns < 1) {
    throw new Error("defaults.retention_runs must be >= 1");
  }

  const rawJobs = Array.isArray(parsed.job) ? parsed.job : [];
  if (rawJobs.length === 0) {
    throw new Error(`No [[job]] entries defined in ${absConfig}`);
  }

  const seenIds = new Set();
  const jobs = rawJobs.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`job[${idx}] must be a table`);
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!JOB_ID_RE.test(id)) {
      throw new Error(`job[${idx}].id "${id}" must match ${JOB_ID_RE}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate job id "${id}" in ${absConfig}`);
    }
    seenIds.add(id);

    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : id;
    const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
    const repoRaw = typeof raw.repo === "string" && raw.repo.trim() ? raw.repo.trim() : "";
    if (!repoRaw) {
      throw new Error(`job "${id}": repo is required`);
    }
    const repo = resolve(expandHome(repoRaw, home));
    const worktree = raw.worktree === undefined ? true : Boolean(raw.worktree);
    const baseRef =
      typeof raw.base_ref === "string" && raw.base_ref.trim() ? raw.base_ref.trim() : "origin/main";
    const startFromOrigin = raw.start_from_origin === undefined ? true : Boolean(raw.start_from_origin);
    const initScript =
      typeof raw.init_script === "string" && raw.init_script.trim() ? raw.init_script.trim() : null;
    const keepWorktreeOnFailure = Boolean(raw.keep_worktree_on_failure);
    const model =
      typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : defaultModel;
    const effort =
      typeof raw.effort === "string" && raw.effort.trim()
        ? raw.effort.trim().toLowerCase()
        : defaultEffort;
    if (!VALID_EFFORTS.has(effort)) {
      throw new Error(`job "${id}": effort must be one of ${[...VALID_EFFORTS].join(", ")}`);
    }
    const timeoutMs =
      raw.timeout_ms === undefined
        ? defaultTimeoutMs
        : parseInteger(raw.timeout_ms, `job "${id}": timeout_ms`);
    if (timeoutMs < 1000) {
      throw new Error(`job "${id}": timeout_ms must be >= 1000`);
    }
    const alertBoard =
      typeof raw.alert_board === "string" && raw.alert_board.trim()
        ? raw.alert_board.trim()
        : defaultAlertBoard;
    const category =
      typeof raw.category === "string" && raw.category.trim() ? raw.category.trim() : "agent_ops";
    const prompt = typeof raw.prompt === "string" && raw.prompt.trim() ? raw.prompt : null;
    const promptFile =
      typeof raw.prompt_file === "string" && raw.prompt_file.trim()
        ? resolve(expandHome(raw.prompt_file.trim(), home))
        : null;
    if (!prompt && !promptFile) {
      throw new Error(`job "${id}": must specify prompt or prompt_file`);
    }
    if (prompt && promptFile) {
      throw new Error(`job "${id}": specify either prompt or prompt_file, not both`);
    }
    const systemAppend =
      typeof raw.system_append === "string" && raw.system_append.trim()
        ? raw.system_append.trim()
        : null;
    const t3SourceTaskId =
      typeof raw.t3_source_task_id === "string" && raw.t3_source_task_id.trim()
        ? raw.t3_source_task_id.trim()
        : null;
    const schedule = validateSchedule(raw.schedule, id);

    return {
      id,
      label: jobLabel(id, labelPrefix),
      title,
      enabled,
      repo,
      worktree,
      baseRef,
      startFromOrigin,
      initScript,
      keepWorktreeOnFailure,
      model,
      effort,
      timeoutMs,
      alertBoard,
      category,
      prompt,
      promptFile,
      systemAppend,
      t3SourceTaskId,
      schedule,
    };
  });

  return {
    configPath: absConfig,
    defaults: {
      labelPrefix,
      model: defaultModel,
      effort: defaultEffort,
      timeoutMs: defaultTimeoutMs,
      alertBoard: defaultAlertBoard,
      retentionRuns,
    },
    jobs,
  };
}

export function formatScheduleHuman(schedule) {
  if (schedule.type === "interval") {
    const secs = schedule.everySeconds;
    if (secs % 3600 === 0) return `every ${secs / 3600}h`;
    if (secs % 60 === 0) return `every ${secs / 60}m`;
    return `every ${secs}s`;
  }
  const hasWeekdays = Array.isArray(schedule.weekdays) && schedule.weekdays.length > 0;
  const hasDays = Array.isArray(schedule.days) && schedule.days.length > 0;
  if (hasWeekdays && hasDays) {
    throw new Error("calendar schedule cannot combine weekdays with days");
  }
  const hh = String(schedule.hour).padStart(2, "0");
  const mm = String(schedule.minute).padStart(2, "0");
  if (hasDays) {
    const label = schedule.days.length === 1 ? "day" : "days";
    return `monthly ${label} ${schedule.days.join(",")} ${hh}:${mm}`;
  }
  if (!hasWeekdays) return `daily ${hh}:${mm}`;
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return `${schedule.weekdays.map((w) => names[w] ?? String(w)).join(",")} ${hh}:${mm}`;
}

export function renderScheduleXml(schedule) {
  if (schedule.type === "interval") {
    return `\t<key>StartInterval</key>\n\t<integer>${schedule.everySeconds}</integer>`;
  }
  const hasWeekdays = Array.isArray(schedule.weekdays) && schedule.weekdays.length > 0;
  const hasDays = Array.isArray(schedule.days) && schedule.days.length > 0;
  if (hasWeekdays && hasDays) {
    throw new Error("calendar schedule cannot combine weekdays with days");
  }
  const renderDict = ({ weekday = null, day = null } = {}) => {
    const entries = [];
    if (day !== null && day !== undefined) {
      entries.push(["Day", day]);
    }
    if (weekday !== null && weekday !== undefined) {
      entries.push(["Weekday", weekday]);
    }
    entries.push(["Hour", schedule.hour], ["Minute", schedule.minute]);
    const inner = entries
      .map(([k, v]) => `\t\t<key>${k}</key>\n\t\t<integer>${v}</integer>`)
      .join("\n");
    return `\t<dict>\n${inner}\n\t</dict>`;
  };
  let slots = [{}];
  if (hasDays) {
    slots = schedule.days.map((day) => ({ day }));
  } else if (hasWeekdays) {
    slots = schedule.weekdays.map((weekday) => ({ weekday }));
  }
  if (slots.length > 1) {
    const dicts = slots
      .map((slot) =>
        renderDict(slot)
          .split("\n")
          .map((line) => `\t${line}`)
          .join("\n"),
      )
      .join("\n");
    return `\t<key>StartCalendarInterval</key>\n\t<array>\n${dicts}\n\t</array>`;
  }
  return `\t<key>StartCalendarInterval</key>\n${renderDict(slots[0])}`;
}

export function buildPlistXml({
  job,
  programArguments,
  home = homedir(),
  pathEnv = defaultSearchPath(home),
  stateDir = defaultStateDir(home),
}) {
  const logFile = join(stateDir, "logs", `${job.id}-launchd.log`);
  const argsXml = programArguments
    .map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${escapeXml(job.label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${argsXml}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>HOME</key>
\t\t<string>${escapeXml(home)}</string>
\t\t<key>PATH</key>
\t\t<string>${escapeXml(pathEnv)}</string>
\t</dict>
${renderScheduleXml(job.schedule)}
\t<key>RunAtLoad</key>
\t<false/>
\t<key>ProcessType</key>
\t<string>Standard</string>
\t<key>StandardOutPath</key>
\t<string>${escapeXml(logFile)}</string>
\t<key>StandardErrorPath</key>
\t<string>${escapeXml(logFile)}</string>
</dict>
</plist>
`;
}

export function defaultProgramArguments({
  jobId,
  configPath,
  launcher = null,
  home = homedir(),
  bunBin = join(home, ".bun", "bin", "bun"),
  scriptPath = join(home, ".config", "gemini", "bin", "agent-schedule.js"),
}) {
  if (launcher) {
    return [resolve(expandHome(launcher, home)), "run", jobId, "--config", configPath];
  }
  return [bunBin, scriptPath, "run", jobId, "--config", configPath];
}

export function loadState(stateDir) {
  const file = join(stateDir, "state.json");
  if (!existsSync(file)) return { jobs: {} };
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && data.jobs && typeof data.jobs === "object"
      ? data
      : { jobs: {} };
  } catch {
    return { jobs: {} };
  }
}

export function saveState(stateDir, state) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = join(stateDir, "state.json");
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function appendEvent(stateDir, event) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  appendFileSync(join(stateDir, "events.jsonl"), `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function acquireLock(stateDir, jobId, { nowIso = new Date().toISOString(), pid = process.pid } = {}) {
  const lockDir = join(stateDir, "locks");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const lockPath = join(lockDir, `${jobId}.lock`);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify({ pid, job_id: jobId, acquired_at: nowIso })}\n`);
      } finally {
        closeSync(fd);
      }
      return {
        acquired: true,
        lockPath,
        release() {
          try {
            const current = JSON.parse(readFileSync(lockPath, "utf8"));
            if (current.pid === pid) unlinkSync(lockPath);
          } catch {
            // Already removed or unreadable
          }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let holder = null;
      try {
        holder = JSON.parse(readFileSync(lockPath, "utf8"));
      } catch {
        // Corrupt or empty lock file; treat as stale if second attempt fails.
      }
      if (holder && Number.isInteger(holder.pid) && isPidAlive(holder.pid)) {
        return { acquired: false, lockPath, holder };
      }
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
  return { acquired: false, lockPath, holder: null };
}

function defaultExecSync(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...opts,
  });
}

function resolveBin(name, { home = homedir(), env = process.env, explicit = null } = {}) {
  if (explicit) return explicit;
  const candidates = [
    join(home, ".cargo", "bin", name),
    join(home, ".local", "bin", name),
    join(home, ".bun", "bin", name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    `/bin/${name}`,
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const which = spawnSync("/usr/bin/which", [name], {
    encoding: "utf8",
    env: { ...env, PATH: defaultSearchPath(home) },
  });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  return null;
}

export function parseCreatedAskId(stdout) {
  const lines = String(stdout || "").trim().split("\n").reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (Number.isInteger(obj?.id) && obj.id > 0) return obj.id;
      if (Number.isInteger(obj?.ask?.id) && obj.ask.id > 0) return obj.ask.id;
    } catch {}
  }
  return null;
}

function runBoardCommand({ boardBin, agent, subArgs, env, execSyncImpl = defaultExecSync }) {
  let res = execSyncImpl(boardBin, ["--agent", agent, "--register", ...subArgs], {
    env,
    timeout: 30_000,
  });
  if (res.status !== 0 && /already\s+registered/i.test(`${res.stderr || ""}\n${res.stdout || ""}`)) {
    res = execSyncImpl(boardBin, ["--agent", agent, ...subArgs], {
      env,
      timeout: 30_000,
    });
  }
  return res;
}

export function withdrawBoardAsk({
  boardBin,
  agent,
  askId,
  env,
  execSyncImpl = defaultExecSync,
}) {
  if (!boardBin || !askId) return { ok: true, error: null };
  const res = runBoardCommand({
    boardBin,
    agent,
    subArgs: ["withdraw", "--json", String(askId)],
    env,
    execSyncImpl,
  });
  if (res.status === 0) return { ok: true, error: null };
  const detail = `${res.stderr || ""}\n${res.stdout || ""}`.trim();
  if (BOARD_ALREADY_CLOSED_RE.test(detail)) return { ok: true, error: null };
  return { ok: false, error: `board withdraw ${askId} exit ${res.status}: ${detail.slice(0, 300)}` };
}

export function sendMacNotification({
  title,
  message,
  osascriptBin = "/usr/bin/osascript",
  execSyncImpl = defaultExecSync,
}) {
  if (!osascriptBin || !existsSync(osascriptBin)) return null;
  const res = execSyncImpl(
    osascriptBin,
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 1 of argv) with title (item 2 of argv)",
      "-e",
      "end run",
      message.slice(0, 220),
      title.slice(0, 120),
    ],
    { timeout: 10_000 },
  );
  if (res.status === 0) return null;
  return `osascript exit ${res.status}: ${(res.stderr || "").trim().slice(0, 200)}`;
}

export function deliverFailureAlert({
  job,
  host,
  boardAgent,
  previousAskId,
  consecutiveFailures,
  status,
  errorSummary,
  artifactPath,
  boardBin,
  osascriptBin = "/usr/bin/osascript",
  env,
  execSyncImpl = defaultExecSync,
}) {
  const title = `Schedule failed: ${job.id} (${host})`;
  const body =
    `Scheduled job "${job.title}" (${job.label}) failed on ${host} ` +
    `(${status}, consecutive failures: ${consecutiveFailures}).\n` +
    `Error: ${String(errorSummary || "unknown error").slice(0, 400)}\n` +
    `Artifact: ${artifactPath}\n` +
    `Reason: only-me (inspect failure log or rerun \`agent-schedule run ${job.id}\`).`;

  const notifyError = sendMacNotification({
    title,
    message: `${status}: ${String(errorSummary || "check logs").slice(0, 160)}`,
    osascriptBin,
    execSyncImpl,
  });

  if (!boardBin) {
    return { askId: previousAskId ?? null, notifyError, boardError: "board binary not found" };
  }
  if (previousAskId) {
    withdrawBoardAsk({ boardBin, agent: boardAgent, askId: previousAskId, env, execSyncImpl });
  }
  const res = runBoardCommand({
    boardBin,
    agent: boardAgent,
    subArgs: [
      "ask",
      "--board",
      job.alertBoard,
      "--kind",
      "action",
      "--option",
      "Acknowledge",
      "--json",
      "--",
      body.slice(0, 1800),
    ],
    env,
    execSyncImpl,
  });
  if (res.status === 0) {
    const askId = parseCreatedAskId(res.stdout);
    if (askId) return { askId, notifyError, boardError: null };
    return {
      askId: null,
      notifyError,
      boardError: `board ask printed no id: ${(res.stdout || "").trim().slice(0, 200)}`,
    };
  }
  const detail = `${res.stderr || ""}\n${res.stdout || ""}`.trim().slice(0, 300);
  return {
    askId: previousAskId ?? null,
    notifyError,
    boardError: `board ask exit ${res.status}: ${detail}`,
  };
}

function defaultSleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (typeof Bun !== "undefined" && typeof Bun.sleepSync === "function") {
    Bun.sleepSync(ms);
    return;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(ms));
}

export function isTransientGitFetchError(res) {
  if (!res || res.status === 0) return false;
  if (res.error?.code === "ETIMEDOUT") return false;
  const output = `${res.stderr || ""}\n${res.stdout || ""}\n${res.error?.message || ""}`;
  return TRANSIENT_GIT_FETCH_ERROR_RE.test(output);
}

export function fetchOriginBranchWithRetry({
  git,
  repo,
  branchName,
  retryBackoffsMs = GIT_FETCH_RETRY_BACKOFFS_MS,
  sleepSyncImpl = defaultSleepSync,
  logStderr = (line) => process.stderr.write(`${line}\n`),
}) {
  const backoffs = Array.isArray(retryBackoffsMs) ? retryBackoffsMs : GIT_FETCH_RETRY_BACKOFFS_MS;
  const maxAttempts = backoffs.length + 1;
  const retries = [];
  let attempt = 1;
  let fetchRes = git(["fetch", "--quiet", "origin", branchName]);

  for (const delayMs of backoffs) {
    if (fetchRes.status === 0 || !isTransientGitFetchError(fetchRes)) {
      break;
    }
    const detail = (fetchRes.stderr || fetchRes.stdout || fetchRes.error?.message || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 300);
    retries.push({
      attempt,
      exit_code: fetchRes.status ?? null,
      delay_ms: delayMs,
      error: detail,
    });
    const delaySec = delayMs % 1000 === 0 ? String(delayMs / 1000) : (delayMs / 1000).toFixed(1);
    logStderr(
      `[agent-schedule] git fetch origin ${branchName} failed in ${repo} ` +
        `(attempt ${attempt}/${maxAttempts}, transient): ${detail || `exit ${fetchRes.status}`}; ` +
        `retrying in ${delaySec}s`,
    );
    if (delayMs > 0) {
      sleepSyncImpl(delayMs);
    }
    attempt += 1;
    fetchRes = git(["fetch", "--quiet", "origin", branchName]);
  }

  return {
    fetchRes,
    attempts: attempt,
    retries,
  };
}

export function prepareWorktree({
  job,
  runId,
  stateDir,
  env,
  execSyncImpl = defaultExecSync,
  fetchRetryBackoffsMs = GIT_FETCH_RETRY_BACKOFFS_MS,
  sleepSyncImpl = defaultSleepSync,
  logStderr = (line) => process.stderr.write(`${line}\n`),
}) {
  if (!job.worktree) {
    if (!existsSync(job.repo)) {
      throw new Error(`Workspace directory does not exist: ${job.repo}`);
    }
    return {
      workDir: job.repo,
      createdWorktree: false,
      resolvedCommit: null,
      fetchAttempts: 0,
      fetchRetries: [],
      cleanup() {},
    };
  }
  if (!existsSync(job.repo)) {
    throw new Error(`Git repository does not exist: ${job.repo}`);
  }

  const worktreesRoot = join(stateDir, "worktrees");
  mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 });
  const wtDir = join(worktreesRoot, `${job.id}-${runId}`);

  const git = (args, opts = {}) =>
    execSyncImpl("git", ["-C", job.repo, ...args], { env, timeout: 120_000, ...opts });

  let targetRef = job.baseRef;
  let fetchAttempts = 0;
  let fetchRetries = [];
  const throwWithFetchMeta = (message) => {
    const err = new Error(message);
    err.fetchAttempts = fetchAttempts;
    err.fetchRetries = fetchRetries;
    throw err;
  };
  if (job.startFromOrigin) {
    const remoteCheck = git(["remote", "get-url", "origin"]);
    if (remoteCheck.status === 0) {
      const branchName = targetRef.startsWith("origin/") ? targetRef.slice("origin/".length) : targetRef;
      const fetched = fetchOriginBranchWithRetry({
        git,
        repo: job.repo,
        branchName,
        retryBackoffsMs: fetchRetryBackoffsMs,
        sleepSyncImpl,
        logStderr,
      });
      fetchAttempts = fetched.attempts;
      fetchRetries = fetched.retries;
      const { fetchRes } = fetched;
      if (fetchRes.status !== 0 && targetRef.startsWith("origin/")) {
        const detail = (fetchRes.stderr || fetchRes.stdout || fetchRes.error?.message || "").trim();
        const attemptSuffix = fetchAttempts > 1 ? ` after ${fetchAttempts} attempts` : "";
        throwWithFetchMeta(
          `git fetch origin ${branchName} failed in ${job.repo}${attemptSuffix}: ${detail}`,
        );
      }
      if (!targetRef.startsWith("origin/")) {
        const originCandidate = `origin/${branchName}`;
        const verifyOrigin = git(["rev-parse", "--verify", "--quiet", originCandidate]);
        if (verifyOrigin.status === 0) {
          targetRef = originCandidate;
        }
      }
    } else if (targetRef.startsWith("origin/")) {
      throw new Error(`Repository ${job.repo} has no 'origin' remote required by base_ref=${targetRef}`);
    }
  }

  const revRes = git(["rev-parse", "--verify", `${targetRef}^{commit}`]);
  if (revRes.status !== 0) {
    throwWithFetchMeta(
      `Cannot resolve base_ref "${targetRef}" in ${job.repo}: ${(revRes.stderr || revRes.stdout || "").trim()}`,
    );
  }
  const resolvedCommit = revRes.stdout.trim();

  const addRes = git(["worktree", "add", "--detach", wtDir, resolvedCommit]);
  if (addRes.status !== 0) {
    throwWithFetchMeta(
      `git worktree add failed in ${job.repo}: ${(addRes.stderr || addRes.stdout || "").trim()}`,
    );
  }

  const cleanup = () => {
    try {
      git(["worktree", "remove", "--force", wtDir], { timeout: 60_000 });
    } catch {}
    try {
      rmSync(wtDir, { recursive: true, force: true });
    } catch {}
    try {
      git(["worktree", "prune"], { timeout: 30_000 });
    } catch {}
  };

  if (job.initScript) {
    const initRes = execSyncImpl("/bin/sh", ["-c", job.initScript], {
      cwd: wtDir,
      env,
      timeout: 300_000,
    });
    if (initRes.status !== 0) {
      if (!job.keepWorktreeOnFailure) cleanup();
      throwWithFetchMeta(
        `init_script "${job.initScript}" failed (exit ${initRes.status}): ${(initRes.stderr || initRes.stdout || "").trim().slice(-500)}`,
      );
    }
  }

  return {
    workDir: wtDir,
    createdWorktree: true,
    resolvedCommit,
    fetchAttempts,
    fetchRetries,
    cleanup,
  };
}

export function buildHeadlessSystemPrompt({ job, boardAgent, workDir }) {
  const parts = [
    `Native macOS LaunchAgent scheduled run: label=${job.label}, job_id=${job.id}, model=${job.model}, effort=${job.effort}, board_agent=${boardAgent}, cwd=${workDir}.`,
    `This run executes headlessly via agy-run outside T3 Code:`,
    `- Skip any T3-only self-settle step (such as t3_thread_organize) because there is no T3 thread to settle.`,
    `- If the routine references T3 MCP tools (such as t3_environment_links or t3_thread_list) that are absent in this headless session, rely on ~/.local/state/fleet-profiler/latest.md, \`board runs\`, and read-only local/SSH probes instead; note any unavailable T3-only check briefly without failing the run.`,
    `- Never edit shared main checkouts directly; work inside your assigned worktree (${workDir}) unless a prompt step explicitly specifies an allowed ff-merge/read-only path.`,
    `- End with a concise structured report (including an \`Open items:\` line when board actions apply).`,
  ];
  if (job.systemAppend) {
    parts.push(job.systemAppend);
  }
  return parts.join("\n");
}

function resolveAgyRunCommand({ home = homedir(), env = process.env, explicit = null } = {}) {
  if (explicit) return { cmd: explicit, prefixArgs: [] };
  if (env.AGENT_SCHEDULE_AGY_RUN) {
    return { cmd: resolve(expandHome(env.AGENT_SCHEDULE_AGY_RUN, home)), prefixArgs: [] };
  }
  const siblingJs = join(import.meta.dir, "agy-run.js");
  if (existsSync(siblingJs)) {
    const bunBin = existsSync(join(home, ".bun", "bin", "bun"))
      ? join(home, ".bun", "bin", "bun")
      : process.execPath;
    return { cmd: bunBin, prefixArgs: [siblingJs] };
  }
  const configJs = join(home, ".config", "gemini", "bin", "agy-run.js");
  if (existsSync(configJs)) {
    const bunBin = existsSync(join(home, ".bun", "bin", "bun"))
      ? join(home, ".bun", "bin", "bun")
      : process.execPath;
    return { cmd: bunBin, prefixArgs: [configJs] };
  }
  const localBin = join(home, ".local", "bin", "agy-run");
  if (existsSync(localBin)) return { cmd: localBin, prefixArgs: [] };
  throw new Error("Could not locate agy-run (~/.config/gemini/bin/agy-run.js or ~/.local/bin/agy-run)");
}

export function spawnAgyRunAsync({
  cmd,
  args,
  cwd,
  env,
  promptText,
  timeoutMs,
}) {
  return new Promise((resolveDone) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const proc = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Give agy-run 30s grace beyond its own --timeout so it can flush partial output and clean up.
    const hardTimer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }, 3000).unref();
    }, timeoutMs + 30_000);

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 256 * 1024) stderr = stderr.slice(-256 * 1024);
    });
    proc.stdin.on("error", () => {});

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolveDone(result);
    };

    proc.on("error", (err) => {
      finish({ code: 1, signal: null, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });
    proc.on("close", (code, signal) => {
      finish({
        code: timedOut ? AGY_TIMEOUT_EXIT_CODE : code ?? 1,
        signal,
        stdout,
        stderr,
        timedOut: timedOut || code === AGY_TIMEOUT_EXIT_CODE,
      });
    });

    proc.stdin.write(promptText);
    proc.stdin.end();
  });
}

function parseAgyJsonOutput(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split("\n").reverse();
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      try {
        return JSON.parse(s);
      } catch {}
    }
    return null;
  }
}

function pruneOldArtifacts(runDir, keep) {
  if (!existsSync(runDir)) return;
  const files = readdirSync(runDir)
    .filter((f) => f.endsWith(".json") && f !== "latest.json")
    .sort();
  const excess = files.length - keep;
  for (let i = 0; i < excess; i++) {
    try {
      unlinkSync(join(runDir, files[i]));
    } catch {}
  }
}

export function isSafeConversationId(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return false;
  return true;
}

export function isSafePathSegment(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return false;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return false;
  return true;
}

/**
 * Resolve exact lossless Antigravity CLI transcript paths (`transcript_full.jsonl` / `transcript.jsonl`)
 * for a conversation_id, preferring `transcript_full.jsonl` when present so audits have zero truncation.
 */
export function resolveTranscriptPaths(home, conversationId, explicit = {}) {
  const pickExisting = (candidate) =>
    typeof candidate === "string" && candidate.trim() && existsSync(candidate.trim())
      ? candidate.trim()
      : null;

  let transcriptFullPath = pickExisting(explicit?.transcript_full_path);
  let transcriptCompactPath = pickExisting(explicit?.transcript_compact_path);
  let explicitPrimary =
    typeof explicit?.transcript_path === "string" && explicit.transcript_path.trim()
      ? explicit.transcript_path.trim()
      : null;

  if (home && isSafeConversationId(conversationId)) {
    const brainRoot = resolve(home, ".gemini", "antigravity-cli", "brain");
    const sessionDir = resolve(brainRoot, conversationId.trim());
    if (dirname(sessionDir) === brainRoot) {
      const logsDir = join(sessionDir, ".system_generated", "logs");
      const fullCandidate = join(logsDir, "transcript_full.jsonl");
      const compactCandidate = join(logsDir, "transcript.jsonl");
      if (!transcriptFullPath && existsSync(fullCandidate)) {
        transcriptFullPath = fullCandidate;
      }
      if (!transcriptCompactPath && existsSync(compactCandidate)) {
        transcriptCompactPath = compactCandidate;
      }
    }
  }

  if (explicitPrimary) {
    if (!transcriptFullPath && explicitPrimary.endsWith("transcript_full.jsonl") && existsSync(explicitPrimary)) {
      transcriptFullPath = explicitPrimary;
    } else if (!transcriptCompactPath && explicitPrimary.endsWith("transcript.jsonl") && existsSync(explicitPrimary)) {
      transcriptCompactPath = explicitPrimary;
    }
  }

  const transcriptPath =
    transcriptFullPath ||
    transcriptCompactPath ||
    (explicitPrimary && existsSync(explicitPrimary) ? explicitPrimary : explicitPrimary);

  return {
    transcriptPath: transcriptPath || null,
    transcriptFullPath: transcriptFullPath || null,
    transcriptCompactPath: transcriptCompactPath || null,
  };
}

export function listJobRuns(stateDir, jobId) {
  if (!isSafePathSegment(jobId)) {
    throw new Error(`Invalid job id "${jobId}"`);
  }
  const runDir = join(stateDir, "runs", jobId);
  if (!existsSync(runDir)) return [];
  return readdirSync(runDir)
    .filter((f) => f.endsWith(".json") && f !== "latest.json")
    .map((f) => f.slice(0, -".json".length))
    .sort()
    .reverse();
}

export function loadRunArtifact(stateDir, jobId, runId = null) {
  if (!isSafePathSegment(jobId)) {
    throw new Error(`Invalid job id "${jobId}"`);
  }
  const runDir = join(stateDir, "runs", jobId);
  if (!existsSync(runDir)) {
    throw new Error(`No runs recorded for job "${jobId}" in ${runDir}`);
  }
  const availableRuns = listJobRuns(stateDir, jobId);

  let artifactPath = null;
  if (runId === null || runId === undefined || runId === "" || runId === "latest") {
    const latest = join(runDir, "latest.json");
    if (existsSync(latest)) {
      artifactPath = latest;
    } else if (availableRuns.length > 0) {
      artifactPath = join(runDir, `${availableRuns[0]}.json`);
    } else {
      throw new Error(`No run artifacts found for job "${jobId}" in ${runDir}`);
    }
  } else {
    const normalized = String(runId).trim().replace(/\.json$/, "");
    if (!isSafePathSegment(normalized)) {
      throw new Error(`Invalid run id "${runId}"`);
    }
    const exact = join(runDir, `${normalized}.json`);
    if (existsSync(exact)) {
      artifactPath = exact;
    } else {
      const matches = availableRuns.filter((id) => id.startsWith(normalized));
      if (matches.length === 1) {
        artifactPath = join(runDir, `${matches[0]}.json`);
      } else if (matches.length > 1) {
        throw new Error(
          `Ambiguous run id prefix "${runId}" for job "${jobId}": matches ${matches.slice(0, 5).join(", ")}`,
        );
      } else {
        const recent = availableRuns.slice(0, 5).join(", ") || "none";
        throw new Error(
          `Run "${runId}" not found for job "${jobId}" in ${runDir} (recent runs: ${recent})`,
        );
      }
    }
  }

  let record;
  try {
    record = JSON.parse(readFileSync(artifactPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse run artifact ${artifactPath}: ${err.message}`);
  }
  return { artifactPath, record, availableRuns };
}

export function readTranscriptEntries(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { exists: false, entries: [], parseErrors: 0 };
  }
  const raw = readFileSync(transcriptPath, "utf8");
  const entries = [];
  let parseErrors = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      parseErrors += 1;
    }
  }
  return { exists: true, entries, parseErrors };
}

export function inspectScheduledRun({
  jobId,
  runId = null,
  home = homedir(),
  env = process.env,
  stateDir = defaultStateDir(home, env),
  preferCompact = false,
}) {
  const { artifactPath, record, availableRuns } = loadRunArtifact(stateDir, jobId, runId);
  const rawConvId =
    (typeof record.conversation_id === "string" && record.conversation_id.trim()) ||
    (typeof record.session_id === "string" && record.session_id.trim()) ||
    null;
  const conversationId = rawConvId || null;
  const transcripts = resolveTranscriptPaths(home, conversationId, record);

  const selectedTranscriptPath = preferCompact
    ? transcripts.transcriptCompactPath || transcripts.transcriptPath
    : transcripts.transcriptFullPath || transcripts.transcriptPath || transcripts.transcriptCompactPath;

  const loaded = readTranscriptEntries(selectedTranscriptPath);
  const byType = {};
  let toolCalls = 0;
  let truncatedSteps = 0;
  for (const entry of loaded.entries) {
    const t = typeof entry?.type === "string" ? entry.type : "UNKNOWN";
    byType[t] = (byType[t] ?? 0) + 1;
    if (Array.isArray(entry?.tool_calls)) {
      toolCalls += entry.tool_calls.length;
    }
    if (Array.isArray(entry?.truncated_fields) && entry.truncated_fields.length > 0) {
      truncatedSteps += 1;
    }
  }

  const isFullFile = Boolean(
    selectedTranscriptPath && selectedTranscriptPath.endsWith("transcript_full.jsonl"),
  );
  const transcriptLossless = Boolean(loaded.exists && (isFullFile || truncatedSteps === 0));

  return {
    job_id: record.job_id || jobId,
    run_id: record.run_id || null,
    artifact_path: artifactPath,
    available_runs: availableRuns,
    record,
    conversation_id: conversationId,
    transcript_path: transcripts.transcriptPath,
    transcript_full_path: transcripts.transcriptFullPath,
    transcript_compact_path: transcripts.transcriptCompactPath,
    selected_transcript_path: selectedTranscriptPath,
    transcript_exists: loaded.exists,
    transcript_lossless: transcriptLossless,
    transcript_summary: {
      total_steps: loaded.entries.length,
      by_type: byType,
      tool_calls: toolCalls,
      truncated_steps: truncatedSteps,
      parse_errors: loaded.parseErrors,
    },
    transcript_entries: loaded.entries,
  };
}

export function formatInspectReport(audit, { includeThinking = true } = {}) {
  const rec = audit.record || {};
  const lines = [
    `# Scheduled Run Audit: ${rec.title || audit.job_id} (\`${audit.job_id}\`)`,
    ``,
    `- **Run ID:** \`${audit.run_id ?? "n/a"}\``,
    `- **Status:** \`${rec.status ?? "unknown"}\` (exit \`${rec.exit_code ?? "n/a"}\`)`,
    `- **Host:** \`${rec.host ?? "n/a"}\` · **Board Agent:** \`${rec.board_agent ?? "n/a"}\``,
    `- **Started:** \`${rec.started_at ?? "n/a"}\` · **Finished:** \`${rec.finished_at ?? "n/a"}\` · **Duration:** \`${typeof rec.duration_ms === "number" ? `${(rec.duration_ms / 1000).toFixed(1)}s` : "n/a"}\``,
    `- **Model:** \`${rec.model ?? "n/a"}\` (observed: \`${rec.observed_model ?? "n/a"}\`) · **Effort:** \`${rec.effort ?? "n/a"}\` (${rec.efforts ? JSON.stringify(rec.efforts) : "n/a"})`,
    `- **Repo:** \`${rec.repo ?? "n/a"}\` · **Base Ref:** \`${rec.base_ref ?? "n/a"}\` · **Commit:** \`${rec.resolved_commit ?? "n/a"}\``,
    `- **Artifact:** \`${audit.artifact_path}\``,
    `- **Conversation ID:** \`${audit.conversation_id ?? "n/a"}\``,
    `- **Transcript Path:** \`${audit.selected_transcript_path ?? audit.transcript_path ?? "n/a"}\` (${audit.transcript_exists ? (audit.transcript_lossless ? "lossless" : `compact, ${audit.transcript_summary.truncated_steps} truncated step(s)`) : "not found on disk"})`,
  ];
  if (audit.transcript_compact_path && audit.transcript_compact_path !== audit.selected_transcript_path) {
    lines.push(`- **Compact Transcript:** \`${audit.transcript_compact_path}\``);
  }
  if (rec.usage) {
    lines.push(`- **Usage:** \`${JSON.stringify(rec.usage)}\``);
  }
  if (Array.isArray(rec.git_fetch_retries) && rec.git_fetch_retries.length > 0) {
    lines.push(
      `- **Git Fetch Retries:** \`${rec.git_fetch_retries.length}\` (attempts: \`${rec.git_fetch_attempts ?? rec.git_fetch_retries.length + 1}\`)`,
    );
  }
  if (rec.error) {
    lines.push(`- **Error:** ${rec.error}`);
  }
  if (rec.alert_ask_id) {
    lines.push(`- **Open Alert Ask:** \`#${rec.alert_ask_id}\``);
  }
  if (audit.available_runs.length > 0) {
    lines.push(`- **Recent Runs (${audit.available_runs.length}):** ${audit.available_runs.slice(0, 5).map((r) => `\`${r}\``).join(", ")}`);
  }

  lines.push(``, `## Final Output`, ``, rec.stdout_text || "_(no output)_");

  if (rec.stderr_tail) {
    lines.push(``, `## Stderr Tail`, ``, "```", rec.stderr_tail, "```");
  }

  lines.push(``, `## Full Transcript`);
  if (!audit.transcript_exists) {
    lines.push(
      ``,
      audit.conversation_id
        ? `_(Transcript file not found on disk for conversation \`${audit.conversation_id}\`.)_`
        : `_(No conversation_id recorded for this run.)_`,
    );
    return `${lines.join("\n")}\n`;
  }

  const s = audit.transcript_summary;
  lines.push(
    ``,
    `Steps: ${s.total_steps} (${Object.entries(s.by_type).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}) · Tool calls: ${s.tool_calls}${s.parse_errors ? ` · Parse errors: ${s.parse_errors}` : ""}`,
  );

  for (let i = 0; i < audit.transcript_entries.length; i++) {
    const entry = audit.transcript_entries[i];
    const idx = entry.step_index ?? i;
    const type = entry.type || "UNKNOWN";
    const meta = [entry.created_at, entry.status, entry.model].filter(Boolean).join(" · ");
    lines.push(``, `### Step ${idx}: ${type}${meta ? ` (${meta})` : ""}`);

    if (entry.truncated_fields?.length) {
      lines.push(`_[compact transcript truncated fields: ${entry.truncated_fields.join(", ")}]_`);
    }

    if (type === "PLANNER_RESPONSE") {
      const tokens = [];
      if (entry.input_tokens !== undefined) tokens.push(`in=${entry.input_tokens}`);
      if (entry.output_tokens !== undefined) tokens.push(`out=${entry.output_tokens}`);
      if (entry.cache_read_tokens !== undefined) tokens.push(`cache_read=${entry.cache_read_tokens}`);
      if (tokens.length > 0) lines.push(`Tokens: ${tokens.join(", ")}`);

      if (includeThinking && typeof entry.thinking === "string" && entry.thinking.trim()) {
        lines.push(``, `#### Thinking`, ``, entry.thinking);
      }
      if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        lines.push(``, `#### Tool Calls`);
        for (const tc of entry.tool_calls) {
          const tcName = tc?.name || "unknown";
          const tcArgs = tc?.args ?? tc?.arguments ?? {};
          lines.push(``, `- **${tcName}**`, "```json", JSON.stringify(tcArgs, null, 2), "```");
        }
      }
      const body =
        typeof entry.content === "string"
          ? entry.content
          : typeof entry.response === "string"
            ? entry.response
            : "";
      if (body.trim()) {
        lines.push(``, `#### Response`, ``, body);
      }
    } else if (type === "GENERIC") {
      if (entry.exit_code !== undefined) lines.push(`Exit code: ${entry.exit_code}`);
      if (typeof entry.content === "string" && entry.content.length > 0) {
        lines.push(``, "```", entry.content, "```");
      }
    } else if (typeof entry.content === "string") {
      lines.push(``, entry.content);
    } else {
      lines.push(``, "```json", JSON.stringify(entry, null, 2), "```");
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function runScheduledJob({
  config,
  jobId,
  home = homedir(),
  env = process.env,
  stateDir = defaultStateDir(home, env),
  dryRun = false,
  noAlert = false,
  agyRunOverride = null,
  boardBinOverride = null,
  osascriptBin = "/usr/bin/osascript",
  execSyncImpl = defaultExecSync,
  spawnAgyImpl = spawnAgyRunAsync,
  nowFn = () => new Date(),
  fetchRetryBackoffsMs = GIT_FETCH_RETRY_BACKOFFS_MS,
  sleepSyncImpl = defaultSleepSync,
  logStderr = (line) => process.stderr.write(`${line}\n`),
}) {
  const job = config.jobs.find((j) => j.id === jobId);
  if (!job) {
    throw new Error(`Unknown job id "${jobId}". Known jobs: ${config.jobs.map((j) => j.id).join(", ")}`);
  }

  const startedDate = nowFn();
  const startedAt = startedDate.toISOString();
  const stamp = startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const runId = `${stamp}-${randomBytes(3).toString("hex")}`;
  const host = hostId(env);
  const boardAgent = buildBoardAgent(job.id, env);

  const promptText = job.prompt ?? readFileSync(job.promptFile, "utf8");
  if (!promptText.trim()) {
    throw new Error(`job "${job.id}": resolved prompt is empty`);
  }

  if (dryRun) {
    return {
      dryRun: true,
      jobId: job.id,
      label: job.label,
      boardAgent,
      repo: job.repo,
      worktree: job.worktree,
      baseRef: job.baseRef,
      model: job.model,
      effort: job.effort,
      timeoutMs: job.timeoutMs,
      promptChars: promptText.length,
    };
  }

  const lock = acquireLock(stateDir, job.id, { nowIso: startedAt });
  if (!lock.acquired) {
    appendEvent(stateDir, {
      at: startedAt,
      event: "skipped_overlap",
      job_id: job.id,
      label: job.label,
      host,
      board_agent: boardAgent,
      holder_pid: lock.holder?.pid ?? null,
      holder_acquired_at: lock.holder?.acquired_at ?? null,
    });
    return {
      status: "skipped_overlap",
      exitCode: 0,
      jobId: job.id,
      holder: lock.holder,
    };
  }

  try {
    const runDir = join(stateDir, "runs", job.id);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const artifactPath = join(runDir, `${runId}.json`);
    const latestJsonPath = join(runDir, "latest.json");
    const latestMdPath = join(runDir, "latest.md");

    const boardBin = resolveBin("board", { home, env, explicit: boardBinOverride });
    const childEnv = cleanRuntimeEnv(env, { home, boardAgent });

    // Pre-register the job's script board agent so board CLI/MCP inside agy-run resolve cleanly.
    if (boardBin) {
      runBoardCommand({
        boardBin,
        agent: boardAgent,
        subArgs: ["status"],
        env: childEnv,
        execSyncImpl,
      });
    }

    let wt = null;
    let gitFetchAttempts = 0;
    let gitFetchRetries = [];
    let status = "failed";
    let exitCode = 1;
    let errorSummary = null;
    let agyParsed = null;
    let stderrTail = "";
    let stdoutText = "";

    try {
      wt = prepareWorktree({
        job,
        runId,
        stateDir,
        env: childEnv,
        execSyncImpl,
        fetchRetryBackoffsMs,
        sleepSyncImpl,
        logStderr,
      });
      gitFetchAttempts = wt.fetchAttempts ?? 0;
      gitFetchRetries = wt.fetchRetries ?? [];

      const { cmd, prefixArgs } = resolveAgyRunCommand({ home, env, explicit: agyRunOverride });
      const systemPrompt = buildHeadlessSystemPrompt({ job, boardAgent, workDir: wt.workDir });
      const agyArgs = [
        ...prefixArgs,
        "--model",
        job.model,
        "--effort",
        job.effort,
        "--full-access",
        "--output-format",
        "json",
        "--timeout",
        String(job.timeoutMs),
        "--cwd",
        wt.workDir,
        "--system",
        systemPrompt,
      ];

      const res = await spawnAgyImpl({
        cmd,
        args: agyArgs,
        cwd: wt.workDir,
        env: childEnv,
        promptText,
        timeoutMs: job.timeoutMs,
      });

      stderrTail = String(res.stderr || "").trim().slice(-2000);
      agyParsed = parseAgyJsonOutput(res.stdout);

      if (res.timedOut || res.code === AGY_TIMEOUT_EXIT_CODE) {
        status = "timeout";
        exitCode = AGY_TIMEOUT_EXIT_CODE;
        errorSummary = stderrTail || `agy-run timed out after ${job.timeoutMs}ms`;
      } else if (res.code !== 0 || !agyParsed || agyParsed.is_error) {
        status = "failed";
        exitCode = res.code && res.code !== 0 ? res.code : 1;
        errorSummary =
          (agyParsed && typeof agyParsed.error === "string" && agyParsed.error) ||
          stderrTail ||
          `agy-run exited ${res.code} without valid success JSON`;
      } else {
        status = "ok";
        exitCode = 0;
        stdoutText = typeof agyParsed.text === "string" ? agyParsed.text : "";
      }
    } catch (err) {
      status = "failed";
      exitCode = 1;
      errorSummary = err?.message || String(err);
      if (Number.isInteger(err?.fetchAttempts)) {
        gitFetchAttempts = err.fetchAttempts;
      }
      if (Array.isArray(err?.fetchRetries)) {
        gitFetchRetries = err.fetchRetries;
      }
    } finally {
      if (wt && wt.createdWorktree) {
        if (status === "ok" || !job.keepWorktreeOnFailure) {
          wt.cleanup();
        }
      }
    }

    const finishedDate = nowFn();
    const finishedAt = finishedDate.toISOString();
    const durationMs = Math.max(0, finishedDate.getTime() - startedDate.getTime());

    const state = loadState(stateDir);
    const prev = state.jobs[job.id] || {};
    const previousAskId = prev.open_ask_id ?? null;

    let alertAskId = previousAskId;
    let alertError = null;
    let notifyError = null;
    let alertWithdrawn = false;
    const consecutiveFailures = status === "ok" ? 0 : (prev.consecutive_failures || 0) + 1;

    if (status === "ok") {
      if (previousAskId && !noAlert && boardBin) {
        const wd = withdrawBoardAsk({
          boardBin,
          agent: boardAgent,
          askId: previousAskId,
          env: childEnv,
          execSyncImpl,
        });
        if (wd.ok) {
          alertAskId = null;
          alertWithdrawn = true;
        } else {
          alertError = wd.error;
        }
      } else if (previousAskId) {
        alertAskId = null;
      }
    } else if (!noAlert) {
      const alertRes = deliverFailureAlert({
        job,
        host,
        boardAgent,
        previousAskId,
        consecutiveFailures,
        status,
        errorSummary,
        artifactPath,
        boardBin,
        osascriptBin,
        env: childEnv,
        execSyncImpl,
      });
      alertAskId = alertRes.askId;
      alertError = alertRes.boardError;
      notifyError = alertRes.notifyError;
    }

    const stderrConvMatch = /\(conversation_id=([^)\s]+)\)/.exec(stderrTail);
    const stderrConvId =
      stderrConvMatch && isSafeConversationId(stderrConvMatch[1]) ? stderrConvMatch[1] : null;
    const rawConversationId =
      (typeof agyParsed?.conversation_id === "string" && agyParsed.conversation_id.trim()) ||
      (typeof agyParsed?.session_id === "string" && agyParsed.session_id.trim()) ||
      stderrConvId ||
      null;
    const conversationId = rawConversationId || null;
    const transcripts = resolveTranscriptPaths(home, conversationId, agyParsed || {});

    const record = {
      run_id: runId,
      job_id: job.id,
      label: job.label,
      title: job.title,
      host,
      board_agent: boardAgent,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      status,
      exit_code: exitCode,
      model: agyParsed?.model ?? job.model,
      observed_model: agyParsed?.observed_model ?? null,
      effort: agyParsed?.effort ?? job.effort,
      efforts: agyParsed?.efforts ?? null,
      num_turns: agyParsed?.num_turns ?? null,
      usage: agyParsed?.usage ?? null,
      session_id: conversationId,
      conversation_id: conversationId,
      transcript_path: transcripts.transcriptPath,
      transcript_full_path: transcripts.transcriptFullPath,
      transcript_compact_path: transcripts.transcriptCompactPath,
      repo: job.repo,
      base_ref: job.baseRef,
      resolved_commit: wt?.resolvedCommit ?? null,
      worktree_dir: wt?.workDir ?? null,
      git_fetch_attempts: gitFetchAttempts,
      git_fetch_retries: gitFetchRetries,
      t3_source_task_id: job.t3SourceTaskId,
      stdout_text: stdoutText,
      stderr_tail: stderrTail,
      error: errorSummary,
      consecutive_failures: consecutiveFailures,
      alert_ask_id: alertAskId,
      alert_withdrawn: alertWithdrawn,
      alert_error: alertError,
      notify_error: notifyError,
    };

    writeFileSync(artifactPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    const latestTmp = `${latestJsonPath}.${process.pid}.tmp`;
    writeFileSync(latestTmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(latestTmp, latestJsonPath);

    const mdLines = [
      `# ${job.title} (\`${job.id}\`)`,
      ``,
      `- **Status:** \`${status}\` (exit \`${exitCode}\`)`,
      `- **Started:** \`${startedAt}\` · **Duration:** \`${(durationMs / 1000).toFixed(1)}s\``,
      `- **Model:** \`${record.model}\` (observed: \`${record.observed_model ?? "n/a"}\`) · **Effort:** \`${record.effort}\` (${record.efforts ? JSON.stringify(record.efforts) : "n/a"})`,
      `- **Commit:** \`${record.resolved_commit ?? "n/a"}\` · **Board Agent:** \`${boardAgent}\``,
      `- **Conversation:** \`${record.conversation_id ?? "n/a"}\``,
      `- **Transcript:** \`${record.transcript_path ?? "n/a"}\``,
      `- **Artifact:** \`${artifactPath}\``,
    ];
    if (gitFetchRetries.length > 0) {
      mdLines.push(`- **Git Fetch Retries:** \`${gitFetchRetries.length}\` (attempts: \`${gitFetchAttempts}\`)`);
    }
    if (errorSummary) mdLines.push(`- **Error:** ${errorSummary}`);
    if (alertAskId) mdLines.push(`- **Open Alert Ask:** \`#${alertAskId}\``);
    mdLines.push(``, `## Output`, ``, stdoutText || "_(no output)_", ``);
    writeFileSync(latestMdPath, mdLines.join("\n"), { mode: 0o600 });

    pruneOldArtifacts(runDir, config.defaults.retentionRuns);

    appendEvent(stateDir, {
      at: finishedAt,
      event: status === "ok" ? "run_succeeded" : "run_failed",
      run_id: runId,
      job_id: job.id,
      label: job.label,
      host,
      board_agent: boardAgent,
      status,
      exit_code: exitCode,
      duration_ms: durationMs,
      model: record.model,
      observed_model: record.observed_model,
      effort: record.effort,
      efforts: record.efforts,
      num_turns: record.num_turns,
      conversation_id: record.conversation_id,
      transcript_path: record.transcript_path,
      transcript_full_path: record.transcript_full_path,
      transcript_compact_path: record.transcript_compact_path,
      consecutive_failures: consecutiveFailures,
      git_fetch_attempts: gitFetchAttempts,
      git_fetch_retry_count: gitFetchRetries.length,
      artifact: artifactPath,
      error: errorSummary ? errorSummary.slice(0, 300) : null,
      alert_ask_id: alertAskId,
      alert_withdrawn: alertWithdrawn,
      alert_error: alertError,
    });

    state.jobs[job.id] = {
      label: job.label,
      last_run_id: runId,
      last_status: status,
      last_exit_code: exitCode,
      last_run_at: finishedAt,
      last_success_at: status === "ok" ? finishedAt : (prev.last_success_at ?? null),
      last_duration_ms: durationMs,
      last_model: record.model,
      last_observed_model: record.observed_model,
      last_effort: record.effort,
      last_efforts: record.efforts,
      last_conversation_id: record.conversation_id,
      last_transcript_path: record.transcript_path,
      last_transcript_full_path: record.transcript_full_path,
      last_transcript_compact_path: record.transcript_compact_path,
      last_artifact: artifactPath,
      last_error: errorSummary ? errorSummary.slice(0, 300) : null,
      consecutive_failures: consecutiveFailures,
      open_ask_id: alertAskId,
    };
    saveState(stateDir, state);

    return {
      status,
      exitCode,
      jobId: job.id,
      artifactPath,
      record,
    };
  } finally {
    lock.release();
  }
}

function launchdDomain() {
  return `gui/${userInfo().uid}`;
}

function runLaunchctl(args, { env = process.env, execSyncImpl = defaultExecSync } = {}) {
  const bin = env.AGENT_SCHEDULE_LAUNCHCTL || "/bin/launchctl";
  return execSyncImpl(bin, args, { env, timeout: 30_000 });
}

export function installJobs({
  config,
  jobIds = null,
  launcher = null,
  prune = false,
  dryRun = false,
  home = homedir(),
  env = process.env,
  stateDir = defaultStateDir(home, env),
  execSyncImpl = defaultExecSync,
}) {
  const selected = jobIds?.length
    ? config.jobs.filter((j) => jobIds.includes(j.id))
    : config.jobs;
  if (jobIds?.length && selected.length !== jobIds.length) {
    const known = new Set(config.jobs.map((j) => j.id));
    const missing = jobIds.filter((id) => !known.has(id));
    throw new Error(`Unknown job id(s): ${missing.join(", ")}`);
  }

  const agentsDir = defaultLaunchAgentsDir(home, env);
  const logsDir = join(stateDir, "logs");
  const domain = launchdDomain();
  const pathEnv = defaultSearchPath(home);
  const results = [];

  for (const job of selected) {
    const plistPath = plistPathForLabel(job.label, { home, env });
    if (!job.enabled) {
      if (prune && !dryRun) {
        runLaunchctl(["bootout", `${domain}/${job.label}`], { env, execSyncImpl });
        rmSync(plistPath, { force: true });
      }
      results.push({ jobId: job.id, label: job.label, action: prune ? "uninstalled_disabled" : "skipped_disabled", plistPath });
      continue;
    }

    const programArguments = defaultProgramArguments({
      jobId: job.id,
      configPath: config.configPath,
      launcher,
      home,
    });
    const xml = buildPlistXml({ job, programArguments, home, pathEnv, stateDir });

    if (!dryRun) {
      mkdirSync(agentsDir, { recursive: true });
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      runLaunchctl(["bootout", `${domain}/${job.label}`], { env, execSyncImpl });
      writeFileSync(plistPath, xml, { mode: 0o644 });
      const boot = runLaunchctl(["bootstrap", domain, plistPath], { env, execSyncImpl });
      if (boot.status !== 0) {
        throw new Error(
          `launchctl bootstrap ${plistPath} failed (exit ${boot.status}): ${(boot.stderr || boot.stdout || "").trim()}`,
        );
      }
    }
    results.push({
      jobId: job.id,
      label: job.label,
      action: dryRun ? "would_install" : "installed",
      plistPath,
      schedule: formatScheduleHuman(job.schedule),
      xml: dryRun ? xml : undefined,
    });
  }
  return results;
}

export function uninstallJobs({
  config,
  jobIds = null,
  home = homedir(),
  env = process.env,
  execSyncImpl = defaultExecSync,
}) {
  const selected = jobIds?.length
    ? config.jobs.filter((j) => jobIds.includes(j.id))
    : config.jobs;
  const domain = launchdDomain();
  const results = [];
  for (const job of selected) {
    const plistPath = plistPathForLabel(job.label, { home, env });
    runLaunchctl(["bootout", `${domain}/${job.label}`], { env, execSyncImpl });
    rmSync(plistPath, { force: true });
    results.push({ jobId: job.id, label: job.label, plistPath, action: "uninstalled" });
  }
  return results;
}

export function collectStatus({
  config,
  home = homedir(),
  env = process.env,
  stateDir = defaultStateDir(home, env),
  execSyncImpl = defaultExecSync,
}) {
  const state = loadState(stateDir);
  const domain = launchdDomain();
  return config.jobs.map((job) => {
    const plistPath = plistPathForLabel(job.label, { home, env });
    const plistExists = existsSync(plistPath);
    const lc = runLaunchctl(["print", `${domain}/${job.label}`], { env, execSyncImpl });
    const loaded = lc.status === 0;
    const jobState = state.jobs[job.id] || null;
    return {
      id: job.id,
      label: job.label,
      title: job.title,
      enabled: job.enabled,
      schedule: formatScheduleHuman(job.schedule),
      repo: job.repo,
      model: job.model,
      effort: job.effort,
      plistPath,
      plistExists,
      loaded,
      lastStatus: jobState?.last_status ?? "never",
      lastRunAt: jobState?.last_run_at ?? null,
      lastObservedModel: jobState?.last_observed_model ?? null,
      lastEfforts: jobState?.last_efforts ?? null,
      lastConversationId: jobState?.last_conversation_id ?? null,
      lastTranscriptPath: jobState?.last_transcript_path ?? null,
      consecutiveFailures: jobState?.consecutive_failures ?? 0,
      openAskId: jobState?.open_ask_id ?? null,
      lastArtifact: jobState?.last_artifact ?? null,
    };
  });
}

const USAGE = `Usage: agent-schedule <command> [options]

Commands:
  validate               Validate TOML schedule config, repos, and prompt files
  list                   List configured jobs and schedules
  status                 Show LaunchAgent installation/load state and last run telemetry
  install                Generate LaunchAgent plists and load enabled jobs with launchctl
  uninstall              Unload and remove LaunchAgent plists
  run <job-id>           Execute one scheduled job in a fresh worktree via agy-run
  inspect <job-id>       Audit a scheduled run with lossless agy transcript and metadata

Options:
  --config <path>        Path to schedules.toml (default: ~/.local/share/agent-schedules/schedules.toml)
  --state-dir <path>     State/logs directory (default: ~/.local/state/agent-schedules)
  --job <id>             Target specific job id (repeatable for install/uninstall)
  --run <id>             Run id (or unique prefix) to inspect (default: latest)
  --compact              For inspect, read compact transcript.jsonl instead of transcript_full.jsonl
  --no-thinking          For inspect, omit model thinking blocks from human-readable output
  --launcher <path>      Optional launcher executable for plist ProgramArguments
  --prune                During install, uninstall LaunchAgents for enabled=false jobs
  --dry-run              Preview without mutating LaunchAgents or invoking agy-run
  --no-alert             Skip failure notifications and board asks for this run
  --json                 Machine-readable JSON output
  -h, --help             Show this help`;

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      config: { type: "string" },
      "state-dir": { type: "string" },
      job: { type: "string", multiple: true },
      run: { type: "string" },
      compact: { type: "boolean", default: false },
      "no-thinking": { type: "boolean", default: false },
      launcher: { type: "string" },
      prune: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "no-alert": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const cmd = positionals[0];
  if (values.help || !cmd) {
    console.log(USAGE);
    process.exit(0);
  }

  const home = homedir();
  const stateDir = values["state-dir"] ? resolve(expandHome(values["state-dir"], home)) : defaultStateDir(home);

  if (cmd === "inspect") {
    const jobId = positionals[1];
    if (!jobId) {
      console.error("Missing <job-id>.\n\n" + USAGE);
      process.exit(2);
    }
    const audit = inspectScheduledRun({
      jobId,
      runId: values.run ?? null,
      home,
      stateDir,
      preferCompact: values.compact,
    });
    if (values.json) {
      console.log(JSON.stringify(audit, null, 2));
    } else {
      process.stdout.write(formatInspectReport(audit, { includeThinking: !values["no-thinking"] }));
    }
    process.exit(0);
  }

  const configPath = values.config ? resolve(expandHome(values.config, home)) : defaultConfigPath(home);
  const config = loadConfig(configPath, { home });

  if (cmd === "validate") {
    const errors = [];
    for (const job of config.jobs) {
      if (!existsSync(job.repo)) errors.push(`${job.id}: repo does not exist (${job.repo})`);
      if (job.promptFile && !existsSync(job.promptFile)) {
        errors.push(`${job.id}: prompt_file does not exist (${job.promptFile})`);
      }
    }
    if (values.json) {
      console.log(JSON.stringify({ ok: errors.length === 0, configPath, jobCount: config.jobs.length, errors }, null, 2));
    } else if (errors.length === 0) {
      console.log(`${configPath}: ${config.jobs.length} jobs valid.`);
    } else {
      console.error(`${configPath} invalid:\n- ${errors.join("\n- ")}`);
    }
    process.exit(errors.length === 0 ? 0 : 1);
  }

  if (cmd === "list") {
    const rows = config.jobs.map((j) => ({
      id: j.id,
      label: j.label,
      title: j.title,
      enabled: j.enabled,
      schedule: formatScheduleHuman(j.schedule),
      model: j.model,
      effort: j.effort,
      repo: j.repo,
    }));
    if (values.json) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      for (const r of rows) {
        console.log(`${r.enabled ? "[on ]" : "[off]"} ${r.id.padEnd(28)} ${r.schedule.padEnd(20)} ${r.model}/${r.effort}  ${r.title}`);
      }
    }
    process.exit(0);
  }

  if (cmd === "status") {
    const rows = collectStatus({ config, home, stateDir });
    if (values.json) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      for (const r of rows) {
        const lc = r.loaded ? "loaded" : r.plistExists ? "installed/unloaded" : "not-installed";
        const obs = r.lastObservedModel ? `${r.lastObservedModel}` : `${r.model}/${r.effort}`;
        console.log(
          `${r.id.padEnd(28)} ${lc.padEnd(18)} ${r.schedule.padEnd(20)} last=${r.lastStatus} (${r.lastRunAt ?? "never"}) model=${obs}${r.openAskId ? ` ask=#${r.openAskId}` : ""}`,
        );
      }
    }
    process.exit(0);
  }

  if (cmd === "install") {
    const results = installJobs({
      config,
      jobIds: values.job,
      launcher: values.launcher,
      prune: values.prune,
      dryRun: values["dry-run"],
      home,
      stateDir,
    });
    if (values.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) {
        console.log(`${r.action.padEnd(20)} ${r.label} (${r.schedule ?? "disabled"}) -> ${r.plistPath}`);
      }
    }
    process.exit(0);
  }

  if (cmd === "uninstall") {
    const results = uninstallJobs({ config, jobIds: values.job, home });
    if (values.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) {
        console.log(`${r.action.padEnd(14)} ${r.label} (${r.plistPath})`);
      }
    }
    process.exit(0);
  }

  if (cmd === "run") {
    const jobId = positionals[1];
    if (!jobId) {
      console.error("Missing <job-id>.\n\n" + USAGE);
      process.exit(2);
    }
    const res = await runScheduledJob({
      config,
      jobId,
      home,
      stateDir,
      dryRun: values["dry-run"],
      noAlert: values["no-alert"],
    });
    if (values.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log(`Dry run OK: ${res.label} (${res.model}/${res.effort}, agent=${res.boardAgent}, repo=${res.repo})`);
    } else if (res.status === "skipped_overlap") {
      console.log(`Skipped ${res.jobId}: previous run still active (pid=${res.holder?.pid ?? "unknown"})`);
    } else {
      console.log(
        `${res.jobId}: ${res.status} (exit=${res.exitCode}, model=${res.record.observed_model ?? res.record.model}, duration=${(res.record.duration_ms / 1000).toFixed(1)}s, artifact=${res.artifactPath})`,
      );
      if (res.record.error) console.error(`Error: ${res.record.error}`);
    }
    process.exit(res.exitCode ?? 0);
  }

  console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
  process.exit(2);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`agent-schedule error: ${err.message}`);
    process.exit(1);
  });
}
