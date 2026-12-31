// Layer 3 — Text Pairwise A/B Evaluator:
// - BLAKE3 pre-judge checkpoint reuse (0 LLM calls on identical case pairs)
// - bad / guard / control taxonomy (hard guard fail -> immediate revert, 0 LLM calls)
// - Whitespace-normalized identical short-circuit (0 LLM calls)
// - 2-pass order-swapped pairwise A/B with optional 2+1 tie-breaker sampling
// - Unicode codepointLen VerbosityBiasReport (accurate for EN + CJK + emoji)
// - blindHumanExport emitting randomized review.json + sealed answer-key.json
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { judge as callJudge } from "../lib/claude.js";
import { readJson, writeJsonAtomic } from "../lib/state.js";
import { blake3Hex } from "./blake3.js";
import { canonicalJson } from "./config.js";
import { JudgeFailedError, JudgeOutputError, judgeKey, sumTokenUsage, systemPrompt } from "./council.js";
import { usageToQuota } from "./ledger.js";
import { withTransientRetry } from "./retry.js";

export class BudgetExceededError extends Error {
  constructor(message, { scope = null } = {}) {
    super(message);
    this.name = "BudgetExceededError";
    this.scope = scope;
  }
}

export const codepointLen = (text) => [...String(text ?? "")].length;
export const normalizeWhitespace = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

export function textPairwiseSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["winner", "confidence", "rationale"],
    properties: {
      winner: { type: "string", enum: ["A", "B", "tie"] },
      confidence: { type: "string", enum: ["clear", "slight"] },
      rationale: { type: "string" },
    },
  };
}

const normalizeStringList = (items) => (Array.isArray(items) ? items.map(String) : []);

export function textCheckpointKey({
  judge,
  promptMode,
  briefHash,
  caseId,
  prompt,
  championOutput,
  candidateOutput,
  championDeterministicNotes,
  candidateDeterministicNotes,
  rubricAxes,
  sampling,
}) {
  return blake3Hex(
    canonicalJson({
      schema: "climb.text-checkpoint/1",
      judge: judgeKey(judge),
      promptMode,
      briefHash,
      caseId,
      prompt,
      championOutput,
      candidateOutput,
      championDeterministicNotes: normalizeStringList(championDeterministicNotes),
      candidateDeterministicNotes: normalizeStringList(candidateDeterministicNotes),
      rubricAxes: normalizeStringList(rubricAxes),
      sampling,
    }),
  );
}

// Computes VerbosityBiasReport using Unicode codepoint lengths (EN + CJK + emoji safe).
// Flags bias when (longerWinRate >= 0.75 && avgRatio >= 1.25) || avgRatio >= 1.50.
export function computeVerbosityBiasReport(caseResults) {
  let decidedCases = 0;
  let longerWins = 0;
  let shorterWins = 0;
  let equalLenWins = 0;
  let ratioSum = 0;

  for (const item of caseResults ?? []) {
    if (item.winner !== "candidate" && item.winner !== "champion") continue;
    const champLen = typeof item.championCodepointLen === "number" ? item.championCodepointLen : codepointLen(item.championOutput);
    const candLen = typeof item.candidateCodepointLen === "number" ? item.candidateCodepointLen : codepointLen(item.candidateOutput);
    const winLen = item.winner === "candidate" ? candLen : champLen;
    const loseLen = item.winner === "candidate" ? champLen : candLen;

    decidedCases++;
    if (winLen > loseLen) longerWins++;
    else if (winLen < loseLen) shorterWins++;
    else equalLenWins++;

    ratioSum += winLen / Math.max(1, loseLen);
  }

  const longerWinRate = decidedCases > 0 ? longerWins / decidedCases : 0;
  const avgRatio = decidedCases > 0 ? ratioSum / decidedCases : 1;
  const biased = decidedCases > 0 && ((longerWinRate >= 0.75 && avgRatio >= 1.25) || avgRatio >= 1.5);

  return {
    decidedCases,
    longerWins,
    shorterWins,
    equalLenWins,
    longerWinRate: Math.round(longerWinRate * 10000) / 10000,
    avgRatio: Math.round(avgRatio * 10000) / 10000,
    biased,
    warning: biased
      ? `Verbosity bias detected: longer output won ${(longerWinRate * 100).toFixed(1)}% of decided cases (avg winner/loser codepoint ratio ${avgRatio.toFixed(2)}x)`
      : null,
  };
}

