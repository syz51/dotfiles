// Outer-Agent-Driven Parallel Champion-Branching Tournament (`climb tournament --candidates <ref1,ref2,...>`):
// Strictly NEVER spawns inner coding agents. Evaluates 2..maxTournamentBranches candidate git
// refs produced by the outer agent in isolated extracted revisions with bounded concurrency:
//   - Runs setup[], boundaryGuard, checks[], environmentFingerprint lock, and Layer 0/1 $0 hard gates.
//   - In `metric` mode: ranks surviving candidates by primary_after (respecting direction) and tests top vs Champion.
//   - In pairwise modes (`visual-pairwise`, `text-pairwise`, `metric+text-pairwise`): runs an O(N)
//     single-elimination bracket among surviving candidates, then pits the bracket winner against Champion!
import { rmSync } from "node:fs";
import { join } from "node:path";
import { compareEnvFingerprints, runCustomAdapter } from "./adapter.js";
import { repoRoot, resolveRev, runBoundaryGuard, runChecks } from "./capture.js";
import { runSwappedPairwise } from "./council.js";
import { evaluateDistillGates } from "./distill.js";
import { evaluateGates } from "./gates.js";
import { checkBudgets, effectiveUsdCaps } from "./ledger.js";
import { evaluateMetricRound } from "./metric.js";
import {
  candidateShots,
  checkpointDirOf,
  ledgerTotals,
  record,
  spent,
  versionDir,
  withSource,
} from "./run.js";
import { LeakDetectedError, scrubBlindBundle } from "./scrubber.js";
import { BudgetExceededError, estimateTextPairwiseCalls, runTextPairwise } from "./text-pairwise.js";
import { dirname } from "node:path";
import { writeJsonAtomic } from "../lib/state.js";

export class TournamentError extends Error {}

const fmtNum = (value) => (typeof value === "number" && Number.isFinite(value) ? String(Number(value.toFixed(6))) : "-");

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// Single-elimination O(N) bracket: pairs adjacent survivors until 1 remains (at most N-1 matches).
export async function runSingleEliminationBracket(survivors, comparePair) {
  if (!survivors.length) return { winner: null, matches: [] };
  if (survivors.length === 1) return { winner: survivors[0], matches: [] };

  let pool = [...survivors];
  const matches = [];
  let roundNum = 1;

  while (pool.length > 1) {
    const nextPool = [];
    for (let i = 0; i < pool.length; i += 2) {
      if (i + 1 >= pool.length) {
        nextPool.push(pool[i]);
        continue;
      }
      const left = pool[i];
      const right = pool[i + 1];
      const outcome = await comparePair(left, right, { bracketRound: roundNum, matchIndex: matches.length + 1 });
      if (outcome?.budgetExceeded) {
        return {
          winner: null,
          matches,
          budgetExceeded: true,
          budgetReason: outcome.budgetReason ?? outcome.reason ?? "budget exhausted",
        };
      }
      const winner = outcome.winner === "right" ? right : left;
      matches.push({
        bracketRound: roundNum,
        matchIndex: matches.length + 1,
        left: { ref: left.ref, sha: left.sha },
        right: { ref: right.ref, sha: right.sha },
        winner: { ref: winner.ref, sha: winner.sha },
        verdict: outcome.verdict,
        orderFlip: Boolean(outcome.orderFlip),
        costUSD: outcome.costUSD ?? 0,
      });
      nextPool.push(winner);
    }
    pool = nextPool;
    roundNum++;
  }

  return { winner: pool[0], matches, budgetExceeded: false, budgetReason: null };
}

