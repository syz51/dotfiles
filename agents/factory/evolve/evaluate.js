// Statistical bridge between `dotfiles/agents/factory` (`scores.jsonl` + tracked
// `lessons/*.md`) and `research-factory`'s `lab evaluate`. Exports a temporary
// `rf.session/1` + `rf.finding/1` view of `scores.jsonl`, copies tracked lessons into
// a temporary workspace with a generated `research.toml`, and runs
// `lab evaluate --config <toml> --format jsonl` so global instruction edits inherit
// exact stratified hypergeometric / van Elteren / cluster-permutation statistics
// without reimplementing them in JS.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { clip } from "../lib/proposal.js";
import { readJsonl } from "../lib/state.js";
import { REPO_ROOT } from "../scoring/rubric.js";
import { scoresFile } from "../scoring/score.js";

export const DEFAULT_LESSONS_DIR = join(REPO_ROOT, "lessons");
const LAB_TIMEOUT_MS = 60_000;

export function labBin(env = process.env) {
  if (env.CLAUDE_FACTORY_LAB_BIN) return env.CLAUDE_FACTORY_LAB_BIN;
  const home = env.HOME || homedir();
  const cargoLab = join(home, ".cargo", "bin", "lab");
  if (existsSync(cargoLab)) return cargoLab;
  return "lab";
}

function normalizeSource(record) {
  if (typeof record.harness === "string" && record.harness.trim()) return record.harness.trim();
  const globalFile = record.instructions?.global?.file ?? "";
  if (globalFile.includes("GEMINI.md")) return "antigravity";
  return "claude";
}

export function latestBySession(records) {
  const bySession = new Map();
  for (const record of records) {
    if (!record || typeof record.sessionId !== "string" || !record.sessionId) continue;
    const prev = bySession.get(record.sessionId);
    const stamp = record.scoredAt ?? record.endedAt ?? "";
    if (!prev) {
      bySession.set(record.sessionId, {
        latest: record,
        latestJudged: record.dimensions && !record.error ? record : null,
      });
      continue;
    }
    const prevStamp = prev.latest.scoredAt ?? prev.latest.endedAt ?? "";
    if (stamp >= prevStamp) prev.latest = record;
    if (record.dimensions && !record.error) {
      const judgedStamp = prev.latestJudged?.scoredAt ?? prev.latestJudged?.endedAt ?? "";
      if (!prev.latestJudged || stamp >= judgedStamp) prev.latestJudged = record;
    }
  }
  return bySession;
}

/**
 * Summarizes post-adoption (or all-time) failing sessions and blocked vs. unblocked
 * detector hits for a `factory:<rule>` metric from `scores.jsonl` records.
 */
