// Layer 3 — Binary Screen-Job Checks + 2-Pass Order-Swapped Pairwise A/B Judge:
// Judges two unlabeled designs ("Design A" and "Design B") strictly against the project's
// brief / reference assets / rubricAxes. Supports promptMode:
//   - "unrestricted-ui"    (v2 UI Hill-Climb default; exact v2 councilVersion() continuity)
//   - "reference-faithful" (game-sim / art-director fidelity to referenceAssets + hardReject veto)
//   - "behavioral-qa"      (behavioral text/QA comparison)
// Includes SHA-256 skip/carry-forward, AgyRunClient transient-error retry (up to 3x),
// thinking_tokens rollup, and --simplify non-regression promotion.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { judge as callJudge } from "../lib/claude.js";
import { usageToQuota } from "./ledger.js";
import { withTransientRetry } from "./retry.js";
import { detectWebpEncoder, encodeImageBytes } from "./webp.js";

export const AVOID_FILE = () =>
  process.env.CLAUDE_FACTORY_AVOID || join(homedir(), ".config", "agents", "frontend-avoid.md");

export const MAX_REQUEST_BYTES = 30 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const judgeKey = (judge) => `${judge.model}@${judge.effort}`;
export const money = (value) => `$${(value ?? 0).toFixed(2)}`;

export function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec - mins * 60);
  return remSec === 60 ? `${mins + 1}m 0s` : `${mins}m ${remSec}s`;
}

export function shortTokenCount(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

// Sums token usage objects emitted by Antigravity (`agy-run`) or Claude CLI across passes or rounds.
export function sumTokenUsage(usages) {
  const valid = (usages ?? []).filter((u) => u && typeof u === "object" && !Array.isArray(u));
  if (!valid.length) return null;
  let input = 0;
  let output = 0;
  let thinking = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let total = 0;
  let hasAny = false;
  let hasThinking = false;
  let hasCacheRead = false;
  let hasCacheCreation = false;
  for (const u of valid) {
    const inp = Number.isFinite(u.input_tokens) ? u.input_tokens : null;
    const out = Number.isFinite(u.output_tokens) ? u.output_tokens : null;
    const thk = Number.isFinite(u.thinking_tokens)
      ? u.thinking_tokens
      : Number.isFinite(u.reasoning_tokens)
        ? u.reasoning_tokens
        : Number.isFinite(u.reasoning_output_tokens)
          ? u.reasoning_output_tokens
          : Number.isFinite(u.thoughts_tokens)
            ? u.thoughts_tokens
            : null;
    const cr = Number.isFinite(u.cache_read_tokens)
      ? u.cache_read_tokens
      : Number.isFinite(u.cache_read_input_tokens)
        ? u.cache_read_input_tokens
        : Number.isFinite(u.cached_input_tokens)
          ? u.cached_input_tokens
          : null;
    const cw = Number.isFinite(u.cache_creation_tokens)
      ? u.cache_creation_tokens
      : Number.isFinite(u.cache_creation_input_tokens)
        ? u.cache_creation_input_tokens
        : Number.isFinite(u.cache_write_input_tokens)
          ? u.cache_write_input_tokens
          : null;
    const tot = Number.isFinite(u.total_tokens) ? u.total_tokens : null;
    if (inp === null && out === null && thk === null && cr === null && cw === null && tot === null) continue;
    hasAny = true;
    input += inp ?? 0;
    output += out ?? 0;
    if (thk !== null) {
      thinking += thk;
      hasThinking = true;
    }
    if (cr !== null) {
      cacheRead += cr;
      hasCacheRead = true;
    }
    if (cw !== null) {
      cacheCreation += cw;
      hasCacheCreation = true;
    }
    total += tot ?? (inp ?? 0) + Math.max(out ?? 0, thk ?? 0) + (cr ?? 0) + (cw ?? 0);
  }
  if (!hasAny) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    ...(hasThinking ? { thinking_tokens: thinking } : {}),
    ...(hasCacheRead ? { cache_read_tokens: cacheRead } : {}),
    ...(hasCacheCreation ? { cache_creation_tokens: cacheCreation } : {}),
    total_tokens: total,
  };
}

export function formatTokens(usage) {
  const agg = sumTokenUsage([usage]);
  if (!agg) return "";
  const detail = [`${shortTokenCount(agg.input_tokens)} in`, `${shortTokenCount(agg.output_tokens)} out`];
  if (agg.thinking_tokens > 0) detail.push(`${shortTokenCount(agg.thinking_tokens)} thinking`);
  if (agg.cache_read_tokens > 0) detail.push(`${shortTokenCount(agg.cache_read_tokens)} cached`);
  return `${shortTokenCount(agg.total_tokens)} tok (${detail.join(" / ")})`;
}

