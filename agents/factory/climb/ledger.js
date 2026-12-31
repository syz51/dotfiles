// Layer 4 — Unified Decision Ledger (decision.tsv), Settled Job-Check Memory, and Quota Accounting:
// - Canonical 14-column `climb.decision/1` schema:
//     id, hypothesis, commit, mode, hard_gates, physics_defects, job_checks_passed,
//     primary_metric, primary_before, primary_after, primary_delta, pairwise_verdict, verdict, note
// - Preserves legacy 8-column UI Hill-Climb v2 schema (`UI_DECISION_COLUMNS`) when appending to
//   v2 runs, and reads 8/9/13/14-column TSVs transparently by header name.
// - Tracks quota-aware usage (calls, uncachedInputTokens excluding cacheRead, outputTokens, wallMs, usd).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const UI_DECISION_COLUMNS = [
  "id",
  "hypothesis",
  "commit",
  "physics_defects",
  "job_checks_passed",
  "pairwise_verdict",
  "verdict",
  "note",
];

export const CLIMB_DECISION_COLUMNS = [
  "id",
  "hypothesis",
  "commit",
  "mode",
  "hard_gates",
  "physics_defects",
  "job_checks_passed",
  "primary_metric",
  "primary_before",
  "primary_after",
  "primary_delta",
  "pairwise_verdict",
  "verdict",
  "note",
];

// 15-column decision.tsv schema for distillation climbs (`distill` configured): adds canonical artifact byte delta.
export const CLIMB_DISTILL_DECISION_COLUMNS = [
  "id",
  "hypothesis",
  "commit",
  "mode",
  "hard_gates",
  "physics_defects",
  "job_checks_passed",
  "primary_metric",
  "primary_before",
  "primary_after",
  "primary_delta",
  "artifact_bytes_delta",
  "pairwise_verdict",
  "verdict",
  "note",
];

// Default columns for unified climb kernel (v3); `ui/ledger.js` exports UI_DECISION_COLUMNS as DECISION_COLUMNS.
export const DECISION_COLUMNS = CLIMB_DECISION_COLUMNS;

export const SETTLED_MAX = 20;

export const sanitizeTsv = (value) =>
  String(value ?? "")
    .replace(/[\t\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export function formatDecisionRow(row, columns = CLIMB_DECISION_COLUMNS) {
  return columns.map((col) => {
    const raw = row[col];
    if (raw === undefined || raw === null || raw === "") {
      return col === "note" || col === "hypothesis" ? "" : "-";
    }
    return sanitizeTsv(raw);
  }).join("\t");
}

function existingHeaderColumns(file) {
  if (!existsSync(file)) return null;
  const firstLine = readFileSync(file, "utf8").split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine) return null;
  return firstLine.split("\t").map((col) => col.trim()).filter(Boolean);
}

export function appendDecisionRow(file, row, { columns = CLIMB_DECISION_COLUMNS } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const existing = existingHeaderColumns(file);
  const activeCols = existing ?? columns;
  if (!existing) {
    writeFileSync(file, `${activeCols.join("\t")}\n`, "utf8");
  }
  appendFileSync(file, `${formatDecisionRow(row, activeCols)}\n`, "utf8");
}

// Header-aware TSV reader supporting 8/9/13/14-column legacy and canonical decision.tsv files.
export function readDecisions(file) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n").filter((line) => line.trim());
  if (lines.length <= 1) return [];
  const header = lines[0].split("\t").map((col) => col.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split("\t");
    return Object.fromEntries(header.map((col, idx) => [col, cells[idx] ?? ""]));
  });
}

// Extracts normalized quota usage from an LLM usage object.
// `uncachedInputTokens` = input + cache_creation (explicitly EXCLUDING cache_read_tokens!).
export function usageToQuota(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return { uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0 };
  }
  const input = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const cacheWrite = Number.isFinite(usage.cache_creation_tokens)
    ? usage.cache_creation_tokens
    : Number.isFinite(usage.cache_creation_input_tokens)
      ? usage.cache_creation_input_tokens
      : Number.isFinite(usage.cache_write_input_tokens)
        ? usage.cache_write_input_tokens
        : 0;
  const cacheRead = Number.isFinite(usage.cache_read_tokens)
    ? usage.cache_read_tokens
    : Number.isFinite(usage.cache_read_input_tokens)
      ? usage.cache_read_input_tokens
      : Number.isFinite(usage.cached_input_tokens)
        ? usage.cached_input_tokens
        : 0;
  const output = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  const thinking = Number.isFinite(usage.thinking_tokens)
    ? usage.thinking_tokens
    : Number.isFinite(usage.reasoning_tokens)
      ? usage.reasoning_tokens
      : Number.isFinite(usage.reasoning_output_tokens)
        ? usage.reasoning_output_tokens
        : Number.isFinite(usage.thoughts_tokens)
          ? usage.thoughts_tokens
          : 0;
  return {
    uncachedInputTokens: input + cacheWrite,
    cacheReadTokens: cacheRead,
    outputTokens: output,
    thinkingTokens: thinking,
  };
}