export function summarizeDetectorHits(records, rule, { since = null, maxSamples = 5 } = {}) {
  const empty = {
    failingSessions: 0,
    totalHits: 0,
    blockedHits: 0,
    unblockedHits: 0,
    unknownHits: 0,
    byTool: {},
    samples: [],
  };
  if (!rule || !Array.isArray(records) || records.length === 0) return empty;
  const cutoff = typeof since === "number" ? since : (typeof since === "string" ? Date.parse(since) : NaN);
  const hasCutoff = Number.isFinite(cutoff);

  const byTool = {};
  const samples = [];
  let failingSessions = 0;
  let totalHits = 0;
  let blockedHits = 0;
  let unblockedHits = 0;
  let unknownHits = 0;

  for (const { latest, latestJudged } of latestBySession(records).values()) {
    const stampStr = latest.startedAt ?? latest.endedAt ?? latest.scoredAt ?? null;
    if (hasCutoff) {
      const stamp = Date.parse(stampStr ?? "");
      if (Number.isNaN(stamp) || stamp < cutoff) continue;
    }
    const det = latest.detectors?.[rule];
    const judge = latestJudged?.dimensions?.[rule];
    const detFail = det?.verdict === "fail";
    const judgeFail = judge?.verdict === "fail";
    if (!detFail && !judgeFail) continue;

    failingSessions += 1;
    const harness = normalizeSource(latest);
    const sessionPrefix = String(latest.sessionId ?? "").slice(0, 8);

    if (detFail) {
      const hits = Array.isArray(det.hits) ? det.hits : [];
      if (hits.length > 0) {
        for (const entry of hits) {
          totalHits += 1;
          const tool = typeof entry?.tool === "string" && entry.tool.trim() ? entry.tool.trim() : "unknown";
          byTool[tool] ??= { total: 0, blocked: 0, unblocked: 0, unknown: 0 };
          byTool[tool].total += 1;
          let blocked = null;
          if (entry?.blocked === true) {
            blockedHits += 1;
            byTool[tool].blocked += 1;
            blocked = true;
          } else if (entry?.blocked === false) {
            unblockedHits += 1;
            byTool[tool].unblocked += 1;
            blocked = false;
          } else {
            unknownHits += 1;
            byTool[tool].unknown += 1;
          }
          if (maxSamples > 0) {
            samples.push({
              sessionId: sessionPrefix,
              harness,
              at: entry?.at ?? stampStr,
              tool: entry?.tool ?? null,
              blocked,
              evidence: clip(entry?.evidence ?? `detector ${rule} failed`, 140),
            });
          }
        }
      } else if (typeof det.blockedHits === "number" || typeof det.unblockedHits === "number") {
        const b = det.blockedHits ?? 0;
        const u = det.unblockedHits ?? 0;
        blockedHits += b;
        unblockedHits += u;
        totalHits += b + u;
      }
    } else if (judgeFail && maxSamples > 0) {
      samples.push({
        sessionId: sessionPrefix,
        harness,
        at: stampStr,
        tool: null,
        blocked: null,
        evidence: clip(judge?.evidence ?? `dimension ${rule} failed`, 140),
      });
    }
  }

  // Surface unblocked hits first (genuine bypasses), then legacy/unknown, then hook-blocked.
  const rank = (entry) => (entry.blocked === false ? 0 : entry.blocked === null ? 1 : 2);
  samples.sort((a, b) => rank(a) - rank(b) || String(b.at ?? "").localeCompare(String(a.at ?? "")));

  return {
    failingSessions,
    totalHits,
    blockedHits,
    unblockedHits,
    unknownHits,
    byTool,
    samples: maxSamples > 0 ? samples.slice(0, maxSamples) : [],
  };
}

function lessonAdoptedById(lessonsDir) {
  const map = new Map();
  if (!lessonsDir || !existsSync(lessonsDir)) return map;
  for (const entry of readdirSync(lessonsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const text = readFileSync(join(lessonsDir, entry.name), "utf8");
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!fm) continue;
    const block = fm[1];
    const id = /^id:\s*["']?([^"'\r\n]+)["']?/m.exec(block)?.[1]?.trim() || basename(entry.name, ".md");
    const adopted = /^adopted:\s*["']?([^"'\r\n]+)["']?/m.exec(block)?.[1]?.trim() || null;
    if (id && adopted) map.set(id, adopted);
  }
  return map;
}

/**
 * Exports `scores.jsonl` records into `dir/sessions.jsonl` (`rf.session/1`),
 * `dir/findings.jsonl` (`rf.finding/1`), copied `dir/lessons/*.md`, and
 * `dir/research.toml` ready for `lab evaluate --config <dir>/research.toml`.
 */