export function optionalAvoidList(file = AVOID_FILE()) {
  if (!existsSync(file)) return [];
  const [, section = ""] = readFileSync(file, "utf8").split(/^## Patterns\s*$/m);
  return section
    .split(/^## /m)[0]
    .split("\n")
    .map((line) => line.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim())
    .filter(Boolean);
}

// System prompt supporting all 3 promptModes while preserving byte-exact v2 prompt for "unrestricted-ui".
export function systemPrompt(config, optionalAvoid = optionalAvoidList(), settled = []) {
  const promptMode = config?.judge?.promptMode ?? "unrestricted-ui";
  const rubricAxes = config?.judge?.rubricAxes ?? [];
  const hardReject = Boolean(config?.judge?.hardReject);

  if (promptMode === "reference-faithful") {
    const lines = [
      "You are a senior art director evaluating two rendered candidate versions (Design A and Design B) strictly against the provided reference artwork and creative brief.",
      "",
      "How to evaluate:",
      "- Judge solely from the provided Reference Assets, Design A captures, Design B captures, and creative brief.",
      "- Reference fidelity is paramount: prefer the design that faithfully matches the reference art style, color mood, lighting, proportions, silhouette readability, and grounding. Penalize stylistic drift, broken silhouettes, floating/clipped props, or artifacts that diverge from the reference.",
      "- Evaluate every binary job check independently for Design A and Design B (pass: true or false), citing concrete region, reason, and fix on every FAIL.",
      "- Pick the overall pairwise `winner` (\"A\", \"B\", or \"tie\") symmetrically without assuming either design is older or newer.",
    ];
    if (hardReject) {
      lines.push(
        "- Hard Reject Veto: set `hardRejectA` or `hardRejectB` to true ONLY if that design suffers a severe art-direction failure (catastrophic reference mismatch, broken lighting/materials, ungrounded/corrupted geometry, or severe artifact) that makes it unacceptable regardless of relative score, and explain why in `hardRejectReasonA`/`hardRejectReasonB`.",
      );
    }
    if (rubricAxes.length) {
      lines.push("", "Evaluation rubric axes:", ...rubricAxes.map((axis) => `- ${axis}`));
    }
    if (config.briefText) {
      lines.push("", "Creative brief (primary authority):", config.briefText);
    }
    if (settled.length) {
      lines.push(
        "",
        "Decisions already settled (do not ask to undo these):",
        ...settled.map((item) => `- [${item.id}] ${item.fix}`),
      );
    }
    return lines.join("\n");
  }

  if (promptMode === "behavioral-qa") {
    const lines = [
      "You are a rigorous behavioral evaluator comparing two unlabeled candidate responses (Response A and Response B) for the same task prompt.",
      "",
      "How to evaluate:",
      "- Judge strictly on factual accuracy, groundedness, completeness, instruction adherence, and conciseness.",
      "- Do NOT reward verbosity or padding: a shorter, accurate, well-structured answer beats a longer, padded answer.",
      "- Treat Response A and Response B symmetrically; never assume either is older, newer, or preferred.",
      "- Pick `winner` (\"A\", \"B\", or \"tie\") and explain your rationale concretely.",
    ];
    if (rubricAxes.length) {
      lines.push("", "Evaluation rubric axes:", ...rubricAxes.map((axis) => `- ${axis}`));
    }
    if (config.briefText) {
      lines.push("", "Evaluation brief (primary authority):", config.briefText);
    }
    return lines.join("\n");
  }

  // Default: "unrestricted-ui" — byte-identical to v2 so councilVersion() hash stays unchanged!
  const surface = config?.driver === "native" ? "native interface" : "web interface";
  const lines = [
    `You are a senior product designer evaluating two ${surface} versions (Design A and Design B) strictly against the project brief below.`,
    "",
    "How to evaluate:",
    "- Judge solely from the provided screenshots, multi-step journey filmstrips, and the project brief.",
    "- Unrestricted design evolution is explicitly welcome: a design is free to evolve themes, color palettes, typography, spacing, layout structure, and components. Never penalize a design for departing from the other design's visual style when the change better serves the product brief and maintains internal coherence across screens, journey steps, and light/dark themes.",
    "- Evaluate every binary job check independently for Design A and Design B (pass: true or false).",
    "- For EVERY job check where pass is false, you MUST populate `region` with the concrete screen/step and UI element or region where it fails, `reason` with why it fails, and `fix` with a specific actionable change. When pass is true, keep `region`, `reason`, and `fix` concise or empty.",
    "- Pick the overall pairwise `winner` (\"A\", \"B\", or \"tie\") based on which design fulfills the product brief with stronger clarity, hierarchy, ergonomics, and visual craft. Choose \"tie\" when differences are negligible or trade-offs cancel out.",
    "- Treat Design A and Design B symmetrically. Never assume either design is older, newer, or preferred.",
    "- Keep every citation grounded in what is visibly rendered; do not invent unseen features.",
    "",
    "Project UI brief (primary authority):",
    config.briefText,
  ];
  if (optionalAvoid.length) {
    lines.push(
      "",
      "Optional supplementary preferences (ignore wherever the project brief calls for something different):",
      ...optionalAvoid.map((item) => `- ${item}`),
    );
  }
  if (settled.length) {
    lines.push(
      "",
      "Product decisions already settled (do not ask to undo these; only cite a flaw in execution that keeps the decision):",
      ...settled.map((item) => `- [${item.id}] ${item.fix}`),
    );
  }
  return lines.join("\n");
}

export function pairwiseSchema(config, { jobChecks = config.jobChecks, hardReject = Boolean(config?.judge?.hardReject) } = {}) {
  const checkOutcome = {
    type: "object",
    additionalProperties: false,
    required: ["pass", "region", "reason", "fix"],
    properties: {
      pass: { type: "boolean" },
      region: { type: "string" },
      reason: { type: "string" },
      fix: { type: "string" },
    },
  };
  const noteItem = {
    type: "object",
    additionalProperties: false,
    required: ["screen", "region", "detail"],
    properties: {
      screen: { type: "string" },
      region: { type: "string" },
      detail: { type: "string" },
    },
  };
  const checkIdProp = jobChecks.length
    ? { type: "string", enum: jobChecks.map((c) => c.id) }
    : { type: "string" };
  const required = ["winner", "confidence", "rationale", "improvements", "regressions", "jobChecks"];
  const properties = {
    winner: { type: "string", enum: ["A", "B", "tie"] },
    confidence: { type: "string", enum: ["clear", "slight"] },
    rationale: { type: "string" },
    improvements: { type: "array", items: noteItem },
    regressions: { type: "array", items: noteItem },
    jobChecks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "designA", "designB"],
        properties: {
          id: checkIdProp,
          designA: checkOutcome,
          designB: checkOutcome,
        },
      },
    },
  };
  if (hardReject) {
    required.push("hardRejectA", "hardRejectB", "hardRejectReasonA", "hardRejectReasonB");
    properties.hardRejectA = { type: "boolean" };
    properties.hardRejectB = { type: "boolean" };
    properties.hardRejectReasonA = { type: "string" };
    properties.hardRejectReasonB = { type: "string" };
  }
  return {
    type: "object",
    additionalProperties: false,
    required,
    properties,
  };
}

