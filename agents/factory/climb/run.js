// Unified Climb Run Management:
// - Preserves exact v2 `ui` run directory (`statePath("ui", <name>, "runs")`), `run.json` version 2,
//   and exact v2 `identity(config)` hash continuity.
// - Stores v3 `climb` runs under `statePath("climb", <name>, "runs")` with `run.json` version 3.
// - Automatic read-fallback to legacy `~/.local/share/claude-factory` when locating existing runs.
// - Records quota-aware ledger entries (calls, uncachedInputTokens, cacheReadTokens, outputTokens, durationMs, usd).
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendJsonl, legacyStateDir, readJson, readJsonl, stateDir, statePath, writeJsonAtomic } from "../lib/state.js";
import { runCustomAdapter } from "./adapter.js";
import { CaptureError, captureVersion, prepareRevision, resolveRev, runSetup } from "./capture.js";
import { captureTargets } from "./config.js";
import { councilVersion } from "./council.js";
import { sumQuotaEntries } from "./ledger.js";

export class RunError extends Error {}

export const namespaceOf = (config) => (config?.version === 2 ? "ui" : "climb");

export const runsDir = (config) => dirname(statePath(namespaceOf(config), config.name, "runs", "run"));

export function identity(config) {
  if (config?.version === 2) {
    // Bit-for-bit identical to UI Hill-Climb v2 so in-flight v2 runs never invalidate!
    return createHash("sha256")
      .update(JSON.stringify([config.hash, config.briefHash, councilVersion()]))
      .digest("hex")
      .slice(0, 16);
  }
  return createHash("sha256")
    .update(JSON.stringify(["v3", config.hash, config.briefHash, config.mode, councilVersion()]))
    .digest("hex")
    .slice(0, 16);
}

const stamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");

function candidateRunRoots(config, env = process.env) {
  const ns = namespaceOf(config);
  const roots = [join(stateDir(env), ns, config.name, "runs")];
  const legacy = legacyStateDir(env);
  if (legacy) {
    roots.push(join(legacy, ns, config.name, "runs"));
    if (ns === "climb") {
      roots.push(join(legacy, "ui", config.name, "runs"));
    }
  }
  return [...new Set(roots)];
}

export function findRun(config, id, { env = process.env } = {}) {
  const entries = new Map();
  // Search oldest/legacy first so primary stateDir overrides on ID collision.
  for (const dir of candidateRunRoots(config, env).reverse()) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const runFile = join(dir, name, "run.json");
      if (existsSync(runFile)) {
        entries.set(name, join(dir, name));
      }
    }
  }
  const ids = [...entries.keys()].sort();
  if (id && !entries.has(id)) throw new RunError(`no run ${id} for ${config.name}; runs: ${ids.join(", ") || "none"}`);
  const pick = id ?? ids.at(-1);
  if (!pick) return null;
  const dir = entries.get(pick);
  return { ...readJson(join(dir, "run.json")), dir };
}

export async function openRun(config, { id, fresh = false, baseline = null } = {}) {
  const key = identity(config);
  const found = fresh && !id ? null : findRun(config, id);
  if (found) {
    if (found.identity !== key)
      throw new RunError(
        `run ${found.id} was started with a different ${config.version === 2 ? "ui-climb.json, ui-brief.md" : "climb.json, brief"}, or judge version; pass --new-run to start a new run.`,
      );
    if (baseline) {
      const requestedSha = await resolveRev(config.rootDir, baseline);
      if (found.baseline?.sha !== requestedSha) {
        throw new RunError(
          `run ${found.id} uses baseline ${found.baseline?.rev ?? "unknown"} (${(found.baseline?.sha ?? "").slice(0, 12)}), which differs from --baseline ${baseline} (${requestedSha.slice(0, 12)}); pass --new-run to start a new run.`,
        );
      }
    }
    return found;
  }
  const baselineRev = baseline || config.baseline;
  const sha = await resolveRev(config.rootDir, baselineRev);
  const run =
    config.version === 2
      ? {
          version: 2,
          id: stamp(),
          identity: key,
          created: new Date().toISOString(),
          config: config.file,
          brief: config.briefFile,
          baseline: { rev: baselineRev, sha, ...(baseline ? { override: true } : {}) },
          council: councilVersion(),
        }
      : {
          version: 3,
          id: stamp(),
          identity: key,
          mode: config.mode,
          created: new Date().toISOString(),
          config: config.file,
          brief: config.briefFile,
          baseline: { rev: baselineRev, sha, ...(baseline ? { override: true } : {}) },
          council: councilVersion(),
        };
  const dir = join(runsDir(config), run.id);
  if (existsSync(join(dir, "run.json"))) throw new RunError(`run ${run.id} already exists; wait a second and try again`);
  writeJsonAtomic(join(dir, "run.json"), run);
  return { ...run, dir };
}

