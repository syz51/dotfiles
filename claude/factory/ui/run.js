// A UI Hill-Climb v2 run: state directory, process lock, spending ledger, decision.tsv,
// and captured versions (baseline + each round's candidate).
// Run identity depends strictly on config, ui-brief.md, and councilVersion() — never on
// optional frontend-avoid.md.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendJsonl, readJson, readJsonl, statePath, writeJsonAtomic } from "../lib/state.js";
import { captureServed, CaptureError, captureShots, prepareRevision, resolveRev, runSetup, withServer } from "./capture.js";
import { captureTargets } from "./config.js";
import { councilVersion } from "./council.js";

export class RunError extends Error {}

export const runsDir = (config) => dirname(statePath("ui", config.name, "runs", "run"));

export function identity(config) {
  return createHash("sha256")
    .update(JSON.stringify([config.hash, config.briefHash, councilVersion()]))
    .digest("hex")
    .slice(0, 16);
}

const stamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");

export function findRun(config, id) {
  const dir = runsDir(config);
  const ids = existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, "run.json"))).sort() : [];
  if (id && !ids.includes(id)) throw new RunError(`no run ${id} for ${config.name}; runs: ${ids.join(", ") || "none"}`);
  const pick = id ?? ids.at(-1);
  return pick ? { ...readJson(join(dir, pick, "run.json")), dir: join(dir, pick) } : null;
}

export async function openRun(config, { id, fresh = false, baseline = null, skipBaseline = false } = {}) {
  const key = identity(config);
  const found = fresh && !id ? null : findRun(config, id);
  if (found) {
    if (found.identity !== key)
      throw new RunError(
        `run ${found.id} was started with a different ui-climb.json, ui-brief.md, or judge version; pass --new-run to start a new run.`,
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
  let sha;
  try {
    sha = await resolveRev(config.rootDir, baselineRev);
  } catch (error) {
    if (!skipBaseline) throw error;
    sha = await resolveRev(config.rootDir, "HEAD");
  }
  const run = {
    version: 2,
    id: stamp(),
    identity: key,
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
export const spent = (run) => readJsonl(ledgerPath(run)).reduce((sum, entry) => sum + entry.usd, 0);
export const record = (run, what, usd) => appendJsonl(ledgerPath(run), { at: new Date().toISOString(), what, usd });

export const versionDir = (run, name) => join(run.dir, "versions", name);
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

function fatal(records, what) {
  const broken = records.filter((item) => item.error);
  if (broken.length)
    throw new CaptureError(`${what} did not capture, so there is nothing to compare against: ${broken.map((item) => `${item.id}: ${item.error}`).join("; ")}`);
}

// Captures the baseline (origin/main) once per run.
export async function baselineVersions(config, run, { log = () => {} } = {}) {
  const targets = captureTargets(config);
  const dir = versionDir(run, "baseline");
  if (!saved(dir, targets)) {
    log(`Capturing baseline at ${run.baseline.sha.slice(0, 12)}…`);
    const source = await prepareRevision(config, run.baseline.sha);
    try {
      rmSync(dir, { recursive: true, force: true });
      await withServer(config, source.root, dir, async (origin) => {
        const records = await captureShots(targets, { dir, origin, settleMs: config.settleMs });
        fatal(records, `baseline (${run.baseline.sha.slice(0, 12)})`);
        writeJsonAtomic(join(dir, "capture.json"), { sha: run.baseline.sha, at: new Date().toISOString(), shots: records });
      });
    } finally {
      source.dispose();
    }
  }
  return { baseline: withMeta(saved(dir, targets).shots, targets) };
}

export async function withSource(config, { sha, root }, fn) {
  if (root) {
    const setup = await runSetup(config, root);
    if (!setup.ok) throw new CaptureError(`${setup.failed} in ${root}:\n${setup.results.at(-1).output}`);
    return fn(root);
  }
  const source = await prepareRevision(config, sha);
  try {
    return await fn(source.root);
  } finally {
    source.dispose();
  }
}

export async function candidateShots(config, run, name, root, { targets = captureTargets(config) } = {}) {
  const dir = versionDir(run, name);
  rmSync(dir, { recursive: true, force: true });
  const records = await captureServed(config, root, targets, { dir });
  writeJsonAtomic(join(dir, "capture.json"), { at: new Date().toISOString(), shots: records });
  return withMeta(records, targets);
}

export function roundShots(config, run, round) {
  const targets = captureTargets(config);
  const capture = saved(versionDir(run, `round-${round}`), targets);
  return capture ? withMeta(capture.shots, targets) : null;
}

export const capturedShots = (run, name) => readJson(join(versionDir(run, name), "capture.json"), null)?.shots ?? null;
