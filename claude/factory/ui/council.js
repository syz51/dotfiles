// Layer 3 — Binary Screen-Job Checks + 2-Pass Order-Swapped Pairwise A/B Judge:
// Judges two unlabeled designs ("Design A" and "Design B") strictly against the project's
// ui-brief.md. Pass 1 shows [Champion, Candidate]; Pass 2 swaps to [Candidate, Champion].
// Any order flip collapses to a Tie (zero churn). Every binary jobCheck FAIL must cite a
// concrete element/region and actionable fix.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { judge as callJudge } from "../lib/claude.js";
import { IMAGE_TYPES } from "./config.js";

// Optional supplementary preferences file — never required, never invalidates a run.
export const AVOID_FILE = () =>
  process.env.CLAUDE_FACTORY_AVOID || join(homedir(), ".config", "claude", "frontend-avoid.md");

export const MAX_REQUEST_BYTES = 30 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const judgeKey = (judge) => `${judge.model}@${judge.effort}`;
export const money = (value) => `$${(value ?? 0).toFixed(2)}`;

// Reads optional supplementary patterns under "## Patterns" if the file exists and is non-empty.
export function optionalAvoidList(file = AVOID_FILE()) {
  if (!existsSync(file)) return [];
  const [, section = ""] = readFileSync(file, "utf8").split(/^## Patterns\s*$/m);
  return section
    .split(/^## /m)[0]
    .split("\n")
    .map((line) => line.match(/^\s*[-*]\s+(.+)$/)?.[1]?.trim())
    .filter(Boolean);
}

// System prompt anchored strictly to ui-brief.md, explicitly authorizing unrestricted
// visual/layout evolution while requiring internal coherence and concrete FAIL citations.
export function systemPrompt(config, optionalAvoid = optionalAvoidList(), settled = []) {
  const lines = [
    "You are a senior product designer evaluating two web interface versions (Design A and Design B) strictly against the project brief below.",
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

export function pairwiseSchema(config) {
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
  const checkIdProp = config.jobChecks.length
    ? { type: "string", enum: config.jobChecks.map((c) => c.id) }
    : { type: "string" };
  return {
    type: "object",
    additionalProperties: false,
    required: ["winner", "confidence", "rationale", "improvements", "regressions", "jobChecks"],
    properties: {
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
    },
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

export function encodeImages(versions) {
  const images = new Map();
  for (const version of versions) {
    for (const shot of version.shots) {
      if (!images.has(shot.file)) {
        images.set(shot.file, {
          type: "base64",
          media_type: IMAGE_TYPES[extname(shot.file).toLowerCase()] ?? "image/png",
          data: readFileSync(shot.file).toString("base64"),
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

export function buildPairwiseContent(designA, designB, config, images = encodeImages([designA, designB])) {
  const content = [
    {
      type: "text",
      text: [
        "Compare Design A and Design B across the captures below.",
        "Each caption names the design letter, title, identifier in brackets, capture kind (screen or multi-step journey filmstrip), and viewport.",
        config.jobChecks.length
          ? `Evaluate all ${config.jobChecks.length} binary job checks for both Design A and Design B, citing the exact element/region and fix for every FAIL.`
          : "No binary job checks are configured; return an empty jobChecks array.",
        'Pick overall winner "A", "B", or "tie", list up to 6 key improvements of the winner (or notable differences on a tie) and up to 6 regressions.',
      ].join(" "),
    },
  ];
  for (const [letter, version] of [["A", designA], ["B", designB]]) {
    content.push({ type: "text", text: `Design ${letter}: ${version.shots.length} capture${version.shots.length === 1 ? "" : "s"}.` });
    for (const shot of version.shots) {
      content.push({ type: "text", text: shotCaption(letter, shot) });
      content.push({ type: "image", source: images.get(shot.file) });
    }
  }
  if (config.jobChecks.length) {
    content.push({
      type: "text",
      text: [
        "Binary job checks to evaluate for BOTH Design A and Design B:",
        ...config.jobChecks.map((c) => `- ${c.id} [${c.screen}]: ${c.assertion}`),
      ].join("\n"),
    });
  }
  content.push({ type: "text", text: "Now return the structured comparison and binary job check results for Design A and Design B." });
  return { content };
}

// Hash of the v2 judge prompt structure, schema, and call framing (excludes frontend-avoid.md).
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

export function readPairwiseOutput(output, { aKey, bKey }, config) {
  if (!output || typeof output !== "object") throw new JudgeOutputError("output is not an object");
  if (!["A", "B", "tie"].includes(output.winner)) throw new JudgeOutputError(`invalid winner "${output.winner}"`);
  const mappedWinner = output.winner === "A" ? aKey : output.winner === "B" ? bKey : "tie";

  const expectedIds = new Set(config.jobChecks.map((c) => c.id));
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

  return {
    rawWinner: output.winner,
    winner: mappedWinner,
    confidence: output.confidence === "slight" ? "slight" : "clear",
    rationale: String(output.rationale ?? "").trim(),
    improvements: Array.isArray(output.improvements) ? output.improvements : [],
    regressions: Array.isArray(output.regressions) ? output.regressions : [],
    checks,
  };
}

// Combines Pass 1 ([A=champion, B=candidate]) and Pass 2 ([A=candidate, B=champion]).
// Opposite winners across swapped orders = Tie (orderFlip: true).
export function combineSwappedPasses(pass1, pass2, config) {
  const w1 = pass1.winner;
  const w2 = pass2.winner;
  const orderFlip = (w1 === "candidate" && w2 === "champion") || (w1 === "champion" && w2 === "candidate");
  let pairwiseVerdict = "tie";
  if (w1 === "candidate" && w2 === "candidate") pairwiseVerdict = "candidate";
  else if (w1 === "champion" && w2 === "champion") pairwiseVerdict = "champion";

  const jobChecks = config.jobChecks.map((def) => {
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
    jobChecks,
    candidatePassed,
    championPassed,
    totalChecks: config.jobChecks.length,
    passes: [pass1, pass2],
  };
}

// Pure round decision rule from swapped pairwise verdict + binary job-check counts.
export function decideRound({ pairwiseVerdict, candidatePassed, championPassed, totalChecks, eligible = true }) {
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
  if (candidatePassed > championPassed) {
    return {
      verdict: eligible && allPass ? "pass" : "keep",
      pass: eligible && allPass,
      promoteChampion: eligible,
    };
  }
  return { verdict: "tie", pass: false, promoteChampion: false };
}

// Runs the 2-pass order-swapped pairwise A/B evaluation in parallel with 1 retry per pass.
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
}) {
  const system = systemPrompt(config, avoid, settled);
  const schema = pairwiseSchema(config);
  const images = encodeImages([championVersion, candidateVersion]);
  checkRequestSize(images);

  const specs = [
    { index: 1, designA: championVersion, designB: candidateVersion, aKey: "champion", bKey: "candidate" },
    { index: 2, designA: candidateVersion, designB: championVersion, aKey: "candidate", bKey: "champion" },
  ];

  let running = 0;
  const runPass = async (spec) => {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && room() < (running + 1) * budgetUsd) {
        throw new JudgeFailedError(
          `${judgeKey(judge)} pass ${spec.index} failed, and the budget has no room to retry it: ${lastError.message}`,
        );
      }
      const { content } = buildPairwiseContent(spec.designA, spec.designB, config, images);
      let result;
      running += 1;
      try {
        result = await call({
          content,
          system,
          schema,
          model: judge.model,
          effort: judge.effort,
          budgetUsd,
          timeoutMs: 900_000,
        });
      } catch (error) {
        running -= 1;
        spend(error.costUSD ?? budgetUsd);
        lastError = error;
        continue;
      }
      running -= 1;
      spend(result.costUSD ?? 0);
      try {
        return {
          pass: spec.index,
          order: [spec.aKey, spec.bKey],
          ...readPairwiseOutput(result.output, { aKey: spec.aKey, bKey: spec.bKey }, config),
          costUSD: result.costUSD ?? 0,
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
  return {
    judge: judgeKey(judge),
    ...combineSwappedPasses(pass1, pass2, config),
  };
}
