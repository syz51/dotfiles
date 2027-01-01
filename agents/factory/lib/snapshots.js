// Per-host compact summary snapshots for multi-Mac weekly metrics and scoring
// aggregation. Each Mac exports compact per-session metric summaries (no raw
// transcripts, prompt text or tool payloads) plus recent scores.jsonl records to
// an egress-free Tailscale storagectl destination (default: sai:factory/snapshots),
// and the weekly aggregator on Air pulls other hosts' snapshots to combine them.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { countCorrections } from "../metrics/corrections.js";
import { sessionPrs, sessionPushes } from "../metrics/prs.js";
import { sessionReviews } from "../metrics/reviews.js";
import { agentPreloads, dotfilesSkills, sessionSkillCorrections, sessionSkillLoads } from "../metrics/skills.js";
import { loadAntigravitySessions } from "./antigravity.js";
import { loadCodexSessions } from "./codex.js";
import { hostId } from "./host.js";
import { appendJsonl, readJsonl, seedLegacyStateFile, stateDir, stateReadPath, writeJsonAtomic } from "./state.js";
import { loadSessionsParallel } from "./transcripts.js";

export const SNAPSHOT_VERSION = 1;
export const DEFAULT_SNAPSHOT_DEST = "sai:factory/snapshots";
export const SNAPSHOT_INTERVAL_MS = 6 * 3_600_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SAFE_SNAPSHOT_FILE = /^[a-z0-9][a-z0-9._-]*\.json$/i;
const MISSING_REMOTE_DIR = /directory not found|object not found|not found/i;

export const snapshotDest = (env = process.env) =>
  (env.CLAUDE_FACTORY_SNAPSHOT_DEST || DEFAULT_SNAPSHOT_DEST).replace(/\/+$/, "");

export const storagectlBin = (env = process.env) =>
  env.CLAUDE_FACTORY_STORAGECTL || "storagectl";

export function storageCatalogCandidates(env = process.env, { platform = process.platform } = {}) {
  const home = env.HOME || homedir();
  const macPath = join(home, "Library", "Application Support", "Sai Storage", "storage.yml");
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  const linuxPath = join(xdgData, "sai-storage", "storage.yml");
  return platform === "darwin" ? [macPath, linuxPath] : [linuxPath, macPath];
}