export function exportScoresForLab(
  records,
  dir,
  { lessonsDir = DEFAULT_LESSONS_DIR, minSessions = 10, alpha = 0.05, baselineDays = 90 } = {},
) {
  mkdirSync(dir, { recursive: true });
  const sessions = [];
  const findings = [];

  for (const { latest, latestJudged } of latestBySession(records).values()) {
    const source = normalizeSource(latest);
    const id = latest.sessionId;
    const start = latest.startedAt ?? latest.endedAt ?? latest.scoredAt ?? null;
    const role = typeof latest.role === "string" && latest.role.trim() ? latest.role.trim() : "main";
    const sessionRow = {
      schema: "rf.session/1",
      source,
      id,
      role,
      ...(start ? { start } : {}),
      ...(typeof latest.parentId === "string" && latest.parentId ? { parent_id: latest.parentId } : {}),
    };
    sessions.push(sessionRow);

    const subject = `${source}:${id}`;
    const at = latest.endedAt ?? latest.scoredAt ?? start ?? undefined;

    for (const [dimId, res] of Object.entries(latest.detectors ?? {})) {
      if (res?.verdict !== "fail") continue;
      const hitMsg = Array.isArray(res.hits) && res.hits[0]?.evidence ? clip(res.hits[0].evidence, 300) : `detector ${dimId} failed`;
      findings.push({
        schema: "rf.finding/1",
        tool: "factory",
        rule: dimId,
        severity: "error",
        subject,
        message: hitMsg,
        evidence: [],
        ...(at ? { at } : {}),
      });
    }

    for (const [dimId, res] of Object.entries(latestJudged?.dimensions ?? {})) {
      if (res?.verdict !== "fail") continue;
      const msg = typeof res.evidence === "string" && res.evidence.trim() ? clip(res.evidence, 300) : `dimension ${dimId} failed`;
      findings.push({
        schema: "rf.finding/1",
        tool: "factory",
        rule: dimId,
        severity: "error",
        subject,
        message: msg,
        evidence: [],
        ...(at ? { at } : {}),
      });
    }
  }

  const sessionsPath = join(dir, "sessions.jsonl");
  const findingsPath = join(dir, "findings.jsonl");
  const lessonsCopyDir = join(dir, "lessons");
  mkdirSync(lessonsCopyDir, { recursive: true });
  let lessonFiles = 0;
  if (lessonsDir && existsSync(lessonsDir)) {
    for (const entry of readdirSync(lessonsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      cpSync(join(lessonsDir, entry.name), join(lessonsCopyDir, entry.name));
      lessonFiles += 1;
    }
  }

  writeFileSync(sessionsPath, sessions.map((row) => `${JSON.stringify(row)}\n`).join(""));
  writeFileSync(findingsPath, findings.map((row) => `${JSON.stringify(row)}\n`).join(""));

  const configPath = join(dir, "research.toml");
  const toml = [
    "[project]",
    'name = "dotfiles"',
    'timezone = "UTC"',
    "",
    "[lab]",
    'lessons_dir = "lessons"',
    'agent_findings = "findings.jsonl"',
    'agent_sessions = "sessions.jsonl"',
    "",
    "[lab.evaluate]",
    `min_sessions = ${minSessions}`,
    `alpha = ${alpha}`,
    `baseline_days = ${baselineDays}`,
    "",
  ].join("\n");
  writeFileSync(configPath, toml);

  return { configPath, sessionsPath, findingsPath, lessonsDir: lessonsCopyDir, sessions: sessions.length, findings: findings.length, lessonFiles };
}

/**
 * Parses `lab evaluate --format jsonl` output (JSONL lines or a JSON array of
 * `rf.evaluation/2` objects).
 */
export function parseLabEvaluations(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error("lab evaluate output is not a JSON array");
    return parsed;
  }
  const rows = [];
  for (const [index, raw] of trimmed.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`lab evaluate line ${index + 1}: ${error.message}`);
    }
    rows.push(parsed);
  }
  return rows;
}

function summarizeVerdicts(evaluations) {
  const summary = { total: evaluations.length, improved: 0, worse: 0, inconclusive: 0, collecting: 0, unmeasurable: 0 };
  for (const entry of evaluations) {
    if (entry?.verdict && Object.hasOwn(summary, entry.verdict)) summary[entry.verdict] += 1;
  }
  return summary;
}

/**
 * Evaluates tracked `lessons/*.md` against `scores.jsonl` using `~/.cargo/bin/lab evaluate`.
 */
