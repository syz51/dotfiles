// Layer 4 — Self-Contained HTML Filmstrip Comparison Report:
// Shows Baseline vs. Champion filmstrips & single screens (with per-step journey breakdown
// and DOM physics telemetry), Layer 1 UX physics table, Layer 3 binary job-check matrix with
// concrete citations, 2-pass swapped pairwise A/B details, and the decision.tsv ledger.
// Every string from judges, commits, or config is HTML-escaped.
import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { PHYSICS_KEYS, sumPhysicsDefects } from "./checks.js";
import { IMAGE_TYPES } from "./config.js";
import { judgeKey, money } from "./council.js";
import { PHYSICS_LABELS } from "./gates.js";
import { DECISION_COLUMNS } from "./ledger.js";

export const escape = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

const image = (file) =>
  file && existsSync(file)
    ? `data:${IMAGE_TYPES[extname(file).toLowerCase()] ?? "image/png"};base64,${readFileSync(file).toString("base64")}`
    : null;

const VERDICT_TONE = {
  pass: "pass",
  keep: "pass",
  tie: "warn",
  revert: "fail",
  physics_fail: "fail",
  budget: "warn",
  error: "fail",
};

function pill(label, tone = "") {
  return `<span class="pill ${tone}">${escape(label)}</span>`;
}

function decisionTable(decisions) {
  if (!decisions?.length) return `<p class="muted">No rounds logged to decision.tsv yet.</p>`;
  return `<div class="scroll"><table>
<thead><tr>${DECISION_COLUMNS.map((col) => `<th>${escape(col)}</th>`).join("")}</tr></thead>
<tbody>${decisions
    .map(
      (row) =>
        `<tr><td><code>${escape(row.id)}</code></td><td>${escape(row.hypothesis)}</td><td><code>${escape(row.commit)}</code></td>` +
        `<td class="num">${escape(row.physics_defects)}</td><td class="num">${escape(row.job_checks_passed)}</td>` +
        `<td>${escape(row.pairwise_verdict)}</td><td>${pill(row.verdict, VERDICT_TONE[row.verdict] ?? "")}</td><td>${escape(row.note)}</td></tr>`,
    )
    .join("\n")}</tbody></table></div>`;
}

function physicsTable(round) {
  if (!round?.gates?.totals) return `<p class="muted">No UX physics telemetry recorded yet.</p>`;
  const { candidate, baseline } = round.gates.totals;
  const candTotal = sumPhysicsDefects(candidate) + (round.gates.runtimeErrors ?? 0) + (round.gates.captureErrors ?? 0);
  const baseTotal = sumPhysicsDefects(baseline);
  return `<div class="scroll"><table>
<thead><tr><th>UX Physics Metric</th><th class="num">Candidate</th><th class="num">Baseline</th></tr></thead>
<tbody>
${PHYSICS_KEYS.map(
    (key) =>
      `<tr><td>${escape(PHYSICS_LABELS[key] ?? key)}</td>` +
      `<td class="num">${candidate[key] > 0 ? `<span class="down">${candidate[key]}</span>` : `<span class="up">0</span>`}</td>` +
      `<td class="num">${baseline[key] ?? 0}</td></tr>`,
  ).join("\n")}
<tr><th>Total defects (incl. runtime/capture errors)</th><th class="num">${candTotal}</th><th class="num">${baseTotal}</th></tr>
</tbody></table></div>
${
    round.gates.failures?.length
      ? `<ul class="failures">${round.gates.failures.map((failure) => `<li><pre>${escape(failure)}</pre></li>`).join("")}</ul>`
      : `<p class="muted">UX physics floor cleared (0 defects).</p>`
  }`;
}

function jobChecksMatrix(round) {
  if (!round?.jobChecks?.length) return `<p class="muted">No binary screen-job checks evaluated yet.</p>`;
  return `<div class="scroll"><table>
<thead><tr><th>Check ID</th><th>Screen</th><th>Assertion</th><th>Champion</th><th>Candidate</th><th>Citation / Actionable Fix</th></tr></thead>
<tbody>${round.jobChecks
    .map((check) => {
      const marks = `${check.since ? `${pill(`unfixed since r${check.since}`, "fail")} ` : ""}${check.returns ? `${pill(`returns after r${check.returns.round}`, "warn")} ` : ""}`;
      const detail = check.pass
        ? `<span class="muted">${escape(check.region || "Verified")}</span>`
        : `${marks}<strong>${escape(check.region)}</strong>: ${escape(check.reason)}<br><span class="muted">Fix: ${escape(check.fix)}</span>`;
      return `<tr><td><code>${escape(check.id)}</code></td><td><code>${escape(check.screen)}</code></td><td>${escape(check.assertion)}</td>` +
        `<td>${pill(check.championPass ? "PASS" : "FAIL", check.championPass ? "pass" : "fail")}</td>` +
        `<td>${pill(check.pass ? "PASS" : "FAIL", check.pass ? "pass" : "fail")} <span class="muted">(${check.candidatePasses ?? (check.pass ? 2 : 0)}/2)</span></td>` +
        `<td>${detail}</td></tr>`;
    })
    .join("\n")}</tbody></table></div>`;
}

