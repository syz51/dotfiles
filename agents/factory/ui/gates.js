// Layer 1 Gate — $0 UX Physics Floor:
// Refuses to spend any LLM judge calls while deterministic project checks fail, any shot
// fails to capture, any runtime/console/network error occurs, or any UX physics defect > 0.
import { checkTotals, sumPhysicsDefects } from "./checks.js";

export const PHYSICS_LABELS = {
  overflow: "horizontal overflow (scrollWidth > viewport)",
  contrast: "text below WCAG AA contrast",
  unlabeled: "controls without an accessible name",
  targets: "mobile tap targets under 40px",
  missingAlt: "images without alt text",
  clippedText: "unintended text clipping (hard-clipped or ellipsis without tooltip/title)",
  clippedOverlays: "viewport- or ancestor-clipped modals/popovers",
  overlappingSiblings: "overlapping interactive siblings",
  proseMeasure: "prose measure outside 45-80ch on [data-ui-role=prose]",
  cls: "cumulative layout shift (CLS > 0)",
  scrollAnchor: "scroll-anchor jumps across journey steps",
  focusRing: "missing keyboard focus ring on Tab",
  escRestore: "Esc overlay dismiss or focus-restore failure",
};

function formatSample(key, sample) {
  if (typeof sample === "string") return sample;
  if (!sample || typeof sample !== "object") return String(sample);
  const stepPrefix = sample.step ? `[${sample.step}] ` : "";
  switch (key) {
    case "contrast":
      return `${stepPrefix}${sample.selector ? `${sample.selector} ` : ""}"${sample.text}" ${sample.ratio}:1 (needs ${sample.required}:1)`;
    case "clippedText":
      return `${stepPrefix}${sample.selector} "${sample.text}" (${sample.scrollWidth}px > ${sample.clientWidth}px${sample.reason ? `; ${sample.reason}` : ""})`;
    case "clippedOverlays":
      return `${stepPrefix}${sample.selector} (${sample.reason}; rect ${sample.rect} in ${sample.viewport})`;
    case "overlappingSiblings":
      return `${stepPrefix}${sample.a} overlaps ${sample.b} by ${sample.overlap}`;
    case "proseMeasure":
      return `${stepPrefix}${sample.selector} is ${sample.ch}ch (expected ${sample.range})`;
    case "scrollAnchor":
      return `${stepPrefix}${sample.target} jumped ${sample.before}px -> ${sample.after}px (${sample.delta > 0 ? "+" : ""}${sample.delta}px)`;
    default:
      return JSON.stringify(sample);
  }
}

function samplesFor(candidate, key) {
  const out = [];
  for (const shot of candidate) {
    const c = shot.checks;
    if (!c) continue;
    if (key === "overflow") {
      if (c.overflowX) out.push(`${shot.id}${c.overflowDeltaPx ? ` (+${c.overflowDeltaPx}px)` : ""}`);
      continue;
    }
    if (key === "cls") {
      if ((c.cls?.count ?? 0) > 0 || (c.cls?.value ?? 0) > 0) out.push(`${shot.id} (CLS=${c.cls.value})`);
      continue;
    }
    const part = c[key];
    if (typeof part === "number") {
      if (part > 0) out.push(`${shot.id} (${part})`);
      continue;
    }
    for (const s of part?.samples ?? []) {
      out.push(`${shot.id}: ${formatSample(key, s)}`);
    }
  }
  return out;
}

// checks: runChecks() result or null when skipped.
// candidate: captured candidate shot records.
// baseline: captured baseline shot records (used only for baselineTotals comparison in reports).
export function evaluateGates({ checks = null, candidate = [], baseline = [] }) {
  const failures = [];
  if (checks && !checks.ok) {
    failures.push(`${checks.failed}:\n${checks.results.at(-1)?.output ?? ""}`);
  }

  let captureErrors = 0;
  let runtimeErrors = 0;
  for (const shot of candidate) {
    if (shot.error) {
      captureErrors++;
      failures.push(`${shot.id} did not capture: ${shot.error}`);
      continue;
    }
    for (const [key, label] of [
      ["pageErrors", "page error"],
      ["consoleErrors", "console error"],
      ["failedRequests", "failed request"],
      ["runtimeErrors", "runtime error"],
    ]) {
      const items = shot[key] ?? [];
      if (items.length > 0) {
        runtimeErrors += items.length;
        failures.push(
          `${shot.id} had ${items.length} ${label}${items.length === 1 ? "" : "s"}: ${items.slice(0, 3).join(" | ").slice(0, 400)}`,
        );
      }
    }
  }

  const candidateTotals = checkTotals(candidate);
  const baselineTotals = checkTotals(baseline);
  for (const [key, label] of Object.entries(PHYSICS_LABELS)) {
    const count = candidateTotals[key] ?? 0;
    if (count <= 0) continue;
    const samples = samplesFor(candidate, key).slice(0, 6);
    failures.push(`${count} ${label}${samples.length ? `: ${samples.join("; ")}` : ""}`);
  }

  const physicsDefects = sumPhysicsDefects(candidateTotals) + runtimeErrors + captureErrors;
  return {
    ok: failures.length === 0,
    physicsDefects,
    captureErrors,
    runtimeErrors,
    failures,
    totals: {
      candidate: candidateTotals,
      baseline: baselineTotals,
    },
  };
}