export function defaultStorageCatalog(env = process.env, { platform = process.platform } = {}) {
  const candidates = storageCatalogCandidates(env, { platform });
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export function storagectlEnv(env = process.env, opts = {}) {
  const resolved = childEnv(env);
  if (!resolved.STORAGE_CATALOG?.trim()) {
    const candidate = defaultStorageCatalog(env, opts);
    if (existsSync(candidate)) resolved.STORAGE_CATALOG = candidate;
    else if (resolved.STORAGE_CATALOG === undefined) delete resolved.STORAGE_CATALOG;
  }
  return resolved;
}

export const remoteSnapshotsDir = (state = stateDir()) => join(state, "snapshots", "remote");
export const localSnapshotFile = (host = hostId(), state = stateDir()) => join(state, "snapshots", `${host}.json`);

export function summarizeSessionEntry(entry, host = hostId()) {
  const { session, prompts } = entry;
  const knownCalls = (session.toolCalls ?? []).filter((call) => call.ok !== null);
  const toolErrorSummary = session.toolErrorSummary ?? {
    known: knownCalls.length,
    errors: knownCalls.filter((call) => call.ok === false).length,
  };
  const skillCorrections = entry.skillCorrections ?? sessionSkillCorrections(prompts, entry.skillLoads, { origin: session.origin });
  return {
    host: session.host ?? host,
    id: session.id,
    harness: session.harness,
    project: session.project,
    cwd: session.cwd ?? null,
    title: session.title ?? null,
    startedAt: session.startedAt ?? null,
    endedAt: session.endedAt ?? null,
    durationMs: session.durationMs ?? 0,
    automation: Boolean(session.automation),
    origin: session.origin ?? null,
    ...(session.forkedFrom ? { forkedFrom: session.forkedFrom } : {}),
    promptCount: typeof entry.promptCount === "number" ? entry.promptCount : (prompts?.length ?? 0),
    hostPrompts: session.hostPrompts ?? 0,
    costUSD: session.costUSD ?? 0,
    estimatedCostUSD: session.estimatedCostUSD ?? session.costUSD ?? 0,
    costSource: session.costSource ?? "estimated",
    unpriced: Boolean(session.unpriced),
    models: session.models ?? {},
    costByModel: session.costByModel ?? {},
    usage: session.usage ?? {},
    interrupts: session.interrupts ?? 0,
    compactions: session.compactions ?? 0,
    apiErrors: session.apiErrors ?? {},
    malformedLines: session.malformedLines ?? 0,
    toolErrorSummary,
    subagents: (session.subagents ?? []).map((agent) => ({
      agentType: agent.agentType ?? null,
      model: agent.model ?? null,
      assistantMessages: agent.assistantMessages ?? 0,
      usage: agent.usage ?? {},
      costUSD: agent.costUSD ?? 0,
      toolCalls: agent.toolCalls ?? 0,
      toolErrors: agent.toolErrors ?? 0,
    })),
    prs: entry.prs ?? [],
    pushes: entry.pushes ?? [],
    corrections: entry.corrections ?? { followUps: 0, corrections: 0 },
    reviews: entry.reviews ?? { reviews: [], triages: [] },
    skillLoads: entry.skillLoads ?? [],
    skillCorrections,
  };
}

export function hydrateSnapshotEntry(summary, fallbackHost = "remote") {
  const host = typeof summary.host === "string" && summary.host ? summary.host : fallbackHost;
  const session = {
    host,
    remote: true,
    id: summary.id,
    harness: summary.harness,
    project: summary.project ?? summary.harness ?? "unknown",
    cwd: summary.cwd ?? null,
    title: summary.title ?? null,
    startedAt: summary.startedAt ?? null,
    endedAt: summary.endedAt ?? null,
    durationMs: summary.durationMs ?? 0,
    automation: Boolean(summary.automation),
    origin: summary.origin ?? null,
    ...(summary.forkedFrom ? { forkedFrom: summary.forkedFrom } : {}),
    prompts: [],
    hostPrompts: summary.hostPrompts ?? 0,
    costUSD: summary.costUSD ?? 0,
    estimatedCostUSD: summary.estimatedCostUSD ?? summary.costUSD ?? 0,
    costSource: summary.costSource ?? "estimated",
    unpriced: Boolean(summary.unpriced),
    models: summary.models ?? {},
    costByModel: summary.costByModel ?? {},
    usage: summary.usage ?? {},
    interrupts: summary.interrupts ?? 0,
    compactions: summary.compactions ?? 0,
    apiErrors: summary.apiErrors ?? {},
    malformedLines: summary.malformedLines ?? 0,
    toolCalls: [],
    toolErrorSummary: summary.toolErrorSummary ?? { known: 0, errors: 0 },
    subagents: summary.subagents ?? [],
    prLinks: [],
  };
  return {
    session,
    prompts: [],
    promptCount: summary.promptCount ?? 0,
    prs: summary.prs ?? [],
    pushes: summary.pushes ?? [],
    corrections: summary.corrections ?? { followUps: 0, corrections: 0 },
    reviews: summary.reviews ?? { reviews: [], triages: [] },
    skillLoads: summary.skillLoads ?? [],
    skillCorrections: summary.skillCorrections ?? {},
  };
}

export function validateSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "not a JSON object";
  if (value.version !== SNAPSHOT_VERSION) return `unsupported snapshot version: ${value.version}`;
  if (typeof value.host !== "string" || !value.host.trim()) return "missing host";
  if (!Array.isArray(value.sessions)) return "missing sessions list";
  if (value.scores !== undefined && !Array.isArray(value.scores)) return "scores must be a list";
  return null;
}

function scoreTimestamp(record) {
  const scored = Date.parse(record.scoredAt ?? "");
  if (Number.isFinite(scored)) return scored;
  const ended = Date.parse(record.endedAt ?? "");
  return Number.isFinite(ended) ? ended : -Infinity;
}