const describeView = (shot) =>
  `${shot.view?.startsWith("phone") || shot.narrow ? "phone" : (shot.view ?? "desktop").split("-")[0]}, ${shot.scheme ?? "light"}, ${shot.width ?? 0}×${shot.height ?? 0}`;

const shotCaption = (label, shot) => {
  const kind = shot.kind === "journey" ? "journey filmstrip" : "screen";
  const stepList = shot.kind === "journey" && shot.steps?.length
    ? ` · steps: ${shot.steps.map((s, i) => `${i + 1}. ${s.label}`).join(" -> ")}`
    : "";
  return `Design ${label} · ${shot.title ?? shot.id} · [${shot.id}] · ${kind} · ${describeView(shot)}${stepList}`;
};

export const PAIRWISE_WEBP_QUALITY = 85;

function shotTargetId(shot) {
  if (shot?.targetId) return shot.targetId;
  if (shot?.screen) return shot.screen;
  if (shot?.journey) return shot.journey;
  const id = String(shot?.id ?? "");
  const dot = id.indexOf(".");
  return dot > 0 ? id.slice(0, dot) : id;
}

function sha256File(file) {
  if (!file || !existsSync(file)) return null;
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function diffVersions(championVersion, candidateVersion) {
  const champShots = championVersion?.shots ?? [];
  const candShots = candidateVersion?.shots ?? [];
  const champMap = new Map();
  const candMap = new Map();
  const hashes = new Map();
  const hashOf = (file) => {
    if (!file) return null;
    if (!hashes.has(file)) hashes.set(file, sha256File(file));
    return hashes.get(file);
  };
  for (const shot of champShots) champMap.set(shot.id, { shot, sha: hashOf(shot.file) });
  for (const shot of candShots) candMap.set(shot.id, { shot, sha: hashOf(shot.file) });

  const allIds = [...new Set([...champMap.keys(), ...candMap.keys()])];
  const identicalShotIds = new Set();
  const changedShotIds = new Set();
  const targetShotIds = new Map();

  for (const id of allIds) {
    const a = champMap.get(id);
    const b = candMap.get(id);
    const shot = b?.shot ?? a?.shot;
    const tId = shotTargetId(shot);
    const list = targetShotIds.get(tId) ?? [];
    list.push(id);
    targetShotIds.set(tId, list);

    if (a?.sha && b?.sha && a.sha === b.sha) {
      identicalShotIds.add(id);
    } else {
      changedShotIds.add(id);
    }
  }

  const unchangedTargetIds = new Set();
  for (const [tId, ids] of targetShotIds) {
    if (ids.length > 0 && ids.every((id) => identicalShotIds.has(id))) {
      unchangedTargetIds.add(tId);
    }
  }

  const allIdentical =
    champShots.length > 0 &&
    candShots.length === champShots.length &&
    changedShotIds.size === 0 &&
    identicalShotIds.size === champShots.length;

  return { identicalShotIds, changedShotIds, unchangedTargetIds, allIdentical, hashes };
}

function lookupChampionCheck(championJobChecks, id) {
  if (!championJobChecks) return null;
  if (championJobChecks instanceof Map) return championJobChecks.get(id) ?? null;
  return Object.hasOwn(championJobChecks, id) ? championJobChecks[id] : null;
}

// Plans which shots can be omitted from pairwise judging and which screen-scoped jobChecks
// can be carried forward deterministically from Champion's known outcomes.
// When any capture changed, only prior PASS checks on unchanged screens are carried forward;
// prior FAIL checks are always re-evaluated so cross-screen fixes are never masked by stale FAILs.
export function planPairwiseDiff(championVersion, candidateVersion, config, championJobChecks = null) {
  const diff = diffVersions(championVersion, candidateVersion);
  const allChecks = config.jobChecks ?? [];
  if (diff.allIdentical) {
    const carriedChecks = new Map();
    for (const def of allChecks) {
      const prev = lookupChampionCheck(championJobChecks, def.id);
      carriedChecks.set(def.id, {
        pass: Boolean(prev?.pass),
        region: prev?.region ?? "",
        reason: prev?.reason ?? (prev ? "" : "pixel-identical to Champion (not yet judged)"),
        fix: prev?.fix ?? "",
        ...(!prev ? { unjudged: true } : {}),
      });
    }
    return {
      ...diff,
      omittedShotIds: new Set(diff.identicalShotIds),
      activeJobChecks: [],
      carriedChecks,
    };
  }

  const omittedShotIds = new Set(diff.identicalShotIds);
  const activeJobChecks = [];
  const carriedChecks = new Map();

  for (const def of allChecks) {
    const screen = def.screen ?? "all";
    const isUnchangedScreen =
      screen !== "all" && (diff.identicalShotIds.has(screen) || diff.unchangedTargetIds.has(screen));
    const prev = isUnchangedScreen ? lookupChampionCheck(championJobChecks, def.id) : null;
    if (isUnchangedScreen && prev?.pass === true && !prev.unjudged) {
      carriedChecks.set(def.id, {
        pass: true,
        region: prev.region ?? "",
        reason: prev.reason ?? "",
        fix: prev.fix ?? "",
      });
    } else {
      activeJobChecks.push(def);
      if (screen !== "all") {
        for (const shot of [...(championVersion?.shots ?? []), ...(candidateVersion?.shots ?? [])]) {
          if (shot.id === screen || shotTargetId(shot) === screen) {
            omittedShotIds.delete(shot.id);
          }
        }
      }
    }
  }

  return { ...diff, omittedShotIds, activeJobChecks, carriedChecks };
}

export function encodeImages(versions, { quality = PAIRWISE_WEBP_QUALITY, encoder, env = process.env, spawn = Bun.spawnSync } = {}) {
  const resolvedEncoder = encoder ?? detectWebpEncoder({ env });
  const cache = new Map();
  const images = new Map();
  for (const version of versions) {
    for (const shot of version.shots ?? []) {
      const file = shot.file ?? shot.path;
      if (file && !images.has(file)) {
        const encoded = encodeImageBytes(file, { quality, encoder: resolvedEncoder, env, spawn, cache });
        images.set(file, {
          type: "base64",
          media_type: encoded.media_type,
          data: encoded.bytes.toString("base64"),
        });
      }
    }
  }
  return images;
}

const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function checkRequestSize(images) {
  let total = 0;
  for (const [file, source] of images) {
    if (source.data.length > MAX_IMAGE_BYTES)
      throw new JudgeFailedError(`${file} is ${megabytes(source.data.length)} encoded, over the ${megabytes(MAX_IMAGE_BYTES)} per-image limit`);
    total += source.data.length;
  }
  if (total > MAX_REQUEST_BYTES)
    throw new JudgeFailedError(`a judge call would carry ${megabytes(total)} of screenshots, over the ${megabytes(MAX_REQUEST_BYTES)} request limit`);
}

export function buildPairwiseContent(
  designA,
  designB,
  config,
  images = encodeImages([designA, designB]),
  { omittedShotIds = null, jobChecks = config.jobChecks, referenceAssets = [] } = {},
) {
  const omitted = omittedShotIds instanceof Set ? omittedShotIds : omittedShotIds ? new Set(omittedShotIds) : new Set();
  const content = [
    {
      type: "text",
      text: [
        "Compare Design A and Design B across the captures below.",
        "Each caption names the design letter, title, identifier in brackets, capture kind (screen or multi-step journey filmstrip), and viewport.",
        jobChecks.length
          ? `Evaluate all ${jobChecks.length} binary job checks for both Design A and Design B, citing the exact element/region and fix for every FAIL.`
          : "No binary job checks are configured; return an empty jobChecks array.",
        'Pick overall winner "A", "B", or "tie", list up to 6 key improvements of the winner (or notable differences on a tie) and up to 6 regressions.',
      ].join(" "),
    },
  ];
  if (referenceAssets?.length) {
    content.push({
      type: "text",
      text: `Reference Assets (Ground Truth): ${referenceAssets.length} reference image${referenceAssets.length === 1 ? "" : "s"}.`,
    });
    for (const ref of referenceAssets) {
      const file = ref.file ?? ref.path;
      content.push({ type: "text", text: `Reference · ${ref.label ?? ref.id} · [${ref.id}]` });
      if (images.has(file)) {
        content.push({ type: "image", source: images.get(file) });
      }
    }
  }
  for (const [letter, version] of [["A", designA], ["B", designB]]) {
    const visibleShots = omitted.size ? version.shots.filter((shot) => !omitted.has(shot.id)) : version.shots;
    content.push({ type: "text", text: `Design ${letter}: ${visibleShots.length} capture${visibleShots.length === 1 ? "" : "s"}.` });
    for (const shot of visibleShots) {
      content.push({ type: "text", text: shotCaption(letter, shot) });
      content.push({ type: "image", source: images.get(shot.file ?? shot.path) });
    }
    if (version.telemetry && Object.keys(version.telemetry).length) {
      content.push({
        type: "text",
        text: `Design ${letter} neutral telemetry: ${JSON.stringify(version.telemetry)}`,
      });
    }
  }
  if (omitted.size) {
    content.push({
      type: "text",
      text: `Unchanged captures omitted (pixel-identical between Design A and Design B): ${[...omitted].join(", ")}. Focus your comparison on the changed captures shown above.`,
    });
  }
  if (jobChecks.length) {
    content.push({
      type: "text",
      text: [
        "Binary job checks to evaluate for BOTH Design A and Design B:",
        ...jobChecks.map((c) => `- ${c.id} [${c.screen}]: ${c.assertion}`),
      ].join("\n"),
    });
  }
  content.push({ type: "text", text: "Now return the structured comparison and binary job check results for Design A and Design B." });
  return { content };
}

// Hash of the v2 judge prompt structure, schema, and call framing (excludes frontend-avoid.md).
// MUST remain byte-identical to v2 so existing v2 run.json identity() hashes never change.
export function councilVersion() {
  const sampleConfig = {
    briefText: "brief",
    jobChecks: [{ id: "job-1", screen: "all", assertion: "clear hierarchy" }],
  };
  const shot = { id: "s.desktop-light", kind: "screen", title: "S", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: "s" };
  const ver = { key: "x", shots: [shot] };
  const prompts = [systemPrompt(sampleConfig, [], []), systemPrompt(sampleConfig, [], [{ id: "job-1", fix: "f" }])];
  const framing = buildPairwiseContent(ver, ver, sampleConfig, new Map()).content.filter((b) => b.type === "text").map((b) => b.text);
  return createHash("sha256").update(JSON.stringify(["v2", prompts, pairwiseSchema(sampleConfig), framing])).digest("hex").slice(0, 12);
}

export class JudgeOutputError extends Error {}
export class JudgeFailedError extends Error {}

export function readPairwiseOutput(
  output,
  { aKey, bKey },
  config,
  { jobChecks = config.jobChecks, hardReject = Boolean(config?.judge?.hardReject) } = {},
) {
  if (!output || typeof output !== "object") throw new JudgeOutputError("output is not an object");
  if (!["A", "B", "tie"].includes(output.winner)) throw new JudgeOutputError(`invalid winner "${output.winner}"`);
  const mappedWinner = output.winner === "A" ? aKey : output.winner === "B" ? bKey : "tie";

  const expectedIds = new Set(jobChecks.map((c) => c.id));
  const seen = new Set();
  const checks = {};

  for (const item of output.jobChecks ?? []) {
    if (!expectedIds.has(item.id)) throw new JudgeOutputError(`unknown jobCheck id "${item.id}"`);
    if (seen.has(item.id)) throw new JudgeOutputError(`duplicate jobCheck id "${item.id}"`);
    seen.add(item.id);
    for (const [field, key] of [["designA", aKey], ["designB", bKey]]) {
      const entry = item[field];
      if (!entry || typeof entry.pass !== "boolean")
        throw new JudgeOutputError(`jobCheck "${item.id}".${field}.pass must be boolean`);
      const region = String(entry.region ?? "").trim();
      const reason = String(entry.reason ?? "").trim();
      const fix = String(entry.fix ?? "").trim();
      if (!entry.pass && (!region || !fix)) {
        throw new JudgeOutputError(`jobCheck "${item.id}".${field} is FAIL but missing concrete region citation or actionable fix`);
      }
      checks[item.id] ??= {};
      checks[item.id][key] = { pass: entry.pass, region, reason, fix };
    }
  }
  if (seen.size !== expectedIds.size) {
    const missing = [...expectedIds].filter((id) => !seen.has(id));
    throw new JudgeOutputError(`missing jobChecks in judge output: ${missing.join(", ")}`);
  }

  let hardRejectByKey = null;
  if (hardReject) {
    if (typeof output.hardRejectA !== "boolean" || typeof output.hardRejectB !== "boolean") {
      throw new JudgeOutputError("hardRejectA and hardRejectB must be boolean when judge.hardReject is enabled");
    }
    hardRejectByKey = {
      [aKey]: { rejected: output.hardRejectA, reason: String(output.hardRejectReasonA ?? "").trim() },
      [bKey]: { rejected: output.hardRejectB, reason: String(output.hardRejectReasonB ?? "").trim() },
    };
  }

  return {
    rawWinner: output.winner,
    winner: mappedWinner,
    confidence: output.confidence === "slight" ? "slight" : "clear",
    rationale: String(output.rationale ?? "").trim(),
    improvements: Array.isArray(output.improvements) ? output.improvements : [],
    regressions: Array.isArray(output.regressions) ? output.regressions : [],
    checks,
    ...(hardRejectByKey ? { hardReject: hardRejectByKey } : {}),
  };
}

// Combines Pass 1 ([A=champion, B=candidate]) and Pass 2 ([A=candidate, B=champion]).
// Opposite winners across swapped orders = Tie (orderFlip: true).
// When hardReject is enabled, applies Art-Director veto (both fail -> tie; only candidate fails -> champion).
export function combineSwappedPasses(
  pass1,
  pass2,
  config,
  { carriedChecks = null, hardReject = Boolean(config?.judge?.hardReject) } = {},
) {
  const w1 = pass1.winner;
  const w2 = pass2.winner;
  const orderFlip = (w1 === "candidate" && w2 === "champion") || (w1 === "champion" && w2 === "candidate");
  let pairwiseVerdict = "tie";
  if (w1 === "candidate" && w2 === "candidate") pairwiseVerdict = "candidate";
  else if (w1 === "champion" && w2 === "champion") pairwiseVerdict = "champion";

  let hardRejectSummary = null;
  if (hardReject) {
    const candRej1 = Boolean(pass1.hardReject?.candidate?.rejected);
    const candRej2 = Boolean(pass2.hardReject?.candidate?.rejected);
    const champRej1 = Boolean(pass1.hardReject?.champion?.rejected);
    const champRej2 = Boolean(pass2.hardReject?.champion?.rejected);
    const candidateRejected = candRej1 || candRej2;
    const championRejected = champRej1 || champRej2;
    let outcome = "none";
    if (candidateRejected && championRejected) {
      pairwiseVerdict = "tie";
      outcome = "both_rejected";
    } else if (candidateRejected) {
      pairwiseVerdict = "champion";
      outcome = "candidate_rejected";
    } else if (championRejected) {
      pairwiseVerdict = "candidate";
      outcome = "champion_rejected";
    }
    hardRejectSummary = {
      outcome,
      candidateRejected,
      championRejected,
      candidateReasons: [pass1.hardReject?.candidate?.reason, pass2.hardReject?.candidate?.reason].filter(Boolean),
      championReasons: [pass1.hardReject?.champion?.reason, pass2.hardReject?.champion?.reason].filter(Boolean),
    };
  }

  const jobChecks = (config.jobChecks ?? []).map((def) => {
    const carried = carriedChecks?.get?.(def.id) ?? null;
    if (carried) {
      const pass = Boolean(carried.pass);
      return {
        id: def.id,
        screen: def.screen,
        assertion: def.assertion,
        pass,
        championPass: pass,
        candidatePasses: pass ? 2 : 0,
        championPasses: pass ? 2 : 0,
        region: carried.region ?? "",
        reason: carried.reason ?? "",
        fix: carried.fix ?? "",
        carriedForward: true,
      };
    }
    const c1 = pass1.checks[def.id]?.candidate;
    const c2 = pass2.checks[def.id]?.candidate;
    const ch1 = pass1.checks[def.id]?.champion;
    const ch2 = pass2.checks[def.id]?.champion;
    const candidatePassCount = (c1?.pass ? 1 : 0) + (c2?.pass ? 1 : 0);
    const championPassCount = (ch1?.pass ? 1 : 0) + (ch2?.pass ? 1 : 0);
    const candidatePass = candidatePassCount === 2;
    const championPass = championPassCount === 2;
    const failing = !c1?.pass ? c1 : !c2?.pass ? c2 : null;
    return {
      id: def.id,
      screen: def.screen,
      assertion: def.assertion,
      pass: candidatePass,
      championPass,
      candidatePasses: candidatePassCount,
      championPasses: championPassCount,
      region: failing?.region ?? c1?.region ?? "",
      reason: failing?.reason ?? c1?.reason ?? "",
      fix: failing?.fix ?? c1?.fix ?? "",
    };
  });

  const candidatePassed = jobChecks.filter((c) => c.pass).length;
  const championPassed = jobChecks.filter((c) => c.championPass).length;
  return {
    pairwiseVerdict,
    orderFlip,
    pass1Winner: w1,
    pass2Winner: w2,
    ...(hardRejectSummary ? { hardReject: hardRejectSummary } : {}),
    jobChecks,
    candidatePassed,
    championPassed,
    totalChecks: (config.jobChecks ?? []).length,
    passes: [pass1, pass2],
  };
}

// Pure round decision rule from swapped pairwise verdict + binary job-check counts.
// Under --simplify, promotes simplified Champion on pass, keep, OR tie (zero regression).
export function decideRound({ pairwiseVerdict, candidatePassed, championPassed, totalChecks, eligible = true, simplify = false }) {
  if (pairwiseVerdict === "champion" || candidatePassed < championPassed) {
    return { verdict: "revert", pass: false, promoteChampion: false };
  }
  const allPass = candidatePassed === totalChecks;
  if (pairwiseVerdict === "candidate") {
    return {
      verdict: eligible && allPass ? "pass" : "keep",
      pass: eligible && allPass,
      promoteChampion: eligible,
    };
  }
  // pairwiseVerdict === "tie"
  if (simplify) {
    return {
      verdict: eligible && allPass ? "pass" : "keep",
      pass: eligible && allPass,
      promoteChampion: eligible,
    };
  }
  if (candidatePassed > championPassed) {
    return {
      verdict: eligible && allPass ? "pass" : "keep",
      pass: eligible && allPass,
      promoteChampion: eligible,
    };
  }
  return { verdict: "tie", pass: false, promoteChampion: false };
}

function isZeroCostJudgeFailure(error) {
  if (!error || typeof error !== "object") return false;
  if (error.provider === "antigravity") return true;
  const msg = String(error.message ?? "");
  const noEvents = !Array.isArray(error.events) || error.events.length === 0;
  return noEvents && /\bempty stream\b/i.test(msg);
}

// Runs the 2-pass order-swapped pairwise A/B evaluation in parallel with:
// - SHA-256 skip/carry-forward
// - AgyRunClient transient-error retry (up to 3x) + 1 output-schema retry
// - Reference assets & hardReject support
// - Quota usage telemetry reporting
export async function runSwappedPairwise({
  judge,
  championVersion,
  candidateVersion,
  config,
  budgetUsd,
  spend,
  room = () => Infinity,
  call = callJudge,
  avoid = optionalAvoidList(),
  settled = [],
  shortCircuit = true,
  championJobChecks = null,
  referenceAssets = [],
  webpQuality = PAIRWISE_WEBP_QUALITY,
  encoder,
  env = process.env,
  spawn = Bun.spawnSync,
  maxTransientRetries = 3,
  retryBaseDelayMs,
  sleep,
}) {
  const effectiveRetryDelayMs = retryBaseDelayMs ?? (call === callJudge ? 250 : 10);
  const hardReject = Boolean(config?.judge?.hardReject);
  const plan = shortCircuit
    ? planPairwiseDiff(championVersion, candidateVersion, config, championJobChecks)
    : {
        identicalShotIds: new Set(),
        changedShotIds: new Set([...(championVersion?.shots ?? []), ...(candidateVersion?.shots ?? [])].map((s) => s.id)),
        unchangedTargetIds: new Set(),
        allIdentical: false,
        omittedShotIds: new Set(),
        activeJobChecks: config.jobChecks ?? [],
        carriedChecks: new Map(),
      };

  if (shortCircuit && plan.allIdentical) {
    const jobChecks = (config.jobChecks ?? []).map((def) => {
      const carried = plan.carriedChecks.get(def.id);
      const pass = Boolean(carried?.pass);
      return {
        id: def.id,
        screen: def.screen,
        assertion: def.assertion,
        pass,
        championPass: pass,
        candidatePasses: pass ? 2 : 0,
        championPasses: pass ? 2 : 0,
        region: carried?.region ?? "",
        reason: carried?.reason ?? "",
        fix: carried?.fix ?? "",
        carriedForward: true,
        ...(carried?.unjudged ? { unjudged: true } : {}),
      };
    });
    const passedCount = jobChecks.filter((c) => c.pass).length;
    return {
      judge: judgeKey(judge),
      pairwiseVerdict: "tie",
      orderFlip: false,
      pass1Winner: "tie",
      pass2Winner: "tie",
      shortCircuited: true,
      identicalShots: [...plan.identicalShotIds],
      omittedShots: [...plan.omittedShotIds],
      jobChecks,
      candidatePassed: passedCount,
      championPassed: passedCount,
      totalChecks: (config.jobChecks ?? []).length,
      durationMs: 0,
      calls: 0,
      passes: [],
    };
  }

  const system = systemPrompt(config, avoid, settled);
  const schema = pairwiseSchema(config, { jobChecks: plan.activeJobChecks, hardReject });
  const filterVersion = (version) =>
    plan.omittedShotIds.size
      ? { ...version, shots: version.shots.filter((shot) => !plan.omittedShotIds.has(shot.id)) }
      : version;
  const versionsToEncode = [
    filterVersion(championVersion),
    filterVersion(candidateVersion),
    ...(referenceAssets.length ? [{ key: "reference", shots: referenceAssets }] : []),
  ];
  const images = encodeImages(versionsToEncode, {
    quality: webpQuality,
    encoder,
    env,
    spawn,
  });
  checkRequestSize(images);

  const specs = [
    { index: 1, designA: championVersion, designB: candidateVersion, aKey: "champion", bKey: "candidate" },
    { index: 2, designA: candidateVersion, designB: championVersion, aKey: "candidate", bKey: "champion" },
  ];

  const judgeStarted = Date.now();
  let running = 0;
  let totalCalls = 0;

  const invokeOnce = async (spec, content) => {
    const attemptStarted = Date.now();
    running += 1;
    totalCalls += 1;
    try {
      const result = await call({
        content,
        system,
        schema,
        model: judge.model,
        effort: judge.effort,
        budgetUsd,
        timeoutMs: 900_000,
      });
      running -= 1;
      const attemptMs =
        typeof result?.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0
          ? Math.round(result.durationMs)
          : Math.max(0, Date.now() - attemptStarted);
      const usage = result?.usage && typeof result.usage === "object" && !Array.isArray(result.usage) ? result.usage : null;
      const quota = usageToQuota(usage);
      spend(result.costUSD ?? 0, { calls: 1, durationMs: attemptMs, ...quota });
      return { result, attemptMs, usage };
    } catch (error) {
      running -= 1;
      const attemptMs = Math.max(0, Date.now() - attemptStarted);
      const failedCost =
        typeof error?.costUSD === "number" && Number.isFinite(error.costUSD)
          ? error.costUSD
          : isZeroCostJudgeFailure(error)
            ? 0
            : budgetUsd;
      spend(failedCost, { calls: 1, durationMs: attemptMs });
      throw error;
    }
  };

  const runPass = async (spec) => {
    let lastError;
    let passDurationMs = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && room() < (running + 1) * budgetUsd) {
        throw new JudgeFailedError(
          `${judgeKey(judge)} pass ${spec.index} failed, and the budget has no room to retry it: ${lastError.message}`,
        );
      }
      const { content } = buildPairwiseContent(spec.designA, spec.designB, config, images, {
        omittedShotIds: plan.omittedShotIds,
        jobChecks: plan.activeJobChecks,
        referenceAssets,
      });
      let invoked;
      try {
        invoked = await withTransientRetry(
          () => invokeOnce(spec, content),
          {
            maxRetries: maxTransientRetries,
            baseDelayMs: effectiveRetryDelayMs,
            sleep,
            canRetry: () => room() >= (running + 1) * budgetUsd,
          },
        );
      } catch (error) {
        throw new JudgeFailedError(`${judgeKey(judge)} pass ${spec.index} failed: ${error.message}`);
      }
      passDurationMs += invoked.attemptMs;
      try {
        return {
          pass: spec.index,
          order: [spec.aKey, spec.bKey],
          ...readPairwiseOutput(invoked.result.output, { aKey: spec.aKey, bKey: spec.bKey }, config, {
            jobChecks: plan.activeJobChecks,
            hardReject,
          }),
          costUSD: invoked.result.costUSD ?? 0,
          durationMs: passDurationMs,
          ...(invoked.usage ? { usage: invoked.usage } : {}),
        };
      } catch (error) {
        if (!(error instanceof JudgeOutputError)) throw error;
        lastError = error;
      }
    }
    throw new JudgeFailedError(`${judgeKey(judge)} pass ${spec.index} failed twice: ${lastError.message}`);
  };

  const outcomes = await Promise.allSettled(specs.map(runPass));
  const failed = outcomes.find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
  const [pass1, pass2] = outcomes.map((item) => item.value);
  const wallDurationMs = Math.max(0, Date.now() - judgeStarted);
  const durationMs = Math.max(wallDurationMs, pass1.durationMs ?? 0, pass2.durationMs ?? 0);
  const usage = sumTokenUsage([pass1.usage, pass2.usage]);
  return {
    judge: judgeKey(judge),
    shortCircuited: false,
    ...(plan.identicalShotIds.size ? { identicalShots: [...plan.identicalShotIds] } : {}),
    ...(plan.omittedShotIds.size ? { omittedShots: [...plan.omittedShotIds] } : {}),
    durationMs,
    calls: totalCalls,
    ...(usage ? { usage } : {}),
    ...combineSwappedPasses(pass1, pass2, config, { carriedChecks: plan.carriedChecks, hardReject }),
  };
}
