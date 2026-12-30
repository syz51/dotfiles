// Layer 4 — Interactive Multi-Round HTML Observatory & Standalone Report:
// Supports two modes:
//   - "inline" (default, for `ui report --out <file>`): standalone self-contained single-file HTML
//     with SHA-256 deduplicated base64 assets.
//   - "hub" (used by hub.js after every `ui capture` and `ui round`): zero-bloat bundle referencing
//     content-addressed `../../../assets/<sha256>.webp` (or .png) via relative URLs.
// Features an interactive Multi-Round Timeline Viewer (Baseline, R1..RN, Champion, Preview),
// live status banner (RUNNING / CHAMPION READY / PLATEAUED), per-round hypothesis/commit/cost,
// UX physics table, binary jobChecks[] matrix with newly-fixed/regressed highlights & citations,
// 2-pass swapped pairwise A/B details, and visual before/after comparison against Baseline or Champion.
// Every string from judges, commits, or config is HTML-escaped.
import { existsSync } from "node:fs";
import { PHYSICS_KEYS, sumPhysicsDefects } from "./checks.js";
import { formatDuration, formatTokens, judgeKey, money, shortTokenCount, sumTokenUsage } from "./council.js";
import { PHYSICS_LABELS } from "./gates.js";
import { UI_DECISION_COLUMNS } from "./ledger.js";
import { detectWebpEncoder, encodeImageBytes } from "./webp.js";

export const REPORT_WEBP_QUALITY = 82;

export const escape = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

export const safeJsonScript = (value) =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

export const VERDICT_TONE = {
  pass: "pass",
  keep: "pass",
  tie: "warn",
  inconclusive: "warn",
  blocked: "warn",
  revert: "fail",
  physics_fail: "fail",
  gate_fail: "fail",
  budget: "warn",
  error: "fail",
  baseline: "info",
  preview: "info",
};

const STATUS_TONE = {
  "CHAMPION READY": "pass",
  PLATEAUED: "warn",
  RUNNING: "info",
};

function pill(label, tone = "") {
  return `<span class="pill ${tone}">${escape(label)}</span>`;
}

export function deriveUiStatus({ rounds = [], champion = null } = {}) {
  const champRound = champion?.round ? rounds.find((r) => r.round === champion.round) : null;
  const passed = (champRound?.pass && !champRound.dirty ? champRound : null) ?? [...rounds].reverse().find((r) => r.pass && !r.dirty);
  if (passed) {
    const sha = (passed.sha || champion?.sha || "").slice(0, 12);
    return {
      code: "CHAMPION READY",
      tone: STATUS_TONE["CHAMPION READY"],
      detail: `Passed all binary job checks in round ${passed.round}${sha ? ` (${sha})` : ""}`,
    };
  }
  const judged = rounds.filter((r) => r.pairwise);
  const recent = judged.slice(-2);
  const isPlateau = judged.length >= 2 && recent.every((r) => !r.champion?.promoted && !r.pass);
  if (isPlateau) {
    return {
      code: "PLATEAUED",
      tone: STATUS_TONE.PLATEAUED,
      detail: champion?.round
        ? `Last 2 judged rounds did not beat Champion (round ${champion.round}); consider --structural or hand-over`
        : "Last 2 judged rounds did not promote a Champion; consider --structural",
    };
  }
  return {
    code: "RUNNING",
    tone: STATUS_TONE.RUNNING,
    detail: champion?.round
      ? `Active climb · Champion at round ${champion.round} (${rounds.length} round${rounds.length === 1 ? "" : "s"} logged)`
      : rounds.length
        ? `Active climb · ${rounds.length} round${rounds.length === 1 ? "" : "s"} logged (no Champion promoted yet)`
        : "Baseline captured · awaiting Round 1",
  };
}

function createAssetCatalog({
  mode = "inline",
  assetUrl = null,
  webpQuality = REPORT_WEBP_QUALITY,
  encoder,
  env = process.env,
  spawn = Bun.spawnSync,
} = {}) {
  const byFile = new Map();
  const byHash = new Map();
  const inlineMap = {};
  const encodeCache = new Map();
  const resolvedEncoder = mode === "inline" ? (encoder ?? detectWebpEncoder({ env })) : "none";
  let nextKey = 0;

  const resolve = (file) => {
    if (!file) return null;
    if (byFile.has(file)) return byFile.get(file);
    if (mode === "hub" && typeof assetUrl === "function") {
      const url = assetUrl(file) ?? null;
      const entry = url ? { key: url, src: url } : null;
      byFile.set(file, entry);
      return entry;
    }
    if (!existsSync(file)) {
      byFile.set(file, null);
      return null;
    }
    const encoded = encodeImageBytes(file, {
      quality: webpQuality,
      encoder: resolvedEncoder,
      env,
      spawn,
      cache: encodeCache,
    });
    if (byHash.has(encoded.sha)) {
      const existing = byHash.get(encoded.sha);
      byFile.set(file, existing);
      return existing;
    }
    const key = `a${nextKey++}`;
    const src = `data:${encoded.media_type};base64,${encoded.bytes.toString("base64")}`;
    const entry = { key, src };
    inlineMap[key] = src;
    byHash.set(encoded.sha, entry);
    byFile.set(file, entry);
    return entry;
  };

  return { resolve, inlineMap };
}

function decisionTable(decisions, championRound) {
  if (!decisions?.length) return `<p class="muted">No rounds logged to decision.tsv yet.</p>`;
  const cols = Object.keys(decisions[0] ?? {}).length ? Object.keys(decisions[0]) : UI_DECISION_COLUMNS;
  return `<div class="scroll"><table class="ledger-table">
<thead><tr>${cols.map((col) => `<th>${escape(col)}</th>`).join("")}</tr></thead>
<tbody>${decisions
    .map((row) => {
      const isChamp = championRound !== null && row.id === `round-${championRound}`;
      return `<tr class="ledger-row" data-select-round="${escape(row.id)}" tabindex="0">${cols
        .map((col) => {
          const val = row[col] ?? "";
          if (col === "id") return `<td><code>${escape(val)}</code>${isChamp ? ` ${pill("★", "pass")}` : ""}</td>`;
          if (col === "commit") return `<td><code>${escape(val)}</code></td>`;
          if (col === "verdict") return `<td>${pill(val, VERDICT_TONE[val] ?? "")}</td>`;
          if (col === "physics_defects" || col === "job_checks_passed" || col === "primary_before" || col === "primary_after" || col === "primary_delta") {
            return `<td class="num">${escape(val)}</td>`;
          }
          return `<td>${escape(val)}</td>`;
        })
        .join("")}</tr>`;
    })
    .join("\n")}</tbody></table></div>`;
}

function physicsTable(gates) {
  if (!gates?.totals) return `<p class="muted">No UX physics telemetry recorded for this entry.</p>`;
  const { candidate, baseline } = gates.totals;
  const candTotal = sumPhysicsDefects(candidate) + (gates.runtimeErrors ?? 0) + (gates.captureErrors ?? 0);
  const baseTotal = sumPhysicsDefects(baseline);
  return `<div class="scroll"><table>
<thead><tr><th>UX Physics Metric</th><th class="num">Candidate</th><th class="num">Baseline</th></tr></thead>
<tbody>
${PHYSICS_KEYS.map(
    (key) =>
      `<tr><td>${escape(PHYSICS_LABELS[key] ?? key)}</td>` +
      `<td class="num">${(candidate[key] ?? 0) > 0 ? `<span class="down">${candidate[key]}</span>` : `<span class="up">0</span>`}</td>` +
      `<td class="num">${baseline[key] ?? 0}</td></tr>`,
  ).join("\n")}
<tr><th>Total defects (incl. runtime/capture errors)</th><th class="num">${candTotal}</th><th class="num">${baseTotal}</th></tr>
</tbody></table></div>
${
    gates.failures?.length
      ? `<ul class="failures">${gates.failures.map((failure) => `<li><pre>${escape(failure)}</pre></li>`).join("")}</ul>`
      : `<p class="muted">UX physics floor cleared (0 defects).</p>`
  }`;
}

function jobChecksMatrix(round) {
  if (!round?.jobChecks?.length) return `<p class="muted">No binary screen-job checks evaluated for this round.</p>`;
  return `<div class="scroll"><table>
<thead><tr><th>Check ID</th><th>Screen</th><th>Assertion</th><th>Champion</th><th>Candidate</th><th>Change</th><th>Citation / Actionable Fix</th></tr></thead>
<tbody>${round.jobChecks
    .map((check) => {
      const newlyFixed = Boolean(check.pass && check.championPass === false);
      const regressed = Boolean(!check.pass && check.championPass === true);
      const changeBadge = newlyFixed
        ? pill("NEW PASS", "pass")
        : regressed
          ? pill("REGRESSED", "fail")
          : check.pass
            ? `<span class="muted">steady pass</span>`
            : `<span class="muted">still failing</span>`;
      const rowClass = newlyFixed ? "row-fixed" : regressed ? "row-regressed" : "";
      const marks = `${check.since ? `${pill(`unfixed since r${check.since}`, "fail")} ` : ""}${check.returns ? `${pill(`returns after r${check.returns.round}`, "warn")} ` : ""}`;
      const detail = check.pass
        ? `<span class="muted">${escape(check.region || "Verified")}</span>`
        : `${marks}<strong>${escape(check.region)}</strong>: ${escape(check.reason)}<br><span class="muted">Fix: ${escape(check.fix)}</span>`;
      return `<tr class="${rowClass}"><td><code>${escape(check.id)}</code></td><td><code>${escape(check.screen)}</code></td><td>${escape(check.assertion)}</td>` +
        `<td>${pill(check.championPass ? "PASS" : "FAIL", check.championPass ? "pass" : "fail")}</td>` +
        `<td>${pill(check.pass ? "PASS" : "FAIL", check.pass ? "pass" : "fail")} <span class="muted">(${check.candidatePasses ?? (check.pass ? 2 : 0)}/2)</span></td>` +
        `<td>${changeBadge}</td>` +
        `<td>${detail}</td></tr>`;
    })
    .join("\n")}</tbody></table></div>`;
}