// Collapses raw append-only score rows per sessionId to at most two records:
// the latest record overall and, when distinct, the latest judged non-error
// record (preserving judged upgrades for mergeRemoteScores and latestBySession).
function deduplicateScores(records) {
  const bySession = new Map();
  for (const record of records) {
    if (!record || typeof record.sessionId !== "string" || !record.sessionId) continue;
    const ts = scoreTimestamp(record);
    const isJudged = Boolean(record.dimensions && !record.error);
    const prev = bySession.get(record.sessionId);
    if (!prev) {
      bySession.set(record.sessionId, {
        latest: record,
        latestTs: ts,
        latestJudged: isJudged ? record : null,
        latestJudgedTs: isJudged ? ts : -Infinity,
      });
      continue;
    }
    if (ts >= prev.latestTs) {
      prev.latest = record;
      prev.latestTs = ts;
    }
    if (isJudged && ts >= prev.latestJudgedTs) {
      prev.latestJudged = record;
      prev.latestJudgedTs = ts;
    }
  }
  const result = [];
  for (const { latest, latestJudged } of bySession.values()) {
    if (latestJudged && latestJudged !== latest) result.push(latestJudged);
    result.push(latest);
  }
  return result;
}

export async function buildHostSnapshot({
  host = hostId(),
  days = 14,
  scoreDays = 30,
  now = Date.now(),
  skills = dotfilesSkills(),
  preloads = agentPreloads(),
  sessions: preloadedSessions,
  loadClaude = loadSessionsParallel,
  loadCodex = loadCodexSessions,
  loadAntigravity = loadAntigravitySessions,
  scoresPath = stateReadPath(["scores.jsonl"]),
} = {}) {
  const since = now - days * DAY_MS;
  const loaded = preloadedSessions ?? [
    ...(await loadClaude({ since, until: now })),
    ...loadCodex({ since, until: now }),
    ...loadAntigravity({ since, until: now }),
  ];
  const byId = new Map();
  for (const session of loaded) {
    const ended = Date.parse(session.endedAt);
    if (!Number.isFinite(ended) || ended <= since || ended > now) continue;
    const prev = byId.get(session.id);
    if (!prev || ended > Date.parse(prev.endedAt)) byId.set(session.id, session);
  }
  const sessions = [...byId.values()].map((session) => summarizeSessionEntry({
    session: { ...session, host },
    prompts: session.prompts,
    prs: sessionPrs(session),
    pushes: sessionPushes(session),
    corrections: countCorrections(session.prompts),
    reviews: sessionReviews(session),
    skillLoads: sessionSkillLoads(session, { skills, preloads }),
  }, host));

  const scoreSince = now - scoreDays * DAY_MS;
  const recentScores = readJsonl(scoresPath).filter((record) => {
    if (record.host && record.host !== host) return false;
    const at = Date.parse(record.endedAt ?? record.scoredAt);
    return Number.isFinite(at) && at >= scoreSince;
  });
  const scores = deduplicateScores(recentScores)
    .map((record) => (record.host ? record : { ...record, host }));

  return {
    version: SNAPSHOT_VERSION,
    host,
    generatedAt: new Date(now).toISOString(),
    window: { since: new Date(since).toISOString(), until: new Date(now).toISOString(), days },
    sessions,
    scores,
  };
}

export function loadRemoteSnapshots(dir = remoteSnapshotsDir(), { localHost = hostId(), notes = [] } = {}) {
  if (!dir || !existsSync(dir)) return [];
  const snapshots = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !SAFE_SNAPSHOT_FILE.test(entry.name)) continue;
    const file = join(dir, entry.name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      notes.push(`Skipped unreadable remote snapshot ${entry.name}: ${error.message}`);
      continue;
    }
    const problem = validateSnapshot(parsed);
    if (problem) {
      notes.push(`Skipped invalid remote snapshot ${entry.name}: ${problem}`);
      continue;
    }
    if (parsed.host === localHost) continue;
    snapshots.push(parsed);
  }
  return snapshots;
}