function pairwiseBlock(round) {
  if (!round?.pairwise) return `<p class="muted">No pairwise A/B judgment recorded yet.</p>`;
  const p = round.pairwise;
  const pass1 = p.passes?.[0];
  const pass2 = p.passes?.[1];
  return `<div class="cards">
<div class="card"><h3>Overall Pairwise Verdict</h3><p>${pill(p.pairwiseVerdict, p.pairwiseVerdict === "candidate" ? "pass" : p.pairwiseVerdict === "champion" ? "fail" : "warn")}${p.orderFlip ? ` ${pill("order flip -> tie", "warn")}` : ""}</p>
<p class="muted">Pass 1 [A=Champion, B=Candidate]: <strong>${escape(p.pass1Winner)}</strong> · Pass 2 [A=Candidate, B=Champion]: <strong>${escape(p.pass2Winner)}</strong></p></div>
${pass1 ? `<div class="card"><h3>Pass 1 Rationale</h3><p>${escape(pass1.rationale)}</p></div>` : ""}
${pass2 ? `<div class="card"><h3>Pass 2 Rationale</h3><p>${escape(pass2.rationale)}</p></div>` : ""}
</div>`;
}

function stepTelemetryLine(checks) {
  if (!checks) return "no telemetry";
  const parts = [];
  if (checks.overflowX) parts.push(`overflow +${checks.overflowDeltaPx ?? 0}px`);
  if (checks.contrast?.count) parts.push(`contrast ${checks.contrast.count}`);
  if (checks.clippedText?.count) parts.push(`clipped ${checks.clippedText.count}`);
  if (checks.clippedOverlays?.count) parts.push(`overlays ${checks.clippedOverlays.count}`);
  if (checks.overlappingSiblings?.count) parts.push(`overlap ${checks.overlappingSiblings.count}`);
  if (checks.proseMeasure?.count) parts.push(`prose ${checks.proseMeasure.count}`);
  if (checks.targets?.count) parts.push(`tap<40px ${checks.targets.count}`);
  if (checks.cls?.value > 0) parts.push(`CLS ${checks.cls.value}`);
  return parts.length ? parts.join(" · ") : "0 defects · CLS 0";
}

function renderJourneySteps(label, shot) {
  if (!shot?.steps?.length) return "";
  return `<details class="steps"><summary>${escape(label)} step frames (${shot.steps.length}) &amp; DOM telemetry</summary>
<div class="step-grid">${shot.steps
    .map((step, idx) => {
      const src = image(step.file);
      return `<figure>${src ? `<img src="${src}" alt="${escape(`${label} step ${idx + 1}: ${step.label}`)}" loading="lazy">` : `<p class="muted">missing</p>`}
<figcaption><strong>${idx + 1}. ${escape(step.label)}</strong><br><span class="muted">${escape(stepTelemetryLine(step.checks))}</span></figcaption></figure>`;
    })
    .join("\n")}</div></details>`;
}

function comparisonBlock({ targetLabel, targetShots, baselineShots }) {
  if (!targetShots?.length || !baselineShots?.length) return `<p class="muted">No screenshots captured yet.</p>`;
  const before = new Map(baselineShots.map((shot) => [shot.id, shot]));
  return targetShots
    .map((shot) => {
      const baseShot = before.get(shot.id);
      const baseImg = image(baseShot?.file);
      const candImg = image(shot.file);
      const isJourney = shot.kind === "journey";
      return `<section class="shot">
<h3><code>${escape(shot.id)}</code> ${pill(isJourney ? "journey filmstrip" : "screen")}</h3>
<div class="${isJourney ? "stack" : "pair"}">
<figure>${baseImg ? `<img src="${baseImg}" alt="Baseline: ${escape(shot.id)}" loading="lazy">` : `<p class="muted">missing</p>`}<figcaption>Baseline (main)</figcaption></figure>
<figure>${candImg ? `<img src="${candImg}" alt="${escape(targetLabel)}: ${escape(shot.id)}" loading="lazy">` : `<p class="muted">${escape(shot.error ?? "missing")}</p>`}<figcaption>${escape(targetLabel)}</figcaption></figure>
</div>
${isJourney ? renderJourneySteps("Baseline", baseShot) + renderJourneySteps(targetLabel, shot) : ""}
</section>`;
    })
    .join("\n");
}

