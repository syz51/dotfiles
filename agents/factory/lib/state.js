// The factory's state folder: reports, scores, benchmark results, climb runs, and proposal records.
// Lives outside the repository under XDG_DATA_HOME/agent-factory (or AGENT_FACTORY_STATE),
// with automatic read-fallback to legacy XDG_DATA_HOME/claude-factory and legacy CLAUDE_FACTORY_STATE
// support (deprecated).
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const STATE_DIR_NAME = "agent-factory";
export const LEGACY_STATE_DIR_NAME = "claude-factory";

let warnedLegacyStateEnv = false;

export function resetLegacyStateWarning() {
  warnedLegacyStateEnv = false;
}

export function legacyStateEnvNotice(env = process.env) {
  if (env?.CLAUDE_FACTORY_STATE && !env?.AGENT_FACTORY_STATE) {
    return "Deprecation notice: CLAUDE_FACTORY_STATE is deprecated; set AGENT_FACTORY_STATE instead.";
  }
  return null;
}

export function warnLegacyStateEnv(env = process.env, log = console.error) {
  const notice = legacyStateEnvNotice(env);
  if (!notice || warnedLegacyStateEnv) return null;
  warnedLegacyStateEnv = true;
  log(notice);
  return notice;
}

function xdgDataHome(env = process.env) {
  return env.XDG_DATA_HOME || join(homedir(), ".local", "share");
}

export function stateDir(env = process.env, { warn = false, log = console.error } = {}) {
  if (env.AGENT_FACTORY_STATE) return env.AGENT_FACTORY_STATE;
  if (env.CLAUDE_FACTORY_STATE) {
    if (warn) warnLegacyStateEnv(env, log);
    return env.CLAUDE_FACTORY_STATE;
  }
  return join(xdgDataHome(env), STATE_DIR_NAME);
}

// Legacy state folder (`~/.local/share/claude-factory`) used as an automatic read-fallback
// when neither AGENT_FACTORY_STATE nor CLAUDE_FACTORY_STATE overrides the location.
export function legacyStateDir(env = process.env) {
  if (env.AGENT_FACTORY_STATE || env.CLAUDE_FACTORY_STATE) return null;
  return join(xdgDataHome(env), LEGACY_STATE_DIR_NAME);
}

// Resolves an existing path under stateDir(), falling back to legacyStateDir() when the
// new path does not exist yet on disk.
export function stateReadPath(parts, env = process.env) {
  const primary = join(stateDir(env), ...parts);
  if (existsSync(primary)) return primary;
  const legacy = legacyStateDir(env);
  if (legacy) {
    const candidate = join(legacy, ...parts);
    if (existsSync(candidate)) return candidate;
  }
  return primary;
}

let seedSequence = 0;

// Copies a legacy state file from ~/.local/share/claude-factory into ~/.local/share/agent-factory
// when the primary file does not exist yet (non-destructive: leaves the legacy file intact).
// Skips lock files and non-regular files (directories, sockets, etc.), and links atomically so a
// concurrent creator of the primary file is never overwritten.
export function seedLegacyStateFile(parts, env = process.env) {
  const primary = join(stateDir(env), ...parts);
  if (existsSync(primary)) return primary;
  if (parts.length && String(parts[parts.length - 1]).endsWith(".lock")) return primary;
  const legacy = legacyStateDir(env);
  if (!legacy) return primary;
  const candidate = join(legacy, ...parts);
  let stat;
  try {
    stat = statSync(candidate);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return primary;
    throw error;
  }
  if (!stat.isFile()) return primary;
  mkdirSync(dirname(primary), { recursive: true });
  const temporary = `${primary}.${process.pid}.${++seedSequence}.tmp`;
  try {
    copyFileSync(candidate, temporary);
    try {
      linkSync(temporary, primary);
    } catch (error) {
      if (error.code === "EEXIST") {
        // Another process created the primary file concurrently; keep theirs.
      } else if (error.code === "EXDEV" || error.code === "EPERM" || error.code === "ENOSYS" || error.code === "ENOTSUP") {
        if (!existsSync(primary)) renameSync(temporary, primary);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  return primary;
}

// A path inside the state folder, with its parent folder created. Transparently seeds a
// missing primary file from legacy ~/.local/share/claude-factory when a regular file exists
// there, so read-modify-write and append-only state files preserve pre-rename history.
export function statePath(...parts) {
  const path = seedLegacyStateFile(parts);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

export function appendJsonl(path, record) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

// Records of a JSON Lines file written by appendJsonl; [] when it does not exist yet.
// A malformed line means the file was damaged, so it fails with its location.
export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`${path}:${index + 1}: malformed JSON line`);
    }
  });
}

// Replaces path with value as JSON, so readers never see a half-written file.
export function writeJsonAtomic(path, value, { compact = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  const serialized = compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  writeFileSync(temporary, `${serialized}\n`);
  renameSync(temporary, path);
}

export function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8"));
}

// A lock file holding the running process id, created atomically, so two runs starting
// together cannot both take it. A lock whose process is gone is taken over; a process we
// may not signal (EPERM) is alive.
export function acquireLock(path) {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const pid = Number(readFileSync(path, "utf8"));
    if (pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code === "EPERM") return false;
        if (error.code !== "ESRCH") throw error;
      }
    }
    rmSync(path, { force: true });
  }
  return false;
}