// Deduplicates sessions across local and remote host snapshots by session id.
// Local entries always win; between two remote entries with the same id, the
// newer endedAt (then newer snapshot generatedAt) wins.
export function mergeSessionEntries(localEntries, remoteSnapshots) {
  const byId = new Map();
  for (const entry of localEntries) {
    const id = entry.session.id;
    const prev = byId.get(id);
    if (!prev || Date.parse(entry.session.endedAt) > Date.parse(prev.entry.session.endedAt)) {
      byId.set(id, { entry, local: true, generatedAt: Infinity });
    }
  }
  for (const snapshot of remoteSnapshots) {
    const snapAt = Date.parse(snapshot.generatedAt) || 0;
    for (const summary of snapshot.sessions ?? []) {
      if (!summary || typeof summary.id !== "string") continue;
      const prev = byId.get(summary.id);
      if (prev?.local) continue;
      const ended = Date.parse(summary.endedAt) || 0;
      const prevEnded = prev ? (Date.parse(prev.entry.session.endedAt) || 0) : -Infinity;
      if (!prev || ended > prevEnded || (ended === prevEnded && snapAt > prev.generatedAt)) {
        byId.set(summary.id, { entry: hydrateSnapshotEntry(summary, snapshot.host), local: false, generatedAt: snapAt });
      }
    }
  }
  return [...byId.values()].map((item) => item.entry);
}

// Appends unseen score records from remote host snapshots into scoresPath,
// deduplicating by sessionId:transcriptSha:rubricVersion while allowing a judged
// record to upgrade an earlier detector-only record.
export function mergeRemoteScores(snapshots, { localHost = hostId(), scoresPath = seedLegacyStateFile(["scores.jsonl"]) } = {}) {
  const existing = readJsonl(scoresPath);
  const judged = new Set();
  const any = new Set();
  const errorKeys = new Set();
  for (const record of existing) {
    const key = `${record.sessionId}:${record.transcriptSha}:${record.rubricVersion}`;
    any.add(key);
    if (record.dimensions && !record.error) judged.add(key);
    if (record.error) errorKeys.add(`${key}:${record.scoredAt ?? ""}`);
  }
  let added = 0;
  let skipped = 0;
  const hosts = new Set();
  for (const snapshot of snapshots) {
    if (!snapshot || snapshot.host === localHost) continue;
    for (const record of snapshot.scores ?? []) {
      if (!record || typeof record.sessionId !== "string" || typeof record.transcriptSha !== "string" || typeof record.rubricVersion !== "number") {
        skipped++;
        continue;
      }
      const key = `${record.sessionId}:${record.transcriptSha}:${record.rubricVersion}`;
      const isJudged = Boolean(record.dimensions && !record.error);
      if (record.error) {
        const errKey = `${key}:${record.scoredAt ?? ""}`;
        if (judged.has(key) || errorKeys.has(errKey)) {
          skipped++;
          continue;
        }
        errorKeys.add(errKey);
      } else if (isJudged) {
        if (judged.has(key)) {
          skipped++;
          continue;
        }
        judged.add(key);
        any.add(key);
      } else {
        if (any.has(key)) {
          skipped++;
          continue;
        }
        any.add(key);
      }
      const tagged = record.host ? record : { ...record, host: snapshot.host };
      appendJsonl(scoresPath, tagged);
      added++;
      hosts.add(tagged.host);
    }
  }
  return { added, skipped, hosts: [...hosts].sort() };
}

export function parseStoragectlList(stdout) {
  const files = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+\S+\s+(.+)$/.exec(line);
    const name = (match ? match[1] : line.split(/\s+/).at(-1) ?? "").trim();
    if (SAFE_SNAPSHOT_FILE.test(name)) files.push(name);
  }
  return [...new Set(files)].sort();
}

export async function uploadSnapshot(file, { host, dest, env = process.env } = {}) {
  const resolvedHost = host ?? hostId(env);
  const resolvedDest = (dest ?? snapshotDest(env)).replace(/\/+$/, "");
  const target = `${resolvedDest}/${resolvedHost}.json`;
  const result = await runProcess([storagectlBin(env), "put", file, target], { env: storagectlEnv(env), timeout: 60_000 });
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || "no output";
    throw new Error(`storagectl put ${target} exited ${result.code}: ${detail}`);
  }
  return target;
}

export async function publishHostSnapshot({
  host,
  dest,
  days = 14,
  scoreDays = 30,
  now = Date.now(),
  upload = true,
  out,
  scoresPath,
  env = process.env,
  ...buildOptions
} = {}) {
  const resolvedState = stateDir(env);
  const resolvedHost = host ?? hostId(env);
  const resolvedDest = (dest ?? snapshotDest(env)).replace(/\/+$/, "");
  const resolvedScoresPath = scoresPath ?? stateReadPath(["scores.jsonl"], env);
  const snapshot = await buildHostSnapshot({ host: resolvedHost, days, scoreDays, now, scoresPath: resolvedScoresPath, ...buildOptions });
  const file = out ?? localSnapshotFile(resolvedHost, resolvedState);
  writeJsonAtomic(file, snapshot, { compact: true });
  let target = null;
  if (upload) target = await uploadSnapshot(file, { host: resolvedHost, dest: resolvedDest, env });
  return { file, target, snapshot };
}