export async function runTournament({
  config,
  run,
  candidates,
  champion,
  championData,
  baseline,
  baselineRound,
  baselineResultPath,
  roundJudge,
  concurrency,
  history = [],
  call,
  log = () => {},
  tournamentId = "tournament-1",
}) {
  const maxBranches = config.plateau?.maxTournamentBranches ?? 4;
  if (!Array.isArray(candidates) || candidates.length < 2) {
    throw new TournamentError("tournament requires at least 2 candidate refs via --candidates <ref1,ref2,...>");
  }
  if (candidates.length > maxBranches) {
    throw new TournamentError(
      `tournament allows at most ${maxBranches} candidate branches (got ${candidates.length}; configure plateau.maxTournamentBranches to adjust)`,
    );
  }

  const defaultConc = config.adapter?.serializeTournament ? 1 : 2;
  const effConcurrency = Math.min(maxBranches, Math.max(1, concurrency ?? defaultConc));
  const resolved = await Promise.all(
    candidates.map(async (ref) => ({ ref, sha: await resolveRev(config.rootDir, ref) })),
  );

  const repo = await repoRoot(config.rootDir);
  const configDir = dirname(config.file);
  const ckDir = config.adapter?.checkpoint?.enabled ? checkpointDirOf(config, run) : null;
  const isTextMode = config.mode === "text-pairwise" || config.mode === "metric+text-pairwise";

  // Pre-flight Champion bundle scrubbing before running candidate branches or any pairwise
  // judge matches, so a forbidden-pattern leak in Champion fails closed with 0 LLM calls and
  // vs-champion comparisons are symmetric with scrubbed challengers.
  let champEntry = null;
  if (config.mode !== "metric") {
    let champBundle = championData?.adapterRound?.blindBundle ?? {
      kind: isTextMode ? "text" : "visual",
      assets: championData?.shots ?? baseline ?? [],
      referenceAssets: championData?.referenceAssets ?? [],
      telemetry: championData?.telemetry ?? {},
      textCases: championData?.textCases ?? [],
    };
    if (config.layer2?.zeroLeakScrubber?.enabled) {
      try {
        champBundle = scrubBlindBundle(champBundle, config.layer2.zeroLeakScrubber, { configDir }).bundle;
      } catch (err) {
        if (!(err instanceof LeakDetectedError)) throw err;
        throw new TournamentError(err.message, { cause: err });
      }
    }
    champEntry = {
      ref: champion.round === null ? "baseline" : `round-${champion.round}`,
      sha: champion.sha,
      shots: champBundle?.assets ?? championData?.shots ?? baseline ?? [],
      referenceAssets: champBundle?.referenceAssets ?? championData?.referenceAssets ?? [],
      telemetry: champBundle?.telemetry ?? championData?.telemetry ?? {},
      textCases: champBundle?.textCases ?? championData?.textCases ?? [],
    };
  }

  log(`Tournament ${tournamentId}: evaluating ${resolved.length} branches (concurrency=${effConcurrency})…`);

  // Step 1: Evaluate all candidates through $0 gates (boundaryGuard, checks[], envFingerprint, L0/L1).
  const evaluated = await mapWithConcurrency(resolved, effConcurrency, async (cand, idx) => {
    const branchId = `${tournamentId}-b${idx + 1}`;
    const outDir = versionDir(run, branchId);
    rmSync(outDir, { recursive: true, force: true });

    const bg = await runBoundaryGuard(config, config.rootDir, run.baseline.sha, run.baseline.rev, {
      dirty: false,
      headRef: cand.sha,
    });
    if (!bg.ok) {
      return {
        ...cand,
        branchId,
        ok: false,
        verdict: "gate_fail",
        gates: evaluateGates({ boundaryGuard: bg }),
        note: `boundaryGuard: ${bg.violations[0]}`,
      };
    }

    return withSource(config, { sha: cand.sha, forceExtract: true }, async (root) => {
      const checks = await runChecks(config, root);
      if (!checks.ok) {
        return {
          ...cand,
          branchId,
          ok: false,
          verdict: "gate_fail",
          gates: evaluateGates({ checks }),
          note: checks.failed,
        };
      }

      if (config.adapter?.driver === "custom") {
        const { round: adapterRound, resultPath } = await runCustomAdapter(config, {
          runId: run.id,
          roundId: branchId,
          role: "tournament-branch",
          rev: cand.ref,
          commit: cand.sha,
          dirty: false,
          workDir: root,
          sourceRoot: config.rootDir,
          outDir,
          champion: championData?.resultPath
            ? { roundId: champion.round === null ? "baseline" : `round-${champion.round}`, commit: champion.sha, resultPath: championData.resultPath }
            : null,
          baseline: baselineResultPath ? { commit: run.baseline.sha, resultPath: baselineResultPath } : null,
          checkpointDir: ckDir,
        });
        writeJsonAtomic(resultPath, adapterRound);

        if (config.metric?.requireEnvMatch && baselineRound?.environmentFingerprint) {
          const fpCheck = compareEnvFingerprints(baselineRound.environmentFingerprint, adapterRound.environmentFingerprint);
          if (!fpCheck.ok) {
            return {
              ...cand,
              branchId,
              ok: false,
              verdict: "error",
              gates: evaluateGates({ checks }),
              note: `environmentFingerprint mismatch: ${fpCheck.diffs.join("; ")}`,
            };
          }
        }

        const distillGate = config.distill
          ? await evaluateDistillGates(config, {
              workDir: root,
              adapterRound,
              history,
              verifyReproducibility: true,
            })
          : null;
        const distillField = distillGate?.summary ? { distill: distillGate.summary } : {};

        const gates = evaluateGates({
          checks,
          layer0: adapterRound.layer0,
          layer0Enabled: Boolean(config.layer0?.enabled),
          adapterLayer1: adapterRound.layer1,
          distillGate,
          metric: adapterRound.metric,
          maxDefects: config.layer1?.maxDefects ?? 0,
        });

        if (!gates.ok) {
          return {
            ...cand,
            branchId,
            ok: false,
            verdict: "gate_fail",
            gates,
            adapterRound,
            resultPath,
            primaryMetric: adapterRound.metric?.primary ?? null,
            ...distillField,
            note: gates.failures[0] ?? "gate failed",
          };
        }

        if (config.mode === "text-pairwise" || config.mode === "metric+text-pairwise") {
          const failedGuards = (adapterRound.blindBundle?.textCases ?? []).filter(
            (tc) => tc.kind === "guard" && tc.hardPass === false,
          );
          if (failedGuards.length > 0) {
            const guardNote = `guard hard-fail (${failedGuards.map((g) => g.caseId).join(", ")})`;
            return {
              ...cand,
              branchId,
              ok: false,
              verdict: "gate_fail",
              gates: { ...gates, ok: false, failures: [...gates.failures, guardNote] },
              adapterRound,
              resultPath,
              primaryMetric: adapterRound.metric?.primary ?? null,
              ...distillField,
              failedGuards: failedGuards.map((g) => ({
                caseId: g.caseId,
                deterministicNotes: g.deterministicNotes ?? [],
              })),
              note: guardNote,
            };
          }
        }

        let metricEval = null;
        if (config.mode === "metric+text-pairwise") {
          const champPrimary = championData?.primaryMetric ?? baselineRound?.metric?.primary;
          metricEval = evaluateMetricRound({
            candidate: adapterRound.metric?.primary,
            champion: champPrimary,
            metricConfig: config.metric,
            eligible: true,
          });
          if (metricEval.verdict === "revert") {
            return {
              ...cand,
              branchId,
              ok: false,
              verdict: "revert",
              gates,
              adapterRound,
              resultPath,
              primaryMetric: adapterRound.metric?.primary ?? null,
              ...distillField,
              metricEval,
              note: `primaryMetric regression (${fmtNum(metricEval.before)} -> ${fmtNum(metricEval.after)}, gain ${metricEval.gain >= 0 ? "+" : ""}${fmtNum(metricEval.gain)}, band ±${fmtNum(metricEval.noiseBand)})`,
            };
          }
        }

        let scrubbedBundle = adapterRound.blindBundle;
        if (config.layer2?.zeroLeakScrubber?.enabled && scrubbedBundle) {
          try {
            const scrubbed = scrubBlindBundle(scrubbedBundle, config.layer2.zeroLeakScrubber, { configDir });
            scrubbedBundle = scrubbed.bundle;
          } catch (err) {
            if (!(err instanceof LeakDetectedError)) throw err;
            return {
              ...cand,
              branchId,
              ok: false,
              verdict: "gate_fail",
              gates: { ...gates, ok: false, failures: [...gates.failures, err.message] },
              adapterRound,
              resultPath,
              primaryMetric: adapterRound.metric?.primary ?? null,
              ...distillField,
              ...(metricEval ? { metricEval } : {}),
              note: err.message,
            };
          }
        }

        return {
          ...cand,
          branchId,
          ok: true,
          gates,
          adapterRound,
          resultPath,
          shots: scrubbedBundle?.assets ?? [],
          referenceAssets: scrubbedBundle?.referenceAssets ?? [],
          telemetry: scrubbedBundle?.telemetry ?? {},
          textCases: scrubbedBundle?.textCases ?? [],
          primaryMetric: adapterRound.metric?.primary ?? null,
          ...distillField,
          ...(metricEval ? { metricEval } : {}),
        };
      }

      const shots = await candidateShots(config, run, branchId, root);
      const gates = evaluateGates({
        checks,
        candidate: shots,
        baseline,
        maxDefects: config.layer1?.maxDefects ?? 0,
      });
      if (!gates.ok) {
        return {
          ...cand,
          branchId,
          ok: false,
          verdict: "gate_fail",
          gates,
          shots,
          referenceAssets: [],
          telemetry: {},
          textCases: [],
          primaryMetric: null,
          note: gates.failures[0] ?? "gate failed",
        };
      }

      let scrubbedShots = shots;
      if (config.layer2?.zeroLeakScrubber?.enabled) {
        try {
          const scrubbed = scrubBlindBundle(
            { kind: "visual", assets: shots, referenceAssets: [], telemetry: {} },
            config.layer2.zeroLeakScrubber,
            { configDir },
          );
          scrubbedShots = scrubbed.bundle.assets ?? shots;
        } catch (err) {
          if (!(err instanceof LeakDetectedError)) throw err;
          return {
            ...cand,
            branchId,
            ok: false,
            verdict: "gate_fail",
            gates: { ...gates, ok: false, failures: [...gates.failures, err.message] },
            shots,
            referenceAssets: [],
            telemetry: {},
            textCases: [],
            primaryMetric: null,
            note: err.message,
          };
        }
      }

      return {
        ...cand,
        branchId,
        ok: true,
        verdict: "candidate",
        gates,
        shots: scrubbedShots,
        referenceAssets: [],
        telemetry: {},
        textCases: [],
        primaryMetric: null,
        note: "gates passed",
      };
    });
  });

  const survivors = evaluated.filter((item) => item.ok);
  if (!survivors.length) {
    return {
      tournamentId,
      mode: config.mode,
      stage: "gates",
      budgetExceeded: false,
      branches: evaluated,
      matches: [],
      championMatch: null,
      winner: null,
      promoted: false,
      costUSD: 0,
      promoteCommand: null,
    };
  }

  let totalCost = 0;

  // Step 2: Mode-specific O(N) selection.
  if (config.mode === "metric") {
    const direction = config.metric?.direction ?? "higher";
    const sorted = [...survivors].sort((a, b) => {
      const av = a.primaryMetric?.value ?? (direction === "lower" ? Infinity : -Infinity);
      const bv = b.primaryMetric?.value ?? (direction === "lower" ? Infinity : -Infinity);
      return direction === "lower" ? av - bv : bv - av;
    });
    const best = sorted[0];
    const champPrimary = championData?.primaryMetric ?? baselineRound?.metric?.primary;
    const vsChamp = evaluateMetricRound({
      candidate: best.primaryMetric,
      champion: champPrimary,
      metricConfig: config.metric,
      eligible: true,
    });
    const promoted = vsChamp.promoteChampion;
    return {
      tournamentId,
      mode: config.mode,
      stage: "metric",
      budgetExceeded: false,
      branches: evaluated,
      ranked: sorted.map((b) => ({ ref: b.ref, sha: b.sha, value: b.primaryMetric?.value ?? null })),
      matches: [],
      championMatch: vsChamp,
      winner: promoted ? { ref: best.ref, sha: best.sha, branchId: best.branchId, primaryMetric: best.primaryMetric } : null,
      promoted,
      costUSD: 0,
      promoteCommand: promoted ? `git -C ${JSON.stringify(repo)} merge --ff-only ${best.sha} || git -C ${JSON.stringify(repo)} cherry-pick ${best.sha}` : null,
    };
  }

  // Pairwise single-elimination O(N) bracket (visual-pairwise, text-pairwise, or metric+text-pairwise)
  const perRunBudgets = config.budgets?.perRun ?? {};
  const { runUsdCap } = effectiveUsdCaps(config);
  const hasRunUsdCap = runUsdCap != null;

  const checkMatchBudget = (neededCalls = 2) => {
    const runTotals = ledgerTotals(run);
    const neededUsd = hasRunUsdCap ? neededCalls * (config.budgetUsd?.call ?? 0) : 0;
    return checkBudgets({
      runTotals,
      budgets: { perRun: { ...perRunBudgets, ...(hasRunUsdCap ? { maxUsd: runUsdCap } : {}) } },
      budgetUsd: hasRunUsdCap ? { run: runUsdCap } : null,
      neededCalls,
      neededUsd,
    });
  };

  const budgetOutcome = (reason, completedMatches) => ({
    tournamentId,
    mode: config.mode,
    stage: "budget",
    budgetExceeded: true,
    budgetReason: reason,
    note: reason,
    branches: evaluated,
    matches: completedMatches,
    championMatch: null,
    winner: null,
    promoted: false,
    costUSD: totalCost,
    promoteCommand: null,
  });

  const comparePair = async (left, right, label) => {
    const neededCalls = isTextMode
      ? estimateTextPairwiseCalls({
          judge: roundJudge,
          championCases: left.textCases ?? [],
          candidateCases: right.textCases ?? [],
          config,
          checkpointDir: ckDir,
          shortCircuit: true,
        }).neededCalls
      : 2;

    if (neededCalls > 0) {
      const budgetCheck = checkMatchBudget(neededCalls);
      if (!budgetCheck.ok) {
        log(`Tournament ${tournamentId}: stopping before ${label} — ${budgetCheck.reason}`);
        return {
          budgetExceeded: true,
          budgetReason: budgetCheck.reason,
          winner: null,
          verdict: "budget",
          orderFlip: false,
          costUSD: 0,
          detail: null,
        };
      }
    }

    let matchCost = 0;
    const spendFn = (usd, telemetry) => {
      matchCost += usd ?? 0;
      totalCost += usd ?? 0;
      record(run, `${tournamentId} ${label}`, usd, telemetry);
    };
    const roomFn = () => (hasRunUsdCap ? runUsdCap - spent(run) : Infinity);

    if (isTextMode) {
      try {
        const res = await runTextPairwise({
          judge: roundJudge,
          championCases: left.textCases ?? [],
          candidateCases: right.textCases ?? [],
          config,
          checkpointDir: ckDir,
          roundId: `${tournamentId}-${label}`,
          budgetUsd: config.budgetUsd.call,
          spend: spendFn,
          room: roomFn,
          beforePair: ({ neededCalls: pairCalls }) => checkMatchBudget(pairCalls),
          ...(call ? { call } : {}),
        });
        return {
          winner: res.pairwiseVerdict === "candidate" ? "right" : res.pairwiseVerdict === "champion" ? "left" : "tie",
          verdict: res.pairwiseVerdict,
          orderFlip: res.orderFlip,
          costUSD: matchCost,
          detail: res,
        };
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          log(`Tournament ${tournamentId}: stopping during ${label} — ${err.message}`);
          return {
            budgetExceeded: true,
            budgetReason: err.message,
            winner: null,
            verdict: "budget",
            orderFlip: false,
            costUSD: matchCost,
            detail: null,
          };
        }
        throw err;
      }
    }

    const res = await runSwappedPairwise({
      judge: roundJudge,
      championVersion: { key: left.ref, shots: left.shots, telemetry: left.telemetry },
      candidateVersion: { key: right.ref, shots: right.shots, telemetry: right.telemetry },
      config,
      budgetUsd: config.budgetUsd.call,
      spend: spendFn,
      room: roomFn,
      referenceAssets: right.referenceAssets?.length ? right.referenceAssets : left.referenceAssets ?? [],
      ...(call ? { call } : {}),
    });
    return {
      winner: res.pairwiseVerdict === "candidate" ? "right" : res.pairwiseVerdict === "champion" ? "left" : "tie",
      verdict: res.pairwiseVerdict,
      orderFlip: res.orderFlip,
      costUSD: matchCost,
      detail: res,
    };
  };

  const bracket = await runSingleEliminationBracket(survivors, (l, r, meta) =>
    comparePair(l, r, `bracket-r${meta.bracketRound}-m${meta.matchIndex}`),
  );
  if (bracket.budgetExceeded) {
    return budgetOutcome(bracket.budgetReason, bracket.matches);
  }
  const { winner: bracketWinner, matches } = bracket;

  // Final match: bracketWinner vs current Champion (already scrubbed pre-flight)
  const finalOutcome = await comparePair(champEntry, bracketWinner, "vs-champion");
  if (finalOutcome.budgetExceeded) {
    return budgetOutcome(finalOutcome.budgetReason, matches);
  }
  const promoted = finalOutcome.winner === "right";

  return {
    tournamentId,
    mode: config.mode,
    stage: "judges",
    budgetExceeded: false,
    branches: evaluated,
    matches,
    championMatch: {
      champion: { ref: champEntry.ref, sha: champEntry.sha },
      challenger: { ref: bracketWinner.ref, sha: bracketWinner.sha },
      verdict: finalOutcome.verdict,
      orderFlip: finalOutcome.orderFlip,
      costUSD: finalOutcome.costUSD,
      promoted,
    },
    winner: promoted ? { ref: bracketWinner.ref, sha: bracketWinner.sha, branchId: bracketWinner.branchId } : null,
    promoted,
    costUSD: totalCost,
    promoteCommand: promoted ? `git -C ${JSON.stringify(repo)} merge --ff-only ${bracketWinner.sha} || git -C ${JSON.stringify(repo)} cherry-pick ${bracketWinner.sha}` : null,
  };
}