const LOCK_WRITE_MS = 10_000;

function holderAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export function lockRun(run, { now = Date.now } = {}) {
  const file = join(run.dir, "lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let text;
      let age;
      try {
        text = readFileSync(file, "utf8").trim();
        age = now() - statSync(file).mtimeMs;
      } catch (read) {
        if (read.code === "ENOENT") continue;
        throw read;
      }
      const pid = /^[1-9]\d*$/.test(text) ? Number(text) : null;
      if (pid === null ? age < LOCK_WRITE_MS : holderAlive(pid))
        throw new RunError(
          `run ${run.id} is in use${pid ? ` by process ${pid}` : ""}; wait for it to finish${pid ? "" : `, or remove ${file} if no ui command is running`}`,
        );
      rmSync(file, { force: true });
    }
  }
  throw new RunError(`could not lock run ${run.id}: another process keeps taking ${file}`);
}

export const ledgerPath = (run) => join(run.dir, "ledger.jsonl");
export const ledgerEntries = (run) => readJsonl(ledgerPath(run));
export const ledgerTotals = (run) => sumQuotaEntries(ledgerEntries(run));
export const spent = (run) => readJsonl(ledgerPath(run)).reduce((sum, entry) => sum + (entry.usd ?? 0), 0);

export const record = (run, what, usd, telemetry = {}) =>
  appendJsonl(ledgerPath(run), {
    at: new Date().toISOString(),
    what,
    usd: usd ?? 0,
    ...(typeof telemetry.calls === "number" ? { calls: telemetry.calls } : {}),
    ...(typeof telemetry.uncachedInputTokens === "number" ? { uncachedInputTokens: telemetry.uncachedInputTokens } : {}),
    ...(typeof telemetry.cacheReadTokens === "number" ? { cacheReadTokens: telemetry.cacheReadTokens } : {}),
    ...(typeof telemetry.outputTokens === "number" ? { outputTokens: telemetry.outputTokens } : {}),
    ...(typeof telemetry.thinkingTokens === "number" ? { thinkingTokens: telemetry.thinkingTokens } : {}),
    ...(typeof telemetry.durationMs === "number" ? { durationMs: telemetry.durationMs } : {}),
  });

export const versionDir = (run, name) => join(run.dir, "versions", name);
export const checkpointDirOf = (config, run) =>
  config?.adapter?.checkpoint?.dir
    ? join(dirname(config.file), config.adapter.checkpoint.dir)
    : join(run.dir, "checkpoints");
export const roundsPath = (run) => join(run.dir, "rounds.jsonl");
export const decisionPath = (run) => join(run.dir, "decision.tsv");
export const rounds = (run) => readJsonl(roundsPath(run));
export const fullRounds = (run, list = rounds(run)) =>
  list.map((round) => readJson(join(run.dir, "rounds", `round-${round.round}.json`), round));

const withMeta = (records, targets) => {
  const byId = new Map(targets.map((shot) => [shot.id, shot]));
  return records.map((item) => ({ ...byId.get(item.id), ...item }));
};

function saved(dir, targets) {
  const file = join(dir, "capture.json");
  const capture = readJson(file, null);
  if (!capture || !capture.shots.every((item) => existsSync(item.file))) return null;
  if (targets.some((shot) => !capture.shots.some((item) => item.id === shot.id))) return null;
  return capture;
}

