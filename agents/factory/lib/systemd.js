// Linux systemd --user service + timer helpers for the factory's scheduled runs.
// CLAUDE_FACTORY_SYSTEMD_DIR (or AGENT_FACTORY_SYSTEMD_DIR) and CLAUDE_FACTORY_SYSTEMCTL
// override the unit directory and systemctl binary (tests use fakes).
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../../tests/lib/process.js";
import { STORAGE_ENV_KEYS, toolPath } from "./launchd.js";
import { defaultStorageCatalog } from "./snapshots.js";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad2 = (value) => String(value).padStart(2, "0");

// Escapes a literal value for systemd Environment="KEY=VALUE" lines: % specifiers must be
// doubled so systemd does not expand them, and backslashes/quotes escaped inside double quotes.
export const escapeSystemdEnv = (value) =>
  String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");

// Quotes one ExecStart argument safely for systemd, doubling literal % specifiers.
export function quoteSystemdArg(arg) {
  const escaped = String(arg).replace(/%/g, "%%");
  if (/^[A-Za-z0-9_./:@+=,-]+$/.test(escaped)) return escaped;
  return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function systemdUserDir(env = process.env) {
  const explicit = env.CLAUDE_FACTORY_SYSTEMD_DIR || env.AGENT_FACTORY_SYSTEMD_DIR;
  if (explicit && explicit.trim()) return explicit.trim();
  const home = env.HOME || homedir();
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdgConfig, "systemd", "user");
}

export const servicePath = (unit, env = process.env) => join(systemdUserDir(env), `${unit}.service`);
export const timerPath = (unit, env = process.env) => join(systemdUserDir(env), `${unit}.timer`);

const systemctl = (args, env = process.env) =>
  runProcess([env.CLAUDE_FACTORY_SYSTEMCTL || "systemctl", "--user", ...args], { env, timeout: 30_000 });

// Storage environment variables for Linux systemd units: preserves explicit STORAGE_* vars
// and auto-resolves STORAGE_CATALOG from ~/.local/share/sai-storage/storage.yml (or XDG_DATA_HOME)
// when present on disk, so non-interactive timer runs find the catalog without ~/.bashrc.
export function storageSystemdEnv(source = process.env, { platform = "linux" } = {}) {
  const result = {};
  for (const key of STORAGE_ENV_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) result[key] = value.trim();
  }
  if (!result.STORAGE_CATALOG) {
    const candidate = defaultStorageCatalog(source, { platform });
    if (existsSync(candidate)) result.STORAGE_CATALOG = candidate;
  }
  return result;
}

// Builds a non-interactive PATH for Linux systemd user units, putting discovered tool folders
// first followed by standard user tool dirs (~/.local/bin, ~/.cargo/bin, ~/.bun/bin) and system dirs.
export async function systemdToolPath({ required = [], optional = [], purpose, env = process.env, home = env.HOME || homedir() }) {
  return toolPath({
    required,
    optional,
    purpose,
    env,
    extraDirs: [
      join(home, ".local", "bin"),
      join(home, ".cargo", "bin"),
      join(home, ".bun", "bin"),
      "/usr/local/bin",
    ],
  });
}

function scheduleLines(schedule) {
  if (typeof schedule.onCalendar === "string" && schedule.onCalendar.trim()) {
    return [`OnCalendar=${schedule.onCalendar.trim()}`];
  }
  if (schedule.everySeconds) {
    if (schedule.everySeconds === 3600) return ["OnCalendar=hourly"];
    return ["OnBootSec=5m", `OnUnitActiveSec=${schedule.everySeconds}s`];
  }
  const day = schedule.weekday !== undefined ? `${DAY_NAMES[schedule.weekday]} ` : "";
  const hour = schedule.hour !== undefined ? pad2(schedule.hour) : "00";
  const minute = schedule.minute !== undefined ? pad2(schedule.minute) : "00";
  return [`OnCalendar=${day}*-*-* ${hour}:${minute}:00`];
}

export function serviceUnitText({ description, args, path, home = homedir(), env = {}, logs, logName }) {
  const envEntries = [
    ["HOME", home],
    ["PATH", path],
    ...Object.entries(env).filter(([key, value]) => key !== "HOME" && key !== "PATH" && typeof value === "string" && value.trim()),
  ];
  const stdoutPath = join(logs, `${logName}-systemd.log`).replace(/%/g, "%%");
  const stderrPath = join(logs, `${logName}-systemd-error.log`).replace(/%/g, "%%");
  return [
    "[Unit]",
    `Description=${description}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=oneshot",
    "Nice=10",
    ...envEntries.map(([key, value]) => `Environment="${key}=${escapeSystemdEnv(value)}"`),
    `ExecStart=${args.map(quoteSystemdArg).join(" ")}`,
    `StandardOutput=append:${stdoutPath}`,
    `StandardError=append:${stderrPath}`,
    "",
  ].join("\n");
}

export function timerUnitText({ description, unit, schedule, randomizedDelaySec, persistent = true }) {
  const lines = [
    "[Unit]",
    `Description=${description}`,
    "",
    "[Timer]",
    ...scheduleLines(schedule),
    ...(randomizedDelaySec ? [`RandomizedDelaySec=${randomizedDelaySec}`] : []),
    ...(persistent ? ["Persistent=true"] : []),
    `Unit=${unit}.service`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ];
  return lines.join("\n");
}

export function formatSystemdUnits(unit, { service, timer }) {
  return `# ${unit}.service\n${service}\n# ${unit}.timer\n${timer}`;
}

export async function installSystemdTimer(unit, { service, timer, logs, env = process.env }) {
  mkdirSync(logs, { recursive: true });
  mkdirSync(systemdUserDir(env), { recursive: true });
  writeFileSync(servicePath(unit, env), service);
  writeFileSync(timerPath(unit, env), timer);
  const reloaded = await systemctl(["daemon-reload"], env);
  if (reloaded.code !== 0) {
    console.error(`systemctl --user daemon-reload failed (exit ${reloaded.code}): ${reloaded.stderr.trim()}`);
    return 1;
  }
  const enabled = await systemctl(["enable", "--now", `${unit}.timer`], env);
  if (enabled.code !== 0) {
    console.error(`systemctl --user enable --now ${unit}.timer failed (exit ${enabled.code}): ${enabled.stderr.trim()}`);
    return 1;
  }
  return 0;
}

export async function uninstallSystemdTimer(unit, { env = process.env } = {}) {
  await systemctl(["disable", "--now", `${unit}.timer`], env);
  rmSync(servicePath(unit, env), { force: true });
  rmSync(timerPath(unit, env), { force: true });
  await systemctl(["daemon-reload"], env);
}

export async function systemdTimerStatus(unit, { env = process.env } = {}) {
  const file = timerPath(unit, env);
  const installed = existsSync(file) && existsSync(servicePath(unit, env));
  const active = await systemctl(["is-active", `${unit}.timer`], env);
  const enabled = await systemctl(["is-enabled", `${unit}.timer`], env);
  const activeState = active.stdout.trim() || (active.code === 0 ? "active" : "inactive");
  const enabledState = enabled.stdout.trim() || (enabled.code === 0 ? "enabled" : "disabled");
  return `Systemd timer: ${installed ? file : "not installed"}; ${activeState} (${enabledState})`;
}
