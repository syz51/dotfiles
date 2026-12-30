// Climb Observatory Hub:
//   - Content-addressed deduplicated asset store (`hub/assets/<sha256>.webp` via cwebp/ffmpeg q=82,
//     with clean `.png` fallback) linked via relative URLs (`../../../assets/<file>`).
//   - Per-run static bundle (`hub/runs/<project>/<run-id>/{report.html,run-manifest.json,decision.tsv}`)
//     with explicit `keep_assets` (baseline + champion + referenceAssets) vs `intermediate_assets`
//     and `asset_roles.reference` so `climb-hub-prune.sh` never deletes reference artwork.
//   - Unified top-level `hub/index.html` listing all `ui`, `game`, `eval`, and `bench` climbs newest-first.
//   - `decision.tsv` interactive SVG progress chart publisher prioritizing `primary_after` +
//     `direction` (`higher` -> Math.max, `lower` -> Math.min) and displaying `Calls / Uncached Tok`
//     when `usd === 0`.
//   - Fail-safe two-phase incremental rsync auto-sync (`assets/` uncompressed with
//     `--ignore-existing`; `runs/` + `index.html` compressed with `--skip-compress` when
//     supported), SSH `BatchMode=yes` / `ConnectTimeout=5` for remote targets, configurable
//     `CLIMB_HUB_SYNC_TIMEOUT_MS` safety cap, and coalesced/locked background sync.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "../../tests/lib/process.js";
import { legacyStateDir, stateDir, writeJsonAtomic } from "../lib/state.js";
import { money, shortTokenCount, sumTokenUsage } from "./council.js";
import { CLIMB_DECISION_COLUMNS, formatDecisionRow, UI_DECISION_COLUMNS } from "./ledger.js";
import { deriveUiStatus, escape, renderReport, safeJsonScript, VERDICT_TONE } from "./report.js";
import { detectWebpEncoder, webpEncodeArgv } from "./webp.js";

export { detectWebpEncoder };

export class HubError extends Error {}

const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
export const VALID_KINDS = new Set(["ui", "game", "eval", "bench"]);
const VALID_TSV_KINDS = new Set(["eval", "bench", "game"]);
const VALID_DIRECTIONS = new Set(["higher", "lower"]);
export const RSYNC_TIMEOUT_SECS = 15;
export const DEFAULT_SYNC_TIMEOUT_MS = 600_000;
export const SYNC_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=5";
export const SYNC_SKIP_COMPRESS = "webp/png/jpg/jpeg";
export const SYNC_LOCK_FILE = ".climb-hub-sync.lock";
export const SYNC_DIRTY_FILE = ".climb-hub-sync.dirty";
export const SYNC_LOG_FILE = ".climb-hub-sync.log";
export const SYNC_STATE_FILE = ".climb-hub-sync.state.json";
const SYNC_LOG_MAX_BYTES = 64 * 1024;
const LOCK_INIT_GRACE_MS = 5_000;
const MAX_COALESCE_PASSES = 10;
const HUB_MODULE_PATH = fileURLToPath(import.meta.url);

export function assertSafeSegment(value, label) {
  if (typeof value !== "string" || !SAFE_SEGMENT.test(value) || value === "." || value === "..") {
    throw new HubError(`${label} must match ${SAFE_SEGMENT} (got ${JSON.stringify(value)})`);
  }
  return value;
}

export function writeFileAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
}

export const hubDir = (env = process.env) => join(stateDir(env), "hub");

export const hubConfigPath = (env = process.env) =>
  env.CLIMB_HUB_CONFIG || join(homedir(), ".config", "agents", "factory", "climb-hub.json");

export function loadHubConfig(env = process.env, { log = () => {} } = {}) {
  const configFile = hubConfigPath(env);
  let fileCfg = {};
  if (existsSync(configFile)) {
    try {
      const parsed = JSON.parse(readFileSync(configFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fileCfg = parsed;
    } catch (err) {
      log(`Climb hub config warning (${configFile}): ${err.message}`);
    }
  }
  const disabled = env.CLIMB_HUB_SYNC === "0" || env.CLIMB_HUB_SYNC === "false";
  const envTarget = Object.hasOwn(env, "CLIMB_HUB_TARGET") ? env.CLIMB_HUB_TARGET : undefined;
  const rawTarget = disabled ? null : envTarget !== undefined ? envTarget : fileCfg.target;
  const target = typeof rawTarget === "string" && rawTarget.trim() ? rawTarget.trim() : null;
  const rawUrl = Object.hasOwn(env, "CLIMB_HUB_URL") ? env.CLIMB_HUB_URL : fileCfg.url;
  const url = typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim().replace(/\/+$/, "") : null;
  return { target, url, configFile };
}

export function formatCostOrQuota({ spentUsd = null, judgeCalls = null, uncachedInputTokens = null } = {}) {
  const hasCalls = typeof judgeCalls === "number" && judgeCalls > 0;
  const hasTokens = typeof uncachedInputTokens === "number" && uncachedInputTokens > 0;
  if ((spentUsd === 0 || spentUsd === null || spentUsd === undefined) && (hasCalls || hasTokens)) {
    const callsLabel = `${judgeCalls ?? 0} call${judgeCalls === 1 ? "" : "s"}`;
    const tokLabel = `${shortTokenCount(uncachedInputTokens ?? 0)} uncached tok`;
    return `${callsLabel} / ${tokLabel}`;
  }
  if (typeof spentUsd === "number" && Number.isFinite(spentUsd)) {
    return money(spentUsd);
  }
  return "–";
}

function atomicWriteBytes(dest, bytes) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, dest);
}

export async function ingestAsset(srcFile, assetsDir, { encoder, runCmd = runProcess, env = process.env } = {}) {
  if (!srcFile || !existsSync(srcFile)) return null;
  mkdirSync(assetsDir, { recursive: true });
  const bytes = readFileSync(srcFile);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const webpName = `${sha}.webp`;
  const webpDest = join(assetsDir, webpName);

  if (existsSync(webpDest) && statSync(webpDest).size > 0) {
    return { sha, ext: ".webp", filename: webpName, relPath: `assets/${webpName}`, reused: true, webp: true };
  }

  const srcExt = extname(srcFile).toLowerCase() || ".png";
  if (srcExt === ".webp") {
    atomicWriteBytes(webpDest, bytes);
    return { sha, ext: ".webp", filename: webpName, relPath: `assets/${webpName}`, reused: false, webp: true };
  }

  const enc = encoder ?? detectWebpEncoder({ env });
  if (enc === "cwebp" || enc === "ffmpeg") {
    const tmpWebp = join(assetsDir, `.${sha}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp.webp`);
    const argv = webpEncodeArgv(enc, srcFile, tmpWebp, 82);
    try {
      const res = await runCmd(argv, { cwd: assetsDir, env, timeout: 30_000 });
      if (res.code === 0 && existsSync(tmpWebp) && statSync(tmpWebp).size > 0) {
        renameSync(tmpWebp, webpDest);
        return { sha, ext: ".webp", filename: webpName, relPath: `assets/${webpName}`, reused: false, webp: true };
      }
    } catch {
      // Fall through cleanly to PNG fallback.
    } finally {
      rmSync(tmpWebp, { force: true });
    }
  }

  const fallbackExt = srcExt === ".jpg" || srcExt === ".jpeg" ? srcExt : ".png";
  const fallbackName = `${sha}${fallbackExt}`;
  const fallbackDest = join(assetsDir, fallbackName);
  if (existsSync(fallbackDest) && statSync(fallbackDest).size > 0) {
    return { sha, ext: fallbackExt, filename: fallbackName, relPath: `assets/${fallbackName}`, reused: true, webp: false };
  }
  atomicWriteBytes(fallbackDest, bytes);
  return { sha, ext: fallbackExt, filename: fallbackName, relPath: `assets/${fallbackName}`, reused: false, webp: false };
}

function collectShotFiles(shots) {
  const files = [];
  if (!Array.isArray(shots)) return files;
  for (const shot of shots) {
    const f = shot?.file ?? shot?.path;
    if (f) files.push(f);
    if (Array.isArray(shot?.steps)) {
      for (const step of shot.steps) {
        if (step?.file) files.push(step.file);
      }
    }
  }
  return files;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function isRemoteSshTarget(target) {
  if (typeof target !== "string") return false;
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith("rsync://")) return false;
  if (/^\[[^\]]+\]:([^:]|$)/.test(trimmed)) return true;
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return false;
  if (trimmed[colon + 1] === ":") return false;
  const slash = trimmed.indexOf("/");
  return slash === -1 || colon < slash;
}