export function savedAdapterRound(dir) {
  const file = join(dir, "climb-round.json");
  return readJson(file, null);
}

function fatal(records, what) {
  const broken = records.filter((item) => item.error);
  if (broken.length)
    throw new CaptureError(`${what} did not capture, so there is nothing to compare against: ${broken.map((item) => `${item.id}: ${item.error}`).join("; ")}`);
}

// Captures the baseline (origin/main) once per run — works for playwright, native-ui, AND custom adapters!
export async function baselineVersions(config, run, { log = () => {} } = {}) {
  const dir = versionDir(run, "baseline");
  if (config.adapter?.driver === "custom") {
    const existing = savedAdapterRound(dir);
    if (existing) {
      return { baseline: existing.blindBundle?.assets ?? [], baselineRound: existing, baselineResultPath: join(dir, "climb-round.json") };
    }
    log(`Evaluating baseline at ${run.baseline.sha.slice(0, 12)}…`);
    const source = await prepareRevision(config, run.baseline.sha);
    try {
      rmSync(dir, { recursive: true, force: true });
      const { round, resultPath } = await runCustomAdapter(config, {
        runId: run.id,
        roundId: "baseline",
        role: "baseline",
        rev: run.baseline.rev,
        commit: run.baseline.sha,
        dirty: false,
        workDir: source.root,
        sourceRoot: config.rootDir,
        outDir: dir,
        champion: null,
        baseline: null,
        checkpointDir: config.adapter.checkpoint?.enabled ? checkpointDirOf(config, run) : null,
      });
      writeJsonAtomic(resultPath, round);
      return { baseline: round.blindBundle?.assets ?? [], baselineRound: round, baselineResultPath: resultPath };
    } finally {
      source.dispose();
    }
  }

  const targets = captureTargets(config);
  if (!saved(dir, targets)) {
    log(`Capturing baseline at ${run.baseline.sha.slice(0, 12)}…`);
    const source = await prepareRevision(config, run.baseline.sha);
    try {
      rmSync(dir, { recursive: true, force: true });
      const records = await captureVersion(config, source.root, targets, { dir });
      fatal(records, `baseline (${run.baseline.sha.slice(0, 12)})`);
      writeJsonAtomic(join(dir, "capture.json"), { sha: run.baseline.sha, at: new Date().toISOString(), shots: records });
    } finally {
      source.dispose();
    }
  }
  return { baseline: withMeta(saved(dir, targets).shots, targets), baselineRound: null, baselineResultPath: null };
}

export async function withSource(config, { sha, root, forceExtract = false }, fn) {
  if (root) {
    const setup = await runSetup(config, root);
    if (!setup.ok) throw new CaptureError(`${setup.failed} in ${root}:\n${setup.results.at(-1).output}`);
    return fn(root);
  }
  const source = await prepareRevision(config, sha, { forceExtract });
  try {
    return await fn(source.root);
  } finally {
    source.dispose();
  }
}

export async function candidateShots(config, run, name, root, { targets = captureTargets(config) } = {}) {
  const dir = versionDir(run, name);
  rmSync(dir, { recursive: true, force: true });
  const records = await captureVersion(config, root, targets, { dir });
  writeJsonAtomic(join(dir, "capture.json"), { at: new Date().toISOString(), shots: records });
  return withMeta(records, targets);
}

export function roundShots(config, run, round) {
  if (config.adapter?.driver === "custom") {
    const savedRound = savedAdapterRound(versionDir(run, `round-${round}`));
    return savedRound?.blindBundle?.assets ?? null;
  }
  const targets = captureTargets(config);
  const capture = saved(versionDir(run, `round-${round}`), targets);
  return capture ? withMeta(capture.shots, targets) : null;
}

export const capturedShots = (run, name) => {
  const ui = readJson(join(versionDir(run, name), "capture.json"), null)?.shots;
  if (ui) return ui;
  const custom = savedAdapterRound(versionDir(run, name));
  return custom?.blindBundle?.assets ?? null;
};
