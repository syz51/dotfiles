// Backwards-compatible v2 UI ledger wrapper over `agents/factory/climb/ledger.js`.
// Preserves the 8-column UI Hill-Climb v2 schema ("physics_defects", "pairwise_verdict")
// as DECISION_COLUMNS while reading 8/9/13/14-column TSVs by header name.
import {
  appendDecisionRow as climbAppendDecisionRow,
  CLIMB_DECISION_COLUMNS,
  formatDecisionRow as climbFormatDecisionRow,
  jobLedger,
  markJobChecks,
  readDecisions,
  sanitizeTsv,
  SETTLED_MAX,
  settledFixes,
  UI_DECISION_COLUMNS,
} from "../climb/ledger.js";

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

export { CLIMB_DECISION_COLUMNS, jobLedger, markJobChecks, readDecisions, sanitizeTsv, SETTLED_MAX, settledFixes, UI_DECISION_COLUMNS };

export function formatDecisionRow(row, columns = DECISION_COLUMNS) {
  return columns.map((col) => sanitizeTsv(row[col])).join("\t");
}

export function appendDecisionRow(file, row, options = {}) {
  return climbAppendDecisionRow(file, row, { columns: DECISION_COLUMNS, ...options });
}