export async function syncRemoteSnapshots({
  dest,
  localHost,
  remoteDir,
  scoresPath,
  env = process.env,
} = {}) {
  const resolvedState = stateDir(env);
  const resolvedDest = (dest ?? snapshotDest(env)).replace(/\/+$/, "");
  const resolvedHost = localHost ?? hostId(env);
  const resolvedRemoteDir = remoteDir ?? remoteSnapshotsDir(resolvedState);
  const resolvedScoresPath = scoresPath ?? seedLegacyStateFile(["scores.jsonl"], env);
  const errors = [];
  const downloaded = [];
  const runEnv = storagectlEnv(env);
  let listing;
  try {
    listing = await runProcess([storagectlBin(env), "ls", resolvedDest], { env: runEnv, timeout: 30_000 });
  } catch (error) {
    errors.push(`storagectl ls ${resolvedDest}: ${error.message}`);
    const cached = loadRemoteSnapshots(resolvedRemoteDir, { localHost: resolvedHost });
    const merged = mergeRemoteScores(cached, { localHost: resolvedHost, scoresPath: resolvedScoresPath });
    return { ok: false, dest: resolvedDest, downloaded, hosts: cached.map((s) => s.host), scoresAdded: merged.added, scoresSkipped: merged.skipped, errors };
  }
  let files = [];
  let listingAuthoritative = false;
  if (listing.code === 0) {
    files = parseStoragectlList(listing.stdout);
    listingAuthoritative = true;
  } else {
    const detail = listing.stderr.trim() || listing.stdout.trim() || "no output";
    if (MISSING_REMOTE_DIR.test(detail)) listingAuthoritative = true;
    else errors.push(`storagectl ls ${resolvedDest} exited ${listing.code}: ${detail}`);
  }

  mkdirSync(resolvedRemoteDir, { recursive: true });
  const expectedFiles = new Set(files.filter((name) => name !== `${resolvedHost}.json`));
  if (listingAuthoritative) {
    for (const entry of readdirSync(resolvedRemoteDir, { withFileTypes: true })) {
      if (entry.isFile() && SAFE_SNAPSHOT_FILE.test(entry.name) && !expectedFiles.has(entry.name)) {
        rmSync(join(resolvedRemoteDir, entry.name), { force: true });
      }
    }
  }
  for (const name of expectedFiles) {
    const remotePath = `${resolvedDest}/${name}`;
    const target = join(resolvedRemoteDir, name);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      const got = await runProcess([storagectlBin(env), "get", remotePath, tmp], { env: runEnv, timeout: 60_000 });
      if (got.code !== 0) {
        rmSync(tmp, { force: true });
        errors.push(`storagectl get ${remotePath} exited ${got.code}: ${got.stderr.trim() || got.stdout.trim() || "no output"}`);
        continue;
      }
      const parsed = JSON.parse(readFileSync(tmp, "utf8"));
      const problem = validateSnapshot(parsed);
      if (problem) {
        rmSync(tmp, { force: true });
        errors.push(`invalid snapshot ${remotePath}: ${problem}`);
        continue;
      }
      renameSync(tmp, target);
      downloaded.push(parsed.host);
    } catch (error) {
      rmSync(tmp, { force: true });
      errors.push(`sync ${remotePath}: ${error.message}`);
    }
  }

  const snapshots = loadRemoteSnapshots(resolvedRemoteDir, { localHost: resolvedHost });
  const merged = mergeRemoteScores(snapshots, { localHost: resolvedHost, scoresPath: resolvedScoresPath });
  return {
    ok: errors.length === 0,
    dest: resolvedDest,
    downloaded: downloaded.sort(),
    hosts: snapshots.map((s) => s.host).sort(),
    scoresAdded: merged.added,
    scoresSkipped: merged.skipped,
    errors,
  };
}