export function sumQuotaEntries(entries) {
  const totals = {
    usd: 0,
    calls: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    durationMs: 0,
  };
  for (const e of entries ?? []) {
    if (!e || typeof e !== "object") continue;
    totals.usd += Number.isFinite(e.usd) ? e.usd : 0;
    totals.calls += Number.isFinite(e.calls) ? e.calls : 0;
    totals.uncachedInputTokens += Number.isFinite(e.uncachedInputTokens) ? e.uncachedInputTokens : 0;
    totals.cacheReadTokens += Number.isFinite(e.cacheReadTokens) ? e.cacheReadTokens : 0;
    totals.outputTokens += Number.isFinite(e.outputTokens) ? e.outputTokens : 0;
    totals.thinkingTokens += Number.isFinite(e.thinkingTokens) ? e.thinkingTokens : 0;
    totals.durationMs += Number.isFinite(e.durationMs) ? e.durationMs : 0;
  }
  return totals;
}

const minNullable = (a, b) => (a != null && b != null ? Math.min(a, b) : (a ?? b ?? null));
const USD_EPS = 1e-9;

// Resolves effective per-round and per-run USD caps (tighter of budgets.*.maxUsd and budgetUsd).
// For v2 configs, budgetUsd.{round,run} always apply; for v3 configs, config.js folds explicit
// budgetUsd.{round,run} into budgets.{perRound,perRun}.maxUsd so quota-only v3 runs without
// explicit USD caps remain uncapped in USD.
export function effectiveUsdCaps(config) {
  const perRoundMax = config?.budgets?.perRound?.maxUsd ?? null;
  const perRunMax = config?.budgets?.perRun?.maxUsd ?? null;
  if (config?.version === 2) {
    return {
      roundUsdCap: minNullable(perRoundMax, config?.budgetUsd?.round ?? null),
      runUsdCap: minNullable(perRunMax, config?.budgetUsd?.run ?? null),
    };
  }
  return {
    roundUsdCap: perRoundMax != null ? minNullable(perRoundMax, config?.budgetUsd?.round ?? null) : null,
    runUsdCap: perRunMax != null ? minNullable(perRunMax, config?.budgetUsd?.run ?? null) : null,
  };
}

export function emptyQuotaTotals() {
  return {
    usd: 0,
    calls: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    durationMs: 0,
  };
}

export function addQuotaTotals(totals, usd, telemetry = {}) {
  totals.usd += Number.isFinite(usd) ? usd : 0;
  totals.calls += Number.isFinite(telemetry?.calls) ? telemetry.calls : 0;
  totals.uncachedInputTokens += Number.isFinite(telemetry?.uncachedInputTokens) ? telemetry.uncachedInputTokens : 0;
  totals.cacheReadTokens += Number.isFinite(telemetry?.cacheReadTokens) ? telemetry.cacheReadTokens : 0;
  totals.outputTokens += Number.isFinite(telemetry?.outputTokens) ? telemetry.outputTokens : 0;
  totals.thinkingTokens += Number.isFinite(telemetry?.thinkingTokens) ? telemetry.thinkingTokens : 0;
  totals.durationMs += Number.isFinite(telemetry?.durationMs) ? telemetry.durationMs : 0;
  return totals;
}