// Emits randomized blind human review pack:
// - `<roundId>-review.json` (contains ONLY blind optionA / optionB — zero Champion/Candidate labels)
// - `<roundId>-answer-key.json` (sealed mapping of caseId -> optionA/optionB roles)
export function exportBlindHumanReview({ pairedCases, roundDir, roundId, flipFn = () => randomInt(0, 2) === 1 }) {
  mkdirSync(roundDir, { recursive: true });
  const reviewFile = join(roundDir, `${roundId}-review.json`);
  const answerKeyFile = join(roundDir, `${roundId}-answer-key.json`);

  const reviewItems = [];
  const keyItems = {};

  for (const pair of pairedCases) {
    const swap = Boolean(flipFn(pair.caseId));
    const optionA = swap ? pair.candidate.output : pair.champion.output;
    const optionB = swap ? pair.champion.output : pair.candidate.output;
    reviewItems.push({
      caseId: pair.caseId,
      kind: pair.kind,
      prompt: pair.prompt,
      optionA,
      optionB,
    });
    keyItems[pair.caseId] = {
      optionA: swap ? "candidate" : "champion",
      optionB: swap ? "champion" : "candidate",
    };
  }

  writeJsonAtomic(reviewFile, {
    schema: "climb.blind-review/1",
    roundId,
    createdAt: new Date().toISOString(),
    cases: reviewItems,
  });
  writeJsonAtomic(answerKeyFile, {
    schema: "climb.blind-answer-key/1",
    roundId,
    createdAt: new Date().toISOString(),
    key: keyItems,
  });

  return { reviewFile, answerKeyFile };
}

function buildTextPairPrompt(promptText, responseA, responseB, deterministicNotesA, deterministicNotesB) {
  const parts = [
    "Task prompt:",
    promptText || "(no prompt provided)",
    "",
    "--- Response A ---",
    responseA,
  ];
  if (deterministicNotesA?.length) {
    parts.push("", "Deterministic checks on Response A:", ...deterministicNotesA.map((n) => `- ${n}`));
  }
  parts.push("", "--- Response B ---", responseB);
  if (deterministicNotesB?.length) {
    parts.push("", "Deterministic checks on Response B:", ...deterministicNotesB.map((n) => `- ${n}`));
  }
  parts.push("", 'Compare Response A and Response B symmetrically and return JSON with winner ("A", "B", or "tie"), confidence, and rationale.');
  return parts.join("\n");
}

function readTextPairOutput(output, { aKey, bKey }) {
  if (!output || typeof output !== "object") throw new JudgeOutputError("text judge output is not an object");
  if (!["A", "B", "tie"].includes(output.winner)) throw new JudgeOutputError(`invalid text judge winner "${output.winner}"`);
  return {
    rawWinner: output.winner,
    winner: output.winner === "A" ? aKey : output.winner === "B" ? bKey : "tie",
    confidence: output.confidence === "slight" ? "slight" : "clear",
    rationale: String(output.rationale ?? "").trim(),
  };
}

export function findFailedGuards(textCases = []) {
  return (textCases ?? []).filter((tc) => tc.kind === "guard" && tc.hardPass === false);
}

export function buildGuardFailResult({ judge, candidateCases = [], failedGuards = [] }) {
  return {
    judge: judgeKey(judge),
    guardFailed: true,
    failedGuards: failedGuards.map((g) => ({ caseId: g.caseId, deterministicNotes: g.deterministicNotes ?? [] })),
    pairwiseVerdict: "champion",
    verdict: "revert",
    orderFlip: false,
    candidateWins: 0,
    championWins: failedGuards.length,
    ties: 0,
    totalCases: candidateCases.length,
    calls: 0,
    cacheHits: 0,
    durationMs: 0,
    cases: [],
    byKind: { bad: { candidate: 0, champion: 0, tie: 0 }, guard: { candidate: 0, champion: failedGuards.length, tie: 0 }, control: { candidate: 0, champion: 0, tie: 0 } },
    verbosityBias: computeVerbosityBiasReport([]),
    blindHumanExport: null,
  };
}