function formatJudgeItem(item) {
  if (item && typeof item === "object") {
    const screen = item.screen ? `<code>${escape(item.screen)}</code>` : "";
    const region = item.region ? `<strong>${escape(item.region)}</strong>` : "";
    const head = [screen, region].filter(Boolean).join(" · ");
    const detail = escape(item.detail ?? item.reason ?? "");
    return head && detail ? `${head}: ${detail}` : head || detail || escape(JSON.stringify(item));
  }
  return escape(item);
}

function listBullets(label, items) {
  if (!items?.length) return "";
  return `<p class="sub-label">${escape(label)}</p><ul class="compact-list">${items.map((item) => `<li>${formatJudgeItem(item)}</li>`).join("")}</ul>`;
}

function pairwiseBlock(round) {
  if (!round?.pairwise) return `<p class="muted">No pairwise A/B judgment recorded for this round.</p>`;
  const p = round.pairwise;
  const pass1 = p.passes?.[0];
  const pass2 = p.passes?.[1];
  const telemetry = [];
  if (p.judge) telemetry.push(p.judge);
  if (typeof p.durationMs === "number" && !p.shortCircuited) telemetry.push(formatDuration(p.durationMs));
  const usage = sumTokenUsage((p.passes ?? []).map((pass) => pass?.usage)) ?? p.usage;
  if (usage) telemetry.push(formatTokens(usage));
  return `<div class="cards">
<div class="card"><h3>Overall Pairwise Verdict</h3><p>${pill(p.pairwiseVerdict, p.pairwiseVerdict === "candidate" ? "pass" : p.pairwiseVerdict === "champion" ? "fail" : "warn")}${p.orderFlip ? ` ${pill("order flip -> tie", "warn")}` : ""}${p.shortCircuited ? ` ${pill("pixel-identical (0 calls)", "info")}` : ""}</p>
<p class="muted">Pass 1 [A=Champion, B=Candidate]: <strong>${escape(p.pass1Winner)}</strong> · Pass 2 [A=Candidate, B=Champion]: <strong>${escape(p.pass2Winner)}</strong></p>
<p class="muted">Binary Job Checks: <strong>${p.candidatePassed}/${p.totalChecks}</strong> (Champion: ${p.championPassed ?? "–"}/${p.totalChecks})</p>${
    telemetry.length ? `\n<p class="muted">Judge telemetry: <strong>${escape(telemetry.join(" · "))}</strong></p>` : ""
  }</div>
${
    pass1
      ? `<div class="card"><h3>Pass 1 Rationale <span class="muted">(A=Champion, B=Candidate)</span></h3><p>${escape(pass1.rationale)}</p>${listBullets("Improvements", pass1.improvements)}${listBullets("Regressions", pass1.regressions)}</div>`
      : ""
  }
${
    pass2
      ? `<div class="card"><h3>Pass 2 Rationale <span class="muted">(A=Candidate, B=Champion)</span></h3><p>${escape(pass2.rationale)}</p>${listBullets("Improvements", pass2.improvements)}${listBullets("Regressions", pass2.regressions)}</div>`
      : ""
  }
</div>`;
}

export function stepTelemetryLine(checks) {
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
  return parts.length ? parts.join(" · ") : checks.cls !== undefined ? "0 defects · CLS 0" : "0 defects";
}

function viewOfShot(shot) {
  if (shot?.view) return shot.view;
  const idx = String(shot?.id ?? "").indexOf(".");
  return idx >= 0 ? shot.id.slice(idx + 1) : "default";
}

function serializeShots(shots, catalog, { omitStepImages = false } = {}) {
  if (!Array.isArray(shots)) return [];
  return shots.map((shot) => {
    const resolved = catalog.resolve(shot.file);
    const steps = Array.isArray(shot.steps) ? shot.steps : [];
    const stepsOmitted = Boolean(omitStepImages && (shot.kind ?? "screen") === "journey" && resolved?.key && steps.length);
    return {
      id: shot.id,
      kind: shot.kind ?? "screen",
      view: viewOfShot(shot),
      title: shot.title ?? shot.id,
      assetKey: resolved?.key ?? null,
      error: shot.error ?? null,
      ...(stepsOmitted ? { stepsOmitted: true } : {}),
      steps: steps.map((step) => {
        const stepResolved = stepsOmitted ? null : catalog.resolve(step.file);
        return {
          id: step.id ?? "",
          label: step.label ?? step.id ?? "",
          assetKey: stepResolved?.key ?? null,
          telemetry: stepTelemetryLine(step.checks),
        };
      }),
    };
  });
}

function renderZoomTrigger({ src = null, assetKey = null, alt, kind, shotId, side, label, title, meta = "", stepIdx = null, lazy = true }) {
  const attrs = [
    `type="button"`,
    `class="zoom-trigger"`,
    `aria-label="${escape(`Inspect image: ${alt}`)}"`,
    `data-lb-kind="${escape(kind)}"`,
    `data-lb-shot-id="${escape(shotId)}"`,
    `data-lb-side="${escape(side)}"`,
    `data-lb-label="${escape(label)}"`,
    `data-lb-title="${escape(title)}"`,
  ];
  if (meta) attrs.push(`data-lb-meta="${escape(meta)}"`);
  if (stepIdx !== null && stepIdx !== undefined) attrs.push(`data-lb-step-idx="${escape(stepIdx)}"`);
  const imgSrcAttr = src ? `src="${escape(src)}"` : `data-asset-key="${escape(assetKey)}"`;
  return `<button ${attrs.join(" ")}><img ${imgSrcAttr} alt="${escape(alt)}"${lazy ? ' loading="lazy"' : ""}></button>`;
}

function renderJourneyStepsHtml(label, shot, imgRefFor, side, telemetryLabel = "DOM telemetry") {
  if (!shot?.steps?.length) return "";
  if (shot.stepsOmitted) {
    return `<details class="steps" data-steps-side="${escape(side)}" data-steps-omitted="true"><summary>${escape(label)} steps (${shot.steps.length}) &amp; ${escape(telemetryLabel)} (frames in filmstrip above)</summary>
<ol class="compact-list">${shot.steps
      .map((step) => `<li><strong>${escape(step.label)}</strong> — <span class="muted">${escape(step.telemetry)}</span></li>`)
      .join("\n")}</ol></details>`;
  }
  return `<details class="steps" data-steps-side="${escape(side)}"><summary>${escape(label)} step frames (${shot.steps.length}) &amp; ${escape(telemetryLabel)}</summary>
<div class="step-grid">${shot.steps
    .map((step, idx) => {
      const ref = imgRefFor(step.assetKey);
      const alt = `${label} step ${idx + 1}: ${step.label}`;
      const title = `${shot.id} · Step ${idx + 1}: ${step.label}`;
      return `<figure>${ref ? renderZoomTrigger({ ...ref, alt, kind: "step", shotId: shot.id, side, label, title, meta: step.telemetry, stepIdx: idx }) : `<p class="muted">missing</p>`}
<figcaption><strong>${idx + 1}. ${escape(step.label)}</strong><br><span class="muted">${escape(step.telemetry)}</span></figcaption></figure>`;
    })
    .join("\n")}</div></details>`;
}

function renderComparisonHtml({ refLabel, targetLabel, targetShots, refShots, imgRefFor, telemetryLabel = "DOM telemetry" }) {
  if (!targetShots?.length && !refShots?.length) return `<p class="muted">No screenshots captured yet.</p>`;
  const primary = targetShots?.length ? targetShots : refShots;
  const before = new Map((refShots ?? []).map((shot) => [shot.id, shot]));
  const after = new Map((targetShots ?? []).map((shot) => [shot.id, shot]));
  return primary
    .map((item) => {
      const baseShot = before.get(item.id);
      const candShot = after.get(item.id);
      const baseImg = imgRefFor(baseShot?.assetKey);
      const candImg = imgRefFor(candShot?.assetKey);
      const isJourney = (candShot?.kind ?? baseShot?.kind) === "journey";
      const view = candShot?.view ?? baseShot?.view ?? "";
      return `<section class="shot" data-view="${escape(view)}" data-shot-id="${escape(item.id)}">
<div class="shot-head"><h3><code>${escape(item.id)}</code> ${pill(isJourney ? "journey filmstrip" : "screen")}${view ? ` ${pill(view)}` : ""}</h3></div>
<div class="${isJourney ? "stack" : "pair"}">
<figure>${baseImg ? renderZoomTrigger({ ...baseImg, alt: `${refLabel}: ${item.id}`, kind: "shot", shotId: item.id, side: "before", label: refLabel, title: item.id }) : `<p class="muted">${escape(baseShot?.error ?? "missing")}</p>`}<figcaption>${escape(refLabel)}</figcaption></figure>
<figure>${candImg ? renderZoomTrigger({ ...candImg, alt: `${targetLabel}: ${item.id}`, kind: "shot", shotId: item.id, side: "after", label: targetLabel, title: item.id }) : `<p class="muted">${escape(candShot?.error ?? "missing")}</p>`}<figcaption>${escape(targetLabel)}</figcaption></figure>
</div>
${isJourney ? renderJourneyStepsHtml(refLabel, baseShot, imgRefFor, "before", telemetryLabel) + renderJourneyStepsHtml(targetLabel, candShot, imgRefFor, "after", telemetryLabel) : ""}
</section>`;
    })
    .join("\n");
}