export function resolveSyncTimeoutMs(env = process.env) {
  const raw = env?.CLIMB_HUB_SYNC_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_SYNC_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SYNC_TIMEOUT_MS;
  return Math.floor(parsed);
}

const skipCompressCache = new Map();

export function rsyncSupportsSkipCompress({ env = process.env, spawnSync = Bun.spawnSync } = {}) {
  const useCache = spawnSync === Bun.spawnSync;
  const pathKey = String(env?.PATH ?? process.env.PATH ?? "");
  if (useCache && skipCompressCache.has(pathKey)) {
    return skipCompressCache.get(pathKey);
  }
  let supported = false;
  try {
    const probeEnv = env?.PATH ? env : { ...env, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const res = spawnSync(["rsync", "--help"], { env: probeEnv, stdout: "pipe", stderr: "pipe" });
    const out = `${res?.stdout ? Buffer.from(res.stdout).toString("utf8") : ""}\n${res?.stderr ? Buffer.from(res.stderr).toString("utf8") : ""}`;
    supported = out.includes("--skip-compress");
  } catch {
    supported = false;
  }
  if (useCache) skipCompressCache.set(pathKey, supported);
  return supported;
}

function normalizeRsyncDst(target) {
  const trimmed = target.trim();
  if (trimmed.endsWith(":")) return trimmed;
  return `${trimmed.replace(/\/+$/, "")}/`;
}

export function buildSyncArgvs(hubRoot, target, { supportsSkipCompress = false, includeAssets } = {}) {
  const dst = normalizeRsyncDst(target);
  const srcRoot = `${hubRoot.replace(/\/+$/, "")}/`;
  const assetsDir = join(hubRoot, "assets");
  const hasAssets = includeAssets ?? existsSync(assetsDir);
  const remoteFlags = isRemoteSshTarget(target) ? ["-e", SYNC_SSH_COMMAND] : [];
  const commonExcludes = [
    "--exclude=*.tmp",
    "--exclude=.*.tmp",
    "--exclude=.*.tmp.*",
    "--exclude=.climb-hub-sync.*",
  ];

  const phases = [];
  if (hasAssets) {
    phases.push({
      name: "assets",
      argv: [
        "rsync",
        "-a",
        "--ignore-existing",
        `--timeout=${RSYNC_TIMEOUT_SECS}`,
        ...remoteFlags,
        ...commonExcludes,
        "--",
        assetsDir,
        dst,
      ],
    });
  }
  phases.push({
    name: "metadata",
    argv: [
      "rsync",
      "-az",
      "--checksum",
      ...(supportsSkipCompress ? [`--skip-compress=${SYNC_SKIP_COMPRESS}`] : []),
      `--timeout=${RSYNC_TIMEOUT_SECS}`,
      ...remoteFlags,
      "--exclude=/assets/",
      ...commonExcludes,
      "--",
      srcRoot,
      dst,
    ],
  });
  return phases;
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

function readLockInfo(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readFileSafe(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function isLockStale(lockPath, maxAgeMs) {
  let st;
  try {
    st = statSync(lockPath);
  } catch {
    return false;
  }
  const ageMs = Date.now() - st.mtimeMs;
  const info = readLockInfo(lockPath);
  if (info && Number.isInteger(info.pid)) {
    if (!isPidAlive(info.pid)) return true;
    return ageMs > maxAgeMs;
  }
  return ageMs > LOCK_INIT_GRACE_MS;
}

export function isSyncLockHeld(hubRoot, { timeoutMs = DEFAULT_SYNC_TIMEOUT_MS } = {}) {
  const lockPath = join(hubRoot, SYNC_LOCK_FILE);
  if (!existsSync(lockPath)) return false;
  const maxAgeMs = Math.max(timeoutMs + 60_000, DEFAULT_SYNC_TIMEOUT_MS);
  return !isLockStale(lockPath, maxAgeMs);
}

function tryAcquireSyncLock(hubRoot, { target, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS } = {}) {
  mkdirSync(hubRoot, { recursive: true });
  const lockPath = join(hubRoot, SYNC_LOCK_FILE);
  const maxAgeMs = Math.max(timeoutMs + 60_000, DEFAULT_SYNC_TIMEOUT_MS);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const payload = JSON.stringify({ pid: process.pid, token, target, startedAt: new Date().toISOString() }) + "\n";

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, payload, null, "utf8");
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          const cur = readLockInfo(lockPath);
          if (!cur || cur.token === token) rmSync(lockPath, { force: true });
        } catch {
          // Ignore teardown races.
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (isLockStale(lockPath, maxAgeMs)) {
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // Another process may have already removed the stale lock.
        }
        continue;
      }
      return null;
    }
  }
  return null;
}

async function acquireSyncLock(hubRoot, { target, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS, waitMs = timeoutMs, pollMs = 100 } = {}) {
  const deadline = Date.now() + Math.max(0, waitMs);
  while (true) {
    const unlock = tryAcquireSyncLock(hubRoot, { target, timeoutMs });
    if (unlock) return unlock;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
  }
}

function writeSyncState(hubRoot, state) {
  try {
    if (!existsSync(hubRoot)) return;
    writeJsonAtomic(join(hubRoot, SYNC_STATE_FILE), state);
  } catch {
    // Ignore teardown races when a scratch hub is removed in tests.
  }
}