// Counts the exact minimum LLM judge calls needed for uncached, non-short-circuited text cases
// (uncachedCases * 2 * baseSamples; returns 0 on hard guard failures).
export function estimateTextPairwiseCalls({
  judge,
  championCases = [],
  candidateCases = [],
  config,
  checkpointDir = null,
  shortCircuit = true,
}) {
  const failedGuards = shortCircuit ? findFailedGuards(candidateCases) : [];
  if (failedGuards.length > 0) {
    return { pairedCases: 0, uncachedCases: 0, baseSamples: 0, neededCalls: 0 };
  }
  const sampling = config?.judge?.sampling ?? { samples: 1, tieBreaker: false, failRateThreshold: 0.5 };
  const baseSamples = Math.max(1, sampling.samples ?? 1);
  const champById = new Map(championCases.map((tc) => [tc.caseId, tc]));
  let pairedCases = 0;
  let uncachedCases = 0;
  for (const cand of candidateCases) {
    const champ = champById.get(cand.caseId);
    if (!champ) continue;
    pairedCases++;
    if (shortCircuit && normalizeWhitespace(champ.output) === normalizeWhitespace(cand.output)) {
      continue;
    }
    const prompt = cand.prompt || champ.prompt || "";
    const ckKey = textCheckpointKey({
      judge,
      promptMode: config?.judge?.promptMode ?? "behavioral-qa",
      briefHash: config?.briefHash ?? "",
      caseId: cand.caseId,
      prompt,
      championOutput: champ.output,
      candidateOutput: cand.output,
      championDeterministicNotes: champ.deterministicNotes,
      candidateDeterministicNotes: cand.deterministicNotes,
      rubricAxes: config?.judge?.rubricAxes,
      sampling,
    });
    const ckFile = checkpointDir ? join(checkpointDir, `${ckKey}.json`) : null;
    if (ckFile && existsSync(ckFile)) {
      const cached = readJson(ckFile, null);
      if (cached && cached.key === ckKey && ["candidate", "champion", "tie"].includes(cached.winner)) {
        continue;
      }
    }
    uncachedCases++;
  }
  return {
    pairedCases,
    uncachedCases,
    baseSamples,
    neededCalls: uncachedCases * 2 * baseSamples,
  };
}