function renderRoundPanel(entry, { active, isChampion, baselineSha }) {
  const hiddenAttr = active ? "" : " hidden";
  if (entry.key === "baseline") {
    return `<section class="round-panel" data-round-panel="baseline"${hiddenAttr}>
<div class="round-banner">
  <div><strong>Baseline (${escape(entry.rev || "main")})</strong> · <code>${escape((baselineSha ?? "").slice(0, 12))}</code></div>
  <div>${pill("baseline", "info")}</div>
</div>
<p class="muted">Reference capture from the baseline commit. Select any round pill above to inspect its UX physics telemetry, binary job checks, and 2-pass pairwise A/B reasoning.</p>
</section>`;
  }
  if (entry.key === "preview") {
    const p = entry.preview;
    return `<section class="round-panel" data-round-panel="preview"${hiddenAttr}>
<div class="round-banner">
  <div><strong>Latest $0 Capture Preview</strong>${p.sha ? ` · <code>${escape(p.sha.slice(0, 12))}</code>` : ""} · ${escape(entry.hypothesis)}</div>
  <div>${pill(p.gates?.ok ? "physics clean" : "physics_fail", p.gates?.ok ? "pass" : "fail")} ${pill("$0.00")}</div>
</div>
<h3>Layer 1 UX Physics Floor (Preview)</h3>
${physicsTable(p.gates)}
</section>`;
  }
  const r = entry.roundObj;
  const metaParts = [
    `<code>${escape(r.id)}</code>`,
    `commit <code>${escape((r.sha ?? "").slice(0, 12))}${r.dirty ? "+dirty" : ""}</code>`,
    `cost <strong>${escape(money(r.costUSD ?? 0))}</strong>`,
  ];
  if (r.at) metaParts.push(`<span class="muted">${escape(r.at)}</span>`);
  return `<section class="round-panel" data-round-panel="${escape(entry.key)}"${hiddenAttr}>
<div class="round-banner">
  <div>
    <div class="round-hyp">${escape(r.hypothesis || `Round ${r.round}`)}</div>
    <div class="round-meta">${metaParts.join(" · ")}</div>
    ${r.note ? `<div class="round-note muted">${escape(r.note)}</div>` : ""}
  </div>
  <div class="round-badges">
    ${pill(r.verdict, VERDICT_TONE[r.verdict] ?? "")}
    ${isChampion ? pill("★ Champion", "pass") : ""}
    ${r.structural ? pill("structural", "info") : ""}
    ${r.reverted ? pill(`reverted ${escape((r.revertSha ?? "").slice(0, 8))}`, "warn") : ""}
  </div>
</div>

<h3>Binary Job-Check Matrix (Round ${r.round})</h3>
${jobChecksMatrix(r)}

<h3>2-Pass Swapped Pairwise A/B (Round ${r.round})</h3>
${pairwiseBlock(r)}

<h3>Layer 1 UX Physics Floor (Round ${r.round})</h3>
${physicsTable(r.gates)}
</section>`;
}

export function renderReport({
  config,
  run,
  rounds = [],
  decisions = [],
  spentUSD = 0,
  versions = {},
  champion = null,
  preview = null,
  mode = "inline",
  assetUrl = null,
  hubBackHref = null,
  status = null,
  championsOnly = false,
  compact = false,
  webpQuality = REPORT_WEBP_QUALITY,
  encoder,
  env = process.env,
  spawn = Bun.spawnSync,
}) {
  const catalog = createAssetCatalog({ mode, assetUrl, webpQuality, encoder, env, spawn });
  const imgRefFor = (key) => {
    if (!key) return null;
    if (mode === "hub") return { src: key };
    return catalog.inlineMap[key] ? { assetKey: key } : null;
  };

  const liveStatus = status ?? deriveUiStatus({ rounds, champion });
  const latest = rounds.at(-1) ?? null;
  const judged = [...rounds].reverse().find((r) => r.pairwise) ?? null;
  const championRound = champion?.round ? rounds.find((r) => r.round === champion.round) : null;
  const championKey = championRound ? `round-${championRound.round}` : "baseline";
  const includedRounds = championsOnly
    ? rounds.filter((r) => Boolean(r.champion?.promoted) || (champion?.round !== null && champion?.round === r.round))
    : rounds;
  const omittedRoundsCount = rounds.length - includedRounds.length;
  const omitStepImages = Boolean(championsOnly || compact);

  // Build ordered timeline entries: Baseline, R1..RN (or champion-promoting rounds only), plus optional Preview capture.
  const entries = [
    {
      key: "baseline",
      label: "Baseline",
      shortLabel: "Baseline",
      verdict: "baseline",
      rev: run.baseline?.rev ?? "main",
      sha: run.baseline?.sha ?? "",
      hypothesis: `Baseline (${run.baseline?.rev ?? "main"})`,
      shots: serializeShots(versions.baseline, catalog, { omitStepImages }),
    },
  ];
  for (const r of includedRounds) {
    const key = `round-${r.round}`;
    entries.push({
      key,
      label: `Round ${r.round}${champion?.round === r.round ? " (Champion)" : ""}`,
      shortLabel: `R${r.round}`,
      verdict: r.verdict,
      isChampion: champion?.round === r.round,
      sha: r.sha ?? "",
      hypothesis: r.hypothesis ?? `Round ${r.round}`,
      roundObj: r,
      shots: serializeShots(versions[key] ?? versions[r.id], catalog, { omitStepImages }),
    });
  }
  if (!championsOnly && preview?.shots?.length) {
    entries.push({
      key: "preview",
      label: "Latest Preview ($0)",
      shortLabel: "Preview",
      verdict: preview.gates?.ok ? "pass" : "physics_fail",
      sha: preview.sha ?? "",
      hypothesis: preview.hypothesis ?? "Working tree $0 capture preview",
      preview,
      shots: serializeShots(preview.shots, catalog, { omitStepImages }),
    });
  }

  const defaultEntry =
    entries.find((e) => e.key === championKey && championRound) ??
    [...entries].reverse().find((e) => e.key !== "baseline" && e.shots.length) ??
    entries.at(-1);
  const defaultRefKey = "baseline";
  const defaultRefEntry = entries[0];
  const targetLabel = champion?.round && defaultEntry.key === championKey ? `Champion (round ${champion.round})` : defaultEntry.label;

  const allViews = [...new Set(entries.flatMap((e) => e.shots.map((s) => s.view)).filter(Boolean))];
  const latestPhysics = latest?.gates ? latest.gates.physicsDefects : preview?.gates ? preview.gates.physicsDefects : null;
  const latestJobs = judged?.pairwise ? `${judged.pairwise.candidatePassed}/${judged.pairwise.totalChecks}` : "–";

  const telemetryLabel = config?.driver === "native" ? "layout telemetry" : "DOM telemetry";

  const clientPayload = {
    mode,
    telemetryLabel,
    championKey,
    defaultKey: defaultEntry.key,
    defaultRefKey,
    entries: Object.fromEntries(
      entries.map((e) => [
        e.key,
        {
          key: e.key,
          label: e.label,
          shortLabel: e.shortLabel,
          verdict: e.verdict,
          isChampion: Boolean(e.isChampion),
          shots: e.shots,
        },
      ]),
    ),
    assets: mode === "hub" ? null : catalog.inlineMap,
  };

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
  --accent: #1d4ed8; --accent-bg: #dbeafe;
  --good: #166534; --good-bg: #dcfce7; --bad: #991b1b; --bad-bg: #fee2e2; --warn: #92400e; --warn-bg: #fef3c7;
  --info: #1e40af; --info-bg: #dbeafe;
  --lb-backdrop: rgba(15, 23, 42, 0.84); --lb-img-border: rgba(255, 255, 255, 0.22);
  --radius: 8px; --gap: 16px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --surface: #141417; --raised: #1e1e23; --border: #32323a; --text: #f2f2f4; --muted: #a1a1ad;
    --accent: #60a5fa; --accent-bg: #172554;
    --good: #86efac; --good-bg: #143622; --bad: #fca5a5; --bad-bg: #441b1b; --warn: #fcd34d; --warn-bg: #3b2d10;
    --info: #93c5fd; --info-bg: #172554;
    --lb-backdrop: rgba(8, 8, 12, 0.92); --lb-img-border: rgba(255, 255, 255, 0.16);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1240px; margin: 0 auto; padding: 28px 18px 64px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 24px; margin: 0 0 6px; }