export async function evaluateLessons({
  scoresPath = scoresFile(),
  lessonsDir = DEFAULT_LESSONS_DIR,
  minSessions = 10,
  alpha = 0.05,
  baselineDays = 90,
  env = process.env,
} = {}) {
  const bin = labBin(env);
  const evaluatedAt = new Date().toISOString();
  const base = { evaluatedAt, labBin: bin, scoresPath, lessonsDir, sessions: 0, findings: 0, lessonFiles: 0, evaluations: [], summary: summarizeVerdicts([]), error: null };
  if (!existsSync(lessonsDir)) {
    return { ...base, error: `lessons directory not found: ${lessonsDir}` };
  }
  const records = existsSync(scoresPath) ? readJsonl(scoresPath) : [];
  const tmpDir = mkdtempSync(join(tmpdir(), "factory-lab-eval-"));
  try {
    const exported = exportScoresForLab(records, tmpDir, { lessonsDir, minSessions, alpha, baselineDays });
    base.sessions = exported.sessions;
    base.findings = exported.findings;
    base.lessonFiles = exported.lessonFiles;
    if (exported.lessonFiles === 0) return base;

    let run;
    try {
      run = await runProcess([bin, "evaluate", "--config", exported.configPath, "--format", "jsonl"], {
        cwd: tmpDir,
        env: childEnv(env),
        timeout: LAB_TIMEOUT_MS,
      });
    } catch (error) {
      return { ...base, error: `lab evaluate failed to run (${bin}): ${error.message}` };
    }
    if (run.code !== 0) {
      const detail = (run.stderr || run.stdout || "").trim().slice(0, 400);
      return { ...base, error: `lab evaluate exited ${run.code}${detail ? `: ${detail}` : ""}` };
    }
    let evaluations;
    try {
      evaluations = parseLabEvaluations(run.stdout);
    } catch (error) {
      return { ...base, error: error.message };
    }
    const adoptedById = lessonAdoptedById(lessonsDir);
    for (const row of evaluations) {
      if (typeof row?.metric !== "string" || !row.metric.startsWith("factory:")) continue;
      const rule = row.metric.slice("factory:".length);
      const since = adoptedById.get(row.lesson) ?? null;
      const breakdown = summarizeDetectorHits(records, rule, { since, maxSamples: 0 });
      if (breakdown.totalHits > 0 && (breakdown.blockedHits > 0 || breakdown.unblockedHits > 0)) {
        row.hitBreakdown = {
          totalHits: breakdown.totalHits,
          blockedHits: breakdown.blockedHits,
          unblockedHits: breakdown.unblockedHits,
          unknownHits: breakdown.unknownHits,
        };
      }
    }
    return { ...base, evaluations, summary: summarizeVerdicts(evaluations) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const pct = (value) => (typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "n/a");

export function evaluationSummaryLines(evaluation) {
  if (!evaluation) return [];
  const lines = [];
  if (evaluation.error) {
    lines.push(`Lesson evaluation failed: ${evaluation.error}`);
    return lines;
  }
  const s = evaluation.summary;
  lines.push(
    `Lesson evaluations (${evaluation.sessions} sessions, ${evaluation.findings} findings): ${s.total} active`
      + ` (${s.improved} improved, ${s.worse} worse, ${s.inconclusive} inconclusive, ${s.collecting} collecting, ${s.unmeasurable} unmeasurable)`,
  );
  for (const row of evaluation.evaluations ?? []) {
    const before = row.before ? `${row.before.n} (${pct(row.before.rate)})` : "n/a";
    const after = row.after ? `${row.after.n} (${pct(row.after.rate)})` : "n/a";
    const p = typeof row.p_lower === "number" ? `, p_lower=${row.p_lower.toFixed(4)}` : "";
    const reason = row.reason ? ` (${row.reason})` : "";
    const hb = row.hitBreakdown;
    const hitsPart = hb && (hb.blockedHits > 0 || hb.unblockedHits > 0)
      ? ` [blockedHits: ${hb.blockedHits}, unblockedHits: ${hb.unblockedHits}${hb.unknownHits > 0 ? `, legacyHits: ${hb.unknownHits}` : ""}]`
      : "";
    lines.push(`- ${row.lesson} [${row.verdict}] ${row.metric ?? "no metric"}: before ${before} -> after ${after}${p}${reason}${hitsPart}`);
  }
  return lines;
}
