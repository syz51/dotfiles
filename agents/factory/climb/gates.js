// Layer 0 + Layer 1 Gate — $0 Deterministic Floor:
// Refuses to spend any LLM judge calls while boundaryGuard fails, deterministic project
// checks fail, Layer 0 fails, any shot fails to capture, any runtime/console/network error
// occurs, metric hard gates fail, or Layer 1 physics defects exceed maxDefects.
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
  minFontSize: "text below configured minimum font size",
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
    case "minFontSize":
      return `${stepPrefix}${sample.selector ? `${sample.selector} ` : ""}"${sample.text}" ${sample.fontSize}px (needs >=${sample.minFontPx}px)`;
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

export function evaluateGates({
  checks = null,
  candidate = [],
  baseline = [],
  boundaryGuard = null,
  layer0 = null,
  layer0Enabled = false,
  adapterLayer1 = null,
  distillGate = null,
  metric = null,
  maxDefects = 0,
}) {
  const failures = [];
  let hardFailures = 0;

  if (boundaryGuard && !boundaryGuard.ok) {
    hardFailures++;
    for (const v of boundaryGuard.violations ?? []) failures.push(`boundaryGuard: ${v}`);
  }

  if (checks && !checks.ok) {
    hardFailures++;
    failures.push(`${checks.failed}:\n${checks.results.at(-1)?.output ?? ""}`);
  }

  if (layer0Enabled && layer0) {
    const l0Defects = layer0.defects ?? [];
    if (layer0.ok === false || l0Defects.length > 0) {
      hardFailures++;
      failures.push(
        `Layer 0 gate failed${l0Defects.length ? `: ${l0Defects.slice(0, 6).join("; ")}` : ""}`,
      );
    }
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

  let adapterDefects = 0;
  if (adapterLayer1) {
    const l1Errors = adapterLayer1.runtimeErrors ?? [];
    if (l1Errors.length > 0) {
      runtimeErrors += l1Errors.length;
      failures.push(`Layer 1 runtime errors (${l1Errors.length}): ${l1Errors.slice(0, 3).join(" | ").slice(0, 400)}`);
    }
    const l1DefectList = adapterLayer1.defects ?? [];
    const l1Count = Math.max(adapterLayer1.physicsDefectCount ?? 0, l1DefectList.length);
    adapterDefects = l1Count;
    if (adapterLayer1.ok === false || l1Count > maxDefects) {
      if (adapterLayer1.ok === false) hardFailures++;
      failures.push(
        `Layer 1 adapter gate failed (${l1Count} defect${l1Count === 1 ? "" : "s"}, max ${maxDefects})${l1DefectList.length ? `: ${l1DefectList.slice(0, 6).join("; ")}` : ""}`,
      );
    }
  }

  if (distillGate && !distillGate.ok) {
    hardFailures++;
    for (const f of distillGate.failures ?? []) failures.push(f);
  }

  if (metric && (metric.hardGatesOk === false || (metric.failedGates?.length ?? 0) > 0)) {
    hardFailures++;
    const failed = metric.failedGates ?? [];
    failures.push(`hard gates failed${failed.length ? `: ${failed.join("; ")}` : ""}`);
  }

  const candidateTotals = checkTotals(candidate);
  const baselineTotals = checkTotals(baseline);
  const domDefects = sumPhysicsDefects(candidateTotals);
  const physicsDefects = domDefects + adapterDefects + runtimeErrors + captureErrors;

  if (domDefects > maxDefects) {
    for (const [key, label] of Object.entries(PHYSICS_LABELS)) {
      const count = candidateTotals[key] ?? 0;
      if (count <= 0) continue;
      const samples = samplesFor(candidate, key).slice(0, 6);
      failures.push(`${count} ${label}${samples.length ? `: ${samples.join("; ")}` : ""}`);
    }
  }

  const ok = hardFailures === 0 && captureErrors === 0 && runtimeErrors === 0 && domDefects <= maxDefects && adapterDefects <= maxDefects && failures.length === 0;

  return {
    ok,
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