h2 { font-size: 18px; margin: 32px 0 12px; padding-top: 16px; border-top: 1px solid var(--border); }
h3 { font-size: 14px; margin: 20px 0 8px; font-weight: 600; }
p { margin: 0 0 8px; }
code, pre { font: 13px/1.45 ui-monospace, "SF Mono", Menlo, monospace; }
pre { white-space: pre-wrap; margin: 0; }
.muted { color: var(--muted); }
.topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; font-size: 13px; }
.status-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 16px; border-radius: var(--radius); border: 1px solid var(--border); background: var(--raised); margin: 14px 0 18px; }
.status-banner.pass { border-color: var(--good); background: var(--good-bg); color: var(--good); }
.status-banner.warn { border-color: var(--warn); background: var(--warn-bg); color: var(--warn); }
.status-banner.info { border-color: var(--info); background: var(--info-bg); color: var(--info); }
.status-banner .status-code { font-weight: 700; letter-spacing: 0.04em; font-size: 13px; }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: var(--gap); margin: 0; }
.summary div, .card { background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; }
.summary dt { color: var(--muted); font-size: 13px; }
.summary dd { margin: 4px 0 0; font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
.timeline-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 12px; background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 16px; }
.round-pill { appearance: none; display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: 600 13px/1.2 system-ui, sans-serif; cursor: pointer; transition: border-color .12s, background .12s; }
.round-pill:hover { border-color: var(--accent); }
.round-pill.active { background: var(--accent); color: #ffffff; border-color: var(--accent); }
.round-pill .dot { width: 8px; height: 8px; border-radius: 999px; display: inline-block; background: var(--muted); }
.round-pill .dot.pass { background: var(--good); }
.round-pill .dot.fail { background: var(--bad); }
.round-pill .dot.warn { background: var(--warn); }
.round-pill .dot.info { background: var(--info); }
.round-pill.active .dot { background: #ffffff; }
.round-pill.champ-jump { margin-left: auto; border-style: dashed; }
.round-banner { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; padding: 12px 14px; background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 14px; }
.round-hyp { font-weight: 600; font-size: 15px; margin-bottom: 4px; }
.round-meta { font-size: 13px; }
.round-note { font-size: 13px; margin-top: 4px; }
.round-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin: 12px 0 18px; padding: 10px 12px; background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); }
.ctrl-group { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.ctrl-label { font-size: 12px; font-weight: 600; color: var(--muted); margin-right: 4px; text-transform: uppercase; letter-spacing: 0.04em; }
.ctrl-btn { appearance: none; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: 600 12px/1.2 system-ui, sans-serif; cursor: pointer; }
.ctrl-btn:hover:not(:disabled) { border-color: var(--accent); }
.ctrl-btn.active { background: var(--accent); color: #ffffff; border-color: var(--accent); }
.ctrl-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--gap); }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-weight: 600; font-size: 13px; }
.ledger-row { cursor: pointer; }
.ledger-row:hover { background: var(--raised); }
.row-fixed { background: color-mix(in srgb, var(--good-bg) 45%, transparent); }
.row-regressed { background: color-mix(in srgb, var(--bad-bg) 45%, transparent); }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--raised); border: 1px solid var(--border); }
.pill.pass { color: var(--good); background: var(--good-bg); border-color: transparent; }
.pill.fail { color: var(--bad); background: var(--bad-bg); border-color: transparent; }
.pill.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.pill.info { color: var(--info); background: var(--info-bg); border-color: transparent; }
.up { color: var(--good); font-weight: 600; }
.down { color: var(--bad); font-weight: 600; }
.failures { padding-left: 20px; }
.sub-label { font-size: 12px; font-weight: 600; color: var(--muted); margin: 10px 0 4px; text-transform: uppercase; letter-spacing: 0.04em; }
.compact-list { margin: 0; padding-left: 18px; font-size: 13px; }
.shot { margin: 0 0 28px; }
.shot-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--gap); }
.stack { display: grid; grid-template-columns: 1fr; gap: 12px; }
.toggle-stage { border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; background: var(--raised); }
.toggle-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
.toggle-frame img { width: 100%; height: auto; display: block; border: 1px solid var(--border); border-radius: var(--radius); }
figure { margin: 0; }
figure img { width: 100%; height: auto; display: block; border: 1px solid var(--border); border-radius: var(--radius); }
.zoom-trigger { appearance: none; display: block; width: 100%; padding: 0; margin: 0; border: 0; background: transparent; cursor: zoom-in; border-radius: var(--radius); text-align: left; position: relative; }
.zoom-trigger img { cursor: zoom-in; transition: border-color .12s, box-shadow .12s; }
.zoom-trigger:hover img { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent); }
.zoom-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.lb-backdrop { position: fixed; inset: 0; z-index: 9999; display: flex; flex-direction: column; background: var(--lb-backdrop); color: var(--text); outline: none; }
.lb-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 14px; background: var(--surface); border-bottom: 1px solid var(--border); z-index: 2; }
.lb-title-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.lb-title { font: 600 14px/1.3 ui-monospace, "SF Mono", Menlo, monospace; color: var(--text); overflow-wrap: anywhere; }
.lb-counter { font: 600 12px/1.2 system-ui, sans-serif; color: var(--muted); font-variant-numeric: tabular-nums; }
.lb-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.lb-group { display: inline-flex; align-items: center; gap: 4px; padding-right: 6px; border-right: 1px solid var(--border); }
.lb-group:last-child { padding-right: 0; border-right: 0; }
.lb-btn { appearance: none; padding: 5px 9px; border-radius: 6px; border: 1px solid var(--border); background: var(--raised); color: var(--text); font: 600 12px/1.2 system-ui, sans-serif; cursor: pointer; min-width: 28px; min-height: 28px; display: inline-flex; align-items: center; justify-content: center; gap: 4px; }
.lb-btn:hover:not(:disabled) { border-color: var(--accent); }
.lb-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.lb-btn.active { background: var(--accent); color: #ffffff; border-color: var(--accent); }
.lb-btn:disabled { opacity: 0.42; cursor: not-allowed; }
.lb-zoom-readout { min-width: 48px; text-align: center; font: 600 12px/1.2 ui-monospace, "SF Mono", Menlo, monospace; color: var(--text); font-variant-numeric: tabular-nums; }
.lb-stage { flex: 1; position: relative; overflow: hidden; display: flex; align-items: center; justify-content: center; user-select: none; touch-action: none; cursor: default; }
.lb-stage.is-pannable { cursor: grab; }
.lb-stage.is-dragging { cursor: grabbing; }
.lb-img { display: block; max-width: none; max-height: none; flex-shrink: 0; transform-origin: center center; border: 1px solid var(--lb-img-border); border-radius: 4px; box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45); will-change: transform; -webkit-user-drag: none; user-select: none; }
.lb-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 7px 14px; background: var(--surface); border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); z-index: 2; }
.lb-meta { font-variant-numeric: tabular-nums; }
.lb-hints { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.lb-hints kbd { font: 600 11px/1.2 ui-monospace, "SF Mono", Menlo, monospace; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--border); background: var(--raised); color: var(--text); }
figcaption { color: var(--muted); font-size: 13px; margin-top: 6px; }
details.steps { margin-top: 10px; background: var(--raised); border: 1px solid var(--border); border-radius: var(--radius); padding: 8px 12px; }
details.steps summary { cursor: pointer; font-size: 13px; font-weight: 600; }
details.steps .compact-list { margin-top: 8px; }
.step-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-top: 10px; }
[hidden] { display: none !important; }
@media (max-width: 720px) { .pair { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
${hubBackHref ? `<div class="topbar"><a href="${escape(hubBackHref)}">← All Climbs (Observatory Index)</a><span class="muted">Updated ${escape(new Date().toISOString().replace("T", " ").slice(0, 19))} UTC</span></div>` : ""}
<h1>UI Hill-Climb v2: ${escape(config.name)}</h1>
<p class="muted">Run ${escape(run.id)} · baseline <code>${escape(run.baseline.sha.slice(0, 12))}</code> (${escape(run.baseline.rev)}) · judge <code>${escape(judgeKey(config.judge))}</code>${run.council ? ` · council <code>${escape(run.council)}</code>` : ""}</p>

<div class="status-banner ${escape(liveStatus.tone)}" data-status="${escape(liveStatus.code)}">
  <span class="status-code">${escape(liveStatus.code)}</span>
  <span>${escape(liveStatus.detail)}</span>
</div>

<dl class="summary">
<div><dt>Status</dt><dd>${escape(liveStatus.code)}</dd></div>
<div><dt>Champion</dt><dd>${champion?.round ? `round ${champion.round} · <code>${escape(champion.sha.slice(0, 12))}</code>` : "baseline (main)"}</dd></div>
<div><dt>Rounds</dt><dd>${rounds.length}</dd></div>
<div><dt>Latest Physics Defects</dt><dd>${latestPhysics === null ? "–" : latestPhysics}</dd></div>
<div><dt>Binary Job Checks</dt><dd>${escape(latestJobs)}</dd></div>
<div><dt>Spent</dt><dd>${(() => {
  const agg = sumTokenUsage(rounds.map((r) => r.pairwise?.usage ?? sumTokenUsage((r.pairwise?.passes ?? []).map((p) => p?.usage))));
  const calls = rounds.reduce((s, r) => s + (r.pairwise?.calls ?? (r.pairwise?.passes?.length ?? 0)), 0);
  const uncached = (agg?.input_tokens ?? 0) + (agg?.cache_creation_tokens ?? 0);
  if ((spentUSD ?? 0) === 0 && (calls > 0 || uncached > 0)) {
    return `${escape(`${calls} calls / ${shortTokenCount(uncached)} uncached tok`)}`;
  }
  return `${money(spentUSD)} / ${money(config.budgetUsd?.run ?? 0)}`;
})()}</dd></div>
</dl>

<h2>Multi-Round Timeline${[championsOnly ? pill(`champions-only (${omittedRoundsCount} omitted)`, "info") : "", compact ? pill("compact", "info") : ""].filter(Boolean).length ? ` ${[championsOnly ? pill(`champions-only (${omittedRoundsCount} omitted)`, "info") : "", compact ? pill("compact", "info") : ""].filter(Boolean).join(" ")}` : ""}</h2>
<div class="timeline-bar" role="tablist" aria-label="Climb rounds">
${entries
  .map((entry) => {
    const active = entry.key === defaultEntry.key;
    const tone = VERDICT_TONE[entry.verdict] ?? "";
    const star = entry.isChampion ? " ★" : "";
    return `<button type="button" class="round-pill${active ? " active" : ""}" role="tab" aria-selected="${active ? "true" : "false"}" data-round-key="${escape(entry.key)}"><span class="dot ${tone}"></span>${escape(entry.shortLabel)}${star}${entry.verdict && entry.key !== "baseline" ? ` <span class="muted">${escape(entry.verdict)}</span>` : ""}</button>`;
  })
  .join("\n")}
${championRound ? `<button type="button" class="round-pill champ-jump" data-jump-champion="${escape(championKey)}">★ Jump to Champion (R${championRound.round})</button>` : ""}
</div>

<div id="round-panels">
${entries.map((entry) => renderRoundPanel(entry, { active: entry.key === defaultEntry.key, isChampion: Boolean(entry.isChampion), baselineSha: run.baseline.sha })).join("\n")}
</div>

<h2 id="compare-heading">Visual Comparison: ${escape(defaultRefEntry.label)} vs. ${escape(targetLabel)}</h2>
<div class="controls">
  <div class="ctrl-group">
    <span class="ctrl-label">Compare vs</span>
    <button type="button" class="ctrl-btn active" data-compare-ref="baseline">Baseline</button>
    ${championRound ? `<button type="button" class="ctrl-btn" data-compare-ref="${escape(championKey)}">Champion (R${championRound.round})</button>` : ""}
  </div>
  <div class="ctrl-group">
    <span class="ctrl-label">View</span>
    <button type="button" class="ctrl-btn active" data-view-mode="side-by-side">Side-by-Side</button>
    <button type="button" class="ctrl-btn" data-view-mode="toggle">Before / After Toggle</button>
  </div>
  ${
    allViews.length > 1
      ? `<div class="ctrl-group">
    <span class="ctrl-label">Viewport</span>
    <button type="button" class="ctrl-btn active" data-view-filter="all">All</button>
    ${allViews.map((v) => `<button type="button" class="ctrl-btn" data-view-filter="${escape(v)}">${escape(v)}</button>`).join("")}
  </div>`
      : ""
  }
</div>
<div id="visual-compare">
${renderComparisonHtml({ refLabel: "Baseline (main)", targetLabel, targetShots: defaultEntry.shots, refShots: defaultRefEntry.shots, imgRefFor, telemetryLabel })}
</div>

<h2>Decision Ledger (decision.tsv)</h2>
${decisionTable(decisions, champion?.round ?? null)}
</main>
<div id="lightbox" class="lb-backdrop" role="dialog" aria-modal="true" aria-labelledby="lb-title" tabindex="-1" hidden>
  <div class="lb-toolbar">
    <div class="lb-title-group">
      <span id="lb-title" class="lb-title"></span>
      <span id="lb-side-badge" class="pill info"></span>
      <span id="lb-counter" class="lb-counter"></span>
    </div>
    <div class="lb-controls">
      <div class="lb-group" role="group" aria-label="Before and After comparison">
        <button type="button" class="lb-btn" data-lb-side-btn="before" aria-pressed="false" title="Show Before (B)">Before</button>
        <button type="button" class="lb-btn" data-lb-side-btn="after" aria-pressed="false" title="Show After (A)">After</button>
      </div>
      <div class="lb-group" role="group" aria-label="Image navigation">
        <button type="button" class="lb-btn" data-lb-action="prev" aria-label="Previous image" title="Previous (Left Arrow)">←</button>
        <button type="button" class="lb-btn" data-lb-action="next" aria-label="Next image" title="Next (Right Arrow)">→</button>
      </div>
      <div class="lb-group" role="group" aria-label="Zoom controls">
        <button type="button" class="lb-btn" data-lb-action="zoom-out" aria-label="Zoom out" title="Zoom out (-)">−</button>
        <span id="lb-zoom-readout" class="lb-zoom-readout" aria-live="polite">100%</span>
        <button type="button" class="lb-btn" data-lb-action="zoom-in" aria-label="Zoom in" title="Zoom in (+)">+</button>
        <button type="button" class="lb-btn" data-lb-action="fit" title="Fit to viewport (0)">Fit</button>
        <button type="button" class="lb-btn" data-lb-action="actual" title="1:1 native pixels (1)">1:1</button>
      </div>
      <div class="lb-group">
        <button type="button" class="lb-btn" data-lb-action="close" aria-label="Close preview" title="Close (Esc)">✕</button>
      </div>
    </div>
  </div>
  <div id="lb-stage" class="lb-stage">
    <img id="lb-img" class="lb-img" alt="" draggable="false">
  </div>
  <div class="lb-footer">
    <span id="lb-meta" class="lb-meta"></span>
    <span class="lb-hints">
      <span><kbd>Wheel</kbd> / <kbd>+</kbd><kbd>-</kbd> Zoom</span>
      <span><kbd>Dbl-click</kbd> Fit / 1:1</span>
      <span><kbd>Drag</kbd> Pan</span>
      <span><kbd>Space</kbd>/<kbd>B</kbd>/<kbd>A</kbd> Before/After</span>
      <span><kbd>←</kbd><kbd>→</kbd> Prev/Next</span>
      <span><kbd>Esc</kbd> Close</span>
    </span>
  </div>
</div>
<script id="observatory-data" type="application/json">${safeJsonScript(clientPayload)}</script>
<script>
(() => {
  const dataEl = document.getElementById("observatory-data");
  if (!dataEl) return;
  const state = JSON.parse(dataEl.textContent);
  let activeKey = state.defaultKey;
  let refKey = state.defaultRefKey;
  let viewMode = "side-by-side";
  let viewFilter = "all";

  const telemetryLabel = state.telemetryLabel || "telemetry";
  const srcOf = (key) => (!key ? null : state.mode === "hub" ? key : (state.assets && state.assets[key]) || null);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // Hydrate initial inline images from the single deduplicated state.assets map so standalone
  // reports never duplicate base64 payloads across HTML markup and JSON state.
  if (state.mode !== "hub" && state.assets) {
    document.querySelectorAll("img[data-asset-key]").forEach((img) => {
      const src = srcOf(img.getAttribute("data-asset-key"));
      if (src) img.setAttribute("src", src);
    });
  }

  function zoomBtnHtml(opts) {
    let attrs = 'type="button" class="zoom-trigger" aria-label="' + esc("Inspect image: " + opts.alt) + '"' +
      ' data-lb-kind="' + esc(opts.kind) + '"' +
      ' data-lb-shot-id="' + esc(opts.shotId) + '"' +
      ' data-lb-side="' + esc(opts.side) + '"' +
      ' data-lb-label="' + esc(opts.label) + '"' +
      ' data-lb-title="' + esc(opts.title) + '"';
    if (opts.meta) attrs += ' data-lb-meta="' + esc(opts.meta) + '"';
    if (opts.stepIdx !== undefined && opts.stepIdx !== null) attrs += ' data-lb-step-idx="' + esc(opts.stepIdx) + '"';
    return "<button " + attrs + '><img src="' + esc(opts.src) + '" alt="' + esc(opts.alt) + '"' + (opts.lazy === false ? "" : ' loading="lazy"') + "></button>";
  }

  function renderSteps(label, shot, side) {
    if (!shot || !shot.steps || !shot.steps.length) return "";
    if (shot.stepsOmitted) {
      const items = shot.steps.map((step) => "<li><strong>" + esc(step.label) + '</strong> — <span class="muted">' + esc(step.telemetry) + "</span></li>").join("");
      return '<details class="steps" data-steps-side="' + esc(side) + '" data-steps-omitted="true"><summary>' + esc(label) + " steps (" + shot.steps.length + ") &amp; " + esc(telemetryLabel) + ' (frames in filmstrip above)</summary><ol class="compact-list">' + items + "</ol></details>";
    }
    const figs = shot.steps.map((step, i) => {
      const src = srcOf(step.assetKey);
      const alt = label + " step " + (i + 1) + ": " + step.label;
      const title = shot.id + " · Step " + (i + 1) + ": " + step.label;
      return "<figure>" + (src ? zoomBtnHtml({ src, alt, kind: "step", shotId: shot.id, side, label, title, meta: step.telemetry, stepIdx: i }) : '<p class="muted">missing</p>') +
        "<figcaption><strong>" + (i + 1) + ". " + esc(step.label) + '</strong><br><span class="muted">' + esc(step.telemetry) + "</span></figcaption></figure>";
    }).join("");
    return '<details class="steps" data-steps-side="' + esc(side) + '"><summary>' + esc(label) + " step frames (" + shot.steps.length + ") &amp; " + esc(telemetryLabel) + '</summary><div class="step-grid">' + figs + "</div></details>";
  }

  // --- Click-to-zoom Lightbox Preview ---
  const lb = document.getElementById("lightbox");
  const lbStage = document.getElementById("lb-stage");
  const lbImg = document.getElementById("lb-img");
  const lbTitle = document.getElementById("lb-title");
  const lbSideBadge = document.getElementById("lb-side-badge");
  const lbCounter = document.getElementById("lb-counter");
  const lbMeta = document.getElementById("lb-meta");
  const lbZoomReadout = document.getElementById("lb-zoom-readout");
  const lbBeforeBtn = lb && lb.querySelector('[data-lb-side-btn="before"]');
  const lbAfterBtn = lb && lb.querySelector('[data-lb-side-btn="after"]');
  const lbPrevBtn = lb && lb.querySelector('[data-lb-action="prev"]');
  const lbNextBtn = lb && lb.querySelector('[data-lb-action="next"]');
  const lbFitBtn = lb && lb.querySelector('[data-lb-action="fit"]');
  const lbActualBtn = lb && lb.querySelector('[data-lb-action="actual"]');
  const lbZoomInBtn = lb && lb.querySelector('[data-lb-action="zoom-in"]');
  const lbZoomOutBtn = lb && lb.querySelector('[data-lb-action="zoom-out"]');
  const lbCloseBtn = lb && lb.querySelector('[data-lb-action="close"]');

  const lbState = {
    open: false,
    items: [],
    index: 0,
    side: "after",
    zoomMode: "fit",
    scale: 1,
    fitScale: 1,
    tx: 0,
    ty: 0,
    natW: 0,
    natH: 0,
    loadSeq: 0,
    triggerEl: null,
    prevOverflow: "",
    drag: null,
  };

  function readTriggerData(btn) {
    const img = btn && btn.querySelector("img");
    if (!btn || !img) return null;
    const src = img.getAttribute("src") || "";
    if (!src) return null;
    return {
      btn,
      src,
      alt: img.getAttribute("alt") || "",
      kind: btn.getAttribute("data-lb-kind") || "shot",
      shotId: btn.getAttribute("data-lb-shot-id") || "",
      side: btn.getAttribute("data-lb-side") || "after",
      label: btn.getAttribute("data-lb-label") || "",
      title: btn.getAttribute("data-lb-title") || img.getAttribute("alt") || "",
      meta: btn.getAttribute("data-lb-meta") || "",
      stepIdx: btn.hasAttribute("data-lb-step-idx") ? Number(btn.getAttribute("data-lb-step-idx")) : null,
    };
  }

  function isElementVisible(el) {
    if (!el || el.hidden || el.closest("[hidden]")) return false;
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function collectVisibleLightboxItems() {
    const container = document.getElementById("visual-compare");
    if (!container) return [];
    const items = [];
    const shots = Array.from(container.querySelectorAll("section.shot")).filter(isElementVisible);
    for (const shotEl of shots) {
      const mainTriggers = Array.from(shotEl.querySelectorAll(".zoom-trigger")).filter((b) => !b.closest("details.steps"));
      if (mainTriggers.length) {
        const entry = { kind: "shot", shotId: shotEl.getAttribute("data-shot-id") || "", before: null, after: null };
        for (const btn of mainTriggers) {
          const d = readTriggerData(btn);
          if (!d) continue;
          if (d.side === "before") entry.before = d;
          else entry.after = d;
        }
        if (entry.before || entry.after) items.push(entry);
      }

      const detailsEls = Array.from(shotEl.querySelectorAll("details.steps"));
      const openDetails = detailsEls.filter((d) => d.open && isElementVisible(d));
      if (openDetails.length) {
        const stepMap = new Map();
        const visibleIdxSet = new Set();
        for (const det of openDetails) {
          for (const btn of det.querySelectorAll(".zoom-trigger")) {
            const d = readTriggerData(btn);
            if (!d || d.stepIdx === null) continue;
            visibleIdxSet.add(d.stepIdx);
          }
        }
        for (const det of detailsEls) {
          for (const btn of det.querySelectorAll(".zoom-trigger")) {
            const d = readTriggerData(btn);
            if (!d || d.stepIdx === null || !visibleIdxSet.has(d.stepIdx)) continue;
            if (!stepMap.has(d.stepIdx)) {
              stepMap.set(d.stepIdx, { kind: "step", shotId: d.shotId, stepIdx: d.stepIdx, before: null, after: null });
            }
            const stepEntry = stepMap.get(d.stepIdx);
            if (d.side === "before") stepEntry.before = d;
            else stepEntry.after = d;
          }
        }
        const sortedIndices = Array.from(stepMap.keys()).sort((a, b) => a - b);
        for (const idx of sortedIndices) {
          const e = stepMap.get(idx);
          if (e.before || e.after) items.push(e);
        }
      }
    }
    return items;
  }

  function currentItem() {
    return lbState.items[lbState.index] || null;
  }

  function activeSideData() {
    const item = currentItem();
    if (!item) return null;
    return item[lbState.side] || item.after || item.before || null;
  }

  function computeFitScale(natW, natH) {
    if (!lbStage || !natW || !natH) return 1;
    const rect = lbStage.getBoundingClientRect();
    const availW = Math.max(1, rect.width - 32);
    const availH = Math.max(1, rect.height - 32);
    return Math.min(1, availW / natW, availH / natH);
  }

  function clampPan() {
    if (!lbStage) return;
    if (lbState.scale <= lbState.fitScale + 0.001) {
      lbState.tx = 0;
      lbState.ty = 0;
      return;
    }
    const rect = lbStage.getBoundingClientRect();
    const dispW = lbState.natW * lbState.scale;
    const dispH = lbState.natH * lbState.scale;
    const maxTx = Math.max(rect.width * 0.25, (dispW - rect.width) / 2 + 32);
    const maxTy = Math.max(rect.height * 0.25, (dispH - rect.height) / 2 + 32);
    lbState.tx = Math.max(-maxTx, Math.min(maxTx, lbState.tx));
    lbState.ty = Math.max(-maxTy, Math.min(maxTy, lbState.ty));
  }

  function isPannable() {
    if (!lbStage || !lbState.natW || !lbState.natH) return false;
    const rect = lbStage.getBoundingClientRect();
    return lbState.scale > lbState.fitScale + 0.001 || lbState.natW * lbState.scale > rect.width + 1 || lbState.natH * lbState.scale > rect.height + 1;
  }

  function applyTransform() {
    if (!lb || !lbImg || !lbStage) return;
    clampPan();
    lbImg.style.transform = "translate3d(" + lbState.tx.toFixed(2) + "px, " + lbState.ty.toFixed(2) + "px, 0) scale(" + lbState.scale.toFixed(5) + ")";
    const pannable = isPannable();
    lbStage.classList.toggle("is-pannable", pannable);
    const pct = Math.max(1, Math.round(lbState.scale * 100));
    if (lbZoomReadout) lbZoomReadout.textContent = pct + "%";
    if (lbFitBtn) lbFitBtn.classList.toggle("active", lbState.zoomMode === "fit");
    if (lbActualBtn) lbActualBtn.classList.toggle("active", lbState.zoomMode === "actual" || (lbState.zoomMode !== "fit" && Math.abs(lbState.scale - 1) < 0.005));
    lb.setAttribute("data-zoom-mode", lbState.zoomMode);
    lb.setAttribute("data-zoom-scale", lbState.scale.toFixed(4));
    lb.setAttribute("data-pan-x", lbState.tx.toFixed(1));
    lb.setAttribute("data-pan-y", lbState.ty.toFixed(1));
  }

  function updateLightboxChrome() {
    if (!lb) return;
    const item = currentItem();
    const sideData = activeSideData();
    if (!item || !sideData) return;

    if (lbTitle) lbTitle.textContent = sideData.title || sideData.shotId || "";
    if (lbSideBadge) {
      const prefix = lbState.side === "before" ? "Before" : "After";
      lbSideBadge.textContent = sideData.label ? prefix + " · " + sideData.label : prefix;
      lbSideBadge.className = "pill " + (lbState.side === "before" ? "warn" : "pass");
    }
    if (lbCounter) lbCounter.textContent = (lbState.index + 1) + " / " + lbState.items.length;

    const hasBefore = Boolean(item.before);
    const hasAfter = Boolean(item.after);
    if (lbBeforeBtn) {
      lbBeforeBtn.disabled = !hasBefore;
      lbBeforeBtn.classList.toggle("active", lbState.side === "before" && hasBefore);
      lbBeforeBtn.setAttribute("aria-pressed", lbState.side === "before" && hasBefore ? "true" : "false");
      lbBeforeBtn.title = hasBefore ? "Show Before: " + (item.before.label || "Reference") + " (B)" : "Before image unavailable";
    }
    if (lbAfterBtn) {
      lbAfterBtn.disabled = !hasAfter;
      lbAfterBtn.classList.toggle("active", lbState.side === "after" && hasAfter);
      lbAfterBtn.setAttribute("aria-pressed", lbState.side === "after" && hasAfter ? "true" : "false");
      lbAfterBtn.title = hasAfter ? "Show After: " + (item.after.label || "Candidate") + " (A)" : "After image unavailable";
    }
    if (lbPrevBtn) lbPrevBtn.disabled = lbState.index <= 0;
    if (lbNextBtn) lbNextBtn.disabled = lbState.index >= lbState.items.length - 1;
    if (lbState.open && (!lb.contains(document.activeElement) || (document.activeElement && document.activeElement.disabled))) {
      lb.focus({ preventScroll: true });
    }

    const metaParts = [];
    if (lbState.natW && lbState.natH) metaParts.push(lbState.natW + " × " + lbState.natH + " px");
    if (sideData.meta) metaParts.push(sideData.meta);
    if (lbMeta) lbMeta.textContent = metaParts.join(" · ");

    lb.setAttribute("data-active-side", lbState.side);
    lb.setAttribute("data-item-index", String(lbState.index));
    lb.setAttribute("data-item-count", String(lbState.items.length));
  }

  function loadCurrentImage(preserveView) {
    if (!lbImg) return;
    const sideData = activeSideData();
    if (!sideData) return;
    const seq = ++lbState.loadSeq;
    lbImg.alt = sideData.alt || sideData.title || "";
    if (!preserveView) {
      lbState.natW = 0;
      lbState.natH = 0;
      lbImg.style.width = "";
      lbImg.style.height = "";
    }

    const finish = () => {
      if (!lbState.open || seq !== lbState.loadSeq) return;
      const w = lbImg.naturalWidth || 1;
      const h = lbImg.naturalHeight || 1;
      lbState.natW = w;
      lbState.natH = h;
      lbImg.style.width = w + "px";
      lbImg.style.height = h + "px";
      lbState.fitScale = computeFitScale(w, h);
      if (!preserveView || lbState.zoomMode === "fit") {
        lbState.zoomMode = "fit";
        lbState.scale = lbState.fitScale;
        lbState.tx = 0;
        lbState.ty = 0;
      }
      updateLightboxChrome();
      applyTransform();
    };

    const onLoad = () => {
      lbImg.removeEventListener("load", onLoad);
      lbImg.removeEventListener("error", onErr);
      finish();
    };
    const onErr = () => {
      lbImg.removeEventListener("load", onLoad);
      lbImg.removeEventListener("error", onErr);
      if (!lbState.open || seq !== lbState.loadSeq) return;
      lbState.natW = 0;
      lbState.natH = 0;
      lbImg.style.width = "";
      lbImg.style.height = "";
      updateLightboxChrome();
    };
    lbImg.addEventListener("load", onLoad);
    lbImg.addEventListener("error", onErr);
    lbImg.src = sideData.src;
    if (lbImg.complete && lbImg.naturalWidth > 0) {
      lbImg.removeEventListener("load", onLoad);
      lbImg.removeEventListener("error", onErr);
      finish();
    } else {
      updateLightboxChrome();
    }
  }

  function zoomTo(targetScale, originX, originY, mode) {
    if (!lbStage) return;
    const minScale = Math.max(0.05, Math.min(lbState.fitScale * 0.5, 0.25));
    const maxScale = Math.max(8, lbState.fitScale * 8);
    const nextScale = Math.max(minScale, Math.min(maxScale, targetScale));
    const prevScale = lbState.scale || 1;
    if (originX !== undefined && originY !== undefined) {
      const ratio = nextScale / prevScale;
      lbState.tx = originX - (originX - lbState.tx) * ratio;
      lbState.ty = originY - (originY - lbState.ty) * ratio;
    } else {
      const ratio = nextScale / prevScale;
      lbState.tx *= ratio;
      lbState.ty *= ratio;
    }
    lbState.scale = nextScale;
    lbState.zoomMode = mode || (Math.abs(nextScale - lbState.fitScale) < 0.005 ? "fit" : Math.abs(nextScale - 1) < 0.005 ? "actual" : "custom");
    if (lbState.zoomMode === "fit") {
      lbState.tx = 0;
      lbState.ty = 0;
    }
    applyTransform();
  }

  function setFit() {
    lbState.fitScale = computeFitScale(lbState.natW, lbState.natH);
    lbState.zoomMode = "fit";
    lbState.scale = lbState.fitScale;
    lbState.tx = 0;
    lbState.ty = 0;
    applyTransform();
  }

  function setActual() {
    lbState.zoomMode = "actual";
    zoomTo(1, 0, 0, "actual");
  }

  function setSide(nextSide) {
    const item = currentItem();
    if (!item || !item[nextSide] || lbState.side === nextSide) return;
    lbState.side = nextSide;
    loadCurrentImage(true);
  }

  function toggleSide() {
    const item = currentItem();
    if (!item || !item.before || !item.after) return;
    setSide(lbState.side === "before" ? "after" : "before");
  }

  function navigateItem(delta) {
    const nextIdx = lbState.index + delta;
    if (nextIdx < 0 || nextIdx >= lbState.items.length) return;
    lbState.index = nextIdx;
    const item = currentItem();
    if (item && !item[lbState.side]) {
      lbState.side = item.after ? "after" : "before";
    }
    lbState.zoomMode = "fit";
    loadCurrentImage(false);
  }

  function openLightboxFromTrigger(triggerBtn) {
    if (!lb || !triggerBtn) return;
    const items = collectVisibleLightboxItems();
    if (!items.length) return;
    let foundIdx = -1;
    let foundSide = "after";
    for (let i = 0; i < items.length; i++) {
      if (items[i].before && items[i].before.btn === triggerBtn) { foundIdx = i; foundSide = "before"; break; }
      if (items[i].after && items[i].after.btn === triggerBtn) { foundIdx = i; foundSide = "after"; break; }
    }
    if (foundIdx < 0) return;

    lbState.items = items;
    lbState.index = foundIdx;
    lbState.side = foundSide;
    lbState.zoomMode = "fit";
    lbState.tx = 0;
    lbState.ty = 0;
    lbState.triggerEl = triggerBtn;
    lbState.prevOverflow = document.body.style.overflow;
    lbState.open = true;

    document.body.style.overflow = "hidden";
    lb.hidden = false;
    lb.focus();
    loadCurrentImage(false);
  }

  function closeLightbox() {
    if (!lb || !lbState.open) return;
    lbState.open = false;
    lbState.loadSeq++;
    lbState.drag = null;
    if (lbStage) lbStage.classList.remove("is-dragging");
    lb.hidden = true;
    if (lbImg) {
      lbImg.removeAttribute("src");
      lbImg.style.width = "";
      lbImg.style.height = "";
    }
    lbState.natW = 0;
    lbState.natH = 0;
    document.body.style.overflow = lbState.prevOverflow;
    const targetFocus = lbState.triggerEl;
    lbState.triggerEl = null;
    if (targetFocus && targetFocus.isConnected && typeof targetFocus.focus === "function") {
      targetFocus.focus();
    }
  }

  if (lb && lbStage && lbImg) {
    const visualCompare = document.getElementById("visual-compare");
    if (visualCompare) {
      visualCompare.addEventListener("click", (e) => {
        const trigger = e.target && e.target.closest ? e.target.closest(".zoom-trigger") : null;
        if (trigger && visualCompare.contains(trigger)) {
          e.preventDefault();
          openLightboxFromTrigger(trigger);
        }
      });
    }

    const bindLbBtn = (btn, handler) => {
      if (!btn) return;
      btn.addEventListener("click", (e) => {
        handler();
        if (e.detail > 0 && lbState.open) lb.focus({ preventScroll: true });
      });
    };
    bindLbBtn(lbBeforeBtn, () => setSide("before"));
    bindLbBtn(lbAfterBtn, () => setSide("after"));
    bindLbBtn(lbPrevBtn, () => navigateItem(-1));
    bindLbBtn(lbNextBtn, () => navigateItem(1));
    bindLbBtn(lbZoomInBtn, () => zoomTo(lbState.scale * 1.25));
    bindLbBtn(lbZoomOutBtn, () => zoomTo(lbState.scale / 1.25));
    bindLbBtn(lbFitBtn, setFit);
    bindLbBtn(lbActualBtn, setActual);
    if (lbCloseBtn) lbCloseBtn.addEventListener("click", closeLightbox);

    lbStage.addEventListener("wheel", (e) => {
      if (!lbState.open) return;
      e.preventDefault();
      const rect = lbStage.getBoundingClientRect();
      const ox = e.clientX - (rect.left + rect.width / 2);
      const oy = e.clientY - (rect.top + rect.height / 2);
      const sensitivity = e.ctrlKey ? 0.01 : 0.0025;
      const factor = Math.min(1.5, Math.max(0.65, Math.exp(-e.deltaY * sensitivity)));
      zoomTo(lbState.scale * factor, ox, oy);
    }, { passive: false });

    lbStage.addEventListener("dblclick", (e) => {
      if (!lbState.open) return;
      if (e.target !== lbImg) return;
      e.preventDefault();
      const rect = lbStage.getBoundingClientRect();
      const ox = e.clientX - (rect.left + rect.width / 2);
      const oy = e.clientY - (rect.top + rect.height / 2);
      if (lbState.zoomMode === "fit" || Math.abs(lbState.scale - lbState.fitScale) < 0.01) {
        const target = lbState.fitScale < 0.99 ? 1 : 2;
        zoomTo(target, ox, oy, target === 1 ? "actual" : "custom");
      } else {
        setFit();
      }
    });

    lbStage.addEventListener("pointerdown", (e) => {
      if (!lbState.open || e.button !== 0) return;
      if (e.target !== lbImg && e.target !== lbStage) return;
      lb.focus({ preventScroll: true });
      lbState.drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startTx: lbState.tx,
        startTy: lbState.ty,
        moved: false,
        captured: false,
        canPan: isPannable(),
        startedOnBackdrop: e.target === lbStage,
      };
    });

    lbStage.addEventListener("pointermove", (e) => {
      if (!lbState.open || !lbState.drag || lbState.drag.pointerId !== e.pointerId) return;
      if ((e.buttons & 1) === 0) {
        endDrag(e, true);
        return;
      }
      const dx = e.clientX - lbState.drag.startX;
      const dy = e.clientY - lbState.drag.startY;
      if (!lbState.drag.moved && Math.hypot(dx, dy) > 3) {
        lbState.drag.moved = true;
        if (lbState.drag.canPan && !lbState.drag.captured) {
          lbState.drag.captured = true;
          lbStage.classList.add("is-dragging");
          try { lbStage.setPointerCapture(e.pointerId); } catch {}
        }
      }
      if (!lbState.drag.canPan || !lbState.drag.moved) return;
      lbState.tx = lbState.drag.startTx + dx;
      lbState.ty = lbState.drag.startTy + dy;
      applyTransform();
    });

    const endDrag = (e, cancelled) => {
      if (!lbState.drag || lbState.drag.pointerId !== e.pointerId) return;
      const drag = lbState.drag;
      lbState.drag = null;
      lbStage.classList.remove("is-dragging");
      try { if (lbStage.hasPointerCapture(e.pointerId)) lbStage.releasePointerCapture(e.pointerId); } catch {}
      if (!cancelled && !drag.moved && drag.startedOnBackdrop && e.target === lbStage) {
        closeLightbox();
      }
    };
    window.addEventListener("pointerup", (e) => endDrag(e, false));
    window.addEventListener("pointercancel", (e) => endDrag(e, true));

    document.addEventListener("keydown", (e) => {
      if (!lbState.open) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeLightbox();
        return;
      }
      if (e.key === "Tab") {
        const focusables = Array.from(lb.querySelectorAll('button:not(:disabled), [tabindex]:not([tabindex="-1"])')).filter((el) => !el.hidden);
        if (focusables.length) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const inside = lb.contains(document.activeElement);
          if (!inside) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
          } else if (e.shiftKey && (document.activeElement === first || document.activeElement === lb)) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        } else {
          e.preventDefault();
          lb.focus({ preventScroll: true });
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft") { e.preventDefault(); navigateItem(-1); return; }
      if (e.key === "ArrowRight") { e.preventDefault(); navigateItem(1); return; }
      if (e.key === " " || e.code === "Space") {
        const activeBtn = document.activeElement && document.activeElement.tagName === "BUTTON" && lb.contains(document.activeElement);
        if (!activeBtn) {
          const item = currentItem();
          if (item && item.before && item.after) {
            e.preventDefault();
            toggleSide();
          } else {
            e.preventDefault();
          }
        }
        return;
      }
      if (e.key === "b" || e.key === "B") { e.preventDefault(); setSide("before"); return; }
      if (e.key === "a" || e.key === "A") { e.preventDefault(); setSide("after"); return; }
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomTo(lbState.scale * 1.25); return; }
      if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomTo(lbState.scale / 1.25); return; }
      if (e.key === "0") { e.preventDefault(); setFit(); return; }
      if (e.key === "1") { e.preventDefault(); setActual(); return; }
    });

    window.addEventListener("resize", () => {
      if (!lbState.open || !lbState.natW || !lbState.natH) return;
      lbState.fitScale = computeFitScale(lbState.natW, lbState.natH);
      if (lbState.zoomMode === "fit") {
        lbState.scale = lbState.fitScale;
        lbState.tx = 0;
        lbState.ty = 0;
      }
      applyTransform();
    });
  }

  function renderCompare() {
    closeLightbox();
    const target = state.entries[activeKey] || state.entries.baseline;
    if (refKey === activeKey && activeKey !== "baseline") refKey = "baseline";
    const ref = state.entries[refKey] || state.entries.baseline;
    const heading = document.getElementById("compare-heading");
    if (heading) heading.textContent = "Visual Comparison: " + ref.label + " vs. " + target.label;

    document.querySelectorAll("[data-compare-ref]").forEach((btn) => {
      const k = btn.getAttribute("data-compare-ref");
      btn.classList.toggle("active", k === refKey);
      btn.disabled = k === activeKey && k !== "baseline";
    });
    document.querySelectorAll("[data-view-mode]").forEach((btn) => btn.classList.toggle("active", btn.getAttribute("data-view-mode") === viewMode));
    document.querySelectorAll("[data-view-filter]").forEach((btn) => btn.classList.toggle("active", btn.getAttribute("data-view-filter") === viewFilter));

    const container = document.getElementById("visual-compare");
    if (!container) return;
    const refMap = new Map((ref.shots || []).map((s) => [s.id, s]));
    const targetMap = new Map((target.shots || []).map((s) => [s.id, s]));
    const primary = (target.shots && target.shots.length ? target.shots : ref.shots || []).filter((s) => viewFilter === "all" || s.view === viewFilter);
    if (!primary.length) {
      container.innerHTML = '<p class="muted">No screenshots captured for this round / viewport filter.</p>';
      return;
    }
    container.innerHTML = primary.map((item, idx) => {
      const b = refMap.get(item.id);
      const c = targetMap.get(item.id);
      const bSrc = srcOf(b && b.assetKey);
      const cSrc = srcOf(c && c.assetKey);
      const isJourney = ((c && c.kind) || (b && b.kind)) === "journey";
      const view = (c && c.view) || (b && b.view) || "";
      const head = '<div class="shot-head"><h3><code>' + esc(item.id) + '</code> <span class="pill">' + (isJourney ? "journey filmstrip" : "screen") + "</span>" + (view ? ' <span class="pill">' + esc(view) + "</span>" : "") + "</h3></div>";
      let body = "";
      if (viewMode === "toggle") {
        body = '<div class="toggle-stage" data-toggle-idx="' + idx + '">' +
          '<div class="toggle-bar">' +
            '<button type="button" class="ctrl-btn" data-show-side="before">Before: ' + esc(ref.label) + "</button>" +
            '<button type="button" class="ctrl-btn active" data-show-side="after">After: ' + esc(target.label) + "</button>" +
          "</div>" +
          '<div class="toggle-frame" data-side="before" hidden>' + (bSrc ? zoomBtnHtml({ src: bSrc, alt: ref.label + ": " + item.id, kind: "shot", shotId: item.id, side: "before", label: ref.label, title: item.id, lazy: false }) : '<p class="muted">missing</p>') + "</div>" +
          '<div class="toggle-frame" data-side="after">' + (cSrc ? zoomBtnHtml({ src: cSrc, alt: target.label + ": " + item.id, kind: "shot", shotId: item.id, side: "after", label: target.label, title: item.id, lazy: false }) : '<p class="muted">' + esc((c && c.error) || "missing") + "</p>") + "</div>" +
        "</div>";
      } else {
        body = '<div class="' + (isJourney ? "stack" : "pair") + '">' +
          "<figure>" + (bSrc ? zoomBtnHtml({ src: bSrc, alt: ref.label + ": " + item.id, kind: "shot", shotId: item.id, side: "before", label: ref.label, title: item.id }) : '<p class="muted">missing</p>') + "<figcaption>" + esc(ref.label) + "</figcaption></figure>" +
          "<figure>" + (cSrc ? zoomBtnHtml({ src: cSrc, alt: target.label + ": " + item.id, kind: "shot", shotId: item.id, side: "after", label: target.label, title: item.id }) : '<p class="muted">' + esc((c && c.error) || "missing") + "</p>") + "<figcaption>" + esc(target.label) + "</figcaption></figure>" +
        "</div>";
      }
      const steps = isJourney ? renderSteps(ref.label, b, "before") + renderSteps(target.label, c, "after") : "";
      return '<section class="shot" data-view="' + esc(view) + '" data-shot-id="' + esc(item.id) + '">' + head + body + steps + "</section>";
    }).join("");

    container.querySelectorAll(".toggle-stage").forEach((stage) => {
      stage.querySelectorAll("[data-show-side]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const side = btn.getAttribute("data-show-side");
          stage.querySelectorAll("[data-show-side]").forEach((b) => b.classList.toggle("active", b === btn));
          stage.querySelectorAll(".toggle-frame").forEach((f) => { f.hidden = f.getAttribute("data-side") !== side; });
        });
      });
    });
  }

  function selectRound(key) {
    if (!state.entries[key]) return;
    activeKey = key;
    document.querySelectorAll("[data-round-key]").forEach((btn) => {
      const on = btn.getAttribute("data-round-key") === key;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    document.querySelectorAll("[data-round-panel]").forEach((panel) => {
      panel.hidden = panel.getAttribute("data-round-panel") !== key;
    });
    renderCompare();
  }

  document.querySelectorAll("[data-round-key]").forEach((btn) => {
    btn.addEventListener("click", () => selectRound(btn.getAttribute("data-round-key")));
  });
  document.querySelectorAll("[data-jump-champion]").forEach((btn) => {
    btn.addEventListener("click", () => selectRound(btn.getAttribute("data-jump-champion")));
  });
  document.querySelectorAll("[data-select-round]").forEach((row) => {
    const go = () => {
      const k = row.getAttribute("data-select-round");
      if (state.entries[k]) {
        selectRound(k);
        document.querySelector(".timeline-bar")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    };
    row.addEventListener("click", go);
    row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  });
  document.querySelectorAll("[data-compare-ref]").forEach((btn) => {
    btn.addEventListener("click", () => { refKey = btn.getAttribute("data-compare-ref"); renderCompare(); });
  });
  document.querySelectorAll("[data-view-mode]").forEach((btn) => {
    btn.addEventListener("click", () => { viewMode = btn.getAttribute("data-view-mode"); renderCompare(); });
  });
  document.querySelectorAll("[data-view-filter]").forEach((btn) => {
    btn.addEventListener("click", () => { viewFilter = btn.getAttribute("data-view-filter"); renderCompare(); });
  });
})();
</script>
</body>
</html>
`;
}