function appendSyncLog(hubRoot, msg) {
  try {
    if (!existsSync(hubRoot)) return;
    const logPath = join(hubRoot, SYNC_LOG_FILE);
    if (existsSync(logPath) && statSync(logPath).size > SYNC_LOG_MAX_BYTES) {
      const tail = readFileSync(logPath, "utf8").slice(-Math.floor(SYNC_LOG_MAX_BYTES / 4));
      writeFileAtomic(logPath, tail);
    }
    writeFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`, { flag: "a" });
  } catch {
    // Ignore teardown races.
  }
}

async function syncHubUnlocked(
  hubRoot,
  { env = process.env, log = () => {}, runCmd = runProcess, supportsSkipCompress, cfg = null } = {},
) {
  const resolvedCfg = cfg ?? loadHubConfig(env, { log });
  if (!resolvedCfg.target) {
    return { synced: false, skipped: true, ok: true, target: null, url: resolvedCfg.url, reason: "no target configured" };
  }
  const timeoutMs = resolveSyncTimeoutMs(env);
  const deadline = Date.now() + timeoutMs;
  const skipCompress = supportsSkipCompress ?? rsyncSupportsSkipCompress({ env });
  const phases = buildSyncArgvs(hubRoot, resolvedCfg.target, { supportsSkipCompress: skipCompress });

  try {
    for (const phase of phases) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const detail = `timed out after ${timeoutMs} ms before ${phase.name} sync`;
        log(`Climb hub sync warning (continuing offline): rsync to ${resolvedCfg.target} failed (${detail})`);
        return { synced: false, skipped: false, ok: false, target: resolvedCfg.target, url: resolvedCfg.url, error: detail };
      }
      const res = await runCmd(phase.argv, {
        cwd: hubRoot,
        env,
        timeout: remaining,
      });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || `exit ${res.code}`).trim().split("\n")[0];
        log(`Climb hub sync warning (continuing offline): rsync to ${resolvedCfg.target} failed (${detail})`);
        return { synced: false, skipped: false, ok: false, target: resolvedCfg.target, url: resolvedCfg.url, error: detail };
      }
    }
    return { synced: true, skipped: false, ok: true, target: resolvedCfg.target, url: resolvedCfg.url };
  } catch (err) {
    const detail = err?.message || String(err);
    log(`Climb hub sync warning (continuing offline): rsync to ${resolvedCfg.target} failed (${detail})`);
    return { synced: false, skipped: false, ok: false, target: resolvedCfg.target, url: resolvedCfg.url, error: detail };
  }
}

export async function syncHub(
  hubRoot,
  { env = process.env, log = () => {}, runCmd = runProcess, supportsSkipCompress, lockWaitMs } = {},
) {
  const cfg = loadHubConfig(env, { log });
  if (!cfg.target) {
    return { synced: false, skipped: true, ok: true, target: null, url: cfg.url, reason: "no target configured" };
  }
  const timeoutMs = resolveSyncTimeoutMs(env);
  const unlock = await acquireSyncLock(hubRoot, {
    target: cfg.target,
    timeoutMs,
    waitMs: lockWaitMs ?? timeoutMs,
  });
  if (!unlock) {
    const detail = `timed out waiting for active hub sync lock (${join(hubRoot, SYNC_LOCK_FILE)})`;
    log(`Climb hub sync warning (continuing offline): rsync to ${cfg.target} failed (${detail})`);
    return { synced: false, skipped: false, ok: false, target: cfg.target, url: cfg.url, error: detail };
  }
  const dirtyFile = join(hubRoot, SYNC_DIRTY_FILE);
  const seenDirty = readFileSafe(dirtyFile);
  try {
    const result = await syncHubUnlocked(hubRoot, { env, log, runCmd, supportsSkipCompress, cfg });
    writeSyncState(hubRoot, {
      at: new Date().toISOString(),
      pid: process.pid,
      mode: "foreground",
      ok: result.ok,
      synced: result.synced,
      target: result.target,
      ...(result.error ? { error: result.error } : {}),
    });
    if (seenDirty && readFileSafe(dirtyFile) === seenDirty) {
      rmSync(dirtyFile, { force: true });
    }
    return result;
  } finally {
    unlock();
  }
}

export function scheduleHubSync(hubRoot, { env = process.env, log = () => {}, spawnWorker } = {}) {
  const cfg = loadHubConfig(env, { log });
  if (!cfg.target) {
    return { synced: false, skipped: true, ok: true, target: null, url: cfg.url, reason: "no target configured" };
  }
  mkdirSync(hubRoot, { recursive: true });
  const timeoutMs = resolveSyncTimeoutMs(env);
  const logFile = join(hubRoot, SYNC_LOG_FILE);
  const dirtyToken = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  writeFileAtomic(join(hubRoot, SYNC_DIRTY_FILE), dirtyToken);

  if (isSyncLockHeld(hubRoot, { timeoutMs })) {
    log(`Climb hub sync: coalesced into active background sync -> ${cfg.target}`);
    return {
      synced: false,
      skipped: false,
      background: true,
      coalesced: true,
      ok: true,
      target: cfg.target,
      url: cfg.url,
      logFile,
    };
  }

  const workerEnv = env?.PATH ? env : { ...env, PATH: process.env.PATH ?? "/usr/bin:/bin" };
  try {
    let pid = null;
    if (spawnWorker) {
      const spawned = spawnWorker([process.execPath, HUB_MODULE_PATH, "--sync-worker", hubRoot], {
        cwd: hubRoot,
        env: workerEnv,
      });
      pid = spawned?.pid ?? null;
    } else {
      const child = spawn(process.execPath, [HUB_MODULE_PATH, "--sync-worker", hubRoot], {
        cwd: hubRoot,
        env: workerEnv,
        detached: true,
        stdio: "ignore",
      });
      child.on("error", () => {});
      child.unref();
      pid = child.pid ?? null;
    }
    log(`Climb hub sync: running in background -> ${cfg.target}`);
    return {
      synced: false,
      skipped: false,
      background: true,
      coalesced: false,
      ok: true,
      target: cfg.target,
      url: cfg.url,
      pid,
      logFile,
    };
  } catch (err) {
    const detail = err?.message || String(err);
    log(`Climb hub sync warning (continuing offline): failed to start background sync (${detail})`);
    return {
      synced: false,
      skipped: false,
      background: true,
      coalesced: false,
      ok: false,
      target: cfg.target,
      url: cfg.url,
      error: detail,
      logFile,
    };
  }
}

export async function runBackgroundSyncWorker(
  hubRoot,
  { env = process.env, runCmd = runProcess, supportsSkipCompress } = {},
) {
  if (!hubRoot || !existsSync(hubRoot)) {
    return { synced: false, skipped: true, ok: true, passes: 0 };
  }
  const cfg = loadHubConfig(env);
  if (!cfg.target) {
    return { synced: false, skipped: true, ok: true, passes: 0, target: null, url: cfg.url };
  }
  const timeoutMs = resolveSyncTimeoutMs(env);
  const dirtyFile = join(hubRoot, SYNC_DIRTY_FILE);
  const log = (msg) => appendSyncLog(hubRoot, msg);

  let passes = 0;
  let lastResult = { synced: false, skipped: true, ok: true, target: cfg.target, url: cfg.url };

  while (passes < MAX_COALESCE_PASSES) {
    if (!existsSync(hubRoot)) break;
    const unlock = tryAcquireSyncLock(hubRoot, { target: cfg.target, timeoutMs });
    if (!unlock) {
      return { ...lastResult, coalesced: true, passes };
    }
    let seenDirty = null;
    try {
      while (passes < MAX_COALESCE_PASSES) {
        if (!existsSync(hubRoot)) break;
        seenDirty = readFileSafe(dirtyFile);
        passes++;
        lastResult = await syncHubUnlocked(hubRoot, { env, log, runCmd, supportsSkipCompress, cfg });
        writeSyncState(hubRoot, {
          at: new Date().toISOString(),
          pid: process.pid,
          mode: "background",
          passes,
          ok: lastResult.ok,
          synced: lastResult.synced,
          target: lastResult.target,
          ...(lastResult.error ? { error: lastResult.error } : {}),
        });
        const afterDirty = readFileSafe(dirtyFile);
        if (!afterDirty || afterDirty === seenDirty) {
          if (seenDirty && readFileSafe(dirtyFile) === seenDirty) {
            rmSync(dirtyFile, { force: true });
          }
          break;
        }
      }
    } finally {
      unlock();
    }
    const postUnlockDirty = readFileSafe(dirtyFile);
    if (!postUnlockDirty || postUnlockDirty === seenDirty) {
      break;
    }
  }
  return { ...lastResult, passes };
}

function collectReferenceFiles({ referenceAssets = [], versions = {}, rounds = [] }) {
  const files = [];
  const pushList = (list) => {
    for (const item of list ?? []) {
      const f = typeof item === "string" ? item : (item?.file ?? item?.path);
      if (f) files.push(f);
    }
  };
  pushList(referenceAssets);
  pushList(versions?.referenceAssets);
  for (const r of rounds ?? []) {
    pushList(r?.referenceAssets);
    pushList(r?.blindBundle?.referenceAssets);
  }
  return [...new Set(files)];
}

export async function publishUiRun({
  config,
  run,
  rounds = [],
  decisions = [],
  spentUSD = 0,
  quotaTotals = null,
  versions = {},
  referenceAssets = [],
  champion = null,
  preview = null,
  decisionFile = null,
  kind = null,
  env = process.env,
  hubRoot = hubDir(env),
  sync = true,
  encoder,
  log = () => {},
  runCmd = runProcess,
}) {
  const project = assertSafeSegment(config.name, "project");
  const runId = assertSafeSegment(run.id, "run id");
  const resolvedKind = kind ?? config.hub?.kind ?? "ui";
  if (!VALID_KINDS.has(resolvedKind)) {
    throw new HubError(`hub kind must be one of ${[...VALID_KINDS].join(", ")} (got ${JSON.stringify(resolvedKind)})`);
  }
  const assetsDir = join(hubRoot, "assets");
  const runHubDir = join(hubRoot, "runs", project, runId);
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(runHubDir, { recursive: true });

  const resolvedEncoder = encoder ?? detectWebpEncoder({ env });
  const versionMap = { ...versions };
  if (preview?.shots?.length) versionMap.preview = preview.shots;

  const refFiles = collectReferenceFiles({ referenceAssets, versions, rounds });

  const uniqueFiles = [
    ...new Set([
      ...Object.entries(versionMap)
        .filter(([k]) => k !== "referenceAssets")
        .flatMap(([, shots]) => collectShotFiles(shots)),
      ...refFiles,
    ].filter((f) => f && existsSync(f))),
  ];
  const fileToAsset = new Map();
  await mapWithConcurrency(uniqueFiles, 4, async (file) => {
    const asset = await ingestAsset(file, assetsDir, { encoder: resolvedEncoder, runCmd, env });
    if (asset) fileToAsset.set(file, asset);
  });

  const assetsOfShots = (shots) => {
    const out = new Set();
    for (const file of collectShotFiles(shots)) {
      const a = fileToAsset.get(file);
      if (a) out.add(a.relPath);
    }
    return out;
  };

  const baselineSet = assetsOfShots(versionMap.baseline);
  const champShots = champion?.round ? versionMap[`round-${champion.round}`] : versionMap.baseline;
  const championSet = assetsOfShots(champShots);
  const referenceSet = new Set();
  for (const rf of refFiles) {
    const a = fileToAsset.get(rf);
    if (a) referenceSet.add(a.relPath);
  }

  // Pin baseline, champion, AND referenceAssets into keep_assets so climb-hub-prune.sh never deletes reference art!
  const keepSet = new Set([...baselineSet, ...championSet, ...referenceSet]);
  const allSet = new Set([...fileToAsset.values()].map((a) => a.relPath));
  const keepAssets = [...keepSet].sort();
  const intermediateAssets = [...allSet].filter((a) => !keepSet.has(a)).sort();

  const destDecisionPath = join(runHubDir, "decision.tsv");
  if (decisionFile && existsSync(decisionFile)) {
    writeFileAtomic(destDecisionPath, readFileSync(decisionFile, "utf8"));
  } else if (decisions.length) {
    const cols = config.version === 2 ? UI_DECISION_COLUMNS : CLIMB_DECISION_COLUMNS;
    const tsvText = [cols.join("\t"), ...decisions.map((row) => formatDecisionRow(row, cols))].join("\n") + "\n";
    writeFileAtomic(destDecisionPath, tsvText);
  }

  const liveStatus = deriveUiStatus({ rounds, champion });
  const html = renderReport({
    config,
    run,
    rounds,
    decisions,
    spentUSD,
    versions,
    champion,
    preview,
    mode: "hub",
    assetUrl: (file) => {
      const a = fileToAsset.get(file);
      return a ? `../../../${a.relPath}` : null;
    },
    hubBackHref: "../../../index.html",
    status: liveStatus,
  });
  const reportFile = join(runHubDir, "report.html");
  writeFileAtomic(reportFile, html);

  const championRound = champion?.round ? rounds.find((r) => r.round === champion.round) : null;
  const judged = [...rounds].reverse().find((r) => r.pairwise) ?? null;
  const metricRound = championRound?.pairwise ? championRound : judged;
  const latest = rounds.at(-1) ?? null;
  const jobPassed = metricRound?.pairwise ? metricRound.pairwise.candidatePassed : null;
  const jobTotal = metricRound?.pairwise ? metricRound.pairwise.totalChecks : config.jobChecks?.length ?? 0;
  const prevChampPassed = metricRound?.pairwise ? metricRound.pairwise.championPassed : null;
  const metricValue = jobPassed !== null ? `${jobPassed}/${jobTotal}` : latest?.gates ? `physics ${latest.gates.physicsDefects}` : "baseline";
  const metricDelta =
    championRound?.pairwise
      ? `R${championRound.round} champion`
      : jobPassed !== null && prevChampPassed !== null
        ? `${jobPassed - prevChampPassed >= 0 ? "+" : ""}${jobPassed - prevChampPassed} vs champion`
        : latest?.gates
          ? `${latest.gates.physicsDefects} physics defects`
          : "captured";

  // Roll up quota telemetry for Calls / Uncached Tok display when spentUsd === 0.
  const aggUsage = sumTokenUsage(
    rounds.map((r) => r.pairwise?.usage ?? sumTokenUsage((r.pairwise?.passes ?? []).map((p) => p?.usage))),
  );
  const judgeCalls =
    quotaTotals?.calls ??
    rounds.reduce((sum, r) => sum + (r.pairwise?.calls ?? r.pairwise?.passes?.length ?? 0), 0);
  const uncachedInputTokens =
    quotaTotals?.uncachedInputTokens ??
    ((aggUsage?.input_tokens ?? 0) + (aggUsage?.cache_creation_tokens ?? 0));
  const outputTokens = quotaTotals?.outputTokens ?? (aggUsage?.output_tokens ?? 0);

  const direction = config.metric?.direction ?? "higher";
  const now = new Date().toISOString();
  const titlePrefix = resolvedKind === "game" ? "Game Climb" : resolvedKind === "eval" ? "Eval Climb" : resolvedKind === "bench" ? "Bench Climb" : "UI Hill-Climb v2";
  const manifest = {
    schemaVersion: 1,
    kind: resolvedKind,
    direction,
    project,
    runId,
    title: `${titlePrefix}: ${config.name}`,
    status: liveStatus.code,
    statusDetail: liveStatus.detail,
    createdAt: run.created ?? now,
    updatedAt: now,
    reportPath: `runs/${project}/${runId}/report.html`,
    decisionTsvPath: existsSync(destDecisionPath) ? `runs/${project}/${runId}/decision.tsv` : null,
    summary: {
      rounds: rounds.length,
      championRound: champion?.round ?? null,
      championCommit: (champion?.sha ?? run.baseline?.sha ?? "").slice(0, 12),
      baselineCommit: (run.baseline?.sha ?? "").slice(0, 12),
      jobChecksPassed: jobPassed,
      jobChecksTotal: jobTotal,
      physicsDefects: latest?.gates?.physicsDefects ?? preview?.gates?.physicsDefects ?? null,
      spentUsd: spentUSD,
      budgetUsd: config.budgetUsd?.run ?? null,
      judgeCalls,
      uncachedInputTokens,
      outputTokens,
      direction,
      metricLabel: "Job Checks",
      metricValue,
      metricDelta,
    },
    keep_assets: keepAssets,
    intermediate_assets: intermediateAssets,
    asset_roles: {
      baseline: [...baselineSet].sort(),
      champion: [...championSet].sort(),
      reference: [...referenceSet].sort(),
      intermediate: intermediateAssets,
    },
  };
  const manifestFile = join(runHubDir, "run-manifest.json");
  writeJsonAtomic(manifestFile, manifest);

  const indexFile = rebuildHubIndex(hubRoot, { env, log });
  const syncResult =
    sync === "background"
      ? scheduleHubSync(hubRoot, { env, log })
      : sync
        ? await syncHub(hubRoot, { env, log, runCmd })
        : { synced: false, skipped: true, ok: true };
  const hubCfg = loadHubConfig(env);
  const publicUrl = hubCfg.url ? `${hubCfg.url}/runs/${encodeURIComponent(project)}/${encodeURIComponent(runId)}/report.html` : null;

  return {
    hubRoot,
    runHubDir,
    reportFile,
    manifestFile,
    indexFile,
    manifest,
    syncResult,
    publicUrl,
  };
}

export const publishClimbRun = publishUiRun;

// --- decision.tsv (metric / eval / bench / game) support ---

export function parseTsv(text) {
  const lines = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim());
  if (!lines.length) return { columns: [], rows: [] };
  const columns = lines[0].split("\t").map((c) => c.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split("\t");
    return Object.fromEntries(columns.map((col, idx) => [col, (cells[idx] ?? "").trim()]));
  });
  return { columns, rows };
}

export function parseNumericValue(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || s === "-" || s === "–" || s === "n/a" || s === "N/A") return null;
  const ratio = /^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (ratio) {
    const denom = Number(ratio[2]);
    return denom > 0 ? Number(ratio[1]) / denom : null;
  }
  const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(s);
  if (pct) return Number(pct[1]);
  const cleaned = s.replace(/^\$/, "");
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Prioritize `primary_after` (canonical 14-col climb.decision/1), then `after`, then legacy metric columns!
const PRIMARY_AFTER_RE = /^primary_after$/i;
const AFTER_METRIC_RE = /^after$/i;
const PREFERRED_METRIC_RE = /^(primary_after|after|score|metric|primary_metric|ndcg|mrr|recall|precision|f1|accuracy|pass_rate|pass|win_rate|quality|job_checks_passed|throughput|latency|p95|p50)/i;
const SKIP_METRIC_RE = /^(id|round|step|iter|iteration|commit|sha|hash|mode|hard_gates|verdict|decision|status|hypothesis|note|notes|change|description|timestamp|time|date|cost|cost_usd|usd|primary_before|primary_delta)$/i;
const KEEP_VERDICT_RE = /^(pass|passed|ready|done|keep|kept|accept|accepted|promote|promoted|win|champion)$/i;
const PASS_VERDICT_RE = /^(pass|passed|ready|done)$/i;
const REJECT_VERDICT_RE = /^(revert|reverted|reject|rejected|discard|discarded|fail|failed|tie|tie\(flip\)|no_gain|physics_fail|gate_fail|inconclusive|blocked)$/i;

function pickCol(columns, candidates) {
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  for (const name of candidates) {
    if (lower.has(name)) return lower.get(name);
  }
  return null;
}

function normalizeStatus(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "ready" || s === "champion ready" || s === "champion_ready" || s === "done" || s === "pass") return "CHAMPION READY";
  if (s === "plateau" || s === "plateaued") return "PLATEAUED";
  if (s === "running" || s === "active") return "RUNNING";
  throw new HubError(`--status must be running, ready, or plateaued (got ${JSON.stringify(raw)})`);
}

function normalizeDirection(raw) {
  const d = raw === undefined || raw === null ? "higher" : String(raw).trim().toLowerCase();
  if (!VALID_DIRECTIONS.has(d)) {
    throw new HubError(`--direction must be "higher" or "lower" (got ${JSON.stringify(raw)})`);
  }
  return d;
}

export function analyzeTsv({ columns, rows }, { metricCol = null, status = null, direction = "higher" } = {}) {
  const resolvedDirection = normalizeDirection(direction);
  const idCol = pickCol(columns, ["id", "round", "step", "iter", "iteration"]) ?? columns[0] ?? "id";
  const verdictCol = pickCol(columns, ["verdict", "decision", "status", "outcome"]);
  const commitCol = pickCol(columns, ["commit", "sha", "rev", "git_sha"]);
  const hypCol = pickCol(columns, ["hypothesis", "change", "description", "summary", "note", "notes"]);
  const costCol = pickCol(columns, ["cost_usd", "cost", "spent_usd", "usd"]);

  const numericCols = columns.filter((col) => {
    if (SKIP_METRIC_RE.test(col)) return false;
    const nums = rows.map((r) => parseNumericValue(r[col])).filter((n) => n !== null);
    return nums.length > 0 && nums.length >= Math.ceil(rows.length / 2);
  });

  let primaryMetric = null;
  if (metricCol) {
    if (!columns.includes(metricCol)) {
      throw new HubError(`--metric column ${JSON.stringify(metricCol)} not found in TSV (columns: ${columns.join(", ")})`);
    }
    const hasNumeric = rows.some((r) => parseNumericValue(r[metricCol]) !== null);
    if (!hasNumeric) {
      throw new HubError(`--metric column ${JSON.stringify(metricCol)} has no numeric values`);
    }
    primaryMetric = metricCol;
    if (!numericCols.includes(metricCol)) numericCols.unshift(metricCol);
  } else {
    primaryMetric =
      numericCols.find((c) => PRIMARY_AFTER_RE.test(c)) ??
      numericCols.find((c) => AFTER_METRIC_RE.test(c)) ??
      numericCols.find((c) => PREFERRED_METRIC_RE.test(c)) ??
      numericCols[0] ??
      null;
  }

  let championRow = null;
  let keptCount = 0;
  for (const row of rows) {
    const v = verdictCol ? row[verdictCol] : "";
    if (KEEP_VERDICT_RE.test(String(v ?? "").trim())) {
      keptCount++;
      championRow = row;
    }
  }
  if (!championRow && !verdictCol && rows.length) {
    if (primaryMetric) {
      let bestRow = null;
      let bestVal = null;
      for (const row of rows) {
        const val = parseNumericValue(row[primaryMetric]);
        if (val === null) continue;
        if (bestVal === null || (resolvedDirection === "lower" ? val < bestVal : val > bestVal)) {
          bestVal = val;
          bestRow = row;
        }
      }
      championRow = bestRow ?? rows.at(-1);
    } else {
      championRow = rows.at(-1);
    }
  }

  const displayRow = championRow ?? rows.at(-1) ?? null;
  const baselineVal = primaryMetric && rows.length ? parseNumericValue(rows[0][primaryMetric]) : null;
  const championVal = primaryMetric && displayRow ? parseNumericValue(displayRow[primaryMetric]) : null;
  const deltaNum = baselineVal !== null && championVal !== null ? championVal - baselineVal : null;
  const formatNum = (n) => (Math.abs(n) >= 100 ? n.toFixed(1) : Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/\.?0+$/, ""));
  const metricValue = primaryMetric && displayRow ? (displayRow[primaryMetric] || (championVal !== null ? formatNum(championVal) : "–")) : `${keptCount}/${rows.length} kept`;
  const metricDelta =
    verdictCol && !championRow
      ? `0/${rows.length} kept`
      : deltaNum !== null
        ? `${deltaNum >= 0 ? "+" : ""}${formatNum(deltaNum)} vs r1`
        : rows.length
          ? `${keptCount}/${rows.length} kept`
          : "no rows";

  let spentUsd = null;
  if (costCol) {
    const costs = rows.map((r) => parseNumericValue(r[costCol])).filter((n) => n !== null);
    if (costs.length) spentUsd = costs.reduce((a, b) => a + b, 0);
  }

  let derivedStatus = normalizeStatus(status);
  if (!derivedStatus) {
    const lastVerdicts = verdictCol ? rows.slice(-2).map((r) => r[verdictCol]) : [];
    if (verdictCol && rows.some((r) => PASS_VERDICT_RE.test(String(r[verdictCol] ?? "").trim()))) {
      derivedStatus = "CHAMPION READY";
    } else if (verdictCol && lastVerdicts.length >= 2 && lastVerdicts.every((v) => REJECT_VERDICT_RE.test(String(v ?? "").trim()))) {
      derivedStatus = "PLATEAUED";
    } else {
      derivedStatus = "RUNNING";
    }
  }

  return {
    idCol,
    verdictCol,
    commitCol,
    hypCol,
    costCol,
    numericCols,
    primaryMetric,
    direction: resolvedDirection,
    championRow,
    championCommit: commitCol && championRow ? String(championRow[commitCol] ?? "").slice(0, 12) : "",
    keptCount,
    metricLabel: primaryMetric ?? "Kept",
    metricValue,
    metricDelta,
    spentUsd,
    status: derivedStatus,
  };
}

const STATUS_CLASS = {
  "CHAMPION READY": "pass",
  PLATEAUED: "warn",
  RUNNING: "info",
};

export function renderTsvReport({
  project,
  runId,
  kind,
  title,
  columns,
  rows,
  analysis,
  direction = analysis?.direction ?? "higher",
  judgeCalls = null,
  uncachedInputTokens = null,
  hubBackHref = "../../../index.html",
}) {
  const resolvedDirection = normalizeDirection(direction);
  const statusTone = STATUS_CLASS[analysis.status] ?? "info";
  const seriesByMetric = {};
  for (const col of analysis.numericCols) {
    let bestSoFar = null;
    seriesByMetric[col] = rows.map((row, idx) => {
      const value = parseNumericValue(row[col]);
      const verdict = analysis.verdictCol ? row[analysis.verdictCol] : "";
      const kept = KEEP_VERDICT_RE.test(String(verdict ?? "").trim());
      if (value !== null && (bestSoFar === null || kept || !analysis.verdictCol)) {
        if (bestSoFar === null) {
          bestSoFar = value;
        } else if (kept) {
          bestSoFar = resolvedDirection === "lower" ? Math.min(bestSoFar, value) : Math.max(bestSoFar, value);
        } else {
          bestSoFar = resolvedDirection === "lower" ? Math.min(bestSoFar, value) : Math.max(bestSoFar, value);
        }
      }
      return {
        index: idx,
        id: row[analysis.idCol] || `r${idx + 1}`,
        value,
        raw: row[col] ?? "",
        championLine: bestSoFar,
        verdict,
        commit: analysis.commitCol ? row[analysis.commitCol] : "",
        hypothesis: analysis.hypCol ? row[analysis.hypCol] : "",
      };
    });
  }

  const chartPayload = {
    primaryMetric: analysis.primaryMetric,
    direction: resolvedDirection,
    numericCols: analysis.numericCols,
    seriesByMetric,
    columns,
    rows,
  };

  const costDisplay = formatCostOrQuota({
    spentUsd: analysis.spentUsd,
    judgeCalls,
    uncachedInputTokens,
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} — Climb Observatory</title>
<style>
:root {
  color-scheme: light;
  --surface: #fcfcfb; --raised: #f4f3ef; --border: #dedcd6; --text: #111111; --muted: #55544f;
  --accent: #1d4ed8; --good: #166534; --good-bg: #dcfce7; --bad: #991b1b; --bad-bg: #fee2e2;
  --warn: #92400e; --warn-bg: #fef3c7; --info: #1e40af; --info-bg: #dbeafe; --radius: 8px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: #141417; --raised: #1e1e23; --border: #32323a; --text: #f2f2f4; --muted: #a1a1ad;
    --accent: #60a5fa; --good: #86efac; --good-bg: #143622; --bad: #fca5a5; --bad-bg: #441b1b;
    --warn: #fcd34d; --warn-bg: #3b2d10; --info: #93c5fd; --info-bg: #172554;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1200px; margin: 0 auto; padding: 28px 18px 64px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 24px; margin: 0 0 6px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
h2 { font-size: 18px; margin: 32px 0 12px; padding-top: 16px; border-top: 1px solid var(--border); }
code { font: 13px/1.45 ui-monospace, "SF Mono", Menlo, monospace; }
.muted { color: var(--muted); }
.topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; font-size: 13px; }
.status-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-radius: var(--radius); border: 1px solid var(--border); margin: 14px 0 18px; }
.status-banner.pass { border-color: var(--good); background: var(--good-bg); color: var(--good); }
.status-banner.warn { border-color: var(--warn); background: var(--warn-bg); color: var(--warn); }
.status-banner.info { border-color: var(--info); background: var(--info-bg); color: var(--info); }
.status-code { font-weight: 700; letter-spacing: 0.04em; font-size: 13px; }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 14px; margin: 0; }
.summary div, .chart-card, .inspector { background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; }
.summary dt { color: var(--muted); font-size: 13px; }
.summary dd { margin: 4px 0 0; font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
.metric-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.metric-btn { appearance: none; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: 600 12px/1.2 system-ui, sans-serif; cursor: pointer; }
.metric-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
.chart-svg { width: 100%; height: auto; display: block; }
.inspector { margin-top: 12px; font-size: 13px; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-weight: 600; font-size: 13px; }
tbody tr { cursor: pointer; }
tbody tr:hover, tbody tr.selected { background: var(--raised); }
.pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--raised); border: 1px solid var(--border); }
.pill.pass { color: var(--good); background: var(--good-bg); border-color: transparent; }
.pill.fail { color: var(--bad); background: var(--bad-bg); border-color: transparent; }
.pill.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.pill.info { color: var(--info); background: var(--info-bg); border-color: transparent; }
</style>
</head>
<body>
<main>
${hubBackHref ? `<div class="topbar"><a href="${escape(hubBackHref)}">← All Climbs (Observatory Index)</a><span class="muted">Updated ${escape(new Date().toISOString().replace("T", " ").slice(0, 19))} UTC</span></div>` : ""}
<h1>${escape(title)} <span class="pill info">${escape(kind.toUpperCase())}</span></h1>
<p class="muted">Project <code>${escape(project)}</code> · Run <code>${escape(runId)}</code> · Source <code>decision.tsv</code> · Direction <code>${escape(resolvedDirection)}</code></p>

<div class="status-banner ${statusTone}" data-status="${escape(analysis.status)}">
  <span class="status-code">${escape(analysis.status)}</span>
  <span>${escape(`${rows.length} round${rows.length === 1 ? "" : "s"} · ${analysis.metricLabel}: ${analysis.metricValue} (${analysis.metricDelta})`)}</span>
</div>

<dl class="summary">
<div><dt>Status</dt><dd>${escape(analysis.status)}</dd></div>
<div><dt>Rounds</dt><dd>${rows.length}</dd></div>
<div><dt>${escape(analysis.metricLabel)}</dt><dd>${escape(analysis.metricValue)}</dd></div>
<div><dt>Delta</dt><dd>${escape(analysis.metricDelta)}</dd></div>
<div><dt>Champion Commit</dt><dd>${analysis.championCommit ? `<code>${escape(analysis.championCommit)}</code>` : "–"}</dd></div>
<div><dt>Cost / Usage</dt><dd>${escape(costDisplay)}</dd></div>
</dl>

<h2>Progress Chart</h2>
<div class="chart-card">
${
  analysis.numericCols.length > 1
    ? `<div class="metric-tabs">${analysis.numericCols
        .map((c) => `<button type="button" class="metric-btn${c === analysis.primaryMetric ? " active" : ""}" data-metric="${escape(c)}">${escape(c)}</button>`)
        .join("")}</div>`
    : ""
}
<div id="tsv-chart">${analysis.primaryMetric ? "" : `<p class="muted">No numeric metric column detected in decision.tsv.</p>`}</div>
<div id="tsv-inspector" class="inspector muted">Click any point or table row to inspect its details.</div>
</div>

<h2>Decision Ledger (decision.tsv)</h2>
<div class="scroll"><table>
<thead><tr>${columns.map((c) => `<th>${escape(c)}</th>`).join("")}</tr></thead>
<tbody>${rows
    .map((row, idx) => {
      return `<tr data-row-idx="${idx}">${columns
        .map((col) => {
          const val = row[col] ?? "";
          if (col === analysis.verdictCol) {
            const tone = VERDICT_TONE[val.toLowerCase()] ?? (/keep|pass|accept/i.test(val) ? "pass" : /revert|fail|reject|discard/i.test(val) ? "fail" : /tie|inconclusive|blocked/i.test(val) ? "warn" : "");
            return `<td><span class="pill ${tone}">${escape(val)}</span></td>`;
          }
          if (col === analysis.idCol || col === analysis.commitCol) return `<td><code>${escape(val)}</code></td>`;
          return `<td>${escape(val)}</td>`;
        })
        .join("")}</tr>`;
    })
    .join("\n")}</tbody>
</table></div>
</main>
<script id="tsv-data" type="application/json">${safeJsonScript(chartPayload)}</script>
<script>
(() => {
  const el = document.getElementById("tsv-data");
  if (!el) return;
  const data = JSON.parse(el.textContent);
  let activeMetric = data.primaryMetric;
  let selectedIdx = data.rows.length ? data.rows.length - 1 : -1;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function inspectRow(idx) {
    selectedIdx = idx;
    document.querySelectorAll("tbody tr[data-row-idx]").forEach((tr) => tr.classList.toggle("selected", Number(tr.getAttribute("data-row-idx")) === idx));
    const box = document.getElementById("tsv-inspector");
    const row = data.rows[idx];
    if (!box || !row) return;
    box.classList.remove("muted");
    box.innerHTML = data.columns.map((c) => "<strong>" + esc(c) + ":</strong> " + esc(row[c] ?? "")).join(" · ");
  }

  function renderChart() {
    const host = document.getElementById("tsv-chart");
    if (!host || !activeMetric || !data.seriesByMetric[activeMetric]) return;
    const pts = data.seriesByMetric[activeMetric].filter((p) => p.value !== null);
    if (!pts.length) { host.innerHTML = '<p class="muted">No numeric points for ' + esc(activeMetric) + ".</p>"; return; }
    const W = 880, H = 260, padL = 58, padR = 24, padT = 20, padB = 34;
    const vals = pts.map((p) => p.value);
    const minV = Math.min(...vals), maxV = Math.max(...vals);
    const span = maxV - minV || 1;
    const yMin = minV - span * 0.12, yMax = maxV + span * 0.12;
    const xOf = (i) => padL + (pts.length === 1 ? (W - padL - padR) / 2 : (i / (pts.length - 1)) * (W - padL - padR));
    const yOf = (v) => padT + (1 - (v - yMin) / (yMax - yMin)) * (H - padT - padB);

    const linePath = pts.map((p, i) => (i === 0 ? "M" : "L") + xOf(i).toFixed(1) + "," + yOf(p.value).toFixed(1)).join(" ");
    const champPts = pts.filter((p) => p.championLine !== null);
    const champPath = champPts.map((p, i) => {
      const idx = pts.indexOf(p);
      return (i === 0 ? "M" : "L") + xOf(idx).toFixed(1) + "," + yOf(p.championLine).toFixed(1);
    }).join(" ");

    const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + t * (yMax - yMin));
    const grid = ticks.map((v) => {
      const y = yOf(v).toFixed(1);
      return '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="var(--border)" stroke-dasharray="3 3" />' +
        '<text x="' + (padL - 8) + '" y="' + (Number(y) + 4) + '" text-anchor="end" fill="var(--muted)" font-size="11">' + esc(Number(v.toFixed(3))) + "</text>";
    }).join("");

    const dots = pts.map((p, i) => {
      const x = xOf(i).toFixed(1), y = yOf(p.value).toFixed(1);
      const fill = /pass|keep|accept/i.test(p.verdict) ? "var(--good)" : /revert|fail|reject|discard/i.test(p.verdict) ? "var(--bad)" : /tie|inconclusive/i.test(p.verdict) ? "var(--warn)" : "var(--accent)";
      const r = p.index === selectedIdx ? 7 : 5;
      return '<g class="pt" data-pt-idx="' + p.index + '" style="cursor:pointer">' +
        '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + fill + '" stroke="var(--surface)" stroke-width="2"><title>' + esc(p.id + ": " + p.raw + (p.verdict ? " (" + p.verdict + ")" : "") + (p.hypothesis ? " — " + p.hypothesis : "")) + "</title></circle>" +
        '<text x="' + x + '" y="' + (H - 10) + '" text-anchor="middle" fill="var(--muted)" font-size="11">' + esc(p.id) + "</text></g>";
    }).join("");

    host.innerHTML = '<svg class="chart-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(activeMetric) + ' progress chart">' +
      grid +
      (champPath ? '<path d="' + champPath + '" fill="none" stroke="var(--good)" stroke-width="2" stroke-dasharray="6 4" opacity="0.7" />' : "") +
      '<path d="' + linePath + '" fill="none" stroke="var(--accent)" stroke-width="2.5" />' +
      dots + "</svg>";

    host.querySelectorAll("[data-pt-idx]").forEach((g) => {
      g.addEventListener("click", () => { inspectRow(Number(g.getAttribute("data-pt-idx"))); renderChart(); });
    });
  }

  document.querySelectorAll("[data-metric]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeMetric = btn.getAttribute("data-metric");
      document.querySelectorAll("[data-metric]").forEach((b) => b.classList.toggle("active", b === btn));
      renderChart();
    });
  });
  document.querySelectorAll("tbody tr[data-row-idx]").forEach((tr) => {
    tr.addEventListener("click", () => { inspectRow(Number(tr.getAttribute("data-row-idx"))); renderChart(); });
  });
  if (selectedIdx >= 0) inspectRow(selectedIdx);
  renderChart();
})();
</script>
</body>
</html>
`;
}

export async function publishTsvRun({
  project,
  runId,
  kind,
  tsvPath,
  direction = "higher",
  title = null,
  status = null,
  metricCol = null,
  judgeCalls = null,
  uncachedInputTokens = null,
  outputTokens = null,
  referenceAssets = [],
  env = process.env,
  hubRoot = hubDir(env),
  sync = true,
  encoder,
  log = () => {},
  runCmd = runProcess,
}) {
  assertSafeSegment(project, "project");
  assertSafeSegment(runId, "run id");
  if (!VALID_TSV_KINDS.has(kind)) {
    throw new HubError(`--kind must be "eval", "bench", or "game" (got ${JSON.stringify(kind)})`);
  }
  const resolvedDirection = normalizeDirection(direction);
  if (!tsvPath || !existsSync(tsvPath)) {
    throw new HubError(`TSV file not found: ${tsvPath}`);
  }
  const tsvText = readFileSync(tsvPath, "utf8");
  const parsed = parseTsv(tsvText);
  if (!parsed.columns.length) {
    throw new HubError(`TSV file is empty: ${tsvPath}`);
  }
  const analysis = analyzeTsv(parsed, { metricCol, status, direction: resolvedDirection });
  const runHubDir = join(hubRoot, "runs", project, runId);
  mkdirSync(runHubDir, { recursive: true });

  const destTsv = join(runHubDir, "decision.tsv");
  writeFileAtomic(destTsv, tsvText);

  const refKeep = [];
  if (referenceAssets?.length) {
    const assetsDir = join(hubRoot, "assets");
    const resolvedEncoder = encoder ?? detectWebpEncoder({ env });
    for (const item of referenceAssets) {
      const file = typeof item === "string" ? item : (item?.file ?? item?.path);
      if (!file || !existsSync(file)) continue;
      const asset = await ingestAsset(file, assetsDir, { encoder: resolvedEncoder, runCmd, env });
      if (asset) refKeep.push(asset.relPath);
    }
  }
  const keepAssets = [...new Set(refKeep)].sort();

  const kindLabel = kind === "eval" ? "Eval Climb" : kind === "bench" ? "Bench Climb" : "Game Climb";
  const pageTitle = title || `${kindLabel}: ${project}`;
  const html = renderTsvReport({
    project,
    runId,
    kind,
    title: pageTitle,
    columns: parsed.columns,
    rows: parsed.rows,
    analysis,
    direction: resolvedDirection,
    judgeCalls,
    uncachedInputTokens,
    hubBackHref: "../../../index.html",
  });
  const reportFile = join(runHubDir, "report.html");
  writeFileAtomic(reportFile, html);

  const now = new Date().toISOString();
  const manifest = {
    schemaVersion: 1,
    kind,
    direction: resolvedDirection,
    project,
    runId,
    title: pageTitle,
    status: analysis.status,
    createdAt: now,
    updatedAt: now,
    reportPath: `runs/${project}/${runId}/report.html`,
    decisionTsvPath: `runs/${project}/${runId}/decision.tsv`,
    summary: {
      rounds: parsed.rows.length,
      championRound: null,
      championCommit: analysis.championCommit,
      spentUsd: analysis.spentUsd,
      judgeCalls,
      uncachedInputTokens,
      outputTokens,
      direction: resolvedDirection,
      metricLabel: analysis.metricLabel,
      metricValue: analysis.metricValue,
      metricDelta: analysis.metricDelta,
    },
    keep_assets: keepAssets,
    intermediate_assets: [],
    ...(keepAssets.length ? { asset_roles: { reference: keepAssets } } : {}),
  };
  const manifestFile = join(runHubDir, "run-manifest.json");
  writeJsonAtomic(manifestFile, manifest);

  const indexFile = rebuildHubIndex(hubRoot, { env, log });
  const syncResult =
    sync === "background"
      ? scheduleHubSync(hubRoot, { env, log })
      : sync
        ? await syncHub(hubRoot, { env, log, runCmd })
        : { synced: false, skipped: true, ok: true };
  const hubCfg = loadHubConfig(env);
  const publicUrl = hubCfg.url ? `${hubCfg.url}/runs/${encodeURIComponent(project)}/${encodeURIComponent(runId)}/report.html` : null;

  return {
    hubRoot,
    runHubDir,
    reportFile,
    manifestFile,
    indexFile,
    manifest,
    syncResult,
    publicUrl,
  };
}

// --- Unified Top-Level Hub Run Index (hub/index.html) ---

function scanRunsDir(runsRoot, seenKeys, manifests) {
  if (!existsSync(runsRoot)) return;
  for (const projectEntry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    const projectDir = join(runsRoot, projectEntry.name);
    for (const runEntry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!runEntry.isDirectory()) continue;
      const manifestFile = join(projectDir, runEntry.name, "run-manifest.json");
      if (!existsSync(manifestFile)) continue;
      try {
        const m = JSON.parse(readFileSync(manifestFile, "utf8"));
        if (m && typeof m === "object" && m.project && m.runId && m.reportPath) {
          const key = `${m.project}/${m.runId}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            manifests.push(m);
          }
        }
      } catch {
        // Ignore malformed manifests so one bad file never breaks the hub index.
      }
    }
  }
}

export function scanHubManifests(hubRoot, { env = process.env } = {}) {
  const manifests = [];
  const seen = new Set();
  scanRunsDir(join(hubRoot, "runs"), seen, manifests);
  const legacy = legacyStateDir(env);
  if (legacy && hubRoot === hubDir(env)) {
    scanRunsDir(join(legacy, "hub", "runs"), seen, manifests);
  }
  manifests.sort((a, b) => String(b.updatedAt ?? b.createdAt ?? b.runId).localeCompare(String(a.updatedAt ?? a.createdAt ?? a.runId)));
  return manifests;
}

export function renderHubIndex(manifests, { generatedAt = new Date().toISOString() } = {}) {
  const projects = [...new Set(manifests.map((m) => m.project))].sort();
  const runningCount = manifests.filter((m) => m.status === "RUNNING").length;
  const readyCount = manifests.filter((m) => m.status === "CHAMPION READY").length;
  const plateauCount = manifests.filter((m) => m.status === "PLATEAUED").length;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Climb Observatory — All Runs</title>
<style>
:root {
  color-scheme: light;
  --surface: #fcfcfb; --raised: #f4f3ef; --border: #dedcd6; --text: #111111; --muted: #55544f;
  --accent: #1d4ed8; --good: #166534; --good-bg: #dcfce7; --bad: #991b1b; --bad-bg: #fee2e2;
  --warn: #92400e; --warn-bg: #fef3c7; --info: #1e40af; --info-bg: #dbeafe; --radius: 8px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: #141417; --raised: #1e1e23; --border: #32323a; --text: #f2f2f4; --muted: #a1a1ad;
    --accent: #60a5fa; --good: #86efac; --good-bg: #143622; --bad: #fca5a5; --bad-bg: #441b1b;
    --warn: #fcd34d; --warn-bg: #3b2d10; --info: #93c5fd; --info-bg: #172554;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1240px; margin: 0 auto; padding: 32px 18px 64px; }
a { color: var(--accent); text-decoration: none; font-weight: 600; }
a:hover { text-decoration: underline; }
h1 { font-size: 26px; margin: 0 0 6px; }
code { font: 13px/1.45 ui-monospace, "SF Mono", Menlo, monospace; }
.muted { color: var(--muted); }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 14px; margin: 18px 0 22px; }
.summary div { background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; }
.summary dt { color: var(--muted); font-size: 13px; }
.summary dd { margin: 4px 0 0; font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
.filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 16px; }
.filter-btn { appearance: none; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: 600 12px/1.2 system-ui, sans-serif; cursor: pointer; }
.filter-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
.search { padding: 6px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: 13px system-ui, sans-serif; min-width: 200px; margin-left: auto; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
th { font-weight: 600; font-size: 13px; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--raised); border: 1px solid var(--border); white-space: nowrap; }
.pill.pass { color: var(--good); background: var(--good-bg); border-color: transparent; }
.pill.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.pill.info { color: var(--info); background: var(--info-bg); border-color: transparent; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main>
<h1>Climb Observatory</h1>
<p class="muted">Live multi-round UI, Game, Eval, and Bench hill-climbs across all projects · Generated ${escape(generatedAt.replace("T", " ").slice(0, 19))} UTC</p>

<dl class="summary">
<div><dt>Total Runs</dt><dd>${manifests.length}</dd></div>
<div><dt>Projects</dt><dd>${projects.length}</dd></div>
<div><dt>Running</dt><dd>${runningCount}</dd></div>
<div><dt>Champion Ready</dt><dd>${readyCount}</dd></div>
<div><dt>Plateaued</dt><dd>${plateauCount}</dd></div>
</dl>

<div class="filters">
  <button type="button" class="filter-btn active" data-kind="all">All Kinds</button>
  <button type="button" class="filter-btn" data-kind="ui">UI</button>
  <button type="button" class="filter-btn" data-kind="game">Game</button>
  <button type="button" class="filter-btn" data-kind="eval">Eval</button>
  <button type="button" class="filter-btn" data-kind="bench">Bench</button>
  <button type="button" class="filter-btn active" data-status-filter="all">All Statuses</button>
  <button type="button" class="filter-btn" data-status-filter="RUNNING">Running</button>
  <button type="button" class="filter-btn" data-status-filter="CHAMPION READY">Champion Ready</button>
  <button type="button" class="filter-btn" data-status-filter="PLATEAUED">Plateaued</button>
  <input type="search" id="hub-search" class="search" placeholder="Filter by project or run…">
</div>

${
  manifests.length
    ? `<div class="scroll"><table>
<thead><tr><th>Project / Run</th><th>Kind</th><th>Status</th><th class="num">Rounds</th><th>Metric / Delta</th><th>Champion Commit</th><th class="num">Cost / Usage</th><th>Updated</th></tr></thead>
<tbody>${manifests
        .map((m) => {
          const s = m.summary ?? {};
          const tone = STATUS_CLASS[m.status] ?? "info";
          const costText = formatCostOrQuota({
            spentUsd: s.spentUsd,
            judgeCalls: s.judgeCalls,
            uncachedInputTokens: s.uncachedInputTokens,
          });
          const champText = s.championCommit
            ? `<code>${escape(s.championCommit)}</code>${s.championRound ? ` <span class="muted">(R${escape(s.championRound)})</span>` : ""}`
            : "–";
          const updated = String(m.updatedAt ?? m.createdAt ?? "").replace("T", " ").slice(0, 16);
          return `<tr data-run-kind="${escape(m.kind)}" data-run-status="${escape(m.status)}" data-run-search="${escape(`${m.project} ${m.runId} ${m.title ?? ""}`.toLowerCase())}">` +
            `<td><a href="${escape(m.reportPath)}">${escape(m.project)}</a><br><span class="muted"><code>${escape(m.runId)}</code></span></td>` +
            `<td><span class="pill">${escape(String(m.kind ?? "ui").toUpperCase())}</span></td>` +
            `<td><span class="pill ${tone}">${escape(m.status)}</span></td>` +
            `<td class="num">${escape(s.rounds ?? 0)}</td>` +
            `<td><strong>${escape(s.metricValue ?? "–")}</strong>${s.metricDelta ? `<br><span class="muted">${escape(s.metricDelta)}</span>` : ""}</td>` +
            `<td>${champText}</td>` +
            `<td class="num">${escape(costText)}</td>` +
            `<td class="muted">${escape(updated)}</td></tr>`;
        })
        .join("\n")}</tbody></table></div>`
    : `<p class="muted">No climbs published yet. Run <code>climb capture</code>, <code>climb round</code>, or <code>climb publish-tsv</code>.</p>`
}
</main>
<script>
(() => {
  let kindFilter = "all";
  let statusFilter = "all";
  let query = "";
  function apply() {
    document.querySelectorAll("tbody tr[data-run-kind]").forEach((tr) => {
      const kOk = kindFilter === "all" || tr.getAttribute("data-run-kind") === kindFilter;
      const sOk = statusFilter === "all" || tr.getAttribute("data-run-status") === statusFilter;
      const qOk = !query || (tr.getAttribute("data-run-search") || "").includes(query);
      tr.hidden = !(kOk && sOk && qOk);
    });
  }
  document.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => {
    kindFilter = b.getAttribute("data-kind");
    document.querySelectorAll("[data-kind]").forEach((x) => x.classList.toggle("active", x === b));
    apply();
  }));
  document.querySelectorAll("[data-status-filter]").forEach((b) => b.addEventListener("click", () => {
    statusFilter = b.getAttribute("data-status-filter");
    document.querySelectorAll("[data-status-filter]").forEach((x) => x.classList.toggle("active", x === b));
    apply();
  }));
  const search = document.getElementById("hub-search");
  if (search) search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); apply(); });
})();
</script>
</body>
</html>
`;
}

export function rebuildHubIndex(hubRoot, { env = process.env } = {}) {
  mkdirSync(hubRoot, { recursive: true });
  const manifests = scanHubManifests(hubRoot, { env });
  const indexFile = join(hubRoot, "index.html");
  writeFileAtomic(indexFile, renderHubIndex(manifests));
  return indexFile;
}

if (import.meta.main && process.argv[2] === "--sync-worker") {
  const targetHubRoot = process.argv[3];
  if (targetHubRoot) {
    await runBackgroundSyncWorker(targetHubRoot).catch(() => {});
  }
}