export function renderReport({ config, run, rounds = [], decisions = [], spentUSD = 0, versions = {}, champion = null }) {
  const latest = rounds.at(-1);
  const judged = [...rounds].reverse().find((round) => round.pairwise);
  const passed = rounds.find((round) => round.pass && !round.dirty);
  const championRound = champion?.round ? rounds.find((r) => r.round === champion.round) : null;
  const shownRound = championRound ?? [...rounds].reverse().find((r) => versions[`round-${r.round}`]);
  const targetLabel = champion?.round ? `Champion (round ${champion.round})` : shownRound ? `Round ${shownRound.round}` : "Candidate";
  const targetShots = shownRound ? versions[`round-${shownRound.round}`] : null;
  const status = passed
    ? `Passed in round ${passed.round}`
    : champion?.round
      ? `Champion: round ${champion.round} (${rounds.length} round${rounds.length === 1 ? "" : "s"})`
      : rounds.length
        ? `Not promoted after ${rounds.length} round${rounds.length === 1 ? "" : "s"}`
        : "No rounds yet";
  const latestPhysics = latest?.gates ? latest.gates.physicsDefects : null;
  const latestJobs = judged?.pairwise ? `${judged.pairwise.candidatePassed}/${judged.pairwise.totalChecks}` : "–";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>UI Hill-Climb v2 Report — ${escape(config.name)}</title>
<style>
:root {
  color-scheme: light;
  --surface: #fcfcfb; --raised: #f4f3ef; --border: #dedcd6; --text: #111111; --muted: #55544f;
  --good: #166534; --good-bg: #dcfce7; --bad: #991b1b; --bad-bg: #fee2e2; --warn: #92400e; --warn-bg: #fef3c7;
  --radius: 8px; --gap: 16px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: #161618; --raised: #202024; --border: #34343b; --text: #f2f2f3; --muted: #a6a6b0;
    --good: #86efac; --good-bg: #143622; --bad: #fca5a5; --bad-bg: #441b1b; --warn: #fcd34d; --warn-bg: #3b2d10;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1200px; margin: 0 auto; padding: 32px 18px 64px; }
h1 { font-size: 24px; margin: 0 0 6px; }
h2 { font-size: 18px; margin: 36px 0 12px; padding-top: 16px; border-top: 1px solid var(--border); }
h3 { font-size: 14px; margin: 0 0 8px; font-weight: 600; }
p { margin: 0 0 8px; }
code, pre { font: 13px/1.45 ui-monospace, "SF Mono", Menlo, monospace; }
pre { white-space: pre-wrap; margin: 0; }
.muted { color: var(--muted); }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: var(--gap); margin: 20px 0 0; }
.summary div, .card { background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; }
.summary dt { color: var(--muted); font-size: 13px; }
.summary dd { margin: 4px 0 0; font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--gap); }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-weight: 600; font-size: 13px; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--raised); border: 1px solid var(--border); }
.pill.pass { color: var(--good); background: var(--good-bg); border-color: transparent; }
.pill.fail { color: var(--bad); background: var(--bad-bg); border-color: transparent; }
.pill.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.up { color: var(--good); font-weight: 600; }
.down { color: var(--bad); font-weight: 600; }
.failures { padding-left: 20px; }
.shot { margin: 0 0 28px; }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--gap); }
.stack { display: grid; grid-template-columns: 1fr; gap: 12px; }
figure { margin: 0; }
figure img { width: 100%; height: auto; display: block; border: 1px solid var(--border); border-radius: var(--radius); }
figcaption { color: var(--muted); font-size: 13px; margin-top: 6px; }
details.steps { margin-top: 10px; background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); padding: 8px 12px; }
details.steps summary { cursor: pointer; font-size: 13px; font-weight: 600; }
.step-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-top: 10px; }
@media (max-width: 720px) { .pair { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
<h1>UI Hill-Climb v2: ${escape(config.name)}</h1>
<p class="muted">Run ${escape(run.id)} · baseline <code>${escape(run.baseline.sha.slice(0, 12))}</code> (${escape(run.baseline.rev)}) · judge <code>${escape(judgeKey(config.judge))}</code>${run.council ? ` · council <code>${escape(run.council)}</code>` : ""}</p>
<dl class="summary">
<div><dt>Status</dt><dd>${escape(status)}</dd></div>
<div><dt>Champion</dt><dd>${champion?.round ? `round ${champion.round} · <code>${escape(champion.sha.slice(0, 12))}</code>` : "baseline (main)"}</dd></div>
<div><dt>Rounds</dt><dd>${rounds.length}</dd></div>
<div><dt>Latest Physics Defects</dt><dd>${latestPhysics === null ? "–" : latestPhysics}</dd></div>
<div><dt>Binary Job Checks</dt><dd>${escape(latestJobs)}</dd></div>
<div><dt>Spent</dt><dd>${money(spentUSD)} / ${money(config.budgetUsd.run)}</dd></div>
</dl>

<h2>Decision Ledger (decision.tsv)</h2>
${decisionTable(decisions)}

<h2>Baseline vs. ${escape(targetLabel)}</h2>
${comparisonBlock({ targetLabel, targetShots, baselineShots: versions.baseline })}

${judged ? `<h2>Binary Job-Check Matrix (Round ${judged.round})</h2>${jobChecksMatrix(judged)}<h2>2-Pass Swapped Pairwise A/B (Round ${judged.round})</h2>${pairwiseBlock(judged)}` : ""}

${latest ? `<h2>Layer 1 UX Physics Floor (Round ${latest.round})</h2>${physicsTable(latest)}` : ""}
</main>
</body>
</html>
`;
}