export async function runTextPairwise({
  judge,
  championCases = [],
  candidateCases = [],
  config,
  checkpointDir = null,
  roundDir = null,
  roundId = "round-1",
  budgetUsd = 2,
  spend = () => {},
  room = () => Infinity,
  beforePair = null,
  call = callJudge,
  shortCircuit = true,
  maxTransientRetries = 3,
  retryBaseDelayMs,
  sleep,
  flipFn,
}) {
  const effectiveRetryDelayMs = retryBaseDelayMs ?? (call === callJudge ? 250 : 10);
  // 1. Hard guard protection (t3code bad/guard/control taxonomy):
  // Any kind === "guard" with hardPass === false -> immediate revert, 0 LLM calls!
  const failedGuards = shortCircuit ? findFailedGuards(candidateCases) : [];
  if (failedGuards.length > 0) {
    return buildGuardFailResult({ judge, candidateCases, failedGuards });
  }

  const champById = new Map(championCases.map((tc) => [tc.caseId, tc]));
  const pairedCases = [];
  for (const cand of candidateCases) {
    const champ = champById.get(cand.caseId);
    if (!champ) continue;
    pairedCases.push({
      caseId: cand.caseId,
      kind: cand.kind ?? champ.kind ?? "bad",
      prompt: cand.prompt || champ.prompt || "",
      champion: champ,
      candidate: cand,
    });
  }

  const sampling = config?.judge?.sampling ?? { samples: 1, tieBreaker: false, failRateThreshold: 0.5 };
  const baseSamples = Math.max(1, sampling.samples ?? 1);
  const useTieBreaker = Boolean(sampling.tieBreaker);
  const threshold = sampling.failRateThreshold ?? 0.5;
  const system = systemPrompt({ ...config, judge: { ...config?.judge, promptMode: config?.judge?.promptMode ?? "behavioral-qa" } }, [], []);
  const schema = textPairwiseSchema();

  const startedAt = Date.now();
  let totalCalls = 0;
  let cacheHits = 0;
  const usages = [];
  const caseResults = [];

  const canAffordRetry = (caseId) => {
    const remaining = room();
    if (Number.isFinite(remaining) && remaining + 1e-9 < budgetUsd) return false;
    if (!beforePair) return true;
    try {
      const decision = beforePair({ caseId, retry: true, neededCalls: 1, neededUsd: budgetUsd });
      return !(decision && decision.ok === false);
    } catch (err) {
      if (err instanceof BudgetExceededError) return false;
      throw err;
    }
  };

  const invokePairPass = async (caseId, promptText, respA, respB, notesA, notesB, aKey, bKey) => {
    const userPrompt = buildTextPairPrompt(promptText, respA, respB, notesA, notesB);
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && !canAffordRetry(caseId)) {
        throw new JudgeFailedError(`${judgeKey(judge)} text pass failed with no budget room to retry: ${lastError.message}`);
      }
      let result;
      try {
        result = await withTransientRetry(
          async () => {
            const t0 = Date.now();
            totalCalls += 1;
            try {
              const res = await call({
                prompt: userPrompt,
                system,
                schema,
                model: judge.model,
                effort: judge.effort,
                budgetUsd,
                timeoutMs: 300_000,
              });
              const ms = typeof res?.durationMs === "number" ? Math.round(res.durationMs) : Math.max(0, Date.now() - t0);
              const quota = usageToQuota(res?.usage);
              spend(res?.costUSD ?? 0, { calls: 1, durationMs: ms, ...quota });
              return res;
            } catch (err) {
              const ms = Math.max(0, Date.now() - t0);
              const failedCost = typeof err?.costUSD === "number" ? err.costUSD : err?.provider === "antigravity" ? 0 : budgetUsd;
              spend(failedCost, { calls: 1, durationMs: ms });
              throw err;
            }
          },
          {
            maxRetries: maxTransientRetries,
            baseDelayMs: effectiveRetryDelayMs,
            sleep,
            canRetry: () => canAffordRetry(caseId),
          },
        );
      } catch (err) {
        throw new JudgeFailedError(`${judgeKey(judge)} text pass failed: ${err.message}`);
      }
      if (result?.usage) usages.push(result.usage);
      try {
        return readTextPairOutput(result.output, { aKey, bKey });
      } catch (err) {
        if (!(err instanceof JudgeOutputError)) throw err;
        lastError = err;
      }
    }
    throw new JudgeFailedError(`${judgeKey(judge)} text pass failed twice: ${lastError.message}`);
  };

  const runSwappedTextPair = async (pair, { sampleIndex = 0, tieBreaker = false } = {}) => {
    if (beforePair) {
      const decision = beforePair({
        caseId: pair.caseId,
        sampleIndex,
        tieBreaker,
        neededCalls: 2,
        neededUsd: 2 * budgetUsd,
      });
      if (decision && decision.ok === false) {
        throw new BudgetExceededError(decision.reason || "budget exhausted", { scope: decision.scope ?? null });
      }
    }
    const remaining = room();
    if (Number.isFinite(remaining) && remaining + 1e-9 < 2 * budgetUsd) {
      throw new BudgetExceededError(
        `insufficient budget room for swapped text pair ($${Math.max(0, remaining).toFixed(2)} left; need $${(2 * budgetUsd).toFixed(2)})`,
      );
    }
    const [p1, p2] = await Promise.all([
      invokePairPass(pair.caseId, pair.prompt, pair.champion.output, pair.candidate.output, pair.champion.deterministicNotes, pair.candidate.deterministicNotes, "champion", "candidate"),
      invokePairPass(pair.caseId, pair.prompt, pair.candidate.output, pair.champion.output, pair.candidate.deterministicNotes, pair.champion.deterministicNotes, "candidate", "champion"),
    ]);
    const orderFlip = (p1.winner === "candidate" && p2.winner === "champion") || (p1.winner === "champion" && p2.winner === "candidate");
    let winner = "tie";
    if (p1.winner === "candidate" && p2.winner === "candidate") winner = "candidate";
    else if (p1.winner === "champion" && p2.winner === "champion") winner = "champion";
    return { winner, orderFlip, pass1: p1, pass2: p2 };
  };

  for (const pair of pairedCases) {
    const champLen = typeof pair.champion.codepointLen === "number" ? pair.champion.codepointLen : codepointLen(pair.champion.output);
    const candLen = typeof pair.candidate.codepointLen === "number" ? pair.candidate.codepointLen : codepointLen(pair.candidate.output);

    // Whitespace-normalized identical short-circuit -> tie (0 LLM calls).
    if (shortCircuit && normalizeWhitespace(pair.champion.output) === normalizeWhitespace(pair.candidate.output)) {
      caseResults.push({
        caseId: pair.caseId,
        kind: pair.kind,
        winner: "tie",
        shortCircuited: true,
        cached: false,
        championCodepointLen: champLen,
        candidateCodepointLen: candLen,
        samples: [],
      });
      continue;
    }

    const ckKey = textCheckpointKey({
      judge,
      promptMode: config?.judge?.promptMode ?? "behavioral-qa",
      briefHash: config?.briefHash ?? "",
      caseId: pair.caseId,
      prompt: pair.prompt,
      championOutput: pair.champion.output,
      candidateOutput: pair.candidate.output,
      championDeterministicNotes: pair.champion.deterministicNotes,
      candidateDeterministicNotes: pair.candidate.deterministicNotes,
      rubricAxes: config?.judge?.rubricAxes,
      sampling,
    });
    const ckFile = checkpointDir ? join(checkpointDir, `${ckKey}.json`) : null;
    if (ckFile && existsSync(ckFile)) {
      const cached = readJson(ckFile, null);
      if (cached && cached.key === ckKey && ["candidate", "champion", "tie"].includes(cached.winner)) {
        cacheHits++;
        caseResults.push({
          caseId: pair.caseId,
          kind: pair.kind,
          winner: cached.winner,
          shortCircuited: false,
          cached: true,
          checkpointKey: `blake3:${ckKey}`,
          championCodepointLen: champLen,
          candidateCodepointLen: candLen,
          tieBreakerUsed: Boolean(cached.tieBreakerUsed),
          samples: cached.samples ?? [],
        });
        continue;
      }
    }

    const sampleOutcomes = [];
    for (let s = 0; s < baseSamples; s++) {
      sampleOutcomes.push(await runSwappedTextPair(pair, { sampleIndex: s, tieBreaker: false }));
    }

    let candWins = sampleOutcomes.filter((s) => s.winner === "candidate").length;
    let champWins = sampleOutcomes.filter((s) => s.winner === "champion").length;
    let tieBreakerUsed = false;

    // 2+1 tie-breaker sampling when samples > 1 and split without decisive majority.
    if (baseSamples > 1 && useTieBreaker && candWins === champWins) {
      const tb = await runSwappedTextPair(pair, { sampleIndex: baseSamples, tieBreaker: true });
      sampleOutcomes.push(tb);
      tieBreakerUsed = true;
      candWins = sampleOutcomes.filter((s) => s.winner === "candidate").length;
      champWins = sampleOutcomes.filter((s) => s.winner === "champion").length;
    }

    const totalSamples = sampleOutcomes.length;
    let caseWinner = "tie";
    if (candWins > champWins && candWins / totalSamples >= threshold) {
      caseWinner = "candidate";
    } else if (champWins > candWins && champWins / totalSamples >= threshold) {
      caseWinner = "champion";
    }

    const record = {
      caseId: pair.caseId,
      kind: pair.kind,
      winner: caseWinner,
      shortCircuited: false,
      cached: false,
      checkpointKey: `blake3:${ckKey}`,
      championCodepointLen: champLen,
      candidateCodepointLen: candLen,
      tieBreakerUsed,
      samples: sampleOutcomes,
    };
    if (ckFile) {
      writeJsonAtomic(ckFile, {
        key: ckKey,
        caseId: pair.caseId,
        winner: caseWinner,
        tieBreakerUsed,
        samples: sampleOutcomes,
        at: new Date().toISOString(),
      });
    }
    caseResults.push(record);
  }

  const byKind = {
    bad: { candidate: 0, champion: 0, tie: 0 },
    guard: { candidate: 0, champion: 0, tie: 0 },
    control: { candidate: 0, champion: 0, tie: 0 },
  };
  let totalCandWins = 0;
  let totalChampWins = 0;
  let totalTies = 0;
  let anyOrderFlip = false;

  for (const r of caseResults) {
    const bucket = byKind[r.kind] ?? byKind.bad;
    bucket[r.winner] = (bucket[r.winner] ?? 0) + 1;
    if (r.winner === "candidate") totalCandWins++;
    else if (r.winner === "champion") totalChampWins++;
    else totalTies++;
    if (r.samples?.some((s) => s.orderFlip)) anyOrderFlip = true;
  }

  const guardRegressed = byKind.guard.champion > 0;
  let pairwiseVerdict = "tie";
  if (guardRegressed) {
    pairwiseVerdict = "champion";
  } else if (totalCandWins > totalChampWins) {
    pairwiseVerdict = "candidate";
  } else if (totalChampWins > totalCandWins) {
    pairwiseVerdict = "champion";
  }

  const verbosityBias = computeVerbosityBiasReport(caseResults);
  const blindExport =
    config?.judge?.blindHumanExport && roundDir && pairedCases.length > 0
      ? exportBlindHumanReview({ pairedCases, roundDir, roundId, flipFn })
      : null;

  const usage = sumTokenUsage(usages);
  return {
    judge: judgeKey(judge),
    guardFailed: false,
    guardRegressed,
    failedGuards: [],
    pairwiseVerdict,
    orderFlip: anyOrderFlip && pairwiseVerdict === "tie",
    candidateWins: totalCandWins,
    championWins: totalChampWins,
    ties: totalTies,
    totalCases: caseResults.length,
    calls: totalCalls,
    cacheHits,
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(usage ? { usage } : {}),
    byKind,
    cases: caseResults,
    verbosityBias,
    blindHumanExport: blindExport,
  };
}