// Evaluates quota-aware and USD budgets for per-round and per-run caps.
export function checkBudgets({
  runTotals,
  roundTotals = { usd: 0, calls: 0, uncachedInputTokens: 0, outputTokens: 0, durationMs: 0 },
  roundsCount = 0,
  budgets = null,
  budgetUsd = null,
  neededCalls = 0,
  neededUsd = 0,
}) {
  const perRound = budgets?.perRound ?? {};
  const perRun = budgets?.perRun ?? {};

  if (perRun.maxRounds != null && roundsCount >= perRun.maxRounds) {
    return { ok: false, scope: "run", reason: `run round limit reached (${roundsCount} of ${perRun.maxRounds})` };
  }
  if (perRound.maxJudgeCalls != null && roundTotals.calls + neededCalls > perRound.maxJudgeCalls) {
    return { ok: false, scope: "round", reason: `per-round judge call cap reached (${roundTotals.calls + neededCalls} > ${perRound.maxJudgeCalls})` };
  }
  if (perRun.maxJudgeCalls != null && runTotals.calls + neededCalls > perRun.maxJudgeCalls) {
    return { ok: false, scope: "run", reason: `per-run judge call cap reached (${runTotals.calls + neededCalls} > ${perRun.maxJudgeCalls})` };
  }
  if (perRound.maxUncachedInputTokens != null && roundTotals.uncachedInputTokens >= perRound.maxUncachedInputTokens) {
    return { ok: false, scope: "round", reason: `per-round uncached input token cap reached (${roundTotals.uncachedInputTokens} >= ${perRound.maxUncachedInputTokens})` };
  }
  if (perRun.maxUncachedInputTokens != null && runTotals.uncachedInputTokens >= perRun.maxUncachedInputTokens) {
    return { ok: false, scope: "run", reason: `per-run uncached input token cap reached (${runTotals.uncachedInputTokens} >= ${perRun.maxUncachedInputTokens})` };
  }
  if (perRound.maxOutputTokens != null && roundTotals.outputTokens >= perRound.maxOutputTokens) {
    return { ok: false, scope: "round", reason: `per-round output token cap reached (${roundTotals.outputTokens} >= ${perRound.maxOutputTokens})` };
  }
  if (perRun.maxOutputTokens != null && runTotals.outputTokens >= perRun.maxOutputTokens) {
    return { ok: false, scope: "run", reason: `per-run output token cap reached (${runTotals.outputTokens} >= ${perRun.maxOutputTokens})` };
  }
  if (perRound.maxWallMs != null && roundTotals.durationMs >= perRound.maxWallMs) {
    return { ok: false, scope: "round", reason: `per-round wall-time cap reached (${roundTotals.durationMs}ms >= ${perRound.maxWallMs}ms)` };
  }
  if (perRun.maxWallMs != null && runTotals.durationMs >= perRun.maxWallMs) {
    return { ok: false, scope: "run", reason: `per-run wall-time cap reached (${runTotals.durationMs}ms >= ${perRun.maxWallMs}ms)` };
  }
  const roundUsdCap = minNullable(perRound.maxUsd ?? null, budgetUsd?.round ?? null);
  if (
    roundUsdCap != null &&
    ((neededUsd > 0 && roundTotals.usd + neededUsd > roundUsdCap + USD_EPS) ||
      (neededCalls > 0 && roundTotals.usd >= roundUsdCap - USD_EPS))
  ) {
    return {
      ok: false,
      scope: "round",
      reason:
        neededUsd > 0
          ? `round needs $${(roundTotals.usd + neededUsd).toFixed(2)} > round cap ($${roundUsdCap.toFixed(2)})`
          : `round budget spent ($${roundTotals.usd.toFixed(2)} of $${roundUsdCap.toFixed(2)})`,
    };
  }
  const runUsdCap = minNullable(perRun.maxUsd ?? null, budgetUsd?.run ?? null);
  if (
    runUsdCap != null &&
    ((neededUsd > 0 && runTotals.usd + neededUsd > runUsdCap + USD_EPS) ||
      (neededCalls > 0 && runTotals.usd >= runUsdCap - USD_EPS))
  ) {
    return { ok: false, scope: "run", reason: `budget spent ($${runTotals.usd.toFixed(2)} of $${runUsdCap.toFixed(2)})` };
  }
  return { ok: true, scope: null, reason: null };
}

// Tracks binary jobCheck failures and resolutions across rounds.
export function jobLedger(rounds) {
  const entries = new Map();
  for (const round of rounds) {
    if (round.dirty || round.pairwise?.shortCircuited) continue;
    if (!Array.isArray(round.jobChecks) || !round.jobChecks.length) continue;
    const failedNow = new Set();
    const passedNow = new Set();
    for (const check of round.jobChecks) {
      if (check.unjudged) continue;
      if (check.pass) {
        passedNow.add(check.id);
        continue;
      }
      failedNow.add(check.id);
      const prev = entries.get(check.id);
      entries.set(check.id, {
        id: check.id,
        state: "open",
        since: prev?.state === "open" ? prev.since : round.round,
        fix: check.fix || prev?.fix || "",
        sha: round.sha,
        resolvedIn: null,
        settled: prev?.settled ?? null,
      });
    }
    for (const [id, entry] of entries) {
      if (entry.state === "open" && passedNow.has(id) && !failedNow.has(id) && round.sha !== entry.sha) {
        entries.set(id, {
          ...entry,
          state: "resolved",
          resolvedIn: round.round,
          settled: { round: round.round, fix: entry.fix },
        });
      }
    }
  }
  return entries;
}

export const markJobChecks = (checks, entries) =>
  checks.map((check) => {
    if (check.pass || check.unjudged) return check;
    const entry = entries.get(check.id);
    if (!entry) return check;
    return {
      ...check,
      ...(entry.state === "open" ? { since: entry.since } : {}),
      ...(entry.settled ? { returns: entry.settled } : {}),
    };
  });

const DESIGN_LABELS = /\bdesign\s*[ab]\b/gi;
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

export const settledFixes = (entries, limit = SETTLED_MAX) =>
  [...entries.values()]
    .filter((entry) => entry.settled?.fix)
    .sort((a, b) => b.settled.round - a.settled.round)
    .slice(0, limit)
    .map((entry) => ({
      id: oneLine(entry.id),
      fix: oneLine(entry.settled.fix.replace(DESIGN_LABELS, "the interface")),
    }));
