// Dead-zone-free metric evaluator & full-ledger stop predicate.
// Partitions the entire real line of signed gains relative to noiseBand and minDelta with zero gaps:
//   - gain < -band                      -> revert (auto-revert committed regression)
//   - |gain| <= band                    -> inconclusive (auto-revert when revertOnInconclusive: true)
//   - band < gain < max(band, minDelta) -> tie (auto-revert when revertOnInconclusive: true)
//   - gain >= max(band, minDelta) & > band -> keep (promote Champion)
// Under --simplify, any non-regression (gain >= -band) promotes the simplified Champion.

export function resolveNoiseBand(configNoiseBand, championBand, candidateBand) {
  if (typeof configNoiseBand === "number" && Number.isFinite(configNoiseBand) && configNoiseBand >= 0) {
    return configNoiseBand;
  }
  const c1 = typeof championBand === "number" && Number.isFinite(championBand) && championBand >= 0 ? championBand : 0;
  const c2 = typeof candidateBand === "number" && Number.isFinite(candidateBand) && candidateBand >= 0 ? candidateBand : 0;
  return Math.max(c1, c2);
}

export function signedGain(candidateValue, championValue, direction = "higher") {
  return direction === "lower" ? championValue - candidateValue : candidateValue - championValue;
}

export function meetsTargetScore(value, targetScore, direction = "higher") {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (typeof targetScore !== "number" || !Number.isFinite(targetScore)) return false;
  return direction === "lower" ? value <= targetScore : value >= targetScore;
}

export function evaluateMetricRound({
  candidate,
  champion,
  metricConfig = {},
  simplify = false,
  eligible = true,
}) {
  const direction = metricConfig.direction ?? candidate?.direction ?? champion?.direction ?? "higher";
  const candVal = candidate?.value;
  const champVal = champion?.value;
  if (typeof candVal !== "number" || !Number.isFinite(candVal)) {
    throw new Error("candidate primary metric value must be a finite number");
  }
  if (typeof champVal !== "number" || !Number.isFinite(champVal)) {
    throw new Error("champion primary metric value must be a finite number");
  }

  const gain = signedGain(candVal, champVal, direction);
  const rawDelta = candVal - champVal;
  const band = resolveNoiseBand(metricConfig.noiseBand, champion?.noiseBand, candidate?.noiseBand);
  const minDelta = typeof metricConfig.minDelta === "number" && Number.isFinite(metricConfig.minDelta) ? metricConfig.minDelta : 0;
  const threshold = Math.max(band, minDelta);
  const revertOnInconclusive = metricConfig.revertOnInconclusive ?? true;
  const eps = 1e-12;

  if (simplify) {
    if (gain < -(band + eps)) {
      return {
        direction,
        before: champVal,
        after: candVal,
        delta: rawDelta,
        gain,
        noiseBand: band,
        minDelta,
        verdict: "revert",
        promoteChampion: false,
        shouldAutoRevert: eligible,
        pass: false,
      };
    }
    return {
      direction,
      before: champVal,
      after: candVal,
      delta: rawDelta,
      gain,
      noiseBand: band,
      minDelta,
      verdict: "keep",
      promoteChampion: eligible,
      shouldAutoRevert: false,
      pass: false,
    };
  }

  if (gain < -(band + eps)) {
    return {
      direction,
      before: champVal,
      after: candVal,
      delta: rawDelta,
      gain,
      noiseBand: band,
      minDelta,
      verdict: "revert",
      promoteChampion: false,
      shouldAutoRevert: eligible,
      pass: false,
    };
  }

  if (Math.abs(gain) <= band + eps) {
    return {
      direction,
      before: champVal,
      after: candVal,
      delta: rawDelta,
      gain,
      noiseBand: band,
      minDelta,
      verdict: "inconclusive",
      promoteChampion: false,
      shouldAutoRevert: eligible && revertOnInconclusive,
      pass: false,
    };
  }

  if (gain + eps < threshold) {
    return {
      direction,
      before: champVal,
      after: candVal,
      delta: rawDelta,
      gain,
      noiseBand: band,
      minDelta,
      verdict: "tie",
      promoteChampion: false,
      shouldAutoRevert: eligible && revertOnInconclusive,
      pass: false,
    };
  }

  return {
    direction,
    before: champVal,
    after: candVal,
    delta: rawDelta,
    gain,
    noiseBand: band,
    minDelta,
    verdict: "keep",
    promoteChampion: eligible,
    shouldAutoRevert: false,
    pass: false,
  };
}

// Full-ledger stop predicate: evaluates bestPromotedScore across ALL valid non-reverted
// promoted ledger rows + baseline (if numeric), combined with attemptsLogged >= minAttempts.
// Even if targetScore was crossed in Round 1 and Rounds 2-3 confirmed stability (inconclusive/tie),
// once attemptsLogged >= minAttempts and bestPromotedScore meets targetScore, returns pass: true.
export function evaluateStopPredicate({
  rounds = [],
  currentRound = null,
  baselineScore = null,
  metricConfig = {},
}) {
  const targetScore = metricConfig.targetScore ?? null;
  const minAttempts = metricConfig.minAttempts ?? 1;
  const direction = metricConfig.direction ?? "higher";

  const allRounds = currentRound ? [...rounds, currentRound] : [...rounds];
  const promotedScores = [];
  if (typeof baselineScore === "number" && Number.isFinite(baselineScore)) {
    promotedScores.push(baselineScore);
  }

  let attemptsLogged = 0;
  for (const r of allRounds) {
    if (!r || r.dirty) continue;
    // Count every evaluated attempt (excluding infrastructure errors and budget stops).
    if (r.stage !== "error" && r.stage !== "budget") {
      attemptsLogged++;
    }
    const score = r.metric?.after ?? r.metric?.primary?.value ?? null;
    const isPromoted = Boolean(r.champion?.promoted) && r.verdict !== "revert" && r.verdict !== "gate_fail" && r.verdict !== "physics_fail";
    if (isPromoted && typeof score === "number" && Number.isFinite(score)) {
      promotedScores.push(score);
    }
  }

  const bestPromotedScore = promotedScores.length
    ? direction === "lower"
      ? Math.min(...promotedScores)
      : Math.max(...promotedScores)
    : null;

  const currentRegressed = currentRound?.verdict === "revert" || currentRound?.verdict === "gate_fail" || currentRound?.verdict === "physics_fail";
  const met =
    targetScore !== null &&
    !currentRegressed &&
    attemptsLogged >= minAttempts &&
    bestPromotedScore !== null &&
    meetsTargetScore(bestPromotedScore, targetScore, direction);

  return {
    pass: met,
    bestPromotedScore,
    attemptsLogged,
    minAttempts,
    targetScore,
    direction,
  };
}
