// Layer 4 — Decision Ledger (decision.tsv) and Settled Job-Check Memory:
// - Appends every round to decision.tsv with fixed tab-separated columns:
//   id, hypothesis, commit, physics_defects, job_checks_passed, pairwise_verdict, verdict, note
// - Tracks failing binary jobChecks across rounds so the climber sees [unfixed since round N]
//   and [returns after round N], and settled fixes go to the judge to prevent oscillation.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DECISION_COLUMNS = [
  "id",
  "hypothesis",
  "commit",
  "physics_defects",
  "job_checks_passed",
  "pairwise_verdict",
  "verdict",
  "note",
];

export const SETTLED_MAX = 20;

export const sanitizeTsv = (value) =>
  String(value ?? "")
    .replace(/[\t\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export function formatDecisionRow(row) {
  return DECISION_COLUMNS.map((col) => sanitizeTsv(row[col])).join("\t");
}

export function appendDecisionRow(file, row) {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) {
    writeFileSync(file, `${DECISION_COLUMNS.join("\t")}\n`, "utf8");
  }
  appendFileSync(file, `${formatDecisionRow(row)}\n`, "utf8");
}

export function readDecisions(file) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
  if (lines.length <= 1) return [];
  const header = lines[0].split("\t");
  return lines.slice(1).map((line) => {
    const cells = line.split("\t");
    return Object.fromEntries(header.map((col, idx) => [col, cells[idx] ?? ""]));
  });
}

// Tracks binary jobCheck failures and resolutions across rounds.
// Map<checkId, { id, state: "open" | "resolved", since, fix, sha, resolvedIn, settled: { round, fix } | null }>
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
