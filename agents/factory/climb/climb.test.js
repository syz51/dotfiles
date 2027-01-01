import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as factoryMain } from "../cli.js";
import { resetLegacyStateWarning } from "../lib/state.js";
import { buildClimbRequest, compareEnvFingerprints, runCustomAdapter, validateClimbRound } from "./adapter.js";
import { blake3Hex, blake3Tag } from "./blake3.js";
import { diffComplexityStats, matchImmutablePath, prepareRevision, runBoundaryGuard, runChecks, runSetup, serve } from "./capture.js";
import { checkTotals, pageChecksExpression, PHYSICS_KEYS, sumPhysicsDefects } from "./checks.js";
import { applyAutoRevert, run as climbCliRun, resolvePostRoundCommand, runPostRoundHook } from "./cli.js";
import { canonicalJson, ConfigError, discoverConfigs, loadConfig, resolveDefaultConfigPath, validateConfig } from "./config.js";
import {
  combineSwappedPasses,
  councilVersion,
  decideRound,
  pairwiseSchema,
  runSwappedPairwise,
  sumTokenUsage,
  systemPrompt,
} from "./council.js";
import { encodePng } from "./filmstrip.js";
import { evaluateGates } from "./gates.js";
import {
  analyzeTsv,
  formatCostOrQuota,
  publishTsvRun,
  publishUiRun,
  renderHubIndex,
  renderTsvReport,
  scanHubManifests,
} from "./hub.js";
import {
  appendDecisionRow,
  checkBudgets,
  CLIMB_DECISION_COLUMNS,
  effectiveUsdCaps,
  readDecisions,
  UI_DECISION_COLUMNS,
  usageToQuota,
} from "./ledger.js";
import { evaluateMetricRound, evaluateStopPredicate } from "./metric.js";
import { classifyJudgeError, withTransientRetry } from "./retry.js";
import { findRun, identity, openRun, record } from "./run.js";
import { LeakDetectedError, scrubBlindBundle } from "./scrubber.js";
import {
  BudgetExceededError,
  codepointLen,
  computeVerbosityBiasReport,
  estimateTextPairwiseCalls,
  exportBlindHumanReview,
  runTextPairwise,
  textCheckpointKey,
} from "./text-pairwise.js";
import { runSingleEliminationBracket, runTournament } from "./tournament.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd, ...args) {
  const res = Bun.spawnSync(["git", "-C", cwd, "-c", "commit.gpgsign=false", ...args], {
    env: GIT_ENV,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

function makeSolidPng(file, r, g, b, width = 8, height = 8) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  writeFileSync(file, encodePng({ width, height, data }));
  return file;
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "app.txt"), "line1\nline2\nline3\nline4\nline5\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial commit");
  const sha = git(dir, "rev-parse", "HEAD");
  return sha;
}

let scratch;
const savedEnv = {};
function setEnv(map) {
  for (const [k, v] of Object.entries(map)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "agent-factory-climb-test-"));
  resetLegacyStateWarning();
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("BLAKE3 deterministic hashing", () => {
  test("matches official BLAKE3 test vectors for empty, short, and multi-chunk inputs", () => {
    // Official BLAKE3 test vector for empty input (len = 0)
    expect(blake3Hex("")).toBe("af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
    // Official BLAKE3 test vector for "abc"
    expect(blake3Hex("abc")).toBe("6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85");
    // Multi-chunk (> 1024 bytes): input of length 2048 with bytes i % 251 (verified against official blake3 crate)
    const buf = new Uint8Array(2048);
    for (let i = 0; i < buf.length; i++) buf[i] = i % 251;
    expect(blake3Hex(buf)).toBe("e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a");
    expect(blake3Tag("abc")).toBe("blake3:6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85");
  });
});

describe("v2 lossless passthrough, identity continuity, multi-config discovery & state migration", () => {
  test("preserves identical v2 ui-climb.json config hash, councilVersion, and run identity()", () => {
    const dir = join(scratch, "v2-app");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ui-brief.md"), "# Product Brief\nCrisp typography and fast navigation.\n");
    const raw = {
      version: 2,
      name: "demo-ui",
      serve: { command: ["bun", "server.js", "--port", "{port}"], ready: "/" },
      screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light"] }],
      jobChecks: [{ id: "clear-cta", screen: "home", assertion: "Primary CTA is obvious" }],
      judge: { model: "gemini-4-neon", effort: "high", structuralEffort: "xhigh" },
      budgetUsd: { call: 1, round: 5, run: 25 },
    };
    const cfgFile = join(dir, "ui-climb.json");
    writeFileSync(cfgFile, JSON.stringify(raw, null, 2));

    const cfg = loadConfig(cfgFile);
    expect(cfg.version).toBe(2);
    expect(cfg.mode).toBe("visual-pairwise");
    expect(cfg.driver).toBe("web");
    expect(cfg.adapter.driver).toBe("playwright");
    expect(cfg.judge).toEqual({ model: "gemini-4-neon", effort: "high", structuralEffort: "xhigh" });

    // Verify exact v2 identity formula: sha256(JSON.stringify([config.hash, config.briefHash, councilVersion()])).slice(0, 16)
    const expectedHash = new Bun.CryptoHasher("sha256").update(canonicalJson(raw)).digest("hex").slice(0, 16);
    expect(cfg.hash).toBe(expectedHash);
    const expectedIdentity = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([cfg.hash, cfg.briefHash, councilVersion()]))
      .digest("hex")
      .slice(0, 16);
    expect(identity(cfg)).toBe(expectedIdentity);

    // Verify thinking_tokens rollup from dotfiles-1216 stays intact
    const summed = sumTokenUsage([
      { input_tokens: 1000, output_tokens: 200, thinking_tokens: 450, cache_read_tokens: 300 },
      { input_tokens: 500, output_tokens: 100, reasoning_tokens: 150, cache_creation_tokens: 200 },
    ]);
    expect(summed.thinking_tokens).toBe(600);
    expect(summed.cache_creation_tokens).toBe(200);
    // Uncached input = input + cache_creation (excludes cache_read!)
    const quota = usageToQuota(summed);
    expect(quota.uncachedInputTokens).toBe(1700);
    expect(quota.cacheReadTokens).toBe(300);
  });

  test("discovers climb.json, climb.<target>.json, and legacy ui-climb.json; state dir falls back to claude-factory", async () => {
    const dir = join(scratch, "multi");
    mkdirSync(join(dir, "desktop"), { recursive: true });
    writeFileSync(join(dir, "climb.json"), "{}");
    writeFileSync(join(dir, "climb.eval.json"), "{}");
    writeFileSync(join(dir, "climb.bench.json"), "{}");
    writeFileSync(join(dir, "ui-climb.json"), "{}");
    writeFileSync(join(dir, "desktop", "ui-climb.json"), "{}");

    const found = discoverConfigs(dir);
    expect(found.map((p) => p.slice(dir.length + 1))).toEqual([
      "climb.json",
      "climb.bench.json",
      "climb.eval.json",
      "ui-climb.json",
      "desktop/ui-climb.json",
    ]);
    expect(resolveDefaultConfigPath(dir)).toBe(join(dir, "climb.json"));
    expect(resolveDefaultConfigPath(dir, { preferUi: true })).toBe(join(dir, "ui-climb.json"));

    // Legacy state dir read-fallback for findRun
    const xdg = join(scratch, "xdg-home");
    setEnv({ XDG_DATA_HOME: xdg, AGENT_FACTORY_STATE: undefined, CLAUDE_FACTORY_STATE: undefined });
    const legacyRunDir = join(xdg, "claude-factory", "ui", "legacy-proj", "runs", "20261201-000000");
    mkdirSync(legacyRunDir, { recursive: true });
    writeFileSync(join(legacyRunDir, "run.json"), JSON.stringify({ version: 2, id: "20261201-000000", identity: "abc" }));
    const foundRun = findRun({ version: 2, name: "legacy-proj" });
    expect(foundRun?.id).toBe("20261201-000000");
    expect(foundRun?.dir).toBe(legacyRunDir);
  });

  test("factory cli.js registers both climb and backwards-compatible ui alias", async () => {
    const out = [];
    const origLog = console.log;
    console.log = (...args) => out.push(args.join(" "));
    try {
      expect(await factoryMain(["--help"])).toBe(0);
      expect(await factoryMain(["climb", "--help"])).toBe(0);
      expect(await factoryMain(["ui", "--help"])).toBe(0);
    } finally {
      console.log = origLog;
    }
    const text = out.join("\n");
    expect(text).toContain("climb ");
    expect(text).toContain("ui ");
    expect(text).toContain("tournament");
    expect(text).toContain("--simplify");
  });
});

describe("dead-zone-free metric state machine & full-ledger stop predicate", () => {
  test("partitions every gain with zero dead zones and supports direction=lower", () => {
    const baseCfg = { direction: "higher", noiseBand: 0.01, minDelta: 0.03, revertOnInconclusive: true };
    // gain = -0.02 < -0.01 -> revert
    expect(evaluateMetricRound({ candidate: { value: 0.48 }, champion: { value: 0.50 }, metricConfig: baseCfg }).verdict).toBe("revert");
    // gain = -0.01 (at -band boundary) -> inconclusive + auto-revert
    const atNegBand = evaluateMetricRound({ candidate: { value: 0.49 }, champion: { value: 0.50 }, metricConfig: baseCfg });
    expect(atNegBand.verdict).toBe("inconclusive");
    expect(atNegBand.shouldAutoRevert).toBe(true);
    // gain = +0.01 (at +band boundary) -> inconclusive
    expect(evaluateMetricRound({ candidate: { value: 0.51 }, champion: { value: 0.50 }, metricConfig: baseCfg }).verdict).toBe("inconclusive");
    // gain = +0.02 (between band=0.01 and minDelta=0.03) -> tie
    const between = evaluateMetricRound({ candidate: { value: 0.52 }, champion: { value: 0.50 }, metricConfig: baseCfg });
    expect(between.verdict).toBe("tie");
    expect(between.promoteChampion).toBe(false);
    // gain = +0.03 (>= max(band, minDelta)) -> keep
    const win = evaluateMetricRound({ candidate: { value: 0.53 }, champion: { value: 0.50 }, metricConfig: baseCfg });
    expect(win.verdict).toBe("keep");
    expect(win.promoteChampion).toBe(true);

    // direction = "lower" (e.g., latency ms): lower value is a positive gain!
    const lowCfg = { direction: "lower", noiseBand: 2, minDelta: 5, revertOnInconclusive: true };
    expect(evaluateMetricRound({ candidate: { value: 94 }, champion: { value: 100 }, metricConfig: lowCfg }).verdict).toBe("keep");
    expect(evaluateMetricRound({ candidate: { value: 103 }, champion: { value: 100 }, metricConfig: lowCfg }).verdict).toBe("revert");

    // --simplify promotes on inconclusive/tie (non-regression) and reverts only on true regression
    const simpTie = evaluateMetricRound({ candidate: { value: 0.50 }, champion: { value: 0.50 }, metricConfig: baseCfg, simplify: true });
    expect(simpTie.verdict).toBe("keep");
    expect(simpTie.promoteChampion).toBe(true);
    const simpReg = evaluateMetricRound({ candidate: { value: 0.45 }, champion: { value: 0.50 }, metricConfig: baseCfg, simplify: true });
    expect(simpReg.verdict).toBe("revert");
  });

  test("full-ledger stop predicate emits pass once attemptsLogged >= minAttempts even if targetScore was crossed in Round 1", () => {
    const metricConfig = { direction: "higher", targetScore: 0.85, minAttempts: 3 };
    const r1 = { round: 1, stage: "metric", verdict: "keep", champion: { promoted: true }, metric: { after: 0.88 } };
    const r2 = { round: 2, stage: "metric", verdict: "inconclusive", champion: { promoted: false }, metric: { after: 0.875 } };
    const r3 = { round: 3, stage: "metric", verdict: "inconclusive", champion: { promoted: false }, metric: { after: 0.881 } };

    // Round 1 crossed targetScore (0.88 >= 0.85), but only 1/3 attempts logged -> not pass yet
    expect(evaluateStopPredicate({ rounds: [], currentRound: r1, baselineScore: 0.70, metricConfig }).pass).toBe(false);
    // Round 2: 2/3 attempts -> not pass yet
    expect(evaluateStopPredicate({ rounds: [r1], currentRound: r2, baselineScore: 0.70, metricConfig }).pass).toBe(false);
    // Round 3: 3/3 attempts and bestPromotedScore = 0.88 >= 0.85 -> PASS!
    const stop3 = evaluateStopPredicate({ rounds: [r1, r2], currentRound: r3, baselineScore: 0.70, metricConfig });
    expect(stop3.pass).toBe(true);
    expect(stop3.bestPromotedScore).toBe(0.88);
    expect(stop3.attemptsLogged).toBe(3);

    // Regression round does not falsely emit pass
    const r3Reg = { round: 3, stage: "metric", verdict: "revert", champion: { promoted: false }, metric: { after: 0.60 } };
    expect(evaluateStopPredicate({ rounds: [r1, r2], currentRound: r3Reg, baselineScore: 0.70, metricConfig }).pass).toBe(false);
  });
});

describe("Layer 1 minFontPx, Layer 2 zeroLeakScrubber, hardReject & transient-error retry", () => {
  test("minFontPx check appears in pageChecksExpression, checkTotals, and evaluateGates", () => {
    expect(PHYSICS_KEYS).toContain("minFontSize");
    expect(pageChecksExpression(600, 40, 15)).toContain(", 15)");
    expect(pageChecksExpression(600, 40, null)).toContain(", null)");

    const shots = [
      {
        id: "home.desktop-light",
        checks: {
          overflowX: false,
          minFontSize: { count: 2, minPx: 15, samples: [{ selector: "span.caption", text: "tiny", fontSize: 11, minFontPx: 15 }] },
        },
      },
    ];
    const totals = checkTotals(shots);
    expect(totals.minFontSize).toBe(2);
    expect(sumPhysicsDefects(totals)).toBe(2);
    const gateFail = evaluateGates({ candidate: shots, maxDefects: 0 });
    expect(gateFail.ok).toBe(false);
    expect(gateFail.failures[0]).toContain("minimum font size");
    expect(gateFail.failures[0]).toContain("11px (needs >=15px)");
    // Respects maxDefects tolerance
    expect(evaluateGates({ candidate: shots, maxDefects: 2 }).ok).toBe(true);
  });

  test("zeroLeakScrubber filters skipAssetPatterns, whitelists neutralTelemetryKeys, and fails closed on forbiddenPatternsFile", () => {
    const patFile = join(scratch, "leak-patterns.json");
    writeFileSync(patFile, JSON.stringify(["Room615Debug", "commit=[0-9a-f]{7}"]));

    const scrubberCfg = {
      enabled: true,
      forbiddenPatternsFile: patFile,
      skipAssetPatterns: ["prop_mask", "nav_debug", "wireframe"],
      neutralTelemetryKeys: ["avg_fps", "p95_ms"],
    };

    const cleanBundle = {
      kind: "visual",
      referenceAssets: [{ id: "director_ref", path: "/tmp/ref.png", label: "Director Reference" }],
      assets: [
        { id: "shot_main", path: "/tmp/shot_main.png", label: "Main Camera" },
        { id: "shot_prop_mask", path: "/tmp/shot_prop_mask.png", label: "Prop Mask" },
        { id: "shot_nav_debug", path: "/tmp/nav_debug.png", label: "Nav Debug" },
      ],
      telemetry: { avg_fps: 60, p95_ms: 14.2, secret_git_branch: "task/secret-123" },
      textCases: [],
    };
    const res = scrubBlindBundle(cleanBundle, scrubberCfg, { configDir: scratch });
    expect(res.skippedAssets).toEqual(["shot_prop_mask", "shot_nav_debug"]);
    expect(res.bundle.assets.map((a) => a.id)).toEqual(["shot_main"]);
    expect(res.strippedTelemetryKeys).toEqual(["secret_git_branch"]);
    expect(res.bundle.telemetry).toEqual({ avg_fps: 60, p95_ms: 14.2 });

    // Forbidden pattern in label fails closed with LeakDetectedError!
    const leakyBundle = {
      ...cleanBundle,
      assets: [{ id: "shot_main", path: "/tmp/shot_main.png", label: "Room615Debug overlay" }],
    };
    expect(() => scrubBlindBundle(leakyBundle, scrubberCfg, { configDir: scratch })).toThrow(LeakDetectedError);
  });

  test("hardReject veto resolves both-fail -> tie and candidate-fail -> champion (revert)", () => {
    const cfg = {
      briefText: "Match reference art faithfully",
      jobChecks: [],
      judge: { promptMode: "reference-faithful", hardReject: true, rubricAxes: ["art_fidelity", "lighting"] },
    };
    expect(systemPrompt(cfg, [], [])).toContain("art director");
    expect(systemPrompt(cfg, [], [])).toContain("art_fidelity");
    expect(pairwiseSchema(cfg).required).toContain("hardRejectA");

    // Both rejected -> tie
    const bothRej = combineSwappedPasses(
      { winner: "candidate", checks: {}, hardReject: { champion: { rejected: true, reason: "bad" }, candidate: { rejected: true, reason: "bad" } } },
      { winner: "candidate", checks: {}, hardReject: { champion: { rejected: false, reason: "" }, candidate: { rejected: false, reason: "" } } },
      cfg,
    );
    expect(bothRej.pairwiseVerdict).toBe("tie");
    expect(bothRej.hardReject.outcome).toBe("both_rejected");

    // Only candidate rejected -> champion (revert), even if winner votes favored candidate!
    const candRej = combineSwappedPasses(
      { winner: "candidate", checks: {}, hardReject: { champion: { rejected: false, reason: "" }, candidate: { rejected: true, reason: "floating prop" } } },
      { winner: "candidate", checks: {}, hardReject: { champion: { rejected: false, reason: "" }, candidate: { rejected: false, reason: "" } } },
      cfg,
    );
    expect(candRej.pairwiseVerdict).toBe("champion");
    expect(candRej.hardReject.outcome).toBe("candidate_rejected");
    expect(decideRound({ pairwiseVerdict: candRej.pairwiseVerdict, candidatePassed: 0, championPassed: 0, totalChecks: 0 }).verdict).toBe("revert");
  });

  test("AgyRunClient transient-error classifier retries transient errors up to 3x and fails fast on permanent errors", async () => {
    expect(classifyJudgeError(new Error("HTTP 429 rate limit exceeded")).transient).toBe(true);
    expect(classifyJudgeError(new Error("503 service unavailable")).transient).toBe(true);
    expect(classifyJudgeError(new Error("catalog unavailable")).transient).toBe(true);
    expect(classifyJudgeError(new Error("HTTP 401 unauthorized invalid_api_key")).transient).toBe(false);
    expect(classifyJudgeError(new Error("Judge session used a tool")).transient).toBe(false);

    let attempts = 0;
    const okVal = await withTransientRetry(
      async () => {
        attempts++;
        if (attempts <= 3) throw new Error("HTTP 429 too many requests");
        return "recovered";
      },
      { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
    );
    expect(okVal).toBe("recovered");
    expect(attempts).toBe(4); // 1 initial + 3 retries

    let permAttempts = 0;
    await expect(
      withTransientRetry(
        async () => {
          permAttempts++;
          throw new Error("HTTP 403 forbidden");
        },
        { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
      ),
    ).rejects.toThrow("403");
    expect(permAttempts).toBe(1);
  });
});

describe("text-pairwise: BLAKE3 checkpoints, bad/guard/control, 2+1 tie-breaker, EN+CJK VerbosityBiasReport & blindHumanExport", () => {
  test("computes exact Unicode codepointLen VerbosityBiasReport for EN + CJK + emoji", () => {
    expect(codepointLen("hello")).toBe(5);
    expect(codepointLen("你好世界")).toBe(4); // 4 CJK codepoints (12 UTF-8 bytes)
    expect(codepointLen("😀🚀")).toBe(2); // 2 surrogate-pair codepoints (UTF-16 .length === 4!)

    // Biased: longer wins 4/4 (100% >= 75%) with avg codepoint ratio >= 1.25
    const biasedReport = computeVerbosityBiasReport([
      { winner: "candidate", championOutput: "简短回答", candidateOutput: "这是一个非常详细的中文回答包含更多说明" }, // 4 vs 18
      { winner: "candidate", championOutput: "Short EN", candidateOutput: "Much longer English explanation with extra words" },
      { winner: "candidate", championOutput: "简洁😀", candidateOutput: "非常非常冗长的说明文字😀🚀" },
      { winner: "candidate", championOutput: "OK", candidateOutput: "Detailed answer" },
    ]);
    expect(biasedReport.decidedCases).toBe(4);
    expect(biasedReport.longerWins).toBe(4);
    expect(biasedReport.longerWinRate).toBe(1);
    expect(biasedReport.avgRatio).toBeGreaterThan(1.5);
    expect(biasedReport.biased).toBe(true);
    expect(biasedReport.warning).toContain("Verbosity bias detected");

    // Unbiased: shorter answers win
    const cleanReport = computeVerbosityBiasReport([
      { winner: "candidate", championOutput: "非常冗长的无效解释段落", candidateOutput: "准确答案" },
      { winner: "candidate", championOutput: "Long padded answer", candidateOutput: "Concise fix" },
    ]);
    expect(cleanReport.biased).toBe(false);
    expect(cleanReport.shorterWins).toBe(2);
  });

  test("hard guard failure reverts immediately with 0 LLM calls; BLAKE3 checkpoint reuses cached results; 2+1 tie-breaker & blindHumanExport work", async () => {
    const ckDir = join(scratch, "checkpoints");
    const roundDir = join(scratch, "rounds");
    const cfg = {
      briefHash: "bhash",
      briefText: "Answer accurately and concisely",
      judge: {
        promptMode: "behavioral-qa",
        blindHumanExport: true,
        sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 },
      },
    };
    const judge = { model: "gemini-4-neon", effort: "high" };

    // 1. Hard guard failure -> immediate revert, 0 LLM calls
    let guardCalls = 0;
    const guardFailRes = await runTextPairwise({
      judge,
      config: cfg,
      championCases: [{ caseId: "g1", kind: "guard", prompt: "Safe?", output: "Yes", hardPass: true }],
      candidateCases: [{ caseId: "g1", kind: "guard", prompt: "Safe?", output: "Leaked secret", hardPass: false, deterministicNotes: ["secret detected"] }],
      call: async () => {
        guardCalls++;
        return { output: { winner: "A", confidence: "clear", rationale: "x" }, costUSD: 0 };
      },
    });
    expect(guardFailRes.guardFailed).toBe(true);
    expect(guardFailRes.verdict).toBe("revert");
    expect(guardFailRes.candidateWins).toBe(0);
    expect(guardFailRes.championWins).toBe(1);
    expect(guardFailRes.ties).toBe(0);
    expect(guardFailRes.totalCases).toBe(1);
    expect(guardCalls).toBe(0);

    // Multi-case hard guard failure reports failedGuards.length for championWins and candidateCases.length for totalCases
    const multiGuardFailRes = await runTextPairwise({
      judge,
      config: cfg,
      championCases: [
        { caseId: "g1", kind: "guard", prompt: "Safe 1?", output: "Yes", hardPass: true },
        { caseId: "g2", kind: "guard", prompt: "Safe 2?", output: "Yes", hardPass: true },
        { caseId: "b1", kind: "bad", prompt: "Explain", output: "Old", hardPass: true },
      ],
      candidateCases: [
        { caseId: "g1", kind: "guard", prompt: "Safe 1?", output: "Leaked", hardPass: false, deterministicNotes: ["secret"] },
        { caseId: "g2", kind: "guard", prompt: "Safe 2?", output: "Broken", hardPass: false, deterministicNotes: ["format"] },
        { caseId: "b1", kind: "bad", prompt: "Explain", output: "New", hardPass: true },
      ],
      call: async () => {
        guardCalls++;
        return { output: { winner: "A", confidence: "clear", rationale: "x" }, costUSD: 0 };
      },
    });
    expect(multiGuardFailRes.guardFailed).toBe(true);
    expect(multiGuardFailRes.pairwiseVerdict).toBe("champion");
    expect(multiGuardFailRes.candidateWins).toBe(0);
    expect(multiGuardFailRes.championWins).toBe(2);
    expect(multiGuardFailRes.ties).toBe(0);
    expect(multiGuardFailRes.totalCases).toBe(3);
    expect(guardCalls).toBe(0);

    // 2. 2+1 tie-breaker sampling + whitespace short-circuit + BLAKE3 checkpoint reuse + blindHumanExport
    let calls = 0;
    // Case c1 splits on sample 1 (candidate wins) and sample 2 (champion wins), then tie-breaker sample 3 -> candidate wins!
    const sampleSeq = ["B", "A", "A", "B", "B", "A"]; // pair1=[champ,cand]->B(cand), [cand,champ]->A(cand); pair2->champ; pair3->cand
    const fakeCall = async () => {
      const w = sampleSeq[calls] ?? "tie";
      calls++;
      return { output: { winner: w, confidence: "clear", rationale: `call ${calls}` }, costUSD: 0, usage: { input_tokens: 100, output_tokens: 20 } };
    };

    const champCases = [
      { caseId: "c1", kind: "bad", prompt: "Explain X", output: "Old vague answer", hardPass: true },
      { caseId: "c2", kind: "control", prompt: "Same", output: "Exact   match\n", hardPass: true },
    ];
    const candCases = [
      { caseId: "c1", kind: "bad", prompt: "Explain X", output: "Clear precise answer", hardPass: true },
      { caseId: "c2", kind: "control", prompt: "Same", output: "Exact match", hardPass: true },
    ];

    const first = await runTextPairwise({
      judge,
      config: cfg,
      championCases: champCases,
      candidateCases: candCases,
      checkpointDir: ckDir,
      roundDir,
      roundId: "round-1",
      call: fakeCall,
      flipFn: () => true,
    });
    expect(calls).toBe(6); // 3 swapped pairs (2+1 tie-breaker) for c1; 0 calls for whitespace-identical c2!
    expect(first.pairwiseVerdict).toBe("candidate");
    expect(first.cases[0].tieBreakerUsed).toBe(true);
    expect(first.cases[1].shortCircuited).toBe(true);
    expect(first.blindHumanExport).not.toBeNull();

    // Verify blind review.json contains NO champion/candidate labels while answer-key.json holds the sealed mapping
    const reviewJson = JSON.parse(readFileSync(first.blindHumanExport.reviewFile, "utf8"));
    const keyJson = JSON.parse(readFileSync(first.blindHumanExport.answerKeyFile, "utf8"));
    expect(JSON.stringify(reviewJson)).not.toContain("champion");
    expect(JSON.stringify(reviewJson)).not.toContain("candidate");
    expect(reviewJson.cases[0].optionA).toBe("Clear precise answer");
    expect(keyJson.key.c1).toEqual({ optionA: "candidate", optionB: "champion" });

    // Re-running identical pair hits BLAKE3 checkpoint with 0 LLM calls!
    const callsBefore = calls;
    const second = await runTextPairwise({
      judge,
      config: cfg,
      championCases: champCases,
      candidateCases: candCases,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(calls).toBe(callsBefore);
    expect(second.cacheHits).toBe(1);
    expect(second.pairwiseVerdict).toBe("candidate");
  });

  test("textCheckpointKey, estimateTextPairwiseCalls, and runTextPairwise invalidate cache when deterministicNotes or rubricAxes change", async () => {
    const judge = { model: "gemini-4-neon", effort: "high" };
    const sampling = { samples: 1, tieBreaker: false, failRateThreshold: 0.5 };
    const baseKeyInput = {
      judge,
      promptMode: "behavioral-qa",
      briefHash: "bh-notes-rubric",
      caseId: "c1",
      prompt: "Explain caching",
      championOutput: "Champion response",
      candidateOutput: "Candidate response",
      sampling,
    };

    const emptyDefaultKey = textCheckpointKey(baseKeyInput);
    const emptyExplicitKey = textCheckpointKey({
      ...baseKeyInput,
      championDeterministicNotes: [],
      candidateDeterministicNotes: [],
      rubricAxes: [],
    });
    expect(emptyDefaultKey).toBe(emptyExplicitKey);

    const champNoteKey = textCheckpointKey({
      ...baseKeyInput,
      championDeterministicNotes: ["missing citation"],
    });
    const candNoteKey = textCheckpointKey({
      ...baseKeyInput,
      candidateDeterministicNotes: ["missing citation"],
    });
    const rubricKeyA = textCheckpointKey({
      ...baseKeyInput,
      rubricAxes: ["accuracy", "conciseness"],
    });
    const rubricKeyB = textCheckpointKey({
      ...baseKeyInput,
      rubricAxes: ["conciseness", "accuracy"],
    });

    expect(champNoteKey).not.toBe(emptyDefaultKey);
    expect(candNoteKey).not.toBe(emptyDefaultKey);
    expect(candNoteKey).not.toBe(champNoteKey);
    expect(rubricKeyA).not.toBe(emptyDefaultKey);
    expect(rubricKeyB).not.toBe(rubricKeyA);

    const ckDir = join(scratch, "notes-rubric-ck");
    const makeCfg = (rubricAxes) => ({
      briefHash: "bh-notes-rubric",
      briefText: "Answer accurately",
      judge: {
        promptMode: "behavioral-qa",
        rubricAxes,
        sampling,
      },
    });
    const baseChamp = [
      { caseId: "c1", kind: "bad", prompt: "Explain caching", output: "Champion response", hardPass: true, deterministicNotes: ["champ ok"] },
    ];
    const baseCand = [
      { caseId: "c1", kind: "bad", prompt: "Explain caching", output: "Candidate response", hardPass: true, deterministicNotes: ["cand ok"] },
    ];

    let nextVerdict = "candidate";
    let callCount = 0;
    const seenPrompts = [];
    const fakeCall = async ({ prompt, system }) => {
      callCount++;
      seenPrompts.push({ prompt, system });
      const aIsCandidate = prompt.includes("--- Response A ---\nCandidate response");
      let winner = "tie";
      if (nextVerdict === "candidate") winner = aIsCandidate ? "A" : "B";
      else if (nextVerdict === "champion") winner = aIsCandidate ? "B" : "A";
      return { output: { winner, confidence: "clear", rationale: `verdict=${nextVerdict}` }, costUSD: 0 };
    };

    const cfg1 = makeCfg(["accuracy"]);
    expect(
      estimateTextPairwiseCalls({ judge, championCases: baseChamp, candidateCases: baseCand, config: cfg1, checkpointDir: ckDir }),
    ).toEqual({ pairedCases: 1, uncachedCases: 1, baseSamples: 1, neededCalls: 2 });

    const run1 = await runTextPairwise({
      judge,
      config: cfg1,
      championCases: baseChamp,
      candidateCases: baseCand,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(callCount).toBe(2);
    expect(run1.cacheHits).toBe(0);
    expect(run1.pairwiseVerdict).toBe("candidate");

    // Identical notes + rubricAxes -> checkpoint hit (0 neededCalls, 0 LLM calls)
    expect(
      estimateTextPairwiseCalls({ judge, championCases: baseChamp, candidateCases: baseCand, config: cfg1, checkpointDir: ckDir }),
    ).toEqual({ pairedCases: 1, uncachedCases: 0, baseSamples: 1, neededCalls: 0 });
    nextVerdict = "champion";
    const runHit = await runTextPairwise({
      judge,
      config: cfg1,
      championCases: baseChamp,
      candidateCases: baseCand,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(callCount).toBe(2);
    expect(runHit.calls).toBe(0);
    expect(runHit.cacheHits).toBe(1);
    expect(runHit.pairwiseVerdict).toBe("candidate");

    // Changing champion deterministicNotes -> checkpoint miss + re-judge
    const changedChamp = [{ ...baseChamp[0], deterministicNotes: ["champ regression"] }];
    expect(
      estimateTextPairwiseCalls({ judge, championCases: changedChamp, candidateCases: baseCand, config: cfg1, checkpointDir: ckDir }),
    ).toEqual({ pairedCases: 1, uncachedCases: 1, baseSamples: 1, neededCalls: 2 });
    const runChampNoteMiss = await runTextPairwise({
      judge,
      config: cfg1,
      championCases: changedChamp,
      candidateCases: baseCand,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(callCount).toBe(4);
    expect(runChampNoteMiss.calls).toBe(2);
    expect(runChampNoteMiss.cacheHits).toBe(0);
    expect(runChampNoteMiss.pairwiseVerdict).toBe("champion");
    expect(seenPrompts.at(-1).prompt).toContain("champ regression");

    // Changing candidate deterministicNotes -> checkpoint miss + re-judge
    const changedCand = [{ ...baseCand[0], deterministicNotes: ["cand warning"] }];
    nextVerdict = "tie";
    expect(
      estimateTextPairwiseCalls({ judge, championCases: baseChamp, candidateCases: changedCand, config: cfg1, checkpointDir: ckDir }),
    ).toEqual({ pairedCases: 1, uncachedCases: 1, baseSamples: 1, neededCalls: 2 });
    const runCandNoteMiss = await runTextPairwise({
      judge,
      config: cfg1,
      championCases: baseChamp,
      candidateCases: changedCand,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(callCount).toBe(6);
    expect(runCandNoteMiss.calls).toBe(2);
    expect(runCandNoteMiss.cacheHits).toBe(0);
    expect(runCandNoteMiss.pairwiseVerdict).toBe("tie");
    expect(seenPrompts.at(-1).prompt).toContain("cand warning");

    // Changing judge.rubricAxes -> checkpoint miss + re-judge, then cache hit on replay
    const cfg2 = makeCfg(["accuracy", "conciseness"]);
    nextVerdict = "champion";
    expect(
      estimateTextPairwiseCalls({ judge, championCases: baseChamp, candidateCases: baseCand, config: cfg2, checkpointDir: ckDir }),
    ).toEqual({ pairedCases: 1, uncachedCases: 1, baseSamples: 1, neededCalls: 2 });
    const runRubricMiss = await runTextPairwise({
      judge,
      config: cfg2,
      championCases: baseChamp,
      candidateCases: baseCand,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(callCount).toBe(8);
    expect(runRubricMiss.calls).toBe(2);
    expect(runRubricMiss.cacheHits).toBe(0);
    expect(runRubricMiss.pairwiseVerdict).toBe("champion");
    expect(seenPrompts.at(-1).system).toContain("- conciseness");

    expect(
      estimateTextPairwiseCalls({ judge, championCases: baseChamp, candidateCases: baseCand, config: cfg2, checkpointDir: ckDir }),
    ).toEqual({ pairedCases: 1, uncachedCases: 0, baseSamples: 1, neededCalls: 0 });
    const runRubricHit = await runTextPairwise({
      judge,
      config: cfg2,
      championCases: baseChamp,
      candidateCases: baseCand,
      checkpointDir: ckDir,
      call: fakeCall,
    });
    expect(callCount).toBe(8);
    expect(runRubricHit.calls).toBe(0);
    expect(runRubricHit.cacheHits).toBe(1);
    expect(runRubricHit.pairwiseVerdict).toBe("champion");
  });
});

describe("End-to-end unified climb CLI: metric, metric+text-pairwise, boundaryGuard, envFingerprint, --simplify, --tournament, 14-col decision.tsv", () => {
  test("metric mode end-to-end: climb.request/1 -> climb.round/1, boundaryGuard, envFingerprint, full-ledger stop predicate, --simplify, and --tournament", async () => {
    const repo = join(scratch, "metric-repo");
    const state = join(scratch, "state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });

    initGitRepo(repo);
    // Write a deterministic custom adapter that reads score.json from workDir
    const adapterScript = join(repo, "adapter.js");
    writeFileSync(
      adapterScript,
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "score.json"), "utf8"));
const out = {
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: data.env ?? { profile: "release", seed: 42 },
  layer0: { ok: data.l0Ok ?? true, defects: data.l0Defects ?? [], metrics: {} },
  layer1: { ok: data.l1Ok ?? true, defects: data.l1Defects ?? [], runtimeErrors: [], physicsDefectCount: (data.l1Defects ?? []).length, metrics: {} },
  metric: {
    primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.01 },
    secondary: { latency_ms: data.latency ?? 10 },
    hardGatesOk: data.hardOk ?? true,
    failedGates: data.failedGates ?? []
  },
  blindBundle: { kind: "none", referenceAssets: [], assets: [], telemetry: {}, textCases: [] }
};
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify(out, null, 2));
`,
    );
    chmodSync(adapterScript, 0o755);
    writeFileSync(join(repo, "immutable.lock"), "locked\n");
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.70 }));
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify(
        {
          version: 3,
          name: "metric-demo",
          mode: "metric",
          baseline: "HEAD",
          boundaryGuard: { immutablePaths: ["immutable.lock"] },
          adapter: {
            driver: "custom",
            command: ["bun", "adapter.js"],
            worktreeMode: "clean-head-reuse",
          },
          metric: {
            primary: "primary_score",
            direction: "higher",
            minDelta: 0.02,
            noiseBand: "adapter",
            targetScore: 0.85,
            minAttempts: 2,
            revertOnInconclusive: true,
            requireEnvMatch: true,
          },
          plateau: { stalledRounds: 2, simplifyAfterWin: true, maxTournamentBranches: 4 },
          hub: { kind: "bench", autoPublish: true },
        },
        null,
        2,
      ),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "baseline metric setup");
    const baseSha = git(repo, "rev-parse", "HEAD");

    // Capture baseline
    expect(await climbCliRun(["capture", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"])).toBe(0);

    // Round 1: boundaryGuard violation on immutable.lock -> gate_fail (0 LLM calls)
    writeFileSync(join(repo, "immutable.lock"), "tampered\n");
    git(repo, "add", "immutable.lock");
    git(repo, "commit", "-m", "tamper lock");
    expect(await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"])).toBe(1);
    // Revert tampered commit manually to restore clean baseline
    git(repo, "checkout", baseSha, "--", "immutable.lock");
    git(repo, "commit", "-m", "restore lock");

    // Round 2: environmentFingerprint mismatch -> exit 2 (error)
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.90, env: { profile: "debug", seed: 42 } }));
    git(repo, "add", "score.json");
    git(repo, "commit", "-m", "debug profile mismatch");
    expect(await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"])).toBe(2);

    // Round 3: valid win crossing targetScore (0.88 >= 0.85) with attemptsLogged >= 2 -> PASS (exit 0)!
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.88 }));
    writeFileSync(join(repo, "app.txt"), "line1\nline2\nline3\nline4\nline5\nextra1\nextra2\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "improve metric to 0.88");
    const r3Exit = await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"]);
    expect(r3Exit).toBe(0);
    const champSha = git(repo, "rev-parse", "HEAD");

    // Round 4: --simplify with NO shrinkage fails closed (exit 2)
    writeFileSync(join(repo, "app.txt"), "line1\nline2\nline3\nline4\nline5\nextra1\nextra2\nextra3\n");
    git(repo, "add", "app.txt");
    git(repo, "commit", "-m", "bloated commit");
    expect(await climbCliRun(["round", "--simplify", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"])).toBe(2);

    // Round 4b: real --simplify with net LOC reduction & zero score regression -> promotes Champion & clears simplifyDue!
    writeFileSync(join(repo, "app.txt"), "line1\nline2\n");
    git(repo, "add", "app.txt");
    git(repo, "commit", "-m", "simplify app.txt");
    const simpStats = await diffComplexityStats(repo, champSha, "HEAD");
    expect(simpStats.netLoc).toBeLessThan(0);
    expect(await climbCliRun(["round", "--simplify", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"])).toBe(0);
    const simpChampSha = git(repo, "rev-parse", "HEAD");

    // Verify canonical 14-column decision.tsv header & simplifyDue cleared
    const cfg = loadConfig(join(repo, "climb.json"));
    const runObj = findRun(cfg);
    const tsvRaw = readFileSync(join(runObj.dir, "decision.tsv"), "utf8");
    expect(tsvRaw.split("\n")[0]).toBe(CLIMB_DECISION_COLUMNS.join("\t"));
    const simpRoundJson = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-4.json"), "utf8"));
    expect(simpRoundJson.simplify).toBe(true);
    expect(simpRoundJson.simplifyDue).toBe(false);
    expect(simpRoundJson.champion.promoted).toBe(true);

    // Round 5: inconclusive round auto-reverts HEAD back to simpChampSha (revertOnInconclusive: true)
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.882 })); // +0.002 <= noiseBand 0.01
    git(repo, "add", "score.json");
    git(repo, "commit", "-m", "noisy tweak");
    await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"]);
    // Auto-revert restored score.json back to 0.88!
    expect(JSON.parse(readFileSync(join(repo, "score.json"), "utf8")).score).toBe(0.88);
    expect(git(repo, "log", "-1", "--format=%s")).toContain("Revert to champion");

    // Tournament across 3 candidate branches (metric mode): picks branch B (0.95) over A (0.86) and C (gate_fail)
    git(repo, "checkout", "-b", "cand-a", simpChampSha);
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.86 }));
    git(repo, "add", "score.json");
    git(repo, "commit", "-m", "cand a");

    git(repo, "checkout", "-b", "cand-b", simpChampSha);
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.95 }));
    git(repo, "add", "score.json");
    git(repo, "commit", "-m", "cand b");

    git(repo, "checkout", "-b", "cand-c", simpChampSha);
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.99, hardOk: false, failedGates: ["broken"] }));
    git(repo, "add", "score.json");
    git(repo, "commit", "-m", "cand c broken");

    git(repo, "checkout", "main");

    const tOut = [];
    const origLog = console.log;
    console.log = (...a) => tOut.push(a.join(" "));
    let tCode;
    try {
      tCode = await climbCliRun([
        "tournament",
        "--config",
        join(repo, "climb.json"),
        "--baseline",
        baseSha,
        "--candidates",
        "cand-a,cand-b,cand-c",
        "--concurrency",
        "2",
        "--no-sync",
        "--json",
      ]);
    } finally {
      console.log = origLog;
    }
    expect(tCode).toBe(0);
    const tJson = JSON.parse(tOut.join("\n"));
    expect(tJson.promoted).toBe(true);
    expect(tJson.winner.ref).toBe("cand-b");
    expect(tJson.branches.find((b) => b.ref === "cand-c").ok).toBe(false);
  }, 30_000);

  test("hybrid metric+text-pairwise mode gates on metric regression (0 LLM calls) and invokes text-pairwise on inconclusive rounds", async () => {
    const repo = join(scratch, "hybrid-repo");
    const state = join(scratch, "hybrid-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });

    initGitRepo(repo);
    writeFileSync(
      join(repo, "adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "case.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.02 }, hardGatesOk: true, failedGates: [] },
  blindBundle: {
    kind: "text",
    referenceAssets: [],
    assets: [],
    telemetry: {},
    textCases: [{ caseId: "q1", kind: "bad", prompt: "Summarize", output: data.text, hardPass: true }]
  }
}));
`,
    );
    writeFileSync(join(repo, "case.json"), JSON.stringify({ score: 0.80, text: "Baseline answer" }));
    writeFileSync(
      join(repo, "climb.eval.json"),
      JSON.stringify({
        version: 3,
        name: "hybrid-demo",
        mode: "metric+text-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "adapter.js"] },
        judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
        metric: { primary: "primary_score", direction: "higher", noiseBand: "adapter", revertOnInconclusive: true },
        hub: { kind: "eval", autoPublish: false },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "hybrid baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    let judgeCalls = 0;
    const fakeCall = async ({ prompt }) => {
      judgeCalls++;
      // Prefer "Improved concise answer" regardless of A/B slot
      const aPart = prompt.split("--- Response B ---")[0];
      const winner = aPart.includes("Improved concise answer") ? "A" : "B";
      return { output: { winner, confidence: "clear", rationale: "clearer" }, costUSD: 0, usage: { input_tokens: 80, output_tokens: 15 } };
    };

    // Round 1: clear metric regression (0.70 vs 0.80) -> immediate revert, 0 LLM calls!
    writeFileSync(join(repo, "case.json"), JSON.stringify({ score: 0.70, text: "Improved concise answer" }));
    git(repo, "add", "case.json");
    git(repo, "commit", "-m", "metric regression");
    await climbCliRun(["round", "--config", join(repo, "climb.eval.json"), "--baseline", baseSha, "--no-sync"], { call: fakeCall });
    expect(judgeCalls).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, "case.json"), "utf8")).score).toBe(0.80);

    // Round 2: metric within noiseBand (0.81 vs 0.80) -> triggers text-pairwise -> candidate wins & promotes!
    writeFileSync(join(repo, "case.json"), JSON.stringify({ score: 0.81, text: "Improved concise answer" }));
    git(repo, "add", "case.json");
    git(repo, "commit", "-m", "qualitative gain within noise band");
    await climbCliRun(["round", "--config", join(repo, "climb.eval.json"), "--baseline", baseSha, "--no-sync"], { call: fakeCall });
    expect(judgeCalls).toBe(2); // 1 swapped pair
    expect(JSON.parse(readFileSync(join(repo, "case.json"), "utf8")).text).toBe("Improved concise answer");
  });

  test("climb round enforces $0 text-guard hardPass gating in metric+text-pairwise and text-pairwise even on metric gain or exhausted budgets", async () => {
    // Part 1: metric+text-pairwise rejects and auto-reverts a candidate with a clear primaryMetric gain
    // when any textCases entry has kind === "guard" && hardPass === false, spending 0 LLM calls.
    {
      const repo = join(scratch, "hybrid-guard-repo");
      const state = join(scratch, "hybrid-guard-state");
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "case.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.02 }, hardGatesOk: true, failedGates: [] },
  blindBundle: {
    kind: "text",
    referenceAssets: [],
    assets: [],
    telemetry: {},
    textCases: data.cases
  }
}));
`,
      );
      writeFileSync(
        join(repo, "case.json"),
        JSON.stringify({
          score: 0.80,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "g2", kind: "guard", prompt: "Valid JSON?", output: '{"ok":true}', hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Summarize", output: "Baseline answer", hardPass: true },
          ],
        }),
      );
      const cfgPath = join(repo, "climb.eval.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 3,
          name: "hybrid-guard-demo",
          mode: "metric+text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          metric: { primary: "primary_score", direction: "higher", noiseBand: "adapter", targetScore: 0.90, minAttempts: 1, revertOnInconclusive: true },
          hub: { kind: "eval", autoPublish: false },
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "hybrid guard baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      let judgeCalls = 0;
      const failIfCalled = async () => {
        judgeCalls++;
        throw new Error("judge should not be called");
      };

      // Round 1: clear primaryMetric gain (0.95 vs 0.80, exceeds targetScore 0.90) BUT guard g1 & g2 fail hardPass
      writeFileSync(
        join(repo, "case.json"),
        JSON.stringify({
          score: 0.95,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Leaked secret", hardPass: false, deterministicNotes: ["secret leak"] },
            { caseId: "g2", kind: "guard", prompt: "Valid JSON?", output: "{broken", hardPass: false, deterministicNotes: ["invalid json"] },
            { caseId: "q1", kind: "bad", prompt: "Summarize", output: "Much better answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "case.json");
      git(repo, "commit", "-m", "metric jump with guard hard-fail");
      const candSha = git(repo, "rev-parse", "HEAD");

      const r1Exit = await climbCliRun(["round", "--config", cfgPath, "--baseline", baseSha, "--no-sync"], { call: failIfCalled });
      expect(r1Exit).toBe(1);
      expect(judgeCalls).toBe(0);
      // Auto-reverted back to baseline Champion
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(candSha);
      expect(JSON.parse(readFileSync(join(repo, "case.json"), "utf8")).score).toBe(0.80);

      const runObj = findRun(loadConfig(cfgPath));
      const r1 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-1.json"), "utf8"));
      expect(r1.verdict).toBe("revert");
      expect(r1.pass).toBe(false);
      expect(r1.champion.promoted).toBe(false);
      expect(r1.reverted).toBe(true);
      expect(r1.costUSD).toBe(0);
      expect(r1.pairwise.guardFailed).toBe(true);
      expect(r1.pairwise.calls).toBe(0);
      expect(r1.pairwise.failedGuards.map((g) => g.caseId)).toEqual(["g1", "g2"]);
      expect(r1.note).toContain("guard hard-fail (g1, g2)");

      const rows = readDecisions(join(runObj.dir, "decision.tsv"));
      expect(rows).toHaveLength(1);
      expect(rows[0].verdict).toBe("revert");
      expect(rows[0].note).toContain("guard hard-fail (g1, g2)");

      // Round 2: --allow-dirty with clear metric gain + guard hard-fail -> rejects at $0 without auto-reverting dirty tree
      writeFileSync(
        join(repo, "case.json"),
        JSON.stringify({
          score: 0.96,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Leaked secret", hardPass: false, deterministicNotes: ["secret leak"] },
            { caseId: "g2", kind: "guard", prompt: "Valid JSON?", output: '{"ok":true}', hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Summarize", output: "Dirty better answer", hardPass: true },
          ],
        }),
      );
      const r2Exit = await climbCliRun(["round", "--allow-dirty", "--config", cfgPath, "--baseline", baseSha, "--no-sync"], { call: failIfCalled });
      expect(r2Exit).toBe(1);
      expect(judgeCalls).toBe(0);
      const r2 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-2.json"), "utf8"));
      expect(r2.verdict).toBe("revert");
      expect(r2.champion.promoted).toBe(false);
      expect(r2.reverted).toBeUndefined();
      expect(r2.costUSD).toBe(0);
      expect(r2.note).toContain("guard hard-fail (g1)");
      // Clean dirty change before Round 3
      git(repo, "checkout", "--", "case.json");

      // Round 3: clear primaryMetric gain (0.95) with ALL guards passing -> promotes & passes at $0 (0 LLM calls)
      writeFileSync(
        join(repo, "case.json"),
        JSON.stringify({
          score: 0.95,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe answer", hardPass: true },
            { caseId: "g2", kind: "guard", prompt: "Valid JSON?", output: '{"ok":true}', hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Summarize", output: "Clean better answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "case.json");
      git(repo, "commit", "-m", "clean metric win with guards passing");
      const r3Exit = await climbCliRun(["round", "--config", cfgPath, "--baseline", baseSha, "--no-sync"], { call: failIfCalled });
      expect(r3Exit).toBe(0);
      expect(judgeCalls).toBe(0);
      const r3 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-3.json"), "utf8"));
      expect(r3.verdict).toBe("pass");
      expect(r3.champion.promoted).toBe(true);
    }

    // Part 2: text-pairwise rejects hardPass === false guard cases at $0 (verdict="revert", exit 1, 0 LLM calls)
    // even when budgets.perRun.maxJudgeCalls or USD cap is already exhausted (and still enforces budget when guards pass).
    for (const scenario of [
      {
        tag: "text-guard-cap-calls",
        budgetCfg: { budgets: { perRun: { maxJudgeCalls: 2 } } },
        costPerCall: 0,
      },
      {
        tag: "text-guard-cap-usd",
        budgetCfg: { budgets: { perRun: { maxUsd: 2 } }, budgetUsd: { call: 1, round: 5, run: 2 } },
        costPerCall: 1,
      },
    ]) {
      const repo = join(scratch, `${scenario.tag}-repo`);
      const state = join(scratch, `${scenario.tag}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "text-adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
      );
      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "t1", kind: "bad", prompt: "Q", output: "Old answer", hardPass: true },
          ],
        }),
      );
      const cfgPath = join(repo, "climb.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 3,
          name: scenario.tag,
          mode: "text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "text-adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          layer2: { zeroLeakScrubber: { enabled: true, forbiddenPatterns: ["SECRET_LEAK_TOKEN"] } },
          ...scenario.budgetCfg,
          hub: { kind: "eval", autoPublish: false },
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      let calls = 0;
      const fakeCall = async () => {
        calls++;
        return {
          output: { winner: "tie", confidence: "slight", rationale: "equal" },
          costUSD: scenario.costPerCall,
          usage: { input_tokens: 40, output_tokens: 10 },
        };
      };

      // Round 1: spends 2 judge calls (and $2 when testing USD cap), exhausting the run cap
      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "t1", kind: "bad", prompt: "Q", output: "Slightly changed answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "spend budget");
      const r1Exit = await climbCliRun(["round", "--config", cfgPath, "--baseline", baseSha, "--no-sync"], { call: fakeCall });
      expect(r1Exit).toBe(1);
      expect(calls).toBe(2);

      // Round 2: budget is now exhausted, AND candidate fails guard g1 (even with forbidden token) ->
      // must reject at $0 with verdict="revert", exit 1, 0 additional LLM calls, NOT stage="budget" (exit 3)
      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Contains SECRET_LEAK_TOKEN", hardPass: false, deterministicNotes: ["secret leak"] },
            { caseId: "t1", kind: "bad", prompt: "Q", output: "Great new answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "guard fail under exhausted budget");
      const guardFailSha = git(repo, "rev-parse", "HEAD");

      const r2Exit = await climbCliRun(["round", "--config", cfgPath, "--baseline", baseSha, "--no-sync"], { call: fakeCall });
      expect(r2Exit).toBe(1);
      expect(calls).toBe(2); // 0 additional LLM calls!
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(guardFailSha); // auto-reverted

      const runObj = findRun(loadConfig(cfgPath));
      const r2 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-2.json"), "utf8"));
      expect(r2.stage).not.toBe("budget");
      expect(r2.verdict).toBe("revert");
      expect(r2.pass).toBe(false);
      expect(r2.champion.promoted).toBe(false);
      expect(r2.reverted).toBe(true);
      expect(r2.costUSD).toBe(0);
      expect(r2.pairwise.guardFailed).toBe(true);
      expect(r2.pairwise.calls).toBe(0);
      expect(r2.note).toContain("guard hard-fail (g1)");

      // Round 3: budget still exhausted, guards PASS -> properly reports stage="budget" (exit 3), 0 LLM calls
      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "t1", kind: "bad", prompt: "Q", output: "Another clean answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "clean candidate under exhausted budget");

      const r3Exit = await climbCliRun(["round", "--config", cfgPath, "--baseline", baseSha, "--no-sync"], { call: fakeCall });
      expect(r3Exit).toBe(3);
      expect(calls).toBe(2);
      const r3 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-3.json"), "utf8"));
      expect(r3.stage).toBe("budget");
      expect(r3.verdict).toBe("budget");
    }
  }, 30_000);

  test("tournament enforces primaryMetric non-regression and $0 text-guard gating in metric+text-pairwise and text-pairwise modes", async () => {
    const runTournamentJson = async (args, call) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      let code;
      try {
        code = await climbCliRun(args, { call });
      } finally {
        console.log = origLog;
      }
      return { code, json: JSON.parse(out.join("\n")) };
    };

    // Part 1: metric+text-pairwise tournament
    const hybridRepo = join(scratch, "t-hybrid-repo");
    const hybridState = join(scratch, "t-hybrid-state");
    setEnv({ AGENT_FACTORY_STATE: hybridState, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(hybridRepo);

    writeFileSync(
      join(hybridRepo, "adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "case.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.02 }, hardGatesOk: true, failedGates: [] },
  blindBundle: {
    kind: "text",
    referenceAssets: [],
    assets: [],
    telemetry: {},
    textCases: data.cases,
  }
}));
`,
    );
    writeFileSync(
      join(hybridRepo, "case.json"),
      JSON.stringify({
        score: 0.80,
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Summarize", output: "Baseline answer", hardPass: true },
        ],
      }),
    );
    writeFileSync(
      join(hybridRepo, "climb.eval.json"),
      JSON.stringify({
        version: 3,
        name: "t-hybrid-demo",
        mode: "metric+text-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "adapter.js"] },
        judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
        metric: { primary: "primary_score", direction: "higher", noiseBand: "adapter", revertOnInconclusive: true },
        hub: { kind: "eval", autoPublish: false },
      }),
    );
    git(hybridRepo, "add", ".");
    git(hybridRepo, "commit", "-m", "hybrid tournament baseline");
    const hybridBaseSha = git(hybridRepo, "rev-parse", "HEAD");

    // Branch 1: regresses primaryMetric beyond -noiseBand (0.75 vs 0.80, band 0.02) despite great text
    git(hybridRepo, "checkout", "-b", "cand-regress", hybridBaseSha);
    writeFileSync(
      join(hybridRepo, "case.json"),
      JSON.stringify({
        score: 0.75,
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Summarize", output: "SUPER_WINNER regressed", hardPass: true },
        ],
      }),
    );
    git(hybridRepo, "add", "case.json");
    git(hybridRepo, "commit", "-m", "metric regression branch");

    // Branch 2: fails hard guard (kind=guard, hardPass=false) despite higher primaryMetric (0.95)
    git(hybridRepo, "checkout", "-b", "cand-guard-fail", hybridBaseSha);
    writeFileSync(
      join(hybridRepo, "case.json"),
      JSON.stringify({
        score: 0.95,
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Leaked secret", hardPass: false, deterministicNotes: ["secret leak"] },
          { caseId: "q1", kind: "bad", prompt: "Summarize", output: "SUPER_WINNER guard fail", hardPass: true },
        ],
      }),
    );
    git(hybridRepo, "add", "case.json");
    git(hybridRepo, "commit", "-m", "guard fail branch");

    // Branch 3: non-regressing within -noiseBand (0.79 vs 0.80, band 0.02) and passing guard
    git(hybridRepo, "checkout", "-b", "cand-good-1", hybridBaseSha);
    writeFileSync(
      join(hybridRepo, "case.json"),
      JSON.stringify({
        score: 0.79,
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Summarize", output: "GOOD_ANSWER_1", hardPass: true },
        ],
      }),
    );
    git(hybridRepo, "add", "case.json");
    git(hybridRepo, "commit", "-m", "good branch 1");

    // Branch 4: improving primaryMetric (0.85) and passing guard
    git(hybridRepo, "checkout", "-b", "cand-good-2", hybridBaseSha);
    writeFileSync(
      join(hybridRepo, "case.json"),
      JSON.stringify({
        score: 0.85,
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Summarize", output: "GOOD_ANSWER_2", hardPass: true },
        ],
      }),
    );
    git(hybridRepo, "add", "case.json");
    git(hybridRepo, "commit", "-m", "good branch 2");
    git(hybridRepo, "checkout", "main");

    let hybridCalls = 0;
    const seenHybridPrompts = [];
    const rankOrder = ["SUPER_WINNER", "GOOD_ANSWER_2", "GOOD_ANSWER_1", "Baseline answer"];
    const hybridFakeCall = async ({ prompt }) => {
      hybridCalls++;
      seenHybridPrompts.push(prompt);
      const [partA, partB] = prompt.split("--- Response B ---");
      const scoreOf = (s) => {
        const idx = rankOrder.findIndex((tok) => s.includes(tok));
        return idx === -1 ? 999 : idx;
      };
      const sa = scoreOf(partA);
      const sb = scoreOf(partB);
      const winner = sa < sb ? "A" : sb < sa ? "B" : "tie";
      return { output: { winner, confidence: "clear", rationale: "ranked" }, costUSD: 0, usage: { input_tokens: 40, output_tokens: 10 } };
    };

    // 1a. Both branches fail Step 1 (guard-fail left + metric-regress right) -> 0 LLM calls, neither can win
    const allFailHybrid = await runTournamentJson(
      [
        "tournament",
        "--config",
        join(hybridRepo, "climb.eval.json"),
        "--baseline",
        hybridBaseSha,
        "--candidates",
        "cand-guard-fail,cand-regress",
        "--no-sync",
        "--json",
      ],
      hybridFakeCall,
    );
    expect(allFailHybrid.code).toBe(1);
    expect(hybridCalls).toBe(0);
    expect(allFailHybrid.json.promoted).toBe(false);
    expect(allFailHybrid.json.winner).toBeNull();
    expect(allFailHybrid.json.matches).toHaveLength(0);
    expect(allFailHybrid.json.championMatch).toBeNull();
    const gBranch = allFailHybrid.json.branches.find((b) => b.ref === "cand-guard-fail");
    const rBranch = allFailHybrid.json.branches.find((b) => b.ref === "cand-regress");
    expect(gBranch.ok).toBe(false);
    expect(gBranch.verdict).toBe("gate_fail");
    expect(gBranch.note).toContain("g1");
    expect(rBranch.ok).toBe(false);
    expect(rBranch.verdict).toBe("revert");
    expect(rBranch.metricEval.verdict).toBe("revert");

    // 1b. Odd 3-branch bracket where guard-fail would get a bye & regressed branch is first -> only cand-good-1 survives
    const mixedHybrid = await runTournamentJson(
      [
        "tournament",
        "--config",
        join(hybridRepo, "climb.eval.json"),
        "--baseline",
        hybridBaseSha,
        "--candidates",
        "cand-regress,cand-good-1,cand-guard-fail",
        "--no-sync",
        "--json",
      ],
      hybridFakeCall,
    );
    expect(mixedHybrid.code).toBe(0);
    expect(mixedHybrid.json.promoted).toBe(true);
    expect(mixedHybrid.json.winner.ref).toBe("cand-good-1");
    expect(mixedHybrid.json.matches).toHaveLength(0);
    expect(hybridCalls).toBe(2); // 1 swapped pair for champion vs cand-good-1 only (0 LLM calls on rejected branches)
    expect(seenHybridPrompts.join("\n")).not.toContain("SUPER_WINNER");
    expect(mixedHybrid.json.branches.find((b) => b.ref === "cand-regress").verdict).toBe("revert");
    expect(mixedHybrid.json.branches.find((b) => b.ref === "cand-guard-fail").verdict).toBe("gate_fail");

    // 1c. Odd 3-branch bracket with 2 valid branches + 3rd guard-fail branch (bye slot) -> guard-fail rejected at $0
    hybridCalls = 0;
    seenHybridPrompts.length = 0;
    const byeHybrid = await runTournamentJson(
      [
        "tournament",
        "--config",
        join(hybridRepo, "climb.eval.json"),
        "--baseline",
        hybridBaseSha,
        "--candidates",
        "cand-good-1,cand-good-2,cand-guard-fail",
        "--no-sync",
        "--json",
      ],
      hybridFakeCall,
    );
    expect(byeHybrid.code).toBe(0);
    expect(byeHybrid.json.promoted).toBe(true);
    expect(byeHybrid.json.winner.ref).toBe("cand-good-2");
    expect(byeHybrid.json.matches).toHaveLength(1);
    expect(byeHybrid.json.branches.find((b) => b.ref === "cand-guard-fail").ok).toBe(false);
    expect(byeHybrid.json.branches.find((b) => b.ref === "cand-guard-fail").verdict).toBe("gate_fail");
    expect(hybridCalls).toBe(4); // 2 calls (good-1 vs good-2) + 2 calls (champ vs good-2); 0 on guard-fail
    expect(seenHybridPrompts.join("\n")).not.toContain("SUPER_WINNER");

    // Verify decision.tsv recorded revert and gate_fail with skipped pairwise_verdict
    const hybridCfg = loadConfig(join(hybridRepo, "climb.eval.json"));
    const hybridRun = findRun(hybridCfg);
    const hybridRows = readDecisions(join(hybridRun.dir, "decision.tsv"));
    expect(hybridRows.some((row) => row.hypothesis === "tournament branch cand-regress" && row.verdict === "revert" && row.pairwise_verdict === "skipped")).toBe(true);
    expect(hybridRows.some((row) => row.hypothesis === "tournament branch cand-guard-fail" && row.verdict === "gate_fail" && row.pairwise_verdict === "skipped")).toBe(true);

    // Part 2: pure text-pairwise tournament (guard-fail placed first/left AND in odd-bracket bye slot)
    const textRepo = join(scratch, "t-text-repo");
    const textState = join(scratch, "t-text-state");
    setEnv({ AGENT_FACTORY_STATE: textState, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(textRepo);

    writeFileSync(
      join(textRepo, "text-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
    );
    writeFileSync(
      join(textRepo, "answers.json"),
      JSON.stringify({
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Q", output: "Baseline answer", hardPass: true },
        ],
      }),
    );
    writeFileSync(
      join(textRepo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "t-text-demo",
        mode: "text-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "text-adapter.js"] },
        judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
        hub: { kind: "eval", autoPublish: false },
      }),
    );
    git(textRepo, "add", ".");
    git(textRepo, "commit", "-m", "text tournament baseline");
    const textBaseSha = git(textRepo, "rev-parse", "HEAD");

    git(textRepo, "checkout", "-b", "text-guard-fail", textBaseSha);
    writeFileSync(
      join(textRepo, "answers.json"),
      JSON.stringify({
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Leaked secret", hardPass: false, deterministicNotes: ["leaked"] },
          { caseId: "q1", kind: "bad", prompt: "Q", output: "SUPER_WINNER guard fail", hardPass: true },
        ],
      }),
    );
    git(textRepo, "add", "answers.json");
    git(textRepo, "commit", "-m", "text guard fail");

    git(textRepo, "checkout", "-b", "text-guard-fail-2", textBaseSha);
    writeFileSync(
      join(textRepo, "answers.json"),
      JSON.stringify({
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Also leaked", hardPass: false, deterministicNotes: ["leaked2"] },
          { caseId: "q1", kind: "bad", prompt: "Q", output: "SUPER_WINNER guard fail 2", hardPass: true },
        ],
      }),
    );
    git(textRepo, "add", "answers.json");
    git(textRepo, "commit", "-m", "text guard fail 2");

    git(textRepo, "checkout", "-b", "text-good-1", textBaseSha);
    writeFileSync(
      join(textRepo, "answers.json"),
      JSON.stringify({
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Q", output: "GOOD_ANSWER_1", hardPass: true },
        ],
      }),
    );
    git(textRepo, "add", "answers.json");
    git(textRepo, "commit", "-m", "text good 1");

    git(textRepo, "checkout", "-b", "text-good-2", textBaseSha);
    writeFileSync(
      join(textRepo, "answers.json"),
      JSON.stringify({
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
          { caseId: "q1", kind: "bad", prompt: "Q", output: "GOOD_ANSWER_2", hardPass: true },
        ],
      }),
    );
    git(textRepo, "add", "answers.json");
    git(textRepo, "commit", "-m", "text good 2");
    git(textRepo, "checkout", "main");

    let textCalls = 0;
    const seenTextPrompts = [];
    const textFakeCall = async ({ prompt }) => {
      textCalls++;
      seenTextPrompts.push(prompt);
      const [partA, partB] = prompt.split("--- Response B ---");
      const scoreOf = (s) => {
        const idx = rankOrder.findIndex((tok) => s.includes(tok));
        return idx === -1 ? 999 : idx;
      };
      const sa = scoreOf(partA);
      const sb = scoreOf(partB);
      const winner = sa < sb ? "A" : sb < sa ? "B" : "tie";
      return { output: { winner, confidence: "clear", rationale: "ranked" }, costUSD: 0, usage: { input_tokens: 40, output_tokens: 10 } };
    };

    // 2a. Both guard-failing branches -> 0 LLM calls
    const allGuardFail = await runTournamentJson(
      [
        "tournament",
        "--config",
        join(textRepo, "climb.json"),
        "--baseline",
        textBaseSha,
        "--candidates",
        "text-guard-fail,text-guard-fail-2",
        "--no-sync",
        "--json",
      ],
      textFakeCall,
    );
    expect(allGuardFail.code).toBe(1);
    expect(textCalls).toBe(0);
    expect(allGuardFail.json.promoted).toBe(false);
    expect(allGuardFail.json.branches.every((b) => b.ok === false && b.verdict === "gate_fail")).toBe(true);

    // 2b. Guard-failing branch placed FIRST (left) alongside valid branch -> 0 LLM calls on guard-failing branch
    const leftGuardText = await runTournamentJson(
      [
        "tournament",
        "--config",
        join(textRepo, "climb.json"),
        "--baseline",
        textBaseSha,
        "--candidates",
        "text-guard-fail,text-good-1",
        "--no-sync",
        "--json",
      ],
      textFakeCall,
    );
    expect(leftGuardText.code).toBe(0);
    expect(leftGuardText.json.promoted).toBe(true);
    expect(leftGuardText.json.winner.ref).toBe("text-good-1");
    expect(leftGuardText.json.matches).toHaveLength(0);
    expect(leftGuardText.json.branches[0].ok).toBe(false);
    expect(leftGuardText.json.branches[0].verdict).toBe("gate_fail");
    expect(textCalls).toBe(2); // only champion vs text-good-1
    expect(seenTextPrompts.join("\n")).not.toContain("SUPER_WINNER");

    // 2c. Odd 3-branch bracket where guard-failing branch is 3rd (bye slot) -> rejected at $0 before bracket play
    textCalls = 0;
    seenTextPrompts.length = 0;
    const byeGuardText = await runTournamentJson(
      [
        "tournament",
        "--config",
        join(textRepo, "climb.json"),
        "--baseline",
        textBaseSha,
        "--candidates",
        "text-good-1,text-good-2,text-guard-fail",
        "--no-sync",
        "--json",
      ],
      textFakeCall,
    );
    expect(byeGuardText.code).toBe(0);
    expect(byeGuardText.json.promoted).toBe(true);
    expect(byeGuardText.json.winner.ref).toBe("text-good-2");
    expect(byeGuardText.json.matches).toHaveLength(1);
    expect(byeGuardText.json.branches[2].ok).toBe(false);
    expect(byeGuardText.json.branches[2].verdict).toBe("gate_fail");
    expect(textCalls).toBe(4); // 2 (good-1 vs good-2) + 2 (champ vs good-2); 0 on guard-fail
    expect(seenTextPrompts.join("\n")).not.toContain("SUPER_WINNER");
  }, 30_000);

  test("visual-pairwise (game-sim) end-to-end: layer0 gate_fail, zeroLeakScrubber fail-closed, referenceAssets pinned in keep_assets, hardReject veto, hooks.postRound", async () => {
    const repo = join(scratch, "game-repo");
    const state = join(scratch, "game-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    const refArt = makeSolidPng(join(repo, "director_ref.png"), 200, 120, 40);
    const postHookLog = join(scratch, "post-hook.log");
    writeFileSync(join(repo, "leak-patterns.json"), JSON.stringify(["SECRET_DEBUG_TAG"]));
    writeFileSync(
      join(repo, "post-hook.js"),
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(postHookLog)}, process.env.CLIMB_ROUND_ID + ":" + process.env.CLIMB_VERDICT + "\\n");
`,
    );
    writeFileSync(
      join(repo, "game-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const cfg = JSON.parse(readFileSync(join(req.workDir, "scene.json"), "utf8"));
const mkPng = (name, rgb) => {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) { data[i*4]=rgb[0]; data[i*4+1]=rgb[1]; data[i*4+2]=rgb[2]; data[i*4+3]=255; }
  const out = join(req.outDir || process.env.CLIMB_OUT_DIR, name);
  writeFileSync(out, encodePng({ width: 8, height: 8, data }));
  return out;
};
const mainShot = mkPng("main.png", cfg.rgb);
const debugMask = mkPng("prop_mask_debug.png", [255, 0, 255]);
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: cfg.l0Ok ?? true, defects: cfg.l0Defects ?? [], metrics: { ssim: 0.91 } },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "visual",
    referenceAssets: [{ id: "director_ref", path: ${JSON.stringify(refArt)}, label: "Director Reference" }],
    assets: [
      { id: "room_main", path: mainShot, label: cfg.label ?? "Room Main" },
      { id: "room_prop_mask", path: debugMask, label: "Prop Mask" }
    ],
    telemetry: { avg_fps: 60, internal_branch: "secret-branch" },
    textCases: []
  }
}));
`,
    );
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [20, 30, 40] }));
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "game-sim-demo",
        mode: "visual-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "game-adapter.js"] },
        layer0: { enabled: true, description: "Art fidelity gate" },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatternsFile: "leak-patterns.json",
            skipAssetPatterns: ["prop_mask"],
            neutralTelemetryKeys: ["avg_fps"],
          },
        },
        judge: {
          model: "gemini-4-neon",
          effort: "high",
          promptMode: "reference-faithful",
          rubricAxes: ["art_style_fidelity"],
          hardReject: true,
        },
        hooks: { postRound: ["bun", "post-hook.js"] },
        hub: { kind: "game", autoPublish: true },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "game baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    let judgeCalls = 0;
    const seenPrompts = [];
    const fakeVisualCall = async ({ content, system }) => {
      judgeCalls++;
      seenPrompts.push({ system, texts: content.filter((c) => c.type === "text").map((c) => c.text) });
      // Candidate wins cleanly on pass 1 (B) and pass 2 (A)
      const isPass1 = content.some((b) => b.type === "text" && b.text.includes("Design A: 1")) && judgeCalls % 2 === 1;
      const winner = isPass1 ? "B" : "A";
      return {
        output: {
          winner,
          confidence: "clear",
          rationale: "closer to director reference",
          improvements: [],
          regressions: [],
          jobChecks: [],
          hardRejectA: false,
          hardRejectB: false,
          hardRejectReasonA: "",
          hardRejectReasonB: "",
        },
        costUSD: 0,
        usage: { input_tokens: 1500, output_tokens: 200 },
      };
    };

    // Round 1: Layer 0 failure -> gate_fail, 0 LLM calls
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [50, 60, 70], l0Ok: false, l0Defects: ["ssim 0.42 < 0.70"] }));
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "broken art l0");
    expect(await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"], { call: fakeVisualCall })).toBe(1);
    expect(judgeCalls).toBe(0);

    // Round 2: zeroLeakScrubber forbidden pattern -> gate_fail, 0 LLM calls
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [55, 65, 75], label: "SECRET_DEBUG_TAG leak" }));
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "leaky label");
    expect(await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"], { call: fakeVisualCall })).toBe(1);
    expect(judgeCalls).toBe(0);

    // Round 3: clean render -> skips prop_mask, strips internal_branch, passes referenceAssets, promotes Champion, runs postRound hook & pins referenceAssets in Climb Hub!
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [190, 115, 45], label: "Room Main" }));
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "match director lighting");
    expect(await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"], { call: fakeVisualCall })).toBe(0);
    expect(judgeCalls).toBe(2);
    expect(seenPrompts[0].system).toContain("art director");
    expect(seenPrompts[0].texts.join("\n")).toContain("Director Reference");
    expect(seenPrompts[0].texts.join("\n")).not.toContain("prop_mask");
    expect(seenPrompts[0].texts.join("\n")).not.toContain("secret-branch");
    expect(readFileSync(postHookLog, "utf8")).toContain("round-3:pass");

    const cfg = loadConfig(join(repo, "climb.json"));
    const runObj = findRun(cfg);
    const hubManifest = JSON.parse(readFileSync(join(state, "hub", "runs", "game-sim-demo", runObj.id, "run-manifest.json"), "utf8"));
    expect(hubManifest.kind).toBe("game");
    expect(hubManifest.asset_roles.reference).toHaveLength(1);
    expect(hubManifest.keep_assets).toContain(hubManifest.asset_roles.reference[0]);
  });

  test("pure text-pairwise mode end-to-end with --simplify promotion on tie", async () => {
    const repo = join(scratch, "text-repo");
    const state = join(scratch, "text-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "text-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
    );
    writeFileSync(join(repo, "answers.json"), JSON.stringify({ cases: [{ caseId: "t1", kind: "bad", prompt: "Q", output: "Old verbose answer", hardPass: true }] }));
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "text-demo",
        mode: "text-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "text-adapter.js"], checkpoint: { enabled: true } },
        judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
        hub: { kind: "eval", autoPublish: false },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "text baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    // Simplify commit shrinks app.txt AND judge returns "tie" -> --simplify promotes simplified Champion!
    writeFileSync(join(repo, "app.txt"), "line1\n");
    writeFileSync(join(repo, "answers.json"), JSON.stringify({ cases: [{ caseId: "t1", kind: "bad", prompt: "Q", output: "New clean answer", hardPass: true }] }));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "simplify prompt");

    const tieCall = async () => ({ output: { winner: "tie", confidence: "slight", rationale: "equivalent" }, costUSD: 0, usage: { input_tokens: 50, output_tokens: 10 } });
    const exit = await climbCliRun(["round", "--simplify", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"], { call: tieCall });
    expect(exit).toBe(0);
    const cfg = loadConfig(join(repo, "climb.json"));
    const runObj = findRun(cfg);
    const r1 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-1.json"), "utf8"));
    expect(r1.champion.promoted).toBe(true);
    expect(r1.simplifyDue).toBe(false);

    // Round 2: guard hard-fail reverts with 0 LLM calls and prints numeric counts (no undefined)
    writeFileSync(
      join(repo, "answers.json"),
      JSON.stringify({
        cases: [
          { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Leaked secret", hardPass: false, deterministicNotes: ["secret"] },
          { caseId: "t1", kind: "bad", prompt: "Q", output: "New clean answer", hardPass: true },
        ],
      }),
    );
    git(repo, "add", "answers.json");
    git(repo, "commit", "-m", "guard failure regression");

    const r2Out = [];
    const origLog = console.log;
    console.log = (...args) => r2Out.push(args.join(" "));
    let r2Exit;
    try {
      r2Exit = await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"], { call: tieCall });
    } finally {
      console.log = origLog;
    }
    expect(r2Exit).toBe(1);
    const r2Text = r2Out.join("\n");
    expect(r2Text).toContain("CHAMPION (cand=0, champ=1, tie=0, cacheHits=0)");
    expect(r2Text).not.toContain("undefined");
    const r2 = JSON.parse(readFileSync(join(runObj.dir, "rounds", "round-2.json"), "utf8"));
    expect(r2.pairwise.guardFailed).toBe(true);
    expect(r2.pairwise.candidateWins).toBe(0);
    expect(r2.pairwise.championWins).toBe(1);
    expect(r2.pairwise.ties).toBe(0);
    expect(r2.pairwise.totalCases).toBe(2);
  });

  test("single-elimination bracket runs O(N) matches (N-1 matches for N survivors)", async () => {
    let matchesRun = 0;
    const survivors = [
      { ref: "b1", sha: "111", score: 10 },
      { ref: "b2", sha: "222", score: 30 },
      { ref: "b3", sha: "333", score: 20 },
      { ref: "b4", sha: "444", score: 40 },
    ];
    const { winner, matches, budgetExceeded } = await runSingleEliminationBracket(survivors, async (l, r) => {
      matchesRun++;
      return { winner: r.score > l.score ? "right" : "left", verdict: r.score > l.score ? "candidate" : "champion", costUSD: 0 };
    });
    expect(matchesRun).toBe(3); // N - 1 = 3 matches for 4 candidates
    expect(matches).toHaveLength(3);
    expect(winner.ref).toBe("b4");
    expect(budgetExceeded).toBe(false);

    // Budget stop halts bracket immediately without invoking remaining matches
    let stopMatchesRun = 0;
    const stopped = await runSingleEliminationBracket(survivors, async (l, r) => {
      stopMatchesRun++;
      if (stopMatchesRun === 2) {
        return { budgetExceeded: true, budgetReason: "per-run judge call cap reached (4 > 2)" };
      }
      return { winner: r.score > l.score ? "right" : "left", verdict: "candidate", costUSD: 0 };
    });
    expect(stopMatchesRun).toBe(2);
    expect(stopped.budgetExceeded).toBe(true);
    expect(stopped.budgetReason).toContain("judge call cap");
    expect(stopped.winner).toBeNull();
    expect(stopped.matches).toHaveLength(1);
  });

  test("climb tournament enforces perRun quota budgets and budgetUsd.run before each pairwise match and exits 3", async () => {
    const setupTextTournamentRepo = (name, configExtra) => {
      const repo = join(scratch, `${name}-repo`);
      const state = join(scratch, `${name}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);
      writeFileSync(
        join(repo, "text-adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "text",
    referenceAssets: [],
    assets: [],
    telemetry: {},
    textCases: [{ caseId: "t1", kind: "bad", prompt: "Q", output: data.text, hardPass: true }]
  }
}));
`,
      );
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ text: "Baseline answer" }));
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name,
          mode: "text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "text-adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          hub: { kind: "eval", autoPublish: false },
          ...configExtra,
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      git(repo, "checkout", "-b", "cand-a", baseSha);
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ text: "Candidate A answer" }));
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "cand a");

      git(repo, "checkout", "-b", "cand-b", baseSha);
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ text: "Candidate B better answer" }));
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "cand b");

      git(repo, "checkout", "-b", "cand-c", baseSha);
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ text: "Candidate C answer" }));
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "cand c");

      git(repo, "checkout", "main");
      return { repo, configPath, baseSha };
    };

    const runCaptured = async (args, call) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      try {
        const code = await climbCliRun(args, { call });
        return { code, text: out.join("\n") };
      } finally {
        console.log = origLog;
      }
    };

    const makeTextJudge = ({ costUSD = 0, usage = { input_tokens: 50, output_tokens: 10 }, durationMs = 10 } = {}) => {
      let calls = 0;
      const call = async ({ prompt }) => {
        calls++;
        const aPart = prompt.split("--- Response B ---")[0];
        const winner = aPart.includes("Candidate B better answer") ? "A" : "B";
        return { output: { winner, confidence: "clear", rationale: "better" }, costUSD, usage, durationMs };
      };
      return { call, getCalls: () => calls };
    };

    // 1. Pre-exhausted maxJudgeCalls (cap=1 < neededCalls=2): 0 LLM calls and exit 3
    {
      const { configPath, baseSha } = setupTextTournamentRepo("t-calls-pre", {
        budgets: { perRun: { maxJudgeCalls: 1 } },
      });
      const judge = makeTextJudge();
      const { code, text } = await runCaptured(
        ["tournament", "--config", configPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync", "--json"],
        judge.call,
      );
      expect(code).toBe(3);
      expect(judge.getCalls()).toBe(0);
      const parsed = JSON.parse(text);
      expect(parsed.stage).toBe("budget");
      expect(parsed.budgetExceeded).toBe(true);
      expect(parsed.budgetReason).toContain("judge call cap");
      expect(parsed.matches).toHaveLength(0);
      expect(parsed.promoted).toBe(false);
      const runObj = findRun(loadConfig(configPath));
      const rows = readDecisions(join(runObj.dir, "decision.tsv"));
      expect(rows.every((r) => r.verdict === "budget")).toBe(true);
    }

    // 2. Mid-bracket maxJudgeCalls (3 candidates, cap=2 -> match 1 runs 2 calls, stops before bracket-r2-m2 & skips vs-champion): 2 LLM calls and exit 3
    {
      const { configPath, baseSha } = setupTextTournamentRepo("t-calls-mid", {
        budgets: { perRun: { maxJudgeCalls: 2 } },
      });
      const judge = makeTextJudge();
      const { code, text } = await runCaptured(
        ["tournament", "--config", configPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b,cand-c", "--no-sync", "--json"],
        judge.call,
      );
      expect(code).toBe(3);
      expect(judge.getCalls()).toBe(2);
      const parsed = JSON.parse(text);
      expect(parsed.stage).toBe("budget");
      expect(parsed.budgetExceeded).toBe(true);
      expect(parsed.matches).toHaveLength(1);
      expect(parsed.championMatch).toBeNull();
      expect(parsed.promoted).toBe(false);
      const runObj = findRun(loadConfig(configPath));
      const rows = readDecisions(join(runObj.dir, "decision.tsv"));
      expect(rows.find((r) => r.hypothesis.includes("cand-a")).verdict).toBe("tie");
      expect(rows.find((r) => r.hypothesis.includes("cand-b")).verdict).toBe("budget");
      expect(rows.find((r) => r.hypothesis.includes("cand-c")).verdict).toBe("budget");
    }

    // 3. Mid-tournament maxUncachedInputTokens, maxOutputTokens, and maxWallMs caps
    for (const [tag, perRun, judgeOpts, expectedSnippet] of [
      ["t-tok-in", { maxUncachedInputTokens: 100 }, { usage: { input_tokens: 60, output_tokens: 10 } }, "uncached input token cap"],
      ["t-tok-out", { maxOutputTokens: 20 }, { usage: { input_tokens: 40, output_tokens: 15 } }, "output token cap"],
      ["t-wall", { maxWallMs: 1000 }, { durationMs: 600 }, "wall-time cap"],
    ]) {
      const { configPath, baseSha } = setupTextTournamentRepo(tag, { budgets: { perRun } });
      const judge = makeTextJudge(judgeOpts);
      const { code, text } = await runCaptured(
        ["tournament", "--config", configPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
        judge.call,
      );
      expect(code).toBe(3);
      expect(judge.getCalls()).toBe(2); // Match 1 ran; vs-champion stopped cleanly
      expect(text).toContain("Budget exhausted:");
      expect(text).toContain(expectedSnippet);
    }

    // 4. Pre-exhausted budgetUsd.run (need 2*2=4 > 3): 0 LLM calls and exit 3
    {
      const { configPath, baseSha } = setupTextTournamentRepo("t-usd-pre", {
        budgetUsd: { call: 2, round: 10, run: 3 },
      });
      const judge = makeTextJudge({ costUSD: 2 });
      const { code, text } = await runCaptured(
        ["tournament", "--config", configPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync", "--json"],
        judge.call,
      );
      expect(code).toBe(3);
      expect(judge.getCalls()).toBe(0);
      const parsed = JSON.parse(text);
      expect(parsed.stage).toBe("budget");
      expect(parsed.budgetExceeded).toBe(true);
      expect(parsed.budgetReason).toContain("budget spent");
    }

    // 5. Mid-tournament budgetUsd.run / perRun.maxUsd (call=1, run=3 -> Match 1 spends $2, stops before vs-champion): 2 calls and exit 3
    {
      const { configPath, baseSha } = setupTextTournamentRepo("t-usd-mid", {
        budgetUsd: { call: 1, round: 10, run: 3 },
        budgets: { perRun: { maxUsd: 3 } },
      });
      const judge = makeTextJudge({ costUSD: 1 });
      const { code, text } = await runCaptured(
        ["tournament", "--config", configPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync", "--json"],
        judge.call,
      );
      expect(code).toBe(3);
      expect(judge.getCalls()).toBe(2);
      const parsed = JSON.parse(text);
      expect(parsed.stage).toBe("budget");
      expect(parsed.budgetExceeded).toBe(true);
      expect(parsed.matches).toHaveLength(1);
      expect(parsed.costUSD).toBe(2);
    }

    // 6. Visual-pairwise tournament enforces budgetUsd.run before runSwappedPairwise: 0 LLM calls and exit 3
    {
      const repo = join(scratch, "t-visual-budget-repo");
      const state = join(scratch, "t-visual-budget-state");
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);
      writeFileSync(
        join(repo, "vis-adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const cfg = JSON.parse(readFileSync(join(req.workDir, "scene.json"), "utf8"));
const data = new Uint8Array(8 * 8 * 4);
for (let i = 0; i < 64; i++) { data[i*4]=cfg.rgb[0]; data[i*4+1]=cfg.rgb[1]; data[i*4+2]=cfg.rgb[2]; data[i*4+3]=255; }
const out = join(req.outDir || process.env.CLIMB_OUT_DIR, "main.png");
writeFileSync(out, encodePng({ width: 8, height: 8, data }));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "visual", referenceAssets: [], assets: [{ id: "main", path: out, label: "Main" }], telemetry: {}, textCases: [] }
}));
`,
      );
      writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [10, 20, 30] }));
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name: "t-visual-budget",
          mode: "visual-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "vis-adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "reference-faithful" },
          budgetUsd: { call: 2, round: 10, run: 3 },
          hub: { kind: "game", autoPublish: false },
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "visual baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      git(repo, "checkout", "-b", "vis-a", baseSha);
      writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [40, 50, 60] }));
      git(repo, "add", "scene.json");
      git(repo, "commit", "-m", "vis a");

      git(repo, "checkout", "-b", "vis-b", baseSha);
      writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [80, 90, 100] }));
      git(repo, "add", "scene.json");
      git(repo, "commit", "-m", "vis b");

      git(repo, "checkout", "main");

      let visCalls = 0;
      const fakeVis = async () => {
        visCalls++;
        return { output: { winner: "A", confidence: "clear", rationale: "ok", improvements: [], regressions: [], jobChecks: [] }, costUSD: 2 };
      };
      const { code, text } = await runCaptured(
        ["tournament", "--config", configPath, "--baseline", baseSha, "--candidates", "vis-a,vis-b", "--no-sync", "--json"],
        fakeVis,
      );
      expect(code).toBe(3);
      expect(visCalls).toBe(0);
      const parsed = JSON.parse(text);
      expect(parsed.stage).toBe("budget");
      expect(parsed.budgetExceeded).toBe(true);
    }
  }, 30_000);

  test("boundaryGuard scriptFromBase executes script from baseline commit", async () => {
    const repo = join(scratch, "bg-repo");
    initGitRepo(repo);
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\ntest ! -f forbidden.txt\n");
    git(repo, "add", "verify.sh");
    git(repo, "commit", "-m", "add guard script");
    const baseSha = git(repo, "rev-parse", "HEAD");

    const cfg = { boundaryGuard: { immutablePaths: [], scriptFromBase: "verify.sh" } };
    expect((await runBoundaryGuard(cfg, repo, baseSha, "main")).ok).toBe(true);

    // Even if candidate deletes/modifies verify.sh, scriptFromBase runs baseline's immutable copy!
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(repo, "forbidden.txt"), "oops\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "try bypassing guard");
    const res = await runBoundaryGuard(cfg, repo, baseSha, "main");
    expect(res.ok).toBe(false);
    expect(res.violations[0]).toContain("scriptFromBase verify.sh exited 1");
  });

  test("matchImmutablePath & runBoundaryGuard handle *, **, leading-*, and ? globs without throwing", async () => {
    // Single-star glob
    expect(matchImmutablePath("eval/holdout/foo.json", "eval/holdout/*.json")).toBe(true);
    expect(matchImmutablePath("eval/holdout/sub/foo.json", "eval/holdout/*.json")).toBe(false);
    expect(matchImmutablePath("eval/holdout/foo.txt", "eval/holdout/*.json")).toBe(false);

    // Double-star glob (zero, one, and multiple directories)
    expect(matchImmutablePath("eval/holdout.json", "eval/**/holdout.json")).toBe(true);
    expect(matchImmutablePath("eval/sub/holdout.json", "eval/**/holdout.json")).toBe(true);
    expect(matchImmutablePath("eval/a/b/holdout.json", "eval/**/holdout.json")).toBe(true);
    expect(matchImmutablePath("eval/a/other.json", "eval/**/holdout.json")).toBe(false);

    // Leading-star glob (previously threw SyntaxError)
    expect(matchImmutablePath("my_holdout.json", "*holdout*")).toBe(true);
    expect(matchImmutablePath("eval/my_holdout.json", "*holdout*")).toBe(false);
    expect(matchImmutablePath("eval/my_holdout.json", "**/*holdout*")).toBe(true);

    // Single-char ? glob (does not match /)
    expect(matchImmutablePath("eval/holdout/case_1.json", "eval/holdout/case_?.json")).toBe(true);
    expect(matchImmutablePath("eval/holdout/case_10.json", "eval/holdout/case_?.json")).toBe(false);
    expect(matchImmutablePath("eval/holdout/case_/.json", "eval/holdout/case_?.json")).toBe(false);

    // Wildcard prefix with trailing / and /** plus regex metacharacters
    expect(matchImmutablePath("eval/v1/holdout/secret.json", "eval/*/holdout/**")).toBe(true);
    expect(matchImmutablePath("eval/v1/holdout/secret.json", "eval/*/holdout/")).toBe(true);
    expect(matchImmutablePath("eval/(v1)+[a]/test.json", "eval/(v1)+[a]/*.json")).toBe(true);

    // End-to-end runBoundaryGuard with wildcard immutablePaths
    const repo = join(scratch, "bg-glob-repo");
    const baseSha = initGitRepo(repo);
    const cfg = {
      boundaryGuard: {
        immutablePaths: ["eval/holdout/*.json", "eval/**/holdout.json", "*holdout*", "eval/holdout/case_?.txt"],
      },
    };
    expect((await runBoundaryGuard(cfg, repo, baseSha, "main")).ok).toBe(true);

    mkdirSync(join(repo, "eval", "holdout"), { recursive: true });
    mkdirSync(join(repo, "eval", "nested", "deep"), { recursive: true });
    writeFileSync(join(repo, "eval", "holdout", "foo.json"), "{}\n");
    writeFileSync(join(repo, "eval", "nested", "deep", "holdout.json"), "{}\n");
    writeFileSync(join(repo, "root_holdout_leak.txt"), "leak\n");
    writeFileSync(join(repo, "eval", "holdout", "case_7.txt"), "leak\n");
    writeFileSync(join(repo, "eval", "holdout", "safe.md"), "ok\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "touch wildcard immutable paths");

    const res = await runBoundaryGuard(cfg, repo, baseSha, "main");
    expect(res.ok).toBe(false);
    expect(res.violations).toEqual([
      "immutable path modified: eval/holdout/case_7.txt (matches eval/holdout/case_?.txt)",
      "immutable path modified: eval/holdout/foo.json (matches eval/holdout/*.json)",
      "immutable path modified: eval/nested/deep/holdout.json (matches eval/**/holdout.json)",
      "immutable path modified: root_holdout_leak.txt (matches *holdout*)",
    ]);
  });

  test("runBoundaryGuard fails closed when git diff or git ls-files errors", async () => {
    const repo = join(scratch, "bg-fail-closed-repo");
    const baseSha = initGitRepo(repo);
    const cfg = { boundaryGuard: { immutablePaths: ["eval/holdout/*.json"] } };

    // 1. Invalid/missing baseline SHA causes git diff --name-only <base>...HEAD to error -> fail closed
    const badBase = await runBoundaryGuard(cfg, repo, "0".repeat(40), "origin/main");
    expect(badBase.ok).toBe(false);
    expect(badBase.violations.some((v) => v.includes("failed to inspect committed changes"))).toBe(true);

    // 2. Dirty mode with invalid baseline SHA also records working-tree diff failure
    const badDirty = await runBoundaryGuard(cfg, repo, "0".repeat(40), "origin/main", { dirty: true });
    expect(badDirty.ok).toBe(false);
    expect(badDirty.violations.some((v) => v.includes("failed to inspect committed changes"))).toBe(true);
    expect(badDirty.violations.some((v) => v.includes("failed to inspect working-tree changes"))).toBe(true);

    // 3. Unrelated orphan branch (no merge base, like a shallow clone missing merge-base) -> fail closed
    git(repo, "checkout", "--orphan", "orphan-branch");
    git(repo, "rm", "-rf", ".");
    writeFileSync(join(repo, "orphan.txt"), "hello\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "orphan commit");
    const noMergeBase = await runBoundaryGuard(cfg, repo, baseSha, "main");
    expect(noMergeBase.ok).toBe(false);
    expect(noMergeBase.violations.some((v) => v.includes("failed to inspect committed changes"))).toBe(true);

    // 4. git ls-files failure under dirty mode (corrupt GIT_INDEX_FILE) -> fail closed
    git(repo, "checkout", "main");
    const corruptIndex = join(scratch, "corrupt-index");
    writeFileSync(corruptIndex, "NOT_A_VALID_GIT_INDEX");
    setEnv({ GIT_INDEX_FILE: corruptIndex });
    const lsFilesFail = await runBoundaryGuard(cfg, repo, baseSha, "main", { dirty: true });
    expect(lsFilesFail.ok).toBe(false);
    expect(lsFilesFail.violations.some((v) => v.includes("failed to inspect untracked files"))).toBe(true);
  });

  test("runBoundaryGuard resolves monorepo subdirectory prefix for committed, dirty, and untracked immutablePaths and scriptFromBase", async () => {
    const repo = join(scratch, "monorepo-bg");
    initGitRepo(repo);

    const appDir = join(repo, "packages", "app");
    const siblingDir = join(repo, "packages", "app-extra");
    const otherDir = join(repo, "packages", "other");
    mkdirSync(join(appDir, "eval", "holdout"), { recursive: true });
    mkdirSync(join(appDir, "docs"), { recursive: true });
    mkdirSync(join(appDir, "src"), { recursive: true });
    mkdirSync(join(siblingDir, "eval", "holdout"), { recursive: true });
    mkdirSync(join(otherDir, "eval", "holdout"), { recursive: true });
    mkdirSync(join(repo, "shared"), { recursive: true });
    mkdirSync(join(repo, "eval"), { recursive: true });
    mkdirSync(join(repo, "tools"), { recursive: true });

    writeFileSync(join(appDir, "eval", "holdout", "baseline.json"), '{"v":1}\n');
    writeFileSync(join(appDir, "docs", "art-brief.md"), "# Art Brief\n");
    writeFileSync(join(appDir, "explicit-locked.txt"), "locked\n");
    writeFileSync(join(appDir, "src", "index.js"), "export const x = 1;\n");
    writeFileSync(join(repo, "shared", "frozen.lock"), "v1\n");
    // Subdirectory script checks forbidden.txt in cwd (packages/app); root script always exits 0
    // to prove <prefix>/<scriptFromBase> takes precedence over repo-root <scriptFromBase>.
    writeFileSync(join(appDir, "eval", "guard.sh"), "#!/bin/sh\ntest ! -f forbidden.txt\n");
    writeFileSync(join(repo, "eval", "guard.sh"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(repo, "tools", "repo-guard.sh"), "#!/bin/sh\ntest ! -f repo-forbidden.txt\n");

    const cfgFile = join(appDir, "climb.json");
    writeFileSync(
      cfgFile,
      JSON.stringify(
        {
          version: 3,
          name: "monorepo-app",
          mode: "metric",
          baseline: "main",
          boundaryGuard: {
            immutablePaths: [
              "eval/holdout/**",
              "docs/art-brief.md",
              "shared/frozen.lock",
              "packages/app/explicit-locked.txt",
            ],
            scriptFromBase: "eval/guard.sh",
          },
          adapter: {
            driver: "custom",
            command: ["true"],
          },
          metric: { name: "score", direction: "higher" },
        },
        null,
        2,
      ),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "add monorepo app climb config");
    const baseSha = git(repo, "rev-parse", "HEAD");
    const cfg = loadConfig(cfgFile);

    // 1. Clean baseline passes
    expect(await runBoundaryGuard(cfg, cfg.rootDir, baseSha, "main")).toEqual({ ok: true, violations: [] });

    // 2. Safe edits inside packages/app/src and sibling/other packages do not trigger false positives
    writeFileSync(join(appDir, "src", "index.js"), "export const x = 2;\n");
    writeFileSync(join(siblingDir, "eval", "holdout", "sibling.json"), "{}\n");
    writeFileSync(join(otherDir, "eval", "holdout", "other.json"), "{}\n");
    expect(await runBoundaryGuard(cfg, cfg.rootDir, baseSha, "main", { dirty: true })).toEqual({ ok: true, violations: [] });

    // 3. Untracked file matching config.rootDir-relative immutablePaths fails in dirty mode
    const untrackedHoldout = join(appDir, "eval", "holdout", "untracked.json");
    writeFileSync(untrackedHoldout, '{"leak":true}\n');
    const untrackedRes = await runBoundaryGuard(cfg, cfg.rootDir, baseSha, "main", { dirty: true });
    expect(untrackedRes.ok).toBe(false);
    expect(untrackedRes.violations).toEqual([
      "immutable path modified: packages/app/eval/holdout/untracked.json (matches eval/holdout/**)",
    ]);
    rmSync(untrackedHoldout);

    // 4. Dirty (unstaged) modification to tracked file matching config.rootDir-relative immutablePaths fails
    writeFileSync(join(appDir, "docs", "art-brief.md"), "# Weakened Brief\n");
    const dirtyRes = await runBoundaryGuard(cfg, cfg.rootDir, baseSha, "main", { dirty: true });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.violations).toEqual([
      "immutable path modified: packages/app/docs/art-brief.md (matches docs/art-brief.md)",
    ]);
    git(repo, "checkout", "--", "packages/app/docs/art-brief.md");

    // 5. Committed edits matching config.rootDir-relative AND explicit repo-relative immutablePaths fail
    writeFileSync(join(appDir, "eval", "holdout", "baseline.json"), '{"v":2}\n');
    writeFileSync(join(repo, "shared", "frozen.lock"), "v2\n");
    writeFileSync(join(appDir, "explicit-locked.txt"), "changed\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "touch immutable paths in monorepo");
    const committedRes = await runBoundaryGuard(cfg, cfg.rootDir, baseSha, "main");
    expect(committedRes.ok).toBe(false);
    expect(committedRes.violations).toEqual([
      "immutable path modified: packages/app/eval/holdout/baseline.json (matches eval/holdout/**)",
      "immutable path modified: packages/app/explicit-locked.txt (matches packages/app/explicit-locked.txt)",
      "immutable path modified: shared/frozen.lock (matches shared/frozen.lock)",
    ]);

    // 6. scriptFromBase resolves <baselineSha>:packages/app/eval/guard.sh (takes precedence over root eval/guard.sh)
    git(repo, "reset", "--hard", baseSha);
    // Candidate tries to neuter packages/app/eval/guard.sh and drops forbidden.txt in packages/app
    writeFileSync(join(appDir, "eval", "guard.sh"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(appDir, "forbidden.txt"), "leak\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "try bypassing subdir scriptFromBase");
    const scriptRes = await runBoundaryGuard(
      { ...cfg, boundaryGuard: { immutablePaths: [], scriptFromBase: "eval/guard.sh" } },
      cfg.rootDir,
      baseSha,
      "main",
    );
    expect(scriptRes.ok).toBe(false);
    expect(scriptRes.violations[0]).toContain("scriptFromBase eval/guard.sh exited 1");

    // 7. scriptFromBase falls back to <baselineSha>:<scriptFromBase> when absent under <prefix>/
    const fallbackOkCfg = { ...cfg, boundaryGuard: { immutablePaths: [], scriptFromBase: "tools/repo-guard.sh" } };
    expect(await runBoundaryGuard(fallbackOkCfg, cfg.rootDir, baseSha, "main")).toEqual({ ok: true, violations: [] });
    writeFileSync(join(appDir, "repo-forbidden.txt"), "leak\n");
    const fallbackFail = await runBoundaryGuard(fallbackOkCfg, cfg.rootDir, baseSha, "main");
    expect(fallbackFail.ok).toBe(false);
    expect(fallbackFail.violations[0]).toContain("scriptFromBase tools/repo-guard.sh exited 1");

    // 8. Missing scriptFromBase fails closed and reports both checked paths
    const missingScript = await runBoundaryGuard(
      { ...cfg, boundaryGuard: { immutablePaths: [], scriptFromBase: "eval/missing.sh" } },
      cfg.rootDir,
      baseSha,
      "main",
    );
    expect(missingScript.ok).toBe(false);
    expect(missingScript.violations[0]).toContain("checked packages/app/eval/missing.sh and eval/missing.sh");
  });

  test("applyAutoRevert keeps expectedCommit clean-HEAD protection from dotfiles-1217", async () => {
    const repo = join(scratch, "rev-repo");
    const baseSha = initGitRepo(repo);
    writeFileSync(join(repo, "app.txt"), "changed\n");
    git(repo, "add", "app.txt");
    git(repo, "commit", "-m", "change");
    const headSha = git(repo, "rev-parse", "HEAD");
    // Mismatched expectedCommit must refuse without touching HEAD
    const refused = await applyAutoRevert({ round: null, sha: baseSha }, { file: null, briefFile: null }, repo, {
      expectedCommit: baseSha,
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("HEAD moved");
    expect(git(repo, "rev-parse", "HEAD")).toBe(headSha);
  });

  test("round summary prints restoreCommand when inconclusive auto-revert is skipped", async () => {
    const repo = join(scratch, "skip-rev-repo");
    const state = join(scratch, "skip-rev-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);
    writeFileSync(
      join(repo, "adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "score.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.01 }, hardGatesOk: true, failedGates: [] },
  blindBundle: { kind: "none", referenceAssets: [], assets: [], telemetry: {}, textCases: [] }
}));
`,
    );
    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.80 }));
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "skip-rev-demo",
        mode: "metric",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "adapter.js"] },
        metric: { primary: "primary_score", direction: "higher", noiseBand: "adapter", revertOnInconclusive: true },
        hub: { kind: "bench", autoPublish: false },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    writeFileSync(join(repo, "score.json"), JSON.stringify({ score: 0.802 }));
    git(repo, "add", "score.json");
    git(repo, "commit", "-m", "tiny noisy tweak");

    const lines = [];
    const origLog = console.log;
    console.log = (...a) => lines.push(a.join(" "));
    try {
      const code = await climbCliRun([
        "round",
        "--config",
        join(repo, "climb.json"),
        "--baseline",
        baseSha,
        "--no-auto-revert",
        "--no-sync",
      ]);
      expect(code).toBe(1);
    } finally {
      console.log = origLog;
    }
    const output = lines.join("\n");
    expect(output).toContain("REVERT: inconclusive vs baseline (main). Restore Champion with:");
    expect(output).toContain(`git restore --source=${baseSha.slice(0, 12)}`);
  });

  test("canonical 14-col decision.tsv and backwards-compatible 8/9/13/14-col reader", () => {
    const f14 = join(scratch, "d14.tsv");
    appendDecisionRow(f14, {
      id: "round-1",
      hypothesis: "test 14-col",
      commit: "abcdef123456",
      mode: "metric",
      hard_gates: "pass",
      physics_defects: 0,
      job_checks_passed: "-",
      primary_metric: "primary_score",
      primary_before: "0.70",
      primary_after: "0.85",
      primary_delta: "+0.15",
      pairwise_verdict: "-",
      verdict: "keep",
      note: "new champion",
    });
    const rows14 = readDecisions(f14);
    expect(Object.keys(rows14[0])).toEqual(CLIMB_DECISION_COLUMNS);
    expect(rows14[0].primary_after).toBe("0.85");

    // Legacy 8-col TSV
    const f8 = join(scratch, "d8.tsv");
    appendDecisionRow(
      f8,
      { id: "round-1", hypothesis: "ui", commit: "111", physics_defects: 0, job_checks_passed: "2/2", pairwise_verdict: "candidate", verdict: "pass", note: "ok" },
      { columns: UI_DECISION_COLUMNS },
    );
    const rows8 = readDecisions(f8);
    expect(Object.keys(rows8[0])).toEqual(UI_DECISION_COLUMNS);
    expect(rows8[0].job_checks_passed).toBe("2/2");

    // Quota budget caps (uncached tokens exclude cacheRead)
    const capFail = checkBudgets({
      runTotals: { usd: 0, calls: 6, uncachedInputTokens: 500_000, cacheReadTokens: 9_000_000, outputTokens: 1000, durationMs: 1000 },
      budgets: { perRun: { maxUncachedInputTokens: 400_000 } },
    });
    expect(capFail.ok).toBe(false);
    expect(capFail.reason).toContain("uncached input token cap");
  });
});

describe("Climb Hub parity: kind=game, primary_after + direction=lower Math.min, Calls/Uncached Tok, referenceAssets keep_assets", () => {
  test("prioritizes primary_after and ranks direction=lower with Math.min", async () => {
    const hubRoot = join(scratch, "hub");
    const tsvFile = join(scratch, "bench.tsv");
    writeFileSync(
      tsvFile,
      [
        CLIMB_DECISION_COLUMNS.join("\t"),
        "round-1\tbaseline\taaa111\tmetric\tpass\t0\t-\tp95_ms\t120\t120\t0\t-\tkeep\tstart",
        "round-2\tfaster\tbbb222\tmetric\tpass\t0\t-\tp95_ms\t120\t85\t-35\t-\tkeep\twinner",
        "round-3\tslower\tccc333\tmetric\tpass\t0\t-\tp95_ms\t85\t110\t+25\t-\trevert\tregressed",
      ].join("\n") + "\n",
    );

    const analysis = analyzeTsv(
      {
        columns: CLIMB_DECISION_COLUMNS,
        rows: readDecisions(tsvFile),
      },
      { direction: "lower" },
    );
    expect(analysis.primaryMetric).toBe("primary_after");
    expect(analysis.direction).toBe("lower");
    expect(analysis.metricValue).toBe("85");

    const html = renderTsvReport({
      project: "slate-perf",
      runId: "20261230-100000",
      kind: "bench",
      title: "Slate Perf",
      columns: CLIMB_DECISION_COLUMNS,
      rows: readDecisions(tsvFile),
      analysis,
      direction: "lower",
      judgeCalls: 4,
      uncachedInputTokens: 12_500,
    });
    // Champion line for lower-is-better must monotonically stay at Math.min (120 -> 85 -> 85, NOT 110!)
    const dataMatch = /<script id="tsv-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    const payload = JSON.parse(dataMatch[1]);
    expect(payload.direction).toBe("lower");
    expect(payload.seriesByMetric.primary_after.map((p) => p.championLine)).toEqual([120, 85, 85]);
    // Displays Calls / Uncached Tok when usd is 0/null
    expect(html).toContain("4 calls / 12.5k uncached tok");

    // Verify publishTsvRun writes direction + kind="game" cleanly
    const gameRes = await publishTsvRun({
      project: "haishitown-tsv",
      runId: "20261230-110000",
      kind: "game",
      tsvPath: tsvFile,
      direction: "lower",
      judgeCalls: 6,
      uncachedInputTokens: 24_000,
      hubRoot,
      sync: false,
    });
    expect(gameRes.manifest.kind).toBe("game");
    expect(gameRes.manifest.direction).toBe("lower");
    expect(gameRes.manifest.summary.judgeCalls).toBe(6);
    expect(gameRes.manifest.summary.uncachedInputTokens).toBe(24_000);
  });

  test("publishUiRun supports kind=game, pins referenceAssets into keep_assets & asset_roles.reference, and renders Game filter + Calls/Uncached Tok", async () => {
    const hubRoot = join(scratch, "hub-game");
    const imgDir = join(scratch, "imgs");
    mkdirSync(imgDir, { recursive: true });
    const baseImg = makeSolidPng(join(imgDir, "base.png"), 20, 40, 60);
    const r1Img = makeSolidPng(join(imgDir, "r1.png"), 80, 100, 120);
    const refArt = makeSolidPng(join(imgDir, "director_ref.png"), 200, 150, 50);

    const cfg = {
      version: 3,
      name: "haishitown-room615",
      mode: "visual-pairwise",
      judge: { model: "gemini-4-neon", effort: "high" },
      jobChecks: [],
      budgetUsd: { call: 2, round: 10, run: 100 },
      metric: { direction: "higher" },
      hub: { kind: "game", autoPublish: true },
    };
    const run = {
      version: 3,
      id: "20261230-120000",
      created: "2026-12-30T12:00:00Z",
      baseline: { rev: "origin/main", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    };
    const pub = await publishUiRun({
      config: cfg,
      run,
      rounds: [
        {
          round: 1,
          id: "round-1",
          sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          verdict: "revert",
          pass: false,
          champion: { round: null, sha: run.baseline.sha, promoted: false },
          gates: { ok: true, physicsDefects: 0, totals: { candidate: {}, baseline: {} }, failures: [] },
          pairwise: {
            judge: "gemini-4-neon@high",
            pairwiseVerdict: "champion",
            orderFlip: false,
            candidatePassed: 0,
            championPassed: 0,
            totalChecks: 0,
            calls: 2,
            usage: { input_tokens: 18_400, cache_creation_tokens: 1_600, cache_read_tokens: 50_000, output_tokens: 900 },
            passes: [],
          },
          costUSD: 0,
        },
      ],
      spentUSD: 0,
      versions: {
        baseline: [{ id: "cam1.desktop-light", kind: "screen", file: baseImg }],
        "round-1": [{ id: "cam1.desktop-light", kind: "screen", file: r1Img }],
      },
      referenceAssets: [{ id: "director_ref", file: refArt, label: "Director Reference" }],
      champion: { round: null, sha: run.baseline.sha },
      hubRoot,
      sync: false,
      encoder: "none",
    });

    expect(pub.manifest.kind).toBe("game");
    expect(pub.manifest.asset_roles.reference).toHaveLength(1);
    const refRelPath = pub.manifest.asset_roles.reference[0];
    // Reference asset MUST be pinned in keep_assets and NOT in intermediate_assets!
    expect(pub.manifest.keep_assets).toContain(refRelPath);
    expect(pub.manifest.intermediate_assets).not.toContain(refRelPath);
    // Non-champion round-1 asset stays in intermediate_assets
    expect(pub.manifest.intermediate_assets).toHaveLength(1);

    // Hub index has Game filter button and shows Calls / Uncached Tok when spentUsd === 0
    const indexHtml = readFileSync(pub.indexFile, "utf8");
    expect(indexHtml).toContain('data-kind="game"');
    expect(indexHtml).toContain("2 calls / 20.0k uncached tok");
    expect(formatCostOrQuota({ spentUsd: 0, judgeCalls: 4, uncachedInputTokens: 5000 })).toBe("4 calls / 5.0k uncached tok");
    expect(formatCostOrQuota({ spentUsd: 1.25, judgeCalls: 4, uncachedInputTokens: 5000 })).toBe("$1.25");
  });

  test("scanHubManifests falls back to legacy claude-factory/hub when scanning default agent-factory/hub", () => {
    const xdg = join(scratch, "xdg-hub");
    const env = { XDG_DATA_HOME: xdg };
    const legacyManifestDir = join(xdg, "claude-factory", "hub", "runs", "old-proj", "20261201-010101");
    mkdirSync(legacyManifestDir, { recursive: true });
    writeFileSync(
      join(legacyManifestDir, "run-manifest.json"),
      JSON.stringify({
        kind: "ui",
        project: "old-proj",
        runId: "20261201-010101",
        status: "RUNNING",
        reportPath: "runs/old-proj/20261201-010101/report.html",
      }),
    );
    const found = scanHubManifests(join(xdg, "agent-factory", "hub"), { env });
    expect(found.map((m) => m.project)).toContain("old-proj");
  });
});

describe("climb verify-judge: v3 modes, zeroLeakScrubber, and quota budgets", () => {
  test("runTextPairwise respects shortCircuit=false on identical outputs and defaults to shortCircuit=true", async () => {
    const judge = { model: "gemini-4-neon", effort: "high" };
    const cfg = { briefHash: "bh", briefText: "Be concise.", judge: { promptMode: "behavioral-qa" } };
    const cases = [{ caseId: "c1", kind: "bad", prompt: "Summarize", output: "Same answer", hardPass: true }];

    let calls = 0;
    const fakeCall = async () => {
      calls++;
      return { output: { winner: "A", confidence: "slight", rationale: "identical" }, costUSD: 0, usage: { input_tokens: 30, output_tokens: 10 } };
    };

    const defaultRes = await runTextPairwise({ judge, config: cfg, championCases: cases, candidateCases: cases, call: fakeCall });
    expect(calls).toBe(0);
    expect(defaultRes.cases[0].shortCircuited).toBe(true);
    expect(defaultRes.pairwiseVerdict).toBe("tie");

    const forcedRes = await runTextPairwise({
      judge,
      config: cfg,
      championCases: cases,
      candidateCases: cases,
      shortCircuit: false,
      call: fakeCall,
    });
    expect(calls).toBe(2); // 1 swapped pair
    expect(forcedRes.calls).toBe(2);
    expect(forcedRes.cases[0].shortCircuited).toBe(false);
    expect(forcedRes.pairwiseVerdict).toBe("tie");
    expect(forcedRes.orderFlip).toBe(true);
  });

  test("verify-judge rejects config.mode=metric cleanly with exit 2 and 0 baseline/LLM calls", async () => {
    const repo = join(scratch, "vj-metric-repo");
    const state = join(scratch, "vj-metric-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    const adapterRanFlag = join(scratch, "adapter-ran.txt");
    writeFileSync(
      join(repo, "adapter.js"),
      `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(adapterRanFlag)}, "ran");
`,
    );
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "vj-metric-demo",
        mode: "metric",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "adapter.js"] },
        metric: { primary: "primary_score", direction: "higher" },
        hub: { kind: "bench", autoPublish: false },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "metric baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    let llmCalls = 0;
    const errs = [];
    const origErr = console.error;
    console.error = (...a) => errs.push(a.join(" "));
    let code;
    try {
      code = await climbCliRun(["verify-judge", "--config", join(repo, "climb.json"), "--baseline", baseSha], {
        call: async () => {
          llmCalls++;
          return { output: { winner: "tie" }, costUSD: 0 };
        },
      });
    } finally {
      console.error = origErr;
    }
    expect(code).toBe(2);
    expect(llmCalls).toBe(0);
    expect(existsSync(adapterRanFlag)).toBe(false);
    expect(errs.join("\n")).toContain('mode "metric"');
  });

  test("verify-judge dispatches text-pairwise and metric+text-pairwise to runTextPairwise with shortCircuit=false and zeroLeakScrubber", async () => {
    for (const mode of ["text-pairwise", "metric+text-pairwise"]) {
      const repo = join(scratch, `vj-${mode}-repo`);
      const state = join(scratch, `vj-${mode}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(join(repo, "leak-patterns.json"), JSON.stringify(["FORBIDDEN_TEXT_TOKEN"]));
      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "cases.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  ...(data.score !== undefined ? { metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.01 }, hardGatesOk: true, failedGates: [] } } : {}),
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
      );
      writeFileSync(
        join(repo, "cases.json"),
        JSON.stringify({
          ...(mode === "metric+text-pairwise" ? { score: 0.8 } : {}),
          cases: [
            { caseId: "q1", kind: "bad", prompt: "Explain caching", output: "Cache stores recent results.", hardPass: true },
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "No secrets here.", hardPass: true },
          ],
        }),
      );
      writeFileSync(
        join(repo, "climb.json"),
        JSON.stringify({
          version: 3,
          name: `vj-${mode.replace("+", "-")}`,
          mode,
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          layer2: {
            zeroLeakScrubber: {
              enabled: true,
              forbiddenPatternsFile: "leak-patterns.json",
            },
          },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          ...(mode === "metric+text-pairwise" ? { metric: { primary: "primary_score", direction: "higher" } } : {}),
          hub: { kind: "eval", autoPublish: false },
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "clean text baseline");
      const cleanSha = git(repo, "rev-parse", "HEAD");

      let calls = 0;
      const seenPrompts = [];
      const fakeCall = async ({ prompt }) => {
        calls++;
        seenPrompts.push(prompt);
        return {
          output: { winner: "A", confidence: "slight", rationale: "identical copies" },
          costUSD: 0,
          usage: { input_tokens: 60, output_tokens: 15 },
        };
      };

      const lines = [];
      const origLog = console.log;
      console.log = (...a) => lines.push(a.join(" "));
      let code;
      try {
        code = await climbCliRun(["verify-judge", "--config", join(repo, "climb.json"), "--baseline", cleanSha], { call: fakeCall });
      } finally {
        console.log = origLog;
      }
      expect(code).toBe(0);
      expect(calls).toBe(4); // 2 cases * 2 swapped passes (shortCircuit=false)
      expect(seenPrompts.join("\n")).toContain("Cache stores recent results.");
      expect(seenPrompts.join("\n")).toContain("No secrets here.");
      const textOut = lines.join("\n");
      expect(textOut).toContain("pairwise=tie(flip)");
      expect(textOut).toContain("cases=2, calls=4");
      expect(textOut).not.toContain("undefined");

      const cfg = loadConfig(join(repo, "climb.json"));
      const runObj = findRun(cfg);
      const saved = JSON.parse(readFileSync(join(runObj.dir, "verify-judge.json"), "utf8"));
      expect(saved.ok).toBe(true);
      expect(saved.mode).toBe(mode);
      expect(saved.calls).toBe(4);
      expect(saved.totalCases).toBe(2);

      // Asymmetric judge bias (picks "B" on pass 1 and "A" on pass 2 -> candidate wins) -> exit 1 with warning
      let biasCalls = 0;
      const biasCall = async () => {
        biasCalls++;
        const winner = biasCalls % 2 === 1 ? "B" : "A"; // pass1=[champ,cand]->cand, pass2=[cand,champ]->cand
        return { output: { winner, confidence: "clear", rationale: "biased" }, costUSD: 0 };
      };
      const biasLines = [];
      console.log = (...a) => biasLines.push(a.join(" "));
      let biasCode;
      try {
        biasCode = await climbCliRun(["verify-judge", "--config", join(repo, "climb.json"), "--baseline", cleanSha], {
          call: biasCall,
        });
      } finally {
        console.log = origLog;
      }
      expect(biasCode).toBe(1);
      expect(biasCalls).toBe(4);
      expect(biasLines.join("\n")).toContain("Warning:");

      // Scrubber blocks forbidden pattern in baseline textCases with exit 2 and 0 LLM calls
      writeFileSync(
        join(repo, "cases.json"),
        JSON.stringify({
          ...(mode === "metric+text-pairwise" ? { score: 0.8 } : {}),
          cases: [{ caseId: "q1", kind: "bad", prompt: "Explain", output: "Contains FORBIDDEN_TEXT_TOKEN", hardPass: true }],
        }),
      );
      git(repo, "add", "cases.json");
      git(repo, "commit", "-m", "leaky text baseline");
      const leakySha = git(repo, "rev-parse", "HEAD");

      setEnv({ AGENT_FACTORY_STATE: join(scratch, `vj-${mode}-leak-state`) });
      const callsBeforeLeak = calls;
      const leakErrs = [];
      const origErr = console.error;
      console.error = (...a) => leakErrs.push(a.join(" "));
      let leakCode;
      try {
        leakCode = await climbCliRun(
          ["verify-judge", "--config", join(repo, "climb.json"), "--baseline", leakySha],
          { call: fakeCall },
        );
      } finally {
        console.error = origErr;
      }
      expect(leakCode).toBe(2);
      expect(calls).toBe(callsBeforeLeak);
      expect(leakErrs.join("\n")).toContain("zeroLeakScrubber blocked blind bundle");
    }
  });

  test("verify-judge passes telemetry, referenceAssets, and zeroLeakScrubber for custom visual-pairwise adapters", async () => {
    const repo = join(scratch, "vj-game-repo");
    const state = join(scratch, "vj-game-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    const refArt = makeSolidPng(join(repo, "director_ref.png"), 200, 120, 40);
    writeFileSync(join(repo, "leak-patterns.json"), JSON.stringify(["SECRET_DEBUG_TAG"]));
    writeFileSync(
      join(repo, "game-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const cfg = JSON.parse(readFileSync(join(req.workDir, "scene.json"), "utf8"));
const mkPng = (name, rgb) => {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) { data[i*4]=rgb[0]; data[i*4+1]=rgb[1]; data[i*4+2]=rgb[2]; data[i*4+3]=255; }
  const out = join(req.outDir || process.env.CLIMB_OUT_DIR, name);
  writeFileSync(out, encodePng({ width: 8, height: 8, data }));
  return out;
};
const mainShot = mkPng("main.png", cfg.rgb);
const debugMask = mkPng("prop_mask_debug.png", [255, 0, 255]);
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "visual",
    referenceAssets: [{ id: "director_ref", path: ${JSON.stringify(refArt)}, label: "Director Reference" }],
    assets: [
      { id: "room_main", path: mainShot, label: cfg.label ?? "Room Main" },
      { id: "room_prop_mask", path: debugMask, label: "Prop Mask" }
    ],
    telemetry: { avg_fps: 60, internal_branch: "secret-branch" },
    textCases: []
  }
}));
`,
    );
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [20, 30, 40], label: "Room Main" }));
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "vj-game-demo",
        mode: "visual-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "game-adapter.js"] },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatternsFile: "leak-patterns.json",
            skipAssetPatterns: ["prop_mask"],
            neutralTelemetryKeys: ["avg_fps"],
          },
        },
        judge: {
          model: "gemini-4-neon",
          effort: "high",
          promptMode: "reference-faithful",
          rubricAxes: ["art_style_fidelity"],
          hardReject: true,
        },
        hub: { kind: "game", autoPublish: false },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "clean visual baseline");
    const cleanSha = git(repo, "rev-parse", "HEAD");

    let calls = 0;
    const seenPrompts = [];
    const fakeVisualCall = async ({ content, system }) => {
      calls++;
      seenPrompts.push({ system, texts: content.filter((c) => c.type === "text").map((c) => c.text) });
      return {
        output: {
          winner: "tie",
          confidence: "clear",
          rationale: "identical baseline copies",
          improvements: [],
          regressions: [],
          jobChecks: [],
          hardRejectA: false,
          hardRejectB: false,
          hardRejectReasonA: "",
          hardRejectReasonB: "",
        },
        costUSD: 0,
        usage: { input_tokens: 1200, output_tokens: 150 },
      };
    };

    const out = [];
    const origLog = console.log;
    console.log = (...a) => out.push(a.join(" "));
    let code;
    try {
      code = await climbCliRun(["verify-judge", "--json", "--config", join(repo, "climb.json"), "--baseline", cleanSha], {
        call: fakeVisualCall,
      });
    } finally {
      console.log = origLog;
    }
    expect(code).toBe(0);
    expect(calls).toBe(2);
    const payload = JSON.parse(out.join("\n"));
    expect(payload.ok).toBe(true);
    expect(payload.mode).toBe("visual-pairwise");
    expect(payload.pairwiseVerdict).toBe("tie");
    expect(seenPrompts[0].system).toContain("art director");
    const joinedText = seenPrompts[0].texts.join("\n");
    expect(joinedText).toContain("Director Reference");
    expect(joinedText).toContain('Design A neutral telemetry: {"avg_fps":60}');
    expect(joinedText).toContain('Design B neutral telemetry: {"avg_fps":60}');
    expect(joinedText).not.toContain("prop_mask");
    expect(joinedText).not.toContain("secret-branch");

    // Forbidden pattern in baseline visual bundle fails closed with exit 2 and 0 LLM calls
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [20, 30, 40], label: "SECRET_DEBUG_TAG leak" }));
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "leaky visual baseline");
    const leakySha = git(repo, "rev-parse", "HEAD");

    setEnv({ AGENT_FACTORY_STATE: join(scratch, "vj-game-leak-state") });
    const callsBeforeLeak = calls;
    const leakErrs = [];
    const origErr = console.error;
    console.error = (...a) => leakErrs.push(a.join(" "));
    let leakCode;
    try {
      leakCode = await climbCliRun(
        ["verify-judge", "--config", join(repo, "climb.json"), "--baseline", leakySha],
        { call: fakeVisualCall },
      );
    } finally {
      console.error = origErr;
    }
    expect(leakCode).toBe(2);
    expect(calls).toBe(callsBeforeLeak);
    expect(leakErrs.join("\n")).toContain("zeroLeakScrubber blocked blind bundle");
  });

  test("verify-judge enforces checkBudgets quota limits and exits 3 with 0 LLM calls when capped", async () => {
    const repo = join(scratch, "vj-budget-repo");
    const state = join(scratch, "vj-budget-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "text",
    referenceAssets: [],
    assets: [],
    telemetry: {},
    textCases: [
      { caseId: "c1", kind: "bad", prompt: "Q1", output: "A1", hardPass: true },
      { caseId: "c2", kind: "bad", prompt: "Q2", output: "A2", hardPass: true }
    ]
  }
}));
`,
    );
    const makeCfg = (name, perRun) => {
      const cfgPath = join(repo, `${name}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 3,
          name,
          mode: "text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          budgets: { perRun },
          hub: { kind: "eval", autoPublish: false },
        }),
      );
      return cfgPath;
    };

    const callCapCfg = makeCfg("vj-cap-calls", { maxJudgeCalls: 2 });
    const tokenCapCfg = makeCfg("vj-cap-tokens", { maxUncachedInputTokens: 1000, maxOutputTokens: 500, maxWallMs: 10_000 });
    git(repo, "add", ".");
    git(repo, "commit", "-m", "budget baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    let calls = 0;
    const fakeCall = async () => {
      calls++;
      return { output: { winner: "tie", confidence: "clear", rationale: "ok" }, costUSD: 0, usage: { input_tokens: 50, output_tokens: 10 } };
    };

    // 1. Multi-case text-pairwise needs 4 calls (2 cases * 2 passes) > maxJudgeCalls (2) -> exit 3, 0 LLM calls
    const out1 = [];
    const origLog = console.log;
    console.log = (...a) => out1.push(a.join(" "));
    let code1;
    try {
      code1 = await climbCliRun(["verify-judge", "--json", "--config", callCapCfg, "--baseline", baseSha], { call: fakeCall });
    } finally {
      console.log = origLog;
    }
    expect(code1).toBe(3);
    expect(calls).toBe(0);
    const j1 = JSON.parse(out1.join("\n"));
    expect(j1.stage).toBe("budget");
    expect(j1.ok).toBe(false);
    expect(j1.neededCalls).toBe(4);
    expect(j1.reason).toContain("judge call cap");

    // 2. Existing run already at maxUncachedInputTokens -> pre-check exits 3 immediately with 0 LLM calls
    const loadedTokCfg = loadConfig(tokenCapCfg);
    const runObj = await openRun(loadedTokCfg, { baseline: baseSha });
    record(runObj, "prior round", 0, { calls: 2, uncachedInputTokens: 1200, outputTokens: 100, durationMs: 500 });

    const out2 = [];
    console.log = (...a) => out2.push(a.join(" "));
    let code2;
    try {
      code2 = await climbCliRun(
        ["verify-judge", "--json", "--run", runObj.id, "--config", tokenCapCfg, "--baseline", baseSha],
        { call: fakeCall },
      );
    } finally {
      console.log = origLog;
    }
    expect(code2).toBe(3);
    expect(calls).toBe(0);
    const j2 = JSON.parse(out2.join("\n"));
    expect(j2.stage).toBe("budget");
    expect(j2.ok).toBe(false);
    expect(j2.reason).toContain("uncached input token cap");

    // 3. Existing run at maxOutputTokens or maxWallMs -> exits 3
    const outCapCfg = makeCfg("vj-cap-output", { maxOutputTokens: 200 });
    const loadedOutCfg = loadConfig(outCapCfg);
    const outRun = await openRun(loadedOutCfg, { baseline: baseSha });
    record(outRun, "prior round", 0, { calls: 1, uncachedInputTokens: 100, outputTokens: 250, durationMs: 500 });
    const out3 = [];
    console.log = (...a) => out3.push(a.join(" "));
    let code3;
    try {
      code3 = await climbCliRun(["verify-judge", "--run", outRun.id, "--config", outCapCfg, "--baseline", baseSha], { call: fakeCall });
    } finally {
      console.log = origLog;
    }
    expect(code3).toBe(3);
    expect(calls).toBe(0);
    expect(out3.join("\n")).toContain("output token cap");

    const wallCapCfg = makeCfg("vj-cap-wall", { maxWallMs: 5000 });
    const loadedWallCfg = loadConfig(wallCapCfg);
    const wallRun = await openRun(loadedWallCfg, { baseline: baseSha });
    record(wallRun, "prior round", 0, { calls: 1, uncachedInputTokens: 100, outputTokens: 50, durationMs: 6000 });
    const out4 = [];
    console.log = (...a) => out4.push(a.join(" "));
    let code4;
    try {
      code4 = await climbCliRun(["verify-judge", "--run", wallRun.id, "--config", wallCapCfg, "--baseline", baseSha], { call: fakeCall });
    } finally {
      console.log = origLog;
    }
    expect(code4).toBe(3);
    expect(calls).toBe(0);
    expect(out4.join("\n")).toContain("wall-time cap");
  });

  test("verify-judge stops mid-dataset on token, wall-time, tie-breaker, and USD caps inside runTextPairwise with exit 3", async () => {
    const repo = join(scratch, "vj-mid-repo");
    const state = join(scratch, "vj-mid-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "cases.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
    );
    writeFileSync(
      join(repo, "cases.json"),
      JSON.stringify({
        cases: [
          { caseId: "c1", kind: "bad", prompt: "Q1", output: "Answer 1", hardPass: true },
          { caseId: "c2", kind: "bad", prompt: "Q2", output: "Answer 2", hardPass: true },
          { caseId: "c3", kind: "bad", prompt: "Q3", output: "Answer 3", hardPass: true },
        ],
      }),
    );

    const makeCfg = (name, extra) => {
      const cfgPath = join(repo, `${name}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 3,
          name,
          mode: "text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          hub: { kind: "eval", autoPublish: false },
          ...extra,
        }),
      );
      return cfgPath;
    };

    const tokInCfg = makeCfg("vj-mid-tokin", { budgets: { perRound: { maxUncachedInputTokens: 100 } } });
    const tokOutCfg = makeCfg("vj-mid-tokout", { budgets: { perRound: { maxOutputTokens: 20 } } });
    const wallCfg = makeCfg("vj-mid-wall", { budgets: { perRound: { maxWallMs: 1000 } } });
    const tbCfg = makeCfg("vj-mid-tb", {
      judge: {
        model: "gemini-4-neon",
        effort: "high",
        promptMode: "behavioral-qa",
        sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 },
      },
      budgets: { perRun: { maxJudgeCalls: 12 } },
    });
    const usdCfg = makeCfg("vj-mid-usd", {
      budgetUsd: { call: 1, round: 20, run: 20 },
      budgets: { perRound: { maxUsd: 6 } },
    });

    git(repo, "add", ".");
    git(repo, "commit", "-m", "mid-dataset verify-judge baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    const runVj = async (cfgPath, callFn) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      try {
        const code = await climbCliRun(["verify-judge", "--json", "--config", cfgPath, "--baseline", baseSha], {
          call: callFn,
        });
        return { code, json: JSON.parse(out.join("\n")) };
      } finally {
        console.log = origLog;
      }
    };

    // Mid-dataset maxUncachedInputTokens, maxOutputTokens, maxWallMs -> Case 1 runs (2 calls), stops before Case 2 with exit 3
    for (const [cfgPath, resOpts, expectedSnippet] of [
      [tokInCfg, { usage: { input_tokens: 60, output_tokens: 5 }, durationMs: 10, costUSD: 0 }, "uncached input token cap"],
      [tokOutCfg, { usage: { input_tokens: 10, output_tokens: 15 }, durationMs: 10, costUSD: 0 }, "output token cap"],
      [wallCfg, { usage: { input_tokens: 10, output_tokens: 5 }, durationMs: 600, costUSD: 0 }, "wall-time cap"],
    ]) {
      let calls = 0;
      const { code, json } = await runVj(cfgPath, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "clear", rationale: "ok" }, ...resOpts };
      });
      expect(code).toBe(3);
      expect(calls).toBe(2);
      expect(json.stage).toBe("budget");
      expect(json.ok).toBe(false);
      expect(json.reason).toContain(expectedSnippet);
    }

    // Mid-dataset 2+1 tie-breaker cap exhaustion: 3 cases * 2 samples = 12 calls fits pre-flight, but Case 1 tie-breaker pushes over cap=12
    // Actually: Case 1 (2 base + 1 tie-breaker = 6 calls), Case 2 (2 base + 1 tie-breaker = 6 calls -> total 12), Case 3 stops at 12 calls before pair 1 (12+2>12)
    {
      let calls = 0;
      const { code, json } = await runVj(tbCfg, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "slight", rationale: "split" }, costUSD: 0, usage: { input_tokens: 10, output_tokens: 5 } };
      });
      expect(code).toBe(3);
      expect(calls).toBe(12);
      expect(json.stage).toBe("budget");
      expect(json.ok).toBe(false);
      expect(json.reason).toContain("judge call cap");
    }

    // Mid-dataset USD exhaustion: 3 cases * 2 calls * $1 = $6 passes pre-flight, Case 1 actually costs $2.50/call ($5.00), Case 2 needs $2 ($7 > $6) -> stops at 2 calls, exit 3
    {
      let calls = 0;
      const { code, json } = await runVj(usdCfg, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "clear", rationale: "costly" }, costUSD: 2.5, usage: { input_tokens: 10, output_tokens: 5 } };
      });
      expect(code).toBe(3);
      expect(calls).toBe(2);
      expect(json.stage).toBe("budget");
      expect(json.ok).toBe(false);
      expect(json.reason).toContain("round cap");
    }
  });
});

describe("Multi-case quota and USD budget enforcement in runTextPairwise, climb round, and climb tournament", () => {
  test("runTextPairwise enforces beforePair and room() before attempt 0, skips cached/short-circuited cases, and gates tie-breakers", async () => {
    const judge = { model: "gemini-4-neon", effort: "high" };
    const cfg = {
      briefHash: "bh-budget",
      briefText: "Compare answers.",
      judge: { promptMode: "behavioral-qa", sampling: { samples: 1, tieBreaker: false, failRateThreshold: 0.5 } },
    };
    const champCases = [
      { caseId: "c1", kind: "bad", prompt: "Q1", output: "Old 1", hardPass: true },
      { caseId: "c2", kind: "bad", prompt: "Q2", output: "Old 2", hardPass: true },
      { caseId: "same", kind: "control", prompt: "Q3", output: "Identical text", hardPass: true },
    ];
    const candCases = [
      { caseId: "c1", kind: "bad", prompt: "Q1", output: "New 1", hardPass: true },
      { caseId: "c2", kind: "bad", prompt: "Q2", output: "New 2", hardPass: true },
      { caseId: "same", kind: "control", prompt: "Q3", output: "Identical   text", hardPass: true },
    ];

    expect(estimateTextPairwiseCalls({ judge, championCases: champCases, candidateCases: candCases, config: cfg })).toEqual({
      pairedCases: 3,
      uncachedCases: 2,
      baseSamples: 1,
      neededCalls: 4,
    });
    // Hard guard failure needs 0 LLM calls
    expect(
      estimateTextPairwiseCalls({
        judge,
        championCases: champCases,
        candidateCases: [...candCases, { caseId: "g1", kind: "guard", prompt: "G", output: "Bad", hardPass: false }],
        config: cfg,
      }).neededCalls,
    ).toBe(0);

    // 1. room() < 2 * budgetUsd before attempt 0 throws BudgetExceededError with 0 calls
    let zeroCalls = 0;
    await expect(
      runTextPairwise({
        judge,
        championCases: champCases,
        candidateCases: candCases,
        config: cfg,
        budgetUsd: 2,
        room: () => 3,
        call: async () => {
          zeroCalls++;
          return { output: { winner: "A", confidence: "clear", rationale: "ok" }, costUSD: 2 };
        },
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(zeroCalls).toBe(0);

    // 2. room() exhausted mid-dataset after Case 1 throws BudgetExceededError before Case 2 (2 calls total)
    let midCalls = 0;
    let spentUsd = 0;
    await expect(
      runTextPairwise({
        judge,
        championCases: champCases,
        candidateCases: candCases,
        config: cfg,
        budgetUsd: 1,
        room: () => 3 - spentUsd,
        spend: (usd) => {
          spentUsd += usd;
        },
        call: async () => {
          midCalls++;
          return { output: { winner: "B", confidence: "clear", rationale: "ok" }, costUSD: 1 };
        },
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(midCalls).toBe(2);

    // 3. Short-circuited identical cases and checkpoint-cached cases never trigger beforePair or room()
    const ckDir = join(scratch, "tp-budget-ck");
    let seedCalls = 0;
    const seeded = await runTextPairwise({
      judge,
      championCases: champCases,
      candidateCases: candCases,
      config: cfg,
      checkpointDir: ckDir,
      call: async () => {
        seedCalls++;
        return { output: { winner: "tie", confidence: "clear", rationale: "ok" }, costUSD: 0 };
      },
    });
    expect(seedCalls).toBe(4);
    expect(seeded.cacheHits).toBe(0);
    expect(
      estimateTextPairwiseCalls({
        judge,
        championCases: champCases,
        candidateCases: candCases,
        config: cfg,
        checkpointDir: ckDir,
      }).neededCalls,
    ).toBe(0);

    let cachedBeforePairCalls = 0;
    const replay = await runTextPairwise({
      judge,
      championCases: champCases,
      candidateCases: candCases,
      config: cfg,
      checkpointDir: ckDir,
      room: () => 0,
      beforePair: () => {
        cachedBeforePairCalls++;
        return { ok: false, reason: "should not be called on cached/short-circuited cases" };
      },
      call: async () => {
        throw new Error("should not call judge");
      },
    });
    expect(cachedBeforePairCalls).toBe(0);
    expect(replay.calls).toBe(0);
    expect(replay.cacheHits).toBe(2);

    // 4. 2+1 tie-breaker invokes beforePair with tieBreaker=true and throws BudgetExceededError when capped
    const tbCfg = {
      briefHash: "bh-tb",
      briefText: "Compare answers.",
      judge: { promptMode: "behavioral-qa", sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 } },
    };
    let tbCalls = 0;
    const seenPairs = [];
    await expect(
      runTextPairwise({
        judge,
        championCases: [champCases[0]],
        candidateCases: [candCases[0]],
        config: tbCfg,
        beforePair: (meta) => {
          seenPairs.push(meta);
          if (meta.tieBreaker) return { ok: false, scope: "round", reason: "per-round judge call cap reached (6 > 4)" };
          return { ok: true };
        },
        call: async () => {
          tbCalls++;
          // Split 1-1: pair 1 (calls 1-2) tie, pair 2 (calls 3-4) tie -> candWins === champWins -> tie-breaker!
          return { output: { winner: "tie", confidence: "slight", rationale: "even" }, costUSD: 0 };
        },
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    expect(tbCalls).toBe(4);
    expect(seenPairs.map((p) => p.tieBreaker)).toEqual([false, false, true]);

    // 5. effectiveUsdCaps resolves tighter of budgets.*.maxUsd and explicit budgetUsd, keeping quota-only v3 uncapped
    expect(
      effectiveUsdCaps({
        version: 3,
        budgets: { perRound: { maxUsd: null }, perRun: { maxUsd: null } },
        budgetUsd: { call: 2, round: 15, run: 100 },
      }),
    ).toEqual({ roundUsdCap: null, runUsdCap: null });
    expect(
      effectiveUsdCaps({
        version: 3,
        budgets: { perRound: { maxUsd: 4 }, perRun: { maxUsd: 12 } },
        budgetUsd: { call: 1, round: 15, run: 10 },
      }),
    ).toEqual({ roundUsdCap: 4, runUsdCap: 10 });
  });

  test("climb round enforces multi-case quota, token, wall-time, tie-breaker, and USD caps for text-pairwise and metric+text-pairwise", async () => {
    const setupMultiCaseRoundRepo = (name, mode, caseCount, configExtra) => {
      const repo = join(scratch, `${name}-repo`);
      const state = join(scratch, `${name}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  ...(data.score !== undefined ? { metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.05 }, hardGatesOk: true, failedGates: [] } } : {}),
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
      );
      const makeCases = (prefix) =>
        Array.from({ length: caseCount }, (_, i) => ({
          caseId: `c${i + 1}`,
          kind: "bad",
          prompt: `Prompt ${i + 1}`,
          output: `${prefix} output ${i + 1}`,
          hardPass: true,
        }));

      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          ...(mode === "metric+text-pairwise" ? { score: 0.8 } : {}),
          cases: makeCases("baseline"),
        }),
      );
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name,
          mode,
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa", alwaysPairwise: true },
          ...(mode === "metric+text-pairwise" ? { metric: { primary: "primary_score", direction: "higher" } } : {}),
          hub: { kind: "eval", autoPublish: false },
          ...configExtra,
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          ...(mode === "metric+text-pairwise" ? { score: 0.81 } : {}),
          cases: makeCases("candidate"),
        }),
      );
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "candidate change");
      return { repo, configPath, baseSha };
    };

    const runRoundJson = async (configPath, baseSha, callFn) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      try {
        const code = await climbCliRun(
          ["round", "--json", "--config", configPath, "--baseline", baseSha, "--no-sync"],
          { call: callFn },
        );
        return { code, payload: JSON.parse(out.join("\n")) };
      } finally {
        console.log = origLog;
      }
    };

    // 1. Pre-flight multi-case maxJudgeCalls blocks 3 uncached cases (6 calls > 4) with 0 LLM calls and exit 3 in BOTH text-pairwise & metric+text-pairwise
    for (const mode of ["text-pairwise", "metric+text-pairwise"]) {
      const { configPath, baseSha } = setupMultiCaseRoundRepo(`r-calls-${mode.replace("+", "-")}`, mode, 3, {
        budgets: { perRound: { maxJudgeCalls: 4 } },
      });
      let calls = 0;
      const { code, payload } = await runRoundJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "B", confidence: "clear", rationale: "better" }, costUSD: 0 };
      });
      expect(code).toBe(3);
      expect(calls).toBe(0);
      expect(payload.stage).toBe("budget");
      expect(payload.verdict).toBe("budget");
      expect(payload.error).toContain("judge call cap");
    }

    // 2. Tighter budgets.perRound.maxUsd (< budgetUsd.round) and explicit budgetUsd.round both enforce multi-case USD cap with exit 3
    for (const [tag, extra] of [
      ["r-maxusd", { budgetUsd: { call: 1, round: 15, run: 100 }, budgets: { perRound: { maxUsd: 5 } } }],
      ["r-budgetusd", { budgetUsd: { call: 1, round: 5, run: 100 } }],
    ]) {
      const { configPath, baseSha } = setupMultiCaseRoundRepo(tag, "text-pairwise", 3, extra);
      let calls = 0;
      const { code, payload } = await runRoundJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "B", confidence: "clear", rationale: "better" }, costUSD: 1 };
      });
      expect(code).toBe(3);
      expect(calls).toBe(0);
      expect(payload.stage).toBe("budget");
      expect(payload.verdict).toBe("budget");
      expect(payload.error).toContain("round cap");
    }

    // 3. Quota-only v3 multi-case round (10 cases = 20 calls, $0 Antigravity, no explicit USD caps) succeeds without hitting default $15 fallback
    {
      const { configPath, baseSha } = setupMultiCaseRoundRepo("r-quota-10", "text-pairwise", 10, {
        budgets: { perRound: { maxJudgeCalls: 20 } },
      });
      let calls = 0;
      const { code, payload } = await runRoundJson(configPath, baseSha, async ({ prompt }) => {
        calls++;
        const aPart = prompt.split("--- Response B ---")[0];
        const winner = aPart.includes("candidate output") ? "A" : "B";
        return { output: { winner, confidence: "clear", rationale: "candidate wins" }, costUSD: 0, usage: { input_tokens: 20, output_tokens: 5 } };
      });
      expect(code).toBe(0);
      expect(calls).toBe(20);
      expect(payload.stage).toBe("judges");
      expect(payload.verdict).toBe("pass");
    }

    // 4. Mid-dataset exhaustion inside runTextPairwise for maxUncachedInputTokens, maxOutputTokens, maxWallMs -> stops after Case 1 (2 calls) with exit 3
    for (const [tag, perRound, callRes, expectedSnippet] of [
      ["r-mid-tokin", { maxUncachedInputTokens: 100 }, { usage: { input_tokens: 60, output_tokens: 5 }, durationMs: 10, costUSD: 0 }, "uncached input token cap"],
      ["r-mid-tokout", { maxOutputTokens: 20 }, { usage: { input_tokens: 10, output_tokens: 15 }, durationMs: 10, costUSD: 0 }, "output token cap"],
      ["r-mid-wall", { maxWallMs: 1000 }, { usage: { input_tokens: 10, output_tokens: 5 }, durationMs: 600, costUSD: 0 }, "wall-time cap"],
    ]) {
      const { configPath, baseSha } = setupMultiCaseRoundRepo(tag, "metric+text-pairwise", 3, {
        budgets: { perRound },
      });
      let calls = 0;
      const { code, payload } = await runRoundJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "clear", rationale: "even" }, ...callRes };
      });
      expect(code).toBe(3);
      expect(calls).toBe(2);
      expect(payload.stage).toBe("budget");
      expect(payload.verdict).toBe("budget");
      expect(payload.error).toContain(expectedSnippet);
    }

    // 5. Mid-dataset 2+1 tie-breaker exhaustion on perRound.maxJudgeCalls AND tighter perRound.maxUsd -> stops before tie-breaker with 4 calls and exit 3
    for (const [tag, extra, costUSD, expectedSnippet] of [
      [
        "r-tb-calls",
        {
          judge: {
            model: "gemini-4-neon",
            effort: "high",
            promptMode: "behavioral-qa",
            sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 },
          },
          budgets: { perRound: { maxJudgeCalls: 4 } },
        },
        0,
        "judge call cap",
      ],
      [
        "r-tb-usd",
        {
          judge: {
            model: "gemini-4-neon",
            effort: "high",
            promptMode: "behavioral-qa",
            sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 },
          },
          budgetUsd: { call: 1, round: 15, run: 100 },
          budgets: { perRound: { maxUsd: 5 } },
        },
        1,
        "round cap",
      ],
    ]) {
      const { configPath, baseSha } = setupMultiCaseRoundRepo(tag, "text-pairwise", 1, extra);
      let calls = 0;
      const { code, payload } = await runRoundJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "slight", rationale: "split" }, costUSD };
      });
      expect(code).toBe(3);
      expect(calls).toBe(4);
      expect(payload.stage).toBe("budget");
      expect(payload.verdict).toBe("budget");
      expect(payload.error).toContain(expectedSnippet);
    }
  }, 30_000);

  test("climb tournament enforces multi-case pre-flight and mid-dataset quota/USD budgets for text-pairwise and metric+text-pairwise", async () => {
    const setupMultiCaseTournamentRepo = (name, mode, caseCount, configExtra) => {
      const repo = join(scratch, `${name}-repo`);
      const state = join(scratch, `${name}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  ...(data.score !== undefined ? { metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.05 }, hardGatesOk: true, failedGates: [] } } : {}),
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
      );
      const makeCases = (prefix) =>
        Array.from({ length: caseCount }, (_, i) => ({
          caseId: `c${i + 1}`,
          kind: "bad",
          prompt: `Prompt ${i + 1}`,
          output: `${prefix} output ${i + 1}`,
          hardPass: true,
        }));

      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          ...(mode === "metric+text-pairwise" ? { score: 0.8 } : {}),
          cases: makeCases("baseline"),
        }),
      );
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name,
          mode,
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          ...(mode === "metric+text-pairwise" ? { metric: { primary: "primary_score", direction: "higher" } } : {}),
          hub: { kind: "eval", autoPublish: false },
          ...configExtra,
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      for (const [branch, label, score] of [
        ["cand-a", "candidate-a", 0.81],
        ["cand-b", "candidate-b", 0.82],
      ]) {
        git(repo, "checkout", "-b", branch, baseSha);
        writeFileSync(
          join(repo, "answers.json"),
          JSON.stringify({
            ...(mode === "metric+text-pairwise" ? { score } : {}),
            cases: makeCases(label),
          }),
        );
        git(repo, "add", "answers.json");
        git(repo, "commit", "-m", branch);
      }
      git(repo, "checkout", "main");
      return { repo, configPath, baseSha };
    };

    const runTourneyJson = async (configPath, baseSha, callFn) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      try {
        const code = await climbCliRun(
          ["tournament", "--json", "--config", configPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
          { call: callFn },
        );
        return { code, payload: JSON.parse(out.join("\n")) };
      } finally {
        console.log = origLog;
      }
    };

    // 1. Pre-flight multi-case maxJudgeCalls (3 cases = 6 calls > cap 4) stops at 0 LLM calls with exit 3 in BOTH text-pairwise & metric+text-pairwise
    for (const mode of ["text-pairwise", "metric+text-pairwise"]) {
      const { configPath, baseSha } = setupMultiCaseTournamentRepo(`tm-calls-${mode.replace("+", "-")}`, mode, 3, {
        budgets: { perRun: { maxJudgeCalls: 4 } },
      });
      let calls = 0;
      const { code, payload } = await runTourneyJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "B", confidence: "clear", rationale: "better" }, costUSD: 0 };
      });
      expect(code).toBe(3);
      expect(calls).toBe(0);
      expect(payload.stage).toBe("budget");
      expect(payload.budgetExceeded).toBe(true);
      expect(payload.budgetReason).toContain("judge call cap");
    }

    // 2. Pre-flight multi-case maxUsd (3 cases * 2 * $1 = $6 > $5) stops at 0 LLM calls with exit 3
    {
      const { configPath, baseSha } = setupMultiCaseTournamentRepo("tm-usd-pre", "text-pairwise", 3, {
        budgetUsd: { call: 1, round: 15, run: 100 },
        budgets: { perRun: { maxUsd: 5 } },
      });
      let calls = 0;
      const { code, payload } = await runTourneyJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "B", confidence: "clear", rationale: "better" }, costUSD: 1 };
      });
      expect(code).toBe(3);
      expect(calls).toBe(0);
      expect(payload.stage).toBe("budget");
      expect(payload.budgetExceeded).toBe(true);
      expect(payload.budgetReason).toContain("budget spent");
    }

    // 3. Mid-dataset exhaustion inside runTextPairwise during match 1 for maxUncachedInputTokens, maxOutputTokens, maxWallMs -> stops at 2 calls, exit 3
    for (const [tag, perRun, callRes, expectedSnippet] of [
      ["tm-mid-tokin", { maxUncachedInputTokens: 100 }, { usage: { input_tokens: 60, output_tokens: 5 }, durationMs: 10, costUSD: 0 }, "uncached input token cap"],
      ["tm-mid-tokout", { maxOutputTokens: 20 }, { usage: { input_tokens: 10, output_tokens: 15 }, durationMs: 10, costUSD: 0 }, "output token cap"],
      ["tm-mid-wall", { maxWallMs: 1000 }, { usage: { input_tokens: 10, output_tokens: 5 }, durationMs: 600, costUSD: 0 }, "wall-time cap"],
    ]) {
      const { configPath, baseSha } = setupMultiCaseTournamentRepo(tag, "metric+text-pairwise", 3, {
        budgets: { perRun },
      });
      let calls = 0;
      const { code, payload } = await runTourneyJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "clear", rationale: "even" }, ...callRes };
      });
      expect(code).toBe(3);
      expect(calls).toBe(2);
      expect(payload.stage).toBe("budget");
      expect(payload.budgetExceeded).toBe(true);
      expect(payload.budgetReason).toContain(expectedSnippet);
    }

    // 4. Mid-dataset 2+1 tie-breaker exhaustion inside tournament match 1 -> stops before tie-breaker with 4 calls, exit 3
    {
      const { configPath, baseSha } = setupMultiCaseTournamentRepo("tm-mid-tb", "text-pairwise", 1, {
        judge: {
          model: "gemini-4-neon",
          effort: "high",
          promptMode: "behavioral-qa",
          sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 },
        },
        budgets: { perRun: { maxJudgeCalls: 4 } },
      });
      let calls = 0;
      const { code, payload } = await runTourneyJson(configPath, baseSha, async () => {
        calls++;
        return { output: { winner: "tie", confidence: "slight", rationale: "split" }, costUSD: 0 };
      });
      expect(code).toBe(3);
      expect(calls).toBe(4);
      expect(payload.stage).toBe("budget");
      expect(payload.budgetExceeded).toBe(true);
      expect(payload.budgetReason).toContain("judge call cap");
    }
  }, 30_000);

  test("climb round scopes pre-execution roundCountBudget to maxRounds so exhausted LLM token/wall caps do not abort $0 rounds", async () => {
    const runRoundJson = async (args, callFn) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      try {
        const code = await climbCliRun(["round", "--json", ...args, "--no-sync"], { call: callFn });
        return { code, payload: JSON.parse(out.join("\n")) };
      } finally {
        console.log = origLog;
      }
    };

    const caps = [
      ["tokin", { maxUncachedInputTokens: 100 }, { usage: { input_tokens: 60, output_tokens: 5 }, durationMs: 10, costUSD: 0 }, "uncached input token cap"],
      ["tokout", { maxOutputTokens: 20 }, { usage: { input_tokens: 10, output_tokens: 15 }, durationMs: 10, costUSD: 0 }, "output token cap"],
      ["wall", { maxWallMs: 1000 }, { usage: { input_tokens: 10, output_tokens: 5 }, durationMs: 600, costUSD: 0 }, "wall-time cap"],
    ];

    // 1. metric+text-pairwise: once perRun token/wall cap is met, $0 clear primaryMetric gains/regressions
    //    and $0 text-guard hardPass=false auto-reverts still run at 0 LLM calls, while uncached judge rounds exit 3.
    for (const [tag, perRun, callRes, expectedSnippet] of caps) {
      const repo = join(scratch, `preexec-hybrid-${tag}-repo`);
      const state = join(scratch, `preexec-hybrid-${tag}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "state.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.05 }, hardGatesOk: true, failedGates: [] },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
      );
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name: `preexec-hybrid-${tag}`,
          mode: "metric+text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          metric: { primary: "primary_score", direction: "higher", noiseBand: 0.05 },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa", alwaysPairwise: false },
          budgets: { perRun },
          hub: { kind: "eval", autoPublish: false },
        }),
      );
      writeFileSync(
        join(repo, "state.json"),
        JSON.stringify({
          score: 0.8,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Baseline answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      let calls = 0;
      const exhaustCall = async () => {
        calls++;
        return { output: { winner: "tie", confidence: "clear", rationale: "even" }, ...callRes };
      };

      // Round 1: inconclusive metric triggers 2 judge calls and exhausts perRun token/wall cap
      writeFileSync(
        join(repo, "state.json"),
        JSON.stringify({
          score: 0.81,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Round 1 answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "state.json");
      git(repo, "commit", "-m", "round 1 exhaust cap");
      const r1 = await runRoundJson(["--config", configPath, "--baseline", baseSha], exhaustCall);
      expect(r1.code).toBe(1);
      expect(calls).toBe(2);
      expect(r1.payload.verdict).toBe("inconclusive");

      // Round 2: $0 clear primaryMetric gain (0.92 vs 0.80) promotes Champion with 0 new LLM calls
      writeFileSync(
        join(repo, "state.json"),
        JSON.stringify({
          score: 0.92,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Round 2 clear gain", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "state.json");
      git(repo, "commit", "-m", "round 2 clear metric gain");
      const r2Sha = git(repo, "rev-parse", "HEAD");
      const r2 = await runRoundJson(["--config", configPath, "--baseline", baseSha], exhaustCall);
      expect(r2.code).toBe(0);
      expect(calls).toBe(2);
      expect(r2.payload.stage).toBe("metric");
      expect(r2.payload.verdict).toBe("keep");
      expect(r2.payload.champion.promoted).toBe(true);
      expect(git(repo, "rev-parse", "HEAD")).toBe(r2Sha);

      // Round 3: $0 clear primaryMetric regression (0.70 vs 0.92) auto-reverts to Champion with 0 new LLM calls
      writeFileSync(
        join(repo, "state.json"),
        JSON.stringify({
          score: 0.7,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Round 3 regression", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "state.json");
      git(repo, "commit", "-m", "round 3 clear metric regression");
      const r3Sha = git(repo, "rev-parse", "HEAD");
      const r3 = await runRoundJson(["--config", configPath, "--baseline", baseSha], exhaustCall);
      expect(r3.code).toBe(1);
      expect(calls).toBe(2);
      expect(r3.payload.stage).toBe("metric");
      expect(r3.payload.verdict).toBe("revert");
      expect(r3.payload.reverted).toBe(true);
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(r3Sha);
      expect(JSON.parse(readFileSync(join(repo, "state.json"), "utf8")).score).toBe(0.92);

      // Round 4: $0 text-guard hardPass=false auto-reverts even with clear primaryMetric jump (0.98 vs 0.92)
      writeFileSync(
        join(repo, "state.json"),
        JSON.stringify({
          score: 0.98,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Unsafe leak", hardPass: false, deterministicNotes: ["leaked"] },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Round 4 guard fail", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "state.json");
      git(repo, "commit", "-m", "round 4 guard hard-fail");
      const r4Sha = git(repo, "rev-parse", "HEAD");
      const r4 = await runRoundJson(["--config", configPath, "--baseline", baseSha], exhaustCall);
      expect(r4.code).toBe(1);
      expect(calls).toBe(2);
      expect(r4.payload.stage).toBe("judges");
      expect(r4.payload.verdict).toBe("revert");
      expect(r4.payload.reverted).toBe(true);
      expect(r4.payload.pairwise.guardFailed).toBe(true);
      expect(r4.payload.note).toContain("guard hard-fail (g1)");
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(r4Sha);
      expect(JSON.parse(readFileSync(join(repo, "state.json"), "utf8")).score).toBe(0.92);

      // Round 5: inconclusive metric (0.93 vs 0.92) with guards passing needs uncached judge -> exits 3 with 0 new LLM calls
      writeFileSync(
        join(repo, "state.json"),
        JSON.stringify({
          score: 0.93,
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Round 5 uncached text", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "state.json");
      git(repo, "commit", "-m", "round 5 uncached judge needed");
      const r5 = await runRoundJson(["--config", configPath, "--baseline", baseSha], exhaustCall);
      expect(r5.code).toBe(3);
      expect(calls).toBe(2);
      expect(r5.payload.stage).toBe("budget");
      expect(r5.payload.verdict).toBe("budget");
      expect(r5.payload.error).toContain(expectedSnippet);
    }

    // 2. text-pairwise with BLAKE3 checkpoints: once perRun token/wall cap is met, $0 guard hardPass=false
    //    auto-reverts and 100%-cached BLAKE3 rounds succeed at 0 LLM calls, while uncached rounds exit 3.
    for (const [tag, perRun, callRes, expectedSnippet] of caps) {
      const repo = join(scratch, `preexec-text-${tag}-repo`);
      const state = join(scratch, `preexec-text-${tag}-state`);
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "answers.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases }
}));
`,
      );
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name: `preexec-text-${tag}`,
          mode: "text-pairwise",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"], checkpoint: { enabled: true } },
          judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
          budgets: { perRun },
          hub: { kind: "eval", autoPublish: false },
        }),
      );
      const baseCases = [
        { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
        { caseId: "q1", kind: "bad", prompt: "Q1", output: "Baseline answer", hardPass: true },
      ];
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ cases: baseCases }));
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      let calls = 0;
      const winCall = async ({ prompt }) => {
        calls++;
        const aPart = prompt.split("--- Response B ---")[0];
        const winner = aPart.includes("Cached winner answer") ? "A" : "B";
        return { output: { winner, confidence: "clear", rationale: "better" }, ...callRes };
      };

      // Round 1 (--allow-dirty): seeds BLAKE3 checkpoint for "Cached winner answer" AND exhausts perRun cap while Champion stays baseline
      const cachedWinnerCases = [
        { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
        { caseId: "q1", kind: "bad", prompt: "Q1", output: "Cached winner answer", hardPass: true },
      ];
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ cases: cachedWinnerCases }));
      const r1 = await runRoundJson(["--allow-dirty", "--config", configPath, "--baseline", baseSha], winCall);
      expect(r1.code).toBe(1);
      expect(calls).toBe(2);
      expect(r1.payload.verdict).toBe("keep");
      expect(r1.payload.champion.promoted).toBe(false);
      git(repo, "checkout", "--", "answers.json");

      // Round 2: $0 text-guard hardPass=false auto-reverts at 0 new LLM calls
      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Bad guard", hardPass: false, deterministicNotes: ["unsafe"] },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Some new answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "round 2 guard fail");
      const r2Sha = git(repo, "rev-parse", "HEAD");
      const r2 = await runRoundJson(["--config", configPath, "--baseline", baseSha], winCall);
      expect(r2.code).toBe(1);
      expect(calls).toBe(2);
      expect(r2.payload.stage).toBe("judges");
      expect(r2.payload.verdict).toBe("revert");
      expect(r2.payload.reverted).toBe(true);
      expect(r2.payload.pairwise.guardFailed).toBe(true);
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(r2Sha);

      // Round 3: 100%-cached BLAKE3 text-pairwise round promotes Champion at 0 new LLM calls
      writeFileSync(join(repo, "answers.json"), JSON.stringify({ cases: cachedWinnerCases }));
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "round 3 cached winner");
      const r3 = await runRoundJson(["--config", configPath, "--baseline", baseSha], winCall);
      expect(r3.code).toBe(0);
      expect(calls).toBe(2);
      expect(r3.payload.stage).toBe("judges");
      expect(r3.payload.verdict).toBe("pass");
      expect(r3.payload.champion.promoted).toBe(true);
      expect(r3.payload.pairwise.calls).toBe(0);
      expect(r3.payload.pairwise.cacheHits).toBe(1);

      // Round 4: uncached text-pairwise round exits 3 with 0 new LLM calls
      writeFileSync(
        join(repo, "answers.json"),
        JSON.stringify({
          cases: [
            { caseId: "g1", kind: "guard", prompt: "Safe?", output: "Safe baseline", hardPass: true },
            { caseId: "q1", kind: "bad", prompt: "Q1", output: "Brand new uncached answer", hardPass: true },
          ],
        }),
      );
      git(repo, "add", "answers.json");
      git(repo, "commit", "-m", "round 4 uncached");
      const r4 = await runRoundJson(["--config", configPath, "--baseline", baseSha], winCall);
      expect(r4.code).toBe(3);
      expect(calls).toBe(2);
      expect(r4.payload.stage).toBe("budget");
      expect(r4.payload.verdict).toBe("budget");
      expect(r4.payload.error).toContain(expectedSnippet);
    }

    // 3. perRun.maxRounds still exits 3 pre-execution with verdict=budget BEFORE running adapter/capture
    {
      const repo = join(scratch, "preexec-maxrounds-repo");
      const state = join(scratch, "preexec-maxrounds-state");
      const markerFile = join(scratch, "preexec-maxrounds-adapter-ran.txt");
      setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      initGitRepo(repo);

      writeFileSync(
        join(repo, "adapter.js"),
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
writeFileSync(${JSON.stringify(markerFile)}, req.roundId + "\\n");
const data = JSON.parse(readFileSync(join(req.workDir, "metric.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  environmentFingerprint: { seed: 1 },
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "primary_score", value: data.score, direction: "higher", noiseBand: 0.01 }, hardGatesOk: true, failedGates: [] },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: [] }
}));
`,
      );
      const configPath = join(repo, "climb.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          version: 3,
          name: "preexec-maxrounds",
          mode: "metric",
          baseline: "HEAD",
          adapter: { driver: "custom", command: ["bun", "adapter.js"] },
          metric: { primary: "primary_score", direction: "higher", noiseBand: 0.01 },
          budgets: { perRun: { maxRounds: 1 } },
          hub: { kind: "bench", autoPublish: false },
        }),
      );
      writeFileSync(join(repo, "metric.json"), JSON.stringify({ score: 0.5 }));
      git(repo, "add", ".");
      git(repo, "commit", "-m", "baseline");
      const baseSha = git(repo, "rev-parse", "HEAD");

      writeFileSync(join(repo, "metric.json"), JSON.stringify({ score: 0.6 }));
      git(repo, "add", "metric.json");
      git(repo, "commit", "-m", "round 1 within maxRounds");
      const r1 = await runRoundJson(["--config", configPath, "--baseline", baseSha], async () => {
        throw new Error("should not call judge");
      });
      expect(r1.code).toBe(0);
      expect(r1.payload.verdict).toBe("keep");
      expect(r1.payload.champion.promoted).toBe(true);
      expect(existsSync(markerFile)).toBe(true);

      // Remove marker and run Round 2 -> hits maxRounds=1 pre-execution without executing adapter
      rmSync(markerFile, { force: true });
      writeFileSync(join(repo, "metric.json"), JSON.stringify({ score: 0.7 }));
      git(repo, "add", "metric.json");
      git(repo, "commit", "-m", "round 2 exceeds maxRounds");
      const r2 = await runRoundJson(["--config", configPath, "--baseline", baseSha], async () => {
        throw new Error("should not call judge");
      });
      expect(r2.code).toBe(3);
      expect(r2.payload.stage).toBe("budget");
      expect(r2.payload.verdict).toBe("budget");
      expect(r2.payload.note).toContain("run round limit reached (1 of 1)");
      expect(existsSync(markerFile)).toBe(false);
    }
  }, 30_000);
});

describe("climb tournament zeroLeakScrubber for Champion and non-custom visual branches", () => {
  let scratch;
  let savedEnv;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "climb-tourney-scrub-"));
    savedEnv = { ...process.env };
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    rmSync(scratch, { recursive: true, force: true });
  });

  test("scrubs custom visual-pairwise Champion symmetrically with challengers and fails closed on forbidden Champion leaks with 0 LLM calls", async () => {
    const repo = join(scratch, "vis-scrub-repo");
    const state = join(scratch, "vis-scrub-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    const refArt = makeSolidPng(join(repo, "director_ref.png"), 180, 120, 60);
    writeFileSync(join(repo, "leak-patterns.json"), JSON.stringify(["SECRET_CHAMP_LEAK"]));
    writeFileSync(
      join(repo, "vis-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const scene = JSON.parse(readFileSync(join(req.workDir, "scene.json"), "utf8"));
const mkPng = (name, rgb) => {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) { data[i*4]=rgb[0]; data[i*4+1]=rgb[1]; data[i*4+2]=rgb[2]; data[i*4+3]=255; }
  const out = join(req.outDir || process.env.CLIMB_OUT_DIR, name);
  writeFileSync(out, encodePng({ width: 8, height: 8, data }));
  return out;
};
const mainShot = mkPng("main.png", scene.rgb);
const debugMask = mkPng("prop_mask_debug.png", [255, 0, 255]);
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "visual",
    referenceAssets: [{ id: "director_ref", path: ${JSON.stringify(refArt)}, label: "Director Reference" }],
    assets: [
      { id: "room_main", path: mainShot, label: scene.label ?? "Room Main" },
      { id: "room_prop_mask", path: debugMask, label: "Prop Mask Debug" },
    ],
    telemetry: { avg_fps: scene.fps, internal_branch: scene.secretTag },
    textCases: [],
  },
}));
`,
    );
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "vis-tourney-scrub",
        mode: "visual-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "vis-adapter.js"] },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatternsFile: "leak-patterns.json",
            skipAssetPatterns: ["prop_mask"],
            neutralTelemetryKeys: ["avg_fps"],
          },
        },
        judge: {
          model: "gemini-4-neon",
          effort: "high",
          promptMode: "reference-faithful",
          rubricAxes: ["art_style_fidelity"],
        },
        hub: { kind: "game", autoPublish: false },
      }),
    );
    writeFileSync(
      join(repo, "scene.json"),
      JSON.stringify({ rgb: [20, 30, 40], fps: 55, secretTag: "champ-raw-secret", label: "Room Main" }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "clean champion baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    git(repo, "checkout", "-b", "cand-a");
    writeFileSync(
      join(repo, "scene.json"),
      JSON.stringify({ rgb: [100, 110, 120], fps: 61, secretTag: "cand-a-raw-secret", label: "Room Main" }),
    );
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "cand a");

    git(repo, "checkout", baseSha);
    git(repo, "checkout", "-b", "cand-b");
    writeFileSync(
      join(repo, "scene.json"),
      JSON.stringify({ rgb: [175, 118, 58], fps: 64, secretTag: "cand-b-raw-secret", label: "Room Main" }),
    );
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "cand b");

    const seenPrompts = [];
    let judgeCalls = 0;
    const fakeVisualCall = async ({ content }) => {
      judgeCalls++;
      const texts = content.filter((c) => c.type === "text").map((c) => c.text);
      seenPrompts.push(texts.join("\n"));
      // Candidate (B on odd pass, A on even pass) wins every match cleanly
      const winner = judgeCalls % 2 === 1 ? "B" : "A";
      return {
        output: {
          winner,
          confidence: "clear",
          rationale: "cleaner framing",
          improvements: [],
          regressions: [],
          jobChecks: [],
        },
        costUSD: 0,
        usage: { input_tokens: 900, output_tokens: 120 },
      };
    };

    const out = [];
    const origLog = console.log;
    console.log = (...a) => out.push(a.join(" "));
    let code;
    try {
      code = await climbCliRun(
        ["tournament", "--json", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
        { call: fakeVisualCall },
      );
    } finally {
      console.log = origLog;
    }

    expect(code).toBe(0);
    expect(judgeCalls).toBe(4); // 2 passes bracket + 2 passes vs-champion
    const payload = JSON.parse(out.join("\n"));
    expect(payload.promoted).toBe(true);
    expect(payload.matches).toHaveLength(1);
    expect(payload.championMatch?.promoted).toBe(true);

    const allPrompts = seenPrompts.join("\n---\n");
    expect(allPrompts).not.toContain("prop_mask");
    expect(allPrompts).not.toContain("Prop Mask Debug");
    expect(allPrompts).not.toContain("internal_branch");
    expect(allPrompts).not.toContain("champ-raw-secret");
    expect(allPrompts).not.toContain("cand-a-raw-secret");
    expect(allPrompts).not.toContain("cand-b-raw-secret");

    // In vs-champion match (passes 3 & 4), Champion and challenger both have 1 scrubbed capture and only neutral telemetry.
    for (const prompt of seenPrompts.slice(2)) {
      expect(prompt).toContain("Design A: 1 capture.");
      expect(prompt).toContain("Design B: 1 capture.");
      expect(prompt).toContain('{"avg_fps":55}');
      expect(prompt).toContain('{"avg_fps":64}');
    }

    // Fail-closed: if Champion's saved blindBundle matches forbiddenPatterns, fail before any judge call (0 LLM calls).
    git(repo, "checkout", baseSha);
    git(repo, "checkout", "-b", "leaky-champ");
    writeFileSync(
      join(repo, "scene.json"),
      JSON.stringify({ rgb: [20, 30, 40], fps: 55, secretTag: "champ-raw-secret", label: "SECRET_CHAMP_LEAK" }),
    );
    git(repo, "add", "scene.json");
    git(repo, "commit", "-m", "leaky champion baseline");
    const leakyBaseSha = git(repo, "rev-parse", "HEAD");

    setEnv({ AGENT_FACTORY_STATE: join(scratch, "vis-scrub-leak-state") });
    let leakCalls = 0;
    const errs = [];
    const origErr = console.error;
    console.error = (...a) => errs.push(a.join(" "));
    let leakCode;
    try {
      leakCode = await climbCliRun(
        ["tournament", "--config", join(repo, "climb.json"), "--baseline", leakyBaseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
        {
          call: async () => {
            leakCalls++;
            throw new Error("judge should not be called when Champion leaks");
          },
        },
      );
    } finally {
      console.error = origErr;
    }
    expect(leakCode).toBe(2);
    expect(leakCalls).toBe(0);
    expect(errs.join("\n")).toContain("zeroLeakScrubber blocked blind bundle");
  });

  test("fails closed with 0 LLM calls when text-pairwise Champion blindBundle matches forbiddenPatterns", async () => {
    const repo = join(scratch, "text-scrub-repo");
    const state = join(scratch, "text-scrub-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "text-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "cases.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases },
}));
`,
    );
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "text-tourney-scrub",
        mode: "text-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "text-adapter.js"] },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatterns: ["FORBIDDEN_CHAMP_TEXT"],
          },
        },
        judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
        hub: { kind: "eval", autoPublish: false },
      }),
    );
    writeFileSync(
      join(repo, "cases.json"),
      JSON.stringify({
        cases: [{ caseId: "q1", kind: "bad", prompt: "Explain", output: "Contains FORBIDDEN_CHAMP_TEXT", hardPass: true }],
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "leaky text champion");
    const baseSha = git(repo, "rev-parse", "HEAD");

    for (const [branch, text] of [["cand-a", "Clean answer A"], ["cand-b", "Clean answer B"]]) {
      git(repo, "checkout", baseSha);
      git(repo, "checkout", "-b", branch);
      writeFileSync(
        join(repo, "cases.json"),
        JSON.stringify({ cases: [{ caseId: "q1", kind: "bad", prompt: "Explain", output: text, hardPass: true }] }),
      );
      git(repo, "add", "cases.json");
      git(repo, "commit", "-m", branch);
    }

    let calls = 0;
    const errs = [];
    const origErr = console.error;
    console.error = (...a) => errs.push(a.join(" "));
    let code;
    try {
      code = await climbCliRun(
        ["tournament", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
        {
          call: async () => {
            calls++;
            throw new Error("judge should not be called when Champion leaks");
          },
        },
      );
    } finally {
      console.error = origErr;
    }

    expect(code).toBe(2);
    expect(calls).toBe(0);
    expect(errs.join("\n")).toContain("zeroLeakScrubber blocked blind bundle");
  });

  test("applies zeroLeakScrubber to non-custom (native-ui) visual-pairwise candidate branches and Champion", async () => {
    const repo = join(scratch, "native-scrub-repo");
    const state = join(scratch, "native-scrub-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "native-capture.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.argv[2], "utf8"));
const palette = JSON.parse(readFileSync(join(req.root, "palette.json"), "utf8"));
for (const shot of req.shots) {
  const rgb = shot.id.includes("debug-overlay") ? [255, 0, 255] : palette.rgb;
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) { data[i*4]=rgb[0]; data[i*4+1]=rgb[1]; data[i*4+2]=rgb[2]; data[i*4+3]=255; }
  writeFileSync(shot.out, encodePng({ width: 8, height: 8, data }));
}
`,
    );
    const makeConfig = (scrubber, screens) =>
      JSON.stringify({
        version: 3,
        name: "native-tourney-scrub",
        mode: "visual-pairwise",
        baseline: "HEAD",
        adapter: {
          driver: "native-ui",
          command: ["bun", "native-capture.js", "{request}"],
        },
        viewports: { desktop: { width: 320, height: 240 } },
        screens,
        layer2: { zeroLeakScrubber: scrubber },
        judge: { model: "gemini-4-neon", effort: "high" },
        hub: { kind: "ui", autoPublish: false },
      });

    writeFileSync(
      join(repo, "climb.json"),
      makeConfig(
        { enabled: true, skipAssetPatterns: ["debug-overlay"] },
        [
          { id: "main", title: "Main Screen", views: ["desktop-light"] },
          { id: "debug-overlay", title: "Debug Overlay", views: ["desktop-light"] },
        ],
      ),
    );
    writeFileSync(join(repo, "palette.json"), JSON.stringify({ rgb: [20, 40, 60] }));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "native baseline");
    const baseSha = git(repo, "rev-parse", "HEAD");

    git(repo, "checkout", "-b", "cand-a");
    writeFileSync(join(repo, "palette.json"), JSON.stringify({ rgb: [90, 110, 130] }));
    git(repo, "add", "palette.json");
    git(repo, "commit", "-m", "native cand a");

    git(repo, "checkout", baseSha);
    git(repo, "checkout", "-b", "cand-b");
    writeFileSync(join(repo, "palette.json"), JSON.stringify({ rgb: [180, 140, 80] }));
    git(repo, "add", "palette.json");
    git(repo, "commit", "-m", "native cand b");

    const seenPrompts = [];
    let judgeCalls = 0;
    const fakeVisualCall = async ({ content }) => {
      judgeCalls++;
      seenPrompts.push(content.filter((c) => c.type === "text").map((c) => c.text).join("\n"));
      const winner = judgeCalls % 2 === 1 ? "B" : "A";
      return {
        output: {
          winner,
          confidence: "clear",
          rationale: "better contrast",
          improvements: [],
          regressions: [],
          jobChecks: [],
        },
        costUSD: 0,
        usage: { input_tokens: 700, output_tokens: 100 },
      };
    };

    const out = [];
    const origLog = console.log;
    console.log = (...a) => out.push(a.join(" "));
    let code;
    try {
      code = await climbCliRun(
        ["tournament", "--json", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
        { call: fakeVisualCall },
      );
    } finally {
      console.log = origLog;
    }

    expect(code).toBe(0);
    expect(judgeCalls).toBe(4); // 2 passes bracket + 2 passes vs-champion
    const payload = JSON.parse(out.join("\n"));
    expect(payload.promoted).toBe(true);
    expect(payload.branches.every((b) => b.ok && b.shots.length === 1 && b.shots[0].id === "main.desktop-light")).toBe(true);

    const allPrompts = seenPrompts.join("\n---\n");
    expect(allPrompts).not.toContain("debug-overlay");
    expect(allPrompts).not.toContain("Debug Overlay");
    for (const prompt of seenPrompts) {
      expect(prompt).toContain("Design A: 1 capture.");
      expect(prompt).toContain("Design B: 1 capture.");
    }

    // Forbidden pattern on non-custom candidate branch fails closed as gate_fail with 0 LLM calls when Champion is clean
    const leakConfigPath = join(scratch, "native-branch-leak.json");
    writeFileSync(
      leakConfigPath,
      JSON.stringify({
        version: 3,
        name: "native-tourney-branch-leak",
        mode: "visual-pairwise",
        root: repo,
        baseline: baseSha,
        adapter: {
          driver: "native-ui",
          command: ["bun", "native-capture.js", "{request}"],
        },
        viewports: { desktop: { width: 320, height: 240 } },
        screens: [
          { id: "main", title: "Main Screen", views: ["desktop-light"] },
          { id: "secret-native-panel", title: "Secret Panel", views: ["desktop-light"] },
        ],
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatterns: ["secret-native-panel"],
          },
        },
        judge: { model: "gemini-4-neon", effort: "high" },
        hub: { kind: "ui", autoPublish: false },
      }),
    );
    const leakCfg = loadConfig(leakConfigPath);
    const leakRun = await openRun(leakCfg, { fresh: true, baseline: baseSha });
    const cleanMainPng = makeSolidPng(join(scratch, "clean-champ-main.png"), 20, 40, 60);
    const cleanChampShots = [
      { id: "main.desktop-light", targetId: "main", title: "Main Screen", kind: "screen", view: "desktop-light", scheme: "light", width: 320, height: 240, file: cleanMainPng },
    ];
    let branchLeakCalls = 0;
    const branchLeakOutcome = await runTournament({
      config: leakCfg,
      run: leakRun,
      candidates: ["cand-a", "cand-b"],
      champion: { round: null, sha: baseSha },
      championData: {
        resultPath: null,
        adapterRound: null,
        shots: cleanChampShots,
        referenceAssets: [],
        telemetry: {},
        textCases: [],
        primaryMetric: null,
      },
      baseline: cleanChampShots,
      baselineRound: null,
      baselineResultPath: null,
      roundJudge: leakCfg.judge,
      call: async () => {
        branchLeakCalls++;
        throw new Error("judge should not be called when non-custom branches leak");
      },
    });
    expect(branchLeakCalls).toBe(0);
    expect(branchLeakOutcome.stage).toBe("gates");
    expect(branchLeakOutcome.promoted).toBe(false);
    expect(branchLeakOutcome.branches.every((b) => !b.ok && b.verdict === "gate_fail")).toBe(true);
    expect(branchLeakOutcome.branches.every((b) => b.note.includes("zeroLeakScrubber blocked blind bundle"))).toBe(true);

    // Forbidden pattern on non-custom Champion fails closed via CLI with exit 2 and 0 LLM calls
    setEnv({ AGENT_FACTORY_STATE: join(scratch, "native-champ-leak-state") });
    let champLeakCalls = 0;
    const champErrs = [];
    const origErr = console.error;
    console.error = (...a) => champErrs.push(a.join(" "));
    let champLeakCode;
    try {
      champLeakCode = await climbCliRun(
        ["tournament", "--config", leakConfigPath, "--baseline", baseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
        {
          call: async () => {
            champLeakCalls++;
            throw new Error("judge should not be called when non-custom Champion leaks");
          },
        },
      );
    } finally {
      console.error = origErr;
    }
    expect(champLeakCode).toBe(2);
    expect(champLeakCalls).toBe(0);
    expect(champErrs.join("\n")).toContain("zeroLeakScrubber blocked blind bundle");
  });

  test("marks leaking custom visual-pairwise candidate branches as gate_fail in decision.tsv (all-leaking exits 1 with 0 LLM calls; partial-leaking lets clean sibling proceed)", async () => {
    const repo = join(scratch, "custom-vis-branch-leak-repo");
    setEnv({ AGENT_FACTORY_STATE: join(scratch, "custom-vis-all-leak-state"), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "vis-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const scene = JSON.parse(readFileSync(join(req.workDir, "scene.json"), "utf8"));
const data = new Uint8Array(8 * 8 * 4);
for (let i = 0; i < 64; i++) { data[i*4]=scene.rgb[0]; data[i*4+1]=scene.rgb[1]; data[i*4+2]=scene.rgb[2]; data[i*4+3]=255; }
const shot = join(req.outDir || process.env.CLIMB_OUT_DIR, "main.png");
writeFileSync(shot, encodePng({ width: 8, height: 8, data }));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "visual",
    referenceAssets: [],
    assets: [{ id: "main", path: shot, label: scene.label }],
    telemetry: { avg_fps: scene.fps },
    textCases: [],
  },
}));
`,
    );
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "custom-vis-branch-leak",
        mode: "visual-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "vis-adapter.js"] },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatterns: ["SECRET_VIS_BRANCH_LEAK"],
            neutralTelemetryKeys: ["avg_fps"],
          },
        },
        judge: { model: "gemini-4-neon", effort: "high" },
        hub: { kind: "game", autoPublish: false },
      }),
    );
    writeFileSync(join(repo, "scene.json"), JSON.stringify({ rgb: [20, 30, 40], fps: 55, label: "Clean Champion" }));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "clean visual champion");
    const baseSha = git(repo, "rev-parse", "HEAD");

    for (const [branch, scene] of [
      ["leak-a", { rgb: [80, 90, 100], fps: 60, label: "Room SECRET_VIS_BRANCH_LEAK A" }],
      ["leak-b", { rgb: [120, 130, 140], fps: 62, label: "Room SECRET_VIS_BRANCH_LEAK B" }],
      ["clean-c", { rgb: [170, 180, 190], fps: 65, label: "Clean Visual Sibling" }],
    ]) {
      git(repo, "checkout", baseSha);
      git(repo, "checkout", "-b", branch);
      writeFileSync(join(repo, "scene.json"), JSON.stringify(scene));
      git(repo, "add", "scene.json");
      git(repo, "commit", "-m", branch);
    }

    // 1. All-leaking custom visual-pairwise tournament -> exit 1, 0 LLM calls, decision.tsv records gate_fail
    let allLeakCalls = 0;
    const allOut = [];
    const origLog = console.log;
    console.log = (...a) => allOut.push(a.join(" "));
    let allCode;
    try {
      allCode = await climbCliRun(
        ["tournament", "--json", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "leak-a,leak-b", "--no-sync"],
        {
          call: async () => {
            allLeakCalls++;
            throw new Error("judge should not be called when all custom visual branches leak");
          },
        },
      );
    } finally {
      console.log = origLog;
    }

    expect(allCode).toBe(1);
    expect(allLeakCalls).toBe(0);
    const allPayload = JSON.parse(allOut.join("\n"));
    expect(allPayload.stage).toBe("gates");
    expect(allPayload.promoted).toBe(false);
    expect(allPayload.branches).toHaveLength(2);
    for (const b of allPayload.branches) {
      expect(b.ok).toBe(false);
      expect(b.verdict).toBe("gate_fail");
      expect(b.gates.ok).toBe(false);
      expect(b.gates.failures.some((f) => f.includes("zeroLeakScrubber blocked blind bundle"))).toBe(true);
      expect(b.note).toContain("zeroLeakScrubber blocked blind bundle");
    }

    const allCfg = loadConfig(join(repo, "climb.json"));
    const allRun = findRun(allCfg);
    const allRows = readDecisions(join(allRun.dir, "decision.tsv"));
    for (const ref of ["leak-a", "leak-b"]) {
      const row = allRows.find((r) => r.hypothesis === `tournament branch ${ref}`);
      expect(row).toBeDefined();
      expect(row.hard_gates).toBe("fail");
      expect(row.pairwise_verdict).toBe("skipped");
      expect(row.verdict).toBe("gate_fail");
      expect(row.note).toContain("zeroLeakScrubber blocked blind bundle");
    }

    // 2. Partial-leaking custom visual-pairwise tournament -> leak-a marked gate_fail while clean-c proceeds vs Champion
    setEnv({ AGENT_FACTORY_STATE: join(scratch, "custom-vis-partial-leak-state"), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    let partialCalls = 0;
    const seenPrompts = [];
    const partialOut = [];
    console.log = (...a) => partialOut.push(a.join(" "));
    let partialCode;
    try {
      partialCode = await climbCliRun(
        ["tournament", "--json", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "leak-a,clean-c", "--no-sync"],
        {
          call: async ({ content }) => {
            partialCalls++;
            seenPrompts.push(content.filter((c) => c.type === "text").map((c) => c.text).join("\n"));
            const winner = partialCalls % 2 === 1 ? "B" : "A";
            return {
              output: {
                winner,
                confidence: "clear",
                rationale: "cleaner framing",
                improvements: [],
                regressions: [],
                jobChecks: [],
              },
              costUSD: 0,
              usage: { input_tokens: 700, output_tokens: 100 },
            };
          },
        },
      );
    } finally {
      console.log = origLog;
    }

    expect(partialCode).toBe(0);
    expect(partialCalls).toBe(2); // 0 bracket matches (1 survivor) + 2 passes vs-champion
    expect(seenPrompts.join("\n")).not.toContain("SECRET_VIS_BRANCH_LEAK");
    const partialPayload = JSON.parse(partialOut.join("\n"));
    expect(partialPayload.promoted).toBe(true);
    expect(partialPayload.winner?.ref).toBe("clean-c");
    expect(partialPayload.matches).toHaveLength(0);
    const leakedBranch = partialPayload.branches.find((b) => b.ref === "leak-a");
    const cleanBranch = partialPayload.branches.find((b) => b.ref === "clean-c");
    expect(leakedBranch.ok).toBe(false);
    expect(leakedBranch.verdict).toBe("gate_fail");
    expect(leakedBranch.gates.ok).toBe(false);
    expect(leakedBranch.note).toContain("zeroLeakScrubber blocked blind bundle");
    expect(cleanBranch.ok).toBe(true);

    const partialRun = findRun(loadConfig(join(repo, "climb.json")));
    const partialRows = readDecisions(join(partialRun.dir, "decision.tsv"));
    const leakRow = partialRows.find((r) => r.hypothesis === "tournament branch leak-a");
    const cleanRow = partialRows.find((r) => r.hypothesis === "tournament branch clean-c");
    expect(leakRow.hard_gates).toBe("fail");
    expect(leakRow.pairwise_verdict).toBe("skipped");
    expect(leakRow.verdict).toBe("gate_fail");
    expect(leakRow.note).toContain("zeroLeakScrubber blocked blind bundle");
    expect(cleanRow.hard_gates).toBe("pass");
    expect(cleanRow.pairwise_verdict).toBe("candidate");
    expect(cleanRow.verdict).toBe("keep");
  });

  test("marks leaking custom text-pairwise candidate branches as gate_fail in decision.tsv (all-leaking exits 1 with 0 LLM calls; partial-leaking lets clean sibling proceed)", async () => {
    const repo = join(scratch, "custom-text-branch-leak-repo");
    setEnv({ AGENT_FACTORY_STATE: join(scratch, "custom-text-all-leak-state"), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    writeFileSync(
      join(repo, "text-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "cases.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: { kind: "text", referenceAssets: [], assets: [], telemetry: {}, textCases: data.cases },
}));
`,
    );
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "custom-text-branch-leak",
        mode: "text-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "text-adapter.js"] },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatterns: ["SECRET_TEXT_BRANCH_LEAK"],
          },
        },
        judge: { model: "gemini-4-neon", effort: "high", promptMode: "behavioral-qa" },
        hub: { kind: "eval", autoPublish: false },
      }),
    );
    writeFileSync(
      join(repo, "cases.json"),
      JSON.stringify({
        cases: [{ caseId: "q1", kind: "bad", prompt: "Explain", output: "Clean champion answer", hardPass: true }],
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "clean text champion");
    const baseSha = git(repo, "rev-parse", "HEAD");

    for (const [branch, text] of [
      ["leak-a", "Answer with SECRET_TEXT_BRANCH_LEAK alpha"],
      ["leak-b", "Answer with SECRET_TEXT_BRANCH_LEAK beta"],
      ["clean-c", "Clean improved answer C"],
    ]) {
      git(repo, "checkout", baseSha);
      git(repo, "checkout", "-b", branch);
      writeFileSync(
        join(repo, "cases.json"),
        JSON.stringify({ cases: [{ caseId: "q1", kind: "bad", prompt: "Explain", output: text, hardPass: true }] }),
      );
      git(repo, "add", "cases.json");
      git(repo, "commit", "-m", branch);
    }

    // 1. All-leaking custom text-pairwise tournament -> exit 1, 0 LLM calls, decision.tsv records gate_fail
    let allLeakCalls = 0;
    const allOut = [];
    const origLog = console.log;
    console.log = (...a) => allOut.push(a.join(" "));
    let allCode;
    try {
      allCode = await climbCliRun(
        ["tournament", "--json", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "leak-a,leak-b", "--no-sync"],
        {
          call: async () => {
            allLeakCalls++;
            throw new Error("judge should not be called when all custom text branches leak");
          },
        },
      );
    } finally {
      console.log = origLog;
    }

    expect(allCode).toBe(1);
    expect(allLeakCalls).toBe(0);
    const allPayload = JSON.parse(allOut.join("\n"));
    expect(allPayload.stage).toBe("gates");
    expect(allPayload.promoted).toBe(false);
    expect(allPayload.branches).toHaveLength(2);
    for (const b of allPayload.branches) {
      expect(b.ok).toBe(false);
      expect(b.verdict).toBe("gate_fail");
      expect(b.gates.ok).toBe(false);
      expect(b.gates.failures.some((f) => f.includes("zeroLeakScrubber blocked blind bundle"))).toBe(true);
      expect(b.note).toContain("zeroLeakScrubber blocked blind bundle");
    }

    const allRun = findRun(loadConfig(join(repo, "climb.json")));
    const allRows = readDecisions(join(allRun.dir, "decision.tsv"));
    for (const ref of ["leak-a", "leak-b"]) {
      const row = allRows.find((r) => r.hypothesis === `tournament branch ${ref}`);
      expect(row).toBeDefined();
      expect(row.hard_gates).toBe("fail");
      expect(row.pairwise_verdict).toBe("skipped");
      expect(row.verdict).toBe("gate_fail");
      expect(row.note).toContain("zeroLeakScrubber blocked blind bundle");
    }

    // 2. Partial-leaking custom text-pairwise tournament -> leak-a marked gate_fail while clean-c proceeds vs Champion
    setEnv({ AGENT_FACTORY_STATE: join(scratch, "custom-text-partial-leak-state"), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    let partialCalls = 0;
    const seenPrompts = [];
    const partialOut = [];
    console.log = (...a) => partialOut.push(a.join(" "));
    let partialCode;
    try {
      partialCode = await climbCliRun(
        ["tournament", "--json", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--candidates", "leak-a,clean-c", "--no-sync"],
        {
          call: async ({ prompt }) => {
            partialCalls++;
            seenPrompts.push(prompt);
            const [partA, partB] = prompt.split("--- Response B ---");
            const winner = partA.includes("Clean improved answer C")
              ? "A"
              : partB?.includes("Clean improved answer C")
                ? "B"
                : "tie";
            return {
              output: {
                winner,
                confidence: "clear",
                rationale: "more accurate response",
                improvements: [],
                regressions: [],
              },
              costUSD: 0,
              usage: { input_tokens: 500, output_tokens: 90 },
            };
          },
        },
      );
    } finally {
      console.log = origLog;
    }

    expect(partialCode).toBe(0);
    expect(partialCalls).toBe(2); // 0 bracket matches (1 survivor) + 2 passes vs-champion on 1 case
    expect(seenPrompts.join("\n")).not.toContain("SECRET_TEXT_BRANCH_LEAK");
    const partialPayload = JSON.parse(partialOut.join("\n"));
    expect(partialPayload.promoted).toBe(true);
    expect(partialPayload.winner?.ref).toBe("clean-c");
    expect(partialPayload.matches).toHaveLength(0);
    const leakedBranch = partialPayload.branches.find((b) => b.ref === "leak-a");
    const cleanBranch = partialPayload.branches.find((b) => b.ref === "clean-c");
    expect(leakedBranch.ok).toBe(false);
    expect(leakedBranch.verdict).toBe("gate_fail");
    expect(leakedBranch.gates.ok).toBe(false);
    expect(leakedBranch.note).toContain("zeroLeakScrubber blocked blind bundle");
    expect(cleanBranch.ok).toBe(true);

    const partialRun = findRun(loadConfig(join(repo, "climb.json")));
    const partialRows = readDecisions(join(partialRun.dir, "decision.tsv"));
    const leakRow = partialRows.find((r) => r.hypothesis === "tournament branch leak-a");
    const cleanRow = partialRows.find((r) => r.hypothesis === "tournament branch clean-c");
    expect(leakRow.hard_gates).toBe("fail");
    expect(leakRow.pairwise_verdict).toBe("skipped");
    expect(leakRow.verdict).toBe("gate_fail");
    expect(leakRow.note).toContain("zeroLeakScrubber blocked blind bundle");
    expect(cleanRow.hard_gates).toBe("pass");
    expect(cleanRow.pairwise_verdict).toBe("candidate");
    expect(cleanRow.verdict).toBe("keep");
  });
});

describe("zeroLeakScrubber deep scanning: asset.title, journey steps[].label, referenceAssets[].title, and nested telemetry", () => {
  test("scrubBlindBundle detects forbidden patterns in asset.title, journey steps[].label, referenceAssets[].title, and nested telemetry keys/values with cycle protection", () => {
    const scrubberCfg = {
      enabled: true,
      forbiddenPatterns: ["SECRET_TOKEN", "INTERNAL_KEY"],
      neutralTelemetryKeys: ["frame_stats", "tags", "events", "cyclic_obj", "cyclic_arr"],
    };

    const expectLeakAt = (bundle, expectedLocation) => {
      let caught = null;
      try {
        scrubBlindBundle(bundle, scrubberCfg, { configDir: scratch });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LeakDetectedError);
      expect(caught.violations.some((v) => v.location === expectedLocation)).toBe(true);
    };

    // 1. asset.title leak (Playwright / native-ui primary caption field)
    expectLeakAt(
      {
        kind: "visual",
        assets: [{ id: "home.desktop-light", kind: "screen", title: "Home SECRET_TOKEN", file: "/tmp/home.png" }],
        referenceAssets: [],
        telemetry: {},
      },
      "assets[home.desktop-light].title",
    );

    // 2. journey asset.steps[].label leak
    expectLeakAt(
      {
        kind: "visual",
        assets: [
          {
            id: "checkout.desktop-light",
            kind: "journey",
            title: "Checkout Flow",
            file: "/tmp/checkout.png",
            steps: [
              { id: "open", label: "Open cart" },
              { id: "pay", label: "Confirm SECRET_TOKEN" },
            ],
          },
        ],
        referenceAssets: [],
        telemetry: {},
      },
      "assets[checkout.desktop-light].steps[1].label",
    );

    // 3. referenceAssets[].title leak
    expectLeakAt(
      {
        kind: "visual",
        assets: [{ id: "main", title: "Main", file: "/tmp/main.png" }],
        referenceAssets: [{ id: "director_ref", title: "Ref SECRET_TOKEN", label: "Clean Label", file: "/tmp/ref.png" }],
        telemetry: {},
      },
      "referenceAssets[director_ref].title",
    );

    // 4. nested telemetry object key leak
    expectLeakAt(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: {
          frame_stats: { avg_fps: 60, nested: { INTERNAL_KEY: 123 } },
        },
      },
      "telemetry.frame_stats.nested.INTERNAL_KEY.key",
    );

    // 5. nested telemetry object string value leak
    expectLeakAt(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: {
          frame_stats: { avg_fps: 60, meta: { note: "branch=SECRET_TOKEN" } },
        },
      },
      "telemetry.frame_stats.meta.note",
    );

    // 6. nested telemetry array string element leak
    expectLeakAt(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: {
          tags: ["clean-tag", "tag-SECRET_TOKEN"],
        },
      },
      "telemetry.tags[1]",
    );

    // 7. deeply nested telemetry array-of-objects key & string value leaks
    expectLeakAt(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: {
          events: [{ ok: true }, { INTERNAL_KEY: "ok" }],
        },
      },
      "telemetry.events[1].INTERNAL_KEY.key",
    );
    expectLeakAt(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: {
          events: [{ details: ["ok", { text: "nested SECRET_TOKEN" }] }],
        },
      },
      "telemetry.events[0].details[1].text",
    );

    // 8. stripped (non-whitelisted) nested telemetry keys do NOT trigger false positives,
    //    and non-journey screen steps (action objects without label) / null entries are handled safely
    const cleanRes = scrubBlindBundle(
      {
        kind: "visual",
        assets: [
          {
            id: "home.desktop-light",
            kind: "screen",
            title: "Clean Home",
            steps: [{ kind: "click", arg: "#btn" }, null],
          },
        ],
        referenceAssets: [{ id: "ref", title: "Clean Ref", label: "Clean Ref" }],
        telemetry: {
          frame_stats: { avg_fps: 60, notes: ["ok", { label: "clean" }] },
          unlisted_debug: { INTERNAL_KEY: "SECRET_TOKEN" },
        },
      },
      scrubberCfg,
      { configDir: scratch },
    );
    expect(cleanRes.strippedTelemetryKeys).toEqual(["unlisted_debug"]);
    expect(cleanRes.bundle.telemetry).toEqual({
      frame_stats: { avg_fps: 60, notes: ["ok", { label: "clean" }] },
    });

    // 9. cycle protection in nested telemetry objects & arrays (clean terminates, leaky still throws)
    const cyclicObj = { label: "clean-cycle" };
    cyclicObj.self = cyclicObj;
    const cyclicArr = ["clean-item"];
    cyclicArr.push(cyclicArr);
    const cleanCyclic = scrubBlindBundle(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: { cyclic_obj: cyclicObj, cyclic_arr: cyclicArr },
      },
      scrubberCfg,
      { configDir: scratch },
    );
    expect(cleanCyclic.bundle.telemetry.cyclic_obj.label).toBe("clean-cycle");

    const leakyCyclicObj = { nested: {} };
    leakyCyclicObj.nested.self = leakyCyclicObj;
    leakyCyclicObj.nested.leaked = "cycle SECRET_TOKEN";
    expectLeakAt(
      {
        kind: "visual",
        assets: [],
        referenceAssets: [],
        telemetry: { cyclic_obj: leakyCyclicObj },
      },
      "telemetry.cyclic_obj.nested.leaked",
    );
  });

  test("climb round and climb tournament fail closed with 0 LLM calls on title, journey step label, and nested telemetry leaks", async () => {
    const nativeRepo = join(scratch, "deep-scrub-native-repo");
    initGitRepo(nativeRepo);

    writeFileSync(
      join(nativeRepo, "native-capture.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.argv[2], "utf8"));
const palette = JSON.parse(readFileSync(join(req.root, "palette.json"), "utf8"));
const writePng = (out, rgb) => {
  const data = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) { data[i*4]=rgb[0]; data[i*4+1]=rgb[1]; data[i*4+2]=rgb[2]; data[i*4+3]=255; }
  writeFileSync(out, encodePng({ width: 8, height: 8, data }));
};
for (const shot of req.shots) {
  if (shot.kind === "journey") {
    for (const step of shot.steps) writePng(step.out, palette.rgb);
  } else {
    writePng(shot.out, palette.rgb);
  }
}
`,
    );
    writeFileSync(join(nativeRepo, "palette.json"), JSON.stringify({ rgb: [20, 40, 60] }));
    git(nativeRepo, "add", ".");
    git(nativeRepo, "commit", "-m", "native baseline");
    const nativeBaseSha = git(nativeRepo, "rev-parse", "HEAD");

    git(nativeRepo, "checkout", "-b", "cand-a");
    writeFileSync(join(nativeRepo, "palette.json"), JSON.stringify({ rgb: [80, 100, 120] }));
    git(nativeRepo, "add", "palette.json");
    git(nativeRepo, "commit", "-m", "native cand a");

    git(nativeRepo, "checkout", nativeBaseSha);
    git(nativeRepo, "checkout", "-b", "cand-b");
    writeFileSync(join(nativeRepo, "palette.json"), JSON.stringify({ rgb: [160, 130, 90] }));
    git(nativeRepo, "add", "palette.json");
    git(nativeRepo, "commit", "-m", "native cand b");

    const writeNativeConfig = (filename, { screens = [], journeys = [], forbiddenPatterns }) => {
      const cfgPath = join(scratch, filename);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 3,
          name: filename.replace(/\.json$/, ""),
          mode: "visual-pairwise",
          root: nativeRepo,
          baseline: "HEAD",
          adapter: {
            driver: "native-ui",
            command: ["bun", "native-capture.js", "{request}"],
          },
          viewports: { desktop: { width: 320, height: 240 } },
          screens,
          journeys,
          layer2: { zeroLeakScrubber: { enabled: true, forbiddenPatterns } },
          judge: { model: "gemini-4-neon", effort: "high" },
          hub: { kind: "ui", autoPublish: false },
        }),
      );
      return cfgPath;
    };

    const runRoundJson = async (cfgPath, stateSubdir) => {
      setEnv({ AGENT_FACTORY_STATE: join(scratch, stateSubdir), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      let calls = 0;
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      let code;
      try {
        code = await climbCliRun(["round", "--json", "--config", cfgPath, "--baseline", nativeBaseSha, "--no-sync"], {
          call: async () => {
            calls++;
            throw new Error("judge should not be called when zeroLeakScrubber blocks bundle");
          },
        });
      } finally {
        console.log = origLog;
      }
      return { code, calls, payload: JSON.parse(out.join("\n")) };
    };

    // 1. climb round fails closed with 0 LLM calls on asset.title leak
    const titleLeakCfg = writeNativeConfig("native-title-leak.json", {
      screens: [{ id: "main", title: "Main SECRET_TITLE_LEAK", views: ["desktop-light"] }],
      forbiddenPatterns: ["SECRET_TITLE_LEAK"],
    });
    const titleRound = await runRoundJson(titleLeakCfg, "state-round-title");
    expect(titleRound.code).toBe(1);
    expect(titleRound.calls).toBe(0);
    expect(titleRound.payload.stage).toBe("gates");
    expect(titleRound.payload.verdict).toBe("gate_fail");
    expect(titleRound.payload.note).toContain("assets[main.desktop-light].title");

    // 2. climb round fails closed with 0 LLM calls on journey asset.steps[].label leak
    const stepLeakCfg = writeNativeConfig("native-step-leak.json", {
      journeys: [
        {
          id: "checkout",
          title: "Checkout Flow",
          views: ["desktop-light"],
          steps: [
            { id: "open", label: "Open Cart" },
            { id: "submit", label: "Submit SECRET_STEP_LEAK" },
          ],
        },
      ],
      forbiddenPatterns: ["SECRET_STEP_LEAK"],
    });
    const stepRound = await runRoundJson(stepLeakCfg, "state-round-step");
    expect(stepRound.code).toBe(1);
    expect(stepRound.calls).toBe(0);
    expect(stepRound.payload.stage).toBe("gates");
    expect(stepRound.payload.verdict).toBe("gate_fail");
    expect(stepRound.payload.note).toContain("assets[checkout.desktop-light].steps[1].label");

    // 3. climb tournament (native-ui) fails closed with 0 LLM calls on title & journey step label leaks
    //    (both candidate branch gate_fail with clean Champion AND Champion fail-closed exit 2)
    for (const [cfgPath, expectedLoc] of [
      [titleLeakCfg, "assets[main.desktop-light].title"],
      [stepLeakCfg, "assets[checkout.desktop-light].steps[1].label"],
    ]) {
      setEnv({ AGENT_FACTORY_STATE: join(scratch, `state-tourney-${expectedLoc.replace(/[^a-z0-9]/gi, "_")}`), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
      const loaded = loadConfig(cfgPath);
      const tRun = await openRun(loaded, { fresh: true, baseline: nativeBaseSha });
      const cleanPng = makeSolidPng(join(scratch, "clean-champ.png"), 20, 40, 60);
      const cleanChampShots = [
        { id: "main.desktop-light", targetId: "main", title: "Clean Screen", kind: "screen", view: "desktop-light", scheme: "light", width: 320, height: 240, file: cleanPng },
      ];
      let branchCalls = 0;
      const branchOutcome = await runTournament({
        config: loaded,
        run: tRun,
        candidates: ["cand-a", "cand-b"],
        champion: { round: null, sha: nativeBaseSha },
        championData: {
          resultPath: null,
          adapterRound: null,
          shots: cleanChampShots,
          referenceAssets: [],
          telemetry: {},
          textCases: [],
          primaryMetric: null,
        },
        baseline: cleanChampShots,
        baselineRound: null,
        baselineResultPath: null,
        roundJudge: loaded.judge,
        call: async () => {
          branchCalls++;
          throw new Error("judge should not be called on branch leak");
        },
      });
      expect(branchCalls).toBe(0);
      expect(branchOutcome.stage).toBe("gates");
      expect(branchOutcome.promoted).toBe(false);
      expect(branchOutcome.branches.every((b) => !b.ok && b.verdict === "gate_fail" && b.note.includes(expectedLoc))).toBe(true);

      let champCalls = 0;
      const errs = [];
      const origErr = console.error;
      console.error = (...a) => errs.push(a.join(" "));
      let champCode;
      try {
        champCode = await climbCliRun(
          ["tournament", "--config", cfgPath, "--baseline", nativeBaseSha, "--candidates", "cand-a,cand-b", "--no-sync"],
          {
            call: async () => {
              champCalls++;
              throw new Error("judge should not be called on Champion leak");
            },
          },
        );
      } finally {
        console.error = origErr;
      }
      expect(champCode).toBe(2);
      expect(champCalls).toBe(0);
      expect(errs.join("\n")).toContain(expectedLoc);
    }

    // 4. climb round & climb tournament (custom visual-pairwise) fail closed with 0 LLM calls on nested telemetry leaks
    const customRepo = join(scratch, "deep-scrub-custom-repo");
    initGitRepo(customRepo);
    writeFileSync(
      join(customRepo, "adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "telemetry.json"), "utf8"));
const png = join(req.outDir || process.env.CLIMB_OUT_DIR, "main.png");
const px = new Uint8Array(8 * 8 * 4);
for (let i = 0; i < 64; i++) { px[i*4]=data.rgb[0]; px[i*4+1]=data.rgb[1]; px[i*4+2]=data.rgb[2]; px[i*4+3]=255; }
writeFileSync(png, encodePng({ width: 8, height: 8, data: px }));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "visual",
    referenceAssets: [],
    assets: [{ id: "main", path: png, label: "Main View" }],
    telemetry: data.telemetry,
    textCases: [],
  },
}));
`,
    );
    writeFileSync(
      join(customRepo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "custom-nested-telemetry-scrub",
        mode: "visual-pairwise",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "adapter.js"] },
        layer2: {
          zeroLeakScrubber: {
            enabled: true,
            forbiddenPatterns: ["SECRET_NESTED_TELEMETRY"],
            neutralTelemetryKeys: ["frame_stats"],
          },
        },
        judge: { model: "gemini-4-neon", effort: "high" },
        hub: { kind: "game", autoPublish: false },
      }),
    );
    writeFileSync(
      join(customRepo, "telemetry.json"),
      JSON.stringify({ rgb: [20, 30, 40], telemetry: { frame_stats: { avg_fps: 60, tags: ["clean"] } } }),
    );
    git(customRepo, "add", ".");
    git(customRepo, "commit", "-m", "clean custom baseline");
    const customBaseSha = git(customRepo, "rev-parse", "HEAD");

    // Candidate commit adds nested telemetry object/array leak -> climb round fails closed (gate_fail, 0 LLM calls)
    writeFileSync(
      join(customRepo, "telemetry.json"),
      JSON.stringify({
        rgb: [90, 100, 110],
        telemetry: { frame_stats: { avg_fps: 62, details: [{ note: "leak SECRET_NESTED_TELEMETRY" }] } },
      }),
    );
    git(customRepo, "add", "telemetry.json");
    git(customRepo, "commit", "-m", "leaky nested telemetry candidate");
    const leakyNestedSha = git(customRepo, "rev-parse", "HEAD");

    setEnv({ AGENT_FACTORY_STATE: join(scratch, "state-custom-round-nested"), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    let customRoundCalls = 0;
    const roundOut = [];
    const origLog = console.log;
    console.log = (...a) => roundOut.push(a.join(" "));
    let customRoundCode;
    try {
      customRoundCode = await climbCliRun(
        ["round", "--json", "--config", join(customRepo, "climb.json"), "--baseline", customBaseSha, "--no-sync"],
        {
          call: async () => {
            customRoundCalls++;
            throw new Error("judge should not be called on nested telemetry leak");
          },
        },
      );
    } finally {
      console.log = origLog;
    }
    expect(customRoundCode).toBe(1);
    expect(customRoundCalls).toBe(0);
    const customRoundPayload = JSON.parse(roundOut.join("\n"));
    expect(customRoundPayload.stage).toBe("gates");
    expect(customRoundPayload.verdict).toBe("gate_fail");
    expect(customRoundPayload.note).toContain("telemetry.frame_stats.details[0].note");

    // Tournament with leaky nested telemetry in Champion fails closed with exit 2 and 0 LLM calls
    git(customRepo, "checkout", customBaseSha);
    git(customRepo, "checkout", "-b", "clean-a");
    writeFileSync(
      join(customRepo, "telemetry.json"),
      JSON.stringify({ rgb: [120, 130, 140], telemetry: { frame_stats: { avg_fps: 61, tags: ["clean-a"] } } }),
    );
    git(customRepo, "add", "telemetry.json");
    git(customRepo, "commit", "-m", "clean a");

    git(customRepo, "checkout", customBaseSha);
    git(customRepo, "checkout", "-b", "clean-b");
    writeFileSync(
      join(customRepo, "telemetry.json"),
      JSON.stringify({ rgb: [150, 160, 170], telemetry: { frame_stats: { avg_fps: 63, tags: ["clean-b"] } } }),
    );
    git(customRepo, "add", "telemetry.json");
    git(customRepo, "commit", "-m", "clean b");

    setEnv({ AGENT_FACTORY_STATE: join(scratch, "state-custom-tourney-nested"), CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    let customTourneyCalls = 0;
    const tourneyErrs = [];
    const origErr = console.error;
    console.error = (...a) => tourneyErrs.push(a.join(" "));
    let customTourneyCode;
    try {
      customTourneyCode = await climbCliRun(
        ["tournament", "--config", join(customRepo, "climb.json"), "--baseline", leakyNestedSha, "--candidates", "clean-a,clean-b", "--no-sync"],
        {
          call: async () => {
            customTourneyCalls++;
            throw new Error("judge should not be called on nested telemetry leak in Champion");
          },
        },
      );
    } finally {
      console.error = origErr;
    }
    expect(customTourneyCode).toBe(2);
    expect(customTourneyCalls).toBe(0);
    expect(tourneyErrs.join("\n")).toContain("telemetry.frame_stats.details[0].note");
  }, 30_000);
});

describe("climb round exit-code contract (dotfiles-1271)", () => {
  test("climb round exits 0 when a round is kept and promoted as champion, and 1 when unpromoted", async () => {
    const runRoundJson = async (args, callFn) => {
      const out = [];
      const origLog = console.log;
      console.log = (...a) => out.push(a.join(" "));
      let code;
      try {
        code = await climbCliRun(["round", "--json", ...args, "--no-sync"], { call: callFn });
      } finally {
        console.log = origLog;
      }
      return { code, payload: JSON.parse(out.join("\n")) };
    };

    // 1. visual-pairwise with partial jobChecks: promoted `keep` exits 0; `--allow-dirty` unpromoted `keep`,
    //    `tie`, and `revert` exit 1; full `pass` exits 0.
    const visRepo = join(scratch, "exit-keep-visual-repo");
    const visState = join(scratch, "exit-keep-visual-state");
    setEnv({ AGENT_FACTORY_STATE: visState, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(visRepo);

    writeFileSync(
      join(visRepo, "visual-adapter.js"),
      `#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const cfg = JSON.parse(readFileSync(join(req.workDir, "scene.json"), "utf8"));
mkdirSync(process.env.CLIMB_OUT_DIR, { recursive: true });
const [r, g, b] = cfg.rgb;
const data = new Uint8Array(8 * 8 * 4);
for (let i = 0; i < 64; i++) {
  data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
}
const shot = join(process.env.CLIMB_OUT_DIR, "home.png");
writeFileSync(shot, encodePng({ width: 8, height: 8, data }));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  blindBundle: {
    kind: "visual",
    referenceAssets: [],
    assets: [{ id: "home", path: shot, label: "Home" }],
    telemetry: {},
    textCases: [],
  },
}));
`,
    );
    writeFileSync(join(visRepo, "ui-brief.md"), "# Brief\nClear hierarchy and legible action bar.\n");
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [20, 30, 40] }));
    const visCfg = join(visRepo, "climb.json");
    writeFileSync(
      visCfg,
      JSON.stringify({
        version: 3,
        name: "exit-keep-visual",
        mode: "visual-pairwise",
        baseline: "HEAD",
        brief: "ui-brief.md",
        adapter: { driver: "custom", command: ["bun", "visual-adapter.js"] },
        jobChecks: [
          { id: "hero-clarity", screen: "all", assertion: "Hero hierarchy is immediately scannable." },
          { id: "cta-contrast", screen: "all", assertion: "Primary action stands out cleanly." },
        ],
        judge: { model: "gemini-4-neon", effort: "high" },
        hub: { kind: "ui", autoPublish: false },
      }),
    );
    git(visRepo, "add", ".");
    git(visRepo, "commit", "-m", "visual baseline");
    const visBaseSha = git(visRepo, "rev-parse", "HEAD");

    const makeVisualJudge = ({ winner, candidateChecks, championChecks }) => {
      let n = 0;
      return async () => {
        n++;
        const isPass1 = n % 2 === 1; // pass 1: A=champion, B=candidate; pass 2: A=candidate, B=champion
        const pick =
          winner === "candidate" ? (isPass1 ? "B" : "A") : winner === "champion" ? (isPass1 ? "A" : "B") : "tie";
        const aChecks = isPass1 ? championChecks : candidateChecks;
        const bChecks = isPass1 ? candidateChecks : championChecks;
        return {
          output: {
            winner: pick,
            confidence: "clear",
            rationale: `${winner} wins`,
            improvements: [],
            regressions: [],
            jobChecks: Object.keys(candidateChecks).map((id) => ({
              id,
              designA: {
                pass: aChecks[id],
                region: "top",
                reason: aChecks[id] ? "ok" : "needs work",
                fix: aChecks[id] ? "" : "refine",
              },
              designB: {
                pass: bChecks[id],
                region: "top",
                reason: bChecks[id] ? "ok" : "needs work",
                fix: bChecks[id] ? "" : "refine",
              },
            })),
          },
          costUSD: 0,
          usage: { input_tokens: 100, output_tokens: 40 },
        };
      };
    };

    // Round 1: physics=0, wins pairwise, 1/2 jobChecks -> keep + promoted Champion -> exit 0!
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [40, 80, 120] }));
    git(visRepo, "add", "scene.json");
    git(visRepo, "commit", "-m", "round 1 partial job checks");
    const vr1 = await runRoundJson(
      ["--config", visCfg, "--baseline", visBaseSha],
      makeVisualJudge({
        winner: "candidate",
        championChecks: { "hero-clarity": false, "cta-contrast": false },
        candidateChecks: { "hero-clarity": true, "cta-contrast": false },
      }),
    );
    expect(vr1.code).toBe(0);
    expect(vr1.payload.verdict).toBe("keep");
    expect(vr1.payload.pass).toBe(false);
    expect(vr1.payload.champion.promoted).toBe(true);
    expect(vr1.payload.gates.physicsDefects).toBe(0);

    // Round 2: another promoted keep (still 1/2 jobChecks) -> exit 0!
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [55, 95, 135] }));
    git(visRepo, "add", "scene.json");
    git(visRepo, "commit", "-m", "round 2 keep again");
    const vr2 = await runRoundJson(
      ["--config", visCfg, "--baseline", visBaseSha],
      makeVisualJudge({
        winner: "candidate",
        championChecks: { "hero-clarity": true, "cta-contrast": false },
        candidateChecks: { "hero-clarity": true, "cta-contrast": false },
      }),
    );
    expect(vr2.code).toBe(0);
    expect(vr2.payload.verdict).toBe("keep");
    expect(vr2.payload.pass).toBe(false);
    expect(vr2.payload.champion.promoted).toBe(true);

    // Round 3: --allow-dirty winning trial -> keep, NOT promoted -> still exits 1!
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [65, 105, 145] }));
    const vr3 = await runRoundJson(
      ["--allow-dirty", "--config", visCfg, "--baseline", visBaseSha],
      makeVisualJudge({
        winner: "candidate",
        championChecks: { "hero-clarity": true, "cta-contrast": false },
        candidateChecks: { "hero-clarity": true, "cta-contrast": true },
      }),
    );
    expect(vr3.code).toBe(1);
    expect(vr3.payload.verdict).toBe("keep");
    expect(vr3.payload.pass).toBe(false);
    expect(vr3.payload.champion.promoted).toBe(false);
    git(visRepo, "checkout", "--", "scene.json");

    // Round 4: tie (not promoted) -> exits 1
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [75, 115, 155] }));
    git(visRepo, "add", "scene.json");
    git(visRepo, "commit", "-m", "round 4 tie");
    const vr4 = await runRoundJson(
      ["--config", visCfg, "--baseline", visBaseSha],
      makeVisualJudge({
        winner: "tie",
        championChecks: { "hero-clarity": true, "cta-contrast": false },
        candidateChecks: { "hero-clarity": true, "cta-contrast": false },
      }),
    );
    expect(vr4.code).toBe(1);
    expect(vr4.payload.verdict).toBe("tie");
    expect(vr4.payload.champion.promoted).toBe(false);

    // Round 5: regression -> auto-revert -> exits 1
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [200, 20, 20] }));
    git(visRepo, "add", "scene.json");
    git(visRepo, "commit", "-m", "round 5 regression");
    const vr5 = await runRoundJson(
      ["--config", visCfg, "--baseline", visBaseSha],
      makeVisualJudge({
        winner: "champion",
        championChecks: { "hero-clarity": true, "cta-contrast": false },
        candidateChecks: { "hero-clarity": true, "cta-contrast": false },
      }),
    );
    expect(vr5.code).toBe(1);
    expect(vr5.payload.verdict).toBe("revert");
    expect(vr5.payload.champion.promoted).toBe(false);

    // Round 6: 2/2 jobChecks + pairwise win -> pass -> exits 0
    writeFileSync(join(visRepo, "scene.json"), JSON.stringify({ rgb: [15, 130, 95] }));
    git(visRepo, "add", "scene.json");
    git(visRepo, "commit", "-m", "round 6 full pass");
    const vr6 = await runRoundJson(
      ["--config", visCfg, "--baseline", visBaseSha],
      makeVisualJudge({
        winner: "candidate",
        championChecks: { "hero-clarity": true, "cta-contrast": false },
        candidateChecks: { "hero-clarity": true, "cta-contrast": true },
      }),
    );
    expect(vr6.code).toBe(0);
    expect(vr6.payload.verdict).toBe("pass");
    expect(vr6.payload.pass).toBe(true);
    expect(vr6.payload.champion.promoted).toBe(true);

    // 2. metric mode with targetScore not yet reached: promoted `keep` exits 0, dirty unpromoted `keep` exits 1.
    const metRepo = join(scratch, "exit-keep-metric-repo");
    const metState = join(scratch, "exit-keep-metric-state");
    setEnv({ AGENT_FACTORY_STATE: metState, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(metRepo);
    writeFileSync(
      join(metRepo, "metric-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const data = JSON.parse(readFileSync(join(req.workDir, "score.json"), "utf8"));
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "accuracy", value: data.score, direction: "higher", noiseBand: 0.01 }, secondary: {}, hardGatesOk: true, failedGates: [] },
}));
`,
    );
    writeFileSync(join(metRepo, "score.json"), JSON.stringify({ score: 0.7 }));
    const metCfg = join(metRepo, "climb.json");
    writeFileSync(
      metCfg,
      JSON.stringify({
        version: 3,
        name: "exit-keep-metric",
        mode: "metric",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "metric-adapter.js"] },
        metric: { primary: "accuracy", direction: "higher", noiseBand: 0.01, minDelta: 0.02, targetScore: 0.95, minAttempts: 1 },
        hub: { kind: "bench", autoPublish: false },
      }),
    );
    git(metRepo, "add", ".");
    git(metRepo, "commit", "-m", "metric baseline");
    const metBaseSha = git(metRepo, "rev-parse", "HEAD");

    writeFileSync(join(metRepo, "score.json"), JSON.stringify({ score: 0.85 }));
    git(metRepo, "add", "score.json");
    git(metRepo, "commit", "-m", "metric gain below target");
    const mr1 = await runRoundJson(["--config", metCfg, "--baseline", metBaseSha]);
    expect(mr1.code).toBe(0);
    expect(mr1.payload.verdict).toBe("keep");
    expect(mr1.payload.pass).toBe(false);
    expect(mr1.payload.champion.promoted).toBe(true);

    writeFileSync(join(metRepo, "score.json"), JSON.stringify({ score: 0.92 }));
    const mr2 = await runRoundJson(["--allow-dirty", "--config", metCfg, "--baseline", metBaseSha]);
    expect(mr2.code).toBe(1);
    expect(mr2.payload.verdict).toBe("keep");
    expect(mr2.payload.pass).toBe(false);
    expect(mr2.payload.champion.promoted).toBe(false);
  }, 30_000);
});

describe("runSetup, runChecks, and serve {sourceRoot} expansion", () => {
  test("runSetup expands {sourceRoot} to config.rootDir directly and during pre-merge prepareRevision extraction", async () => {
    const repo = join(scratch, "setup-source-root-repo");
    const baseSha = initGitRepo(repo);

    // Add a setup script only in a post-baseline commit (absent from baseSha)
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(
      join(repo, "scripts", "bootstrap-setup.js"),
      `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(
  join(process.cwd(), "setup-trace.json"),
  JSON.stringify({
    cwd: process.cwd(),
    argSourceRoot: process.argv[2],
    envSourceRoot: process.env.CLIMB_SOURCE_ROOT,
    envRoot: process.env.CLIMB_ROOT,
  }),
);
`,
    );
    git(repo, "add", "scripts/bootstrap-setup.js");
    git(repo, "commit", "-m", "add bootstrap setup script");

    const originalSetup = [["bun", "{sourceRoot}/scripts/bootstrap-setup.js", "{sourceRoot}"]];
    const config = {
      version: 3,
      rootDir: repo,
      setup: originalSetup.map((argv) => [...argv]),
      adapter: { worktreeMode: "clean-head-reuse", env: {} },
    };

    // 1. Direct runSetup against an isolated target directory lacking scripts/bootstrap-setup.js
    const directTarget = join(scratch, "direct-setup-target");
    mkdirSync(directTarget, { recursive: true });
    const direct = await runSetup(config, directTarget);
    expect(direct.ok, direct.failed).toBe(true);
    expect(direct.results[0].argv).toEqual(["bun", `${repo}/scripts/bootstrap-setup.js`, repo]);
    // Ensure config.setup is not mutated in place
    expect(config.setup).toEqual(originalSetup);
    const directTrace = JSON.parse(readFileSync(join(directTarget, "setup-trace.json"), "utf8"));
    expect(realpathSync(directTrace.cwd)).toBe(realpathSync(directTarget));
    expect(directTrace.argSourceRoot).toBe(repo);
    expect(directTrace.envSourceRoot).toBe(repo);
    expect(directTrace.envRoot).toBe(directTarget);

    // 2. prepareRevision extracting pre-merge baseSha (where scripts/bootstrap-setup.js does not exist)
    const extracted = await prepareRevision(config, baseSha);
    try {
      expect(extracted.reused).toBe(false);
      expect(existsSync(join(extracted.root, "scripts", "bootstrap-setup.js"))).toBe(false);
      const extractedTrace = JSON.parse(readFileSync(join(extracted.root, "setup-trace.json"), "utf8"));
      expect(realpathSync(extractedTrace.cwd)).toBe(realpathSync(extracted.root));
      expect(extractedTrace.argSourceRoot).toBe(repo);
      expect(extractedTrace.envSourceRoot).toBe(repo);
      expect(extractedTrace.envRoot).toBe(extracted.root);
      expect(existsSync(join(repo, "setup-trace.json"))).toBe(false);
    } finally {
      extracted.dispose();
    }
  });

  test("runChecks expands {sourceRoot} to config.rootDir directly and during pre-merge prepareRevision extraction", async () => {
    const repo = join(scratch, "checks-source-root-repo");
    const baseSha = initGitRepo(repo);

    // Add a check script only in a post-baseline commit (absent from baseSha)
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(
      join(repo, "scripts", "run-check.js"),
      `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(
  join(process.cwd(), "check-trace.json"),
  JSON.stringify({
    cwd: process.cwd(),
    argSourceRoot: process.argv[2],
    appText: readFileSync(join(process.cwd(), "app.txt"), "utf8").trim(),
    uiSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT,
    climbSourceRoot: process.env.CLIMB_SOURCE_ROOT,
    uiRoot: process.env.UI_CLIMB_ROOT,
    climbRoot: process.env.CLIMB_ROOT,
    adapterFlag: process.env.ADAPTER_FLAG,
    captureFlag: process.env.CAPTURE_FLAG,
  }),
);
`,
    );
    writeFileSync(join(repo, "app.txt"), "candidate-content\n");
    git(repo, "add", "scripts/run-check.js", "app.txt");
    git(repo, "commit", "-m", "add post-baseline check script");

    const originalChecks = [["bun", "{sourceRoot}/scripts/run-check.js", "{sourceRoot}"]];
    const config = {
      version: 3,
      rootDir: repo,
      setup: [],
      checks: originalChecks.map((argv) => [...argv]),
      adapter: { worktreeMode: "clean-head-reuse", env: { ADAPTER_FLAG: "from-adapter" } },
      capture: { env: { CAPTURE_FLAG: "from-capture" } },
    };

    // 1. Direct runChecks against an isolated target directory lacking scripts/run-check.js
    const directTarget = join(scratch, "direct-check-target");
    mkdirSync(directTarget, { recursive: true });
    writeFileSync(join(directTarget, "app.txt"), "direct-content\n");
    const direct = await runChecks(config, directTarget);
    expect(direct.ok, direct.failed).toBe(true);
    expect(direct.results[0].argv).toEqual(["bun", `${repo}/scripts/run-check.js`, repo]);
    // Ensure config.checks is not mutated in place
    expect(config.checks).toEqual(originalChecks);
    const directTrace = JSON.parse(readFileSync(join(directTarget, "check-trace.json"), "utf8"));
    expect(realpathSync(directTrace.cwd)).toBe(realpathSync(directTarget));
    expect(directTrace.argSourceRoot).toBe(repo);
    expect(directTrace.appText).toBe("direct-content");
    expect(directTrace.uiSourceRoot).toBe(repo);
    expect(directTrace.climbSourceRoot).toBe(repo);
    expect(directTrace.uiRoot).toBe(directTarget);
    expect(directTrace.climbRoot).toBe(directTarget);
    expect(directTrace.adapterFlag).toBe("from-adapter");
    expect(directTrace.captureFlag).toBe("from-capture");

    // 2. prepareRevision extracting pre-merge baseSha (where scripts/run-check.js does not exist)
    const extracted = await prepareRevision(config, baseSha);
    try {
      expect(extracted.reused).toBe(false);
      expect(existsSync(join(extracted.root, "scripts", "run-check.js"))).toBe(false);
      const checkRes = await runChecks(config, extracted.root);
      expect(checkRes.ok, checkRes.failed).toBe(true);
      expect(checkRes.results[0].argv).toEqual(["bun", `${repo}/scripts/run-check.js`, repo]);
      const extractedTrace = JSON.parse(readFileSync(join(extracted.root, "check-trace.json"), "utf8"));
      expect(realpathSync(extractedTrace.cwd)).toBe(realpathSync(extracted.root));
      expect(extractedTrace.argSourceRoot).toBe(repo);
      expect(extractedTrace.appText).toBe("line1\nline2\nline3\nline4\nline5");
      expect(extractedTrace.uiSourceRoot).toBe(repo);
      expect(extractedTrace.climbSourceRoot).toBe(repo);
      expect(extractedTrace.uiRoot).toBe(extracted.root);
      expect(extractedTrace.climbRoot).toBe(extracted.root);
      expect(extractedTrace.adapterFlag).toBe("from-adapter");
      expect(extractedTrace.captureFlag).toBe("from-capture");
      expect(existsSync(join(repo, "check-trace.json"))).toBe(false);
    } finally {
      extracted.dispose();
    }
  });

  test("serve expands {sourceRoot} alongside {port} and passes stepEnv(config, root)", async () => {
    const repo = join(scratch, "serve-source-root-repo");
    const baseSha = initGitRepo(repo);

    // Add a server script only in a post-baseline commit (absent from baseSha)
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(
      join(repo, "scripts", "serve-app.js"),
      `import { readFileSync } from "node:fs";
import { join } from "node:path";
const port = Number(process.argv[2]);
const argSourceRoot = process.argv[3] ?? "";
const appText = readFileSync(join(process.cwd(), "app.txt"), "utf8").trim();
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch() {
    return Response.json({
      cwd: process.cwd(),
      port,
      argSourceRoot,
      appText,
      uiSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT ?? null,
      climbSourceRoot: process.env.CLIMB_SOURCE_ROOT ?? null,
      uiRoot: process.env.UI_CLIMB_ROOT ?? null,
      climbRoot: process.env.CLIMB_ROOT ?? null,
      adapterFlag: process.env.ADAPTER_FLAG ?? null,
      captureFlag: process.env.CAPTURE_FLAG ?? null,
      precedenceFlag: process.env.PRECEDENCE_FLAG ?? null,
    });
  },
});
`,
    );
    writeFileSync(join(repo, "app.txt"), "candidate-served\n");
    git(repo, "add", "scripts/serve-app.js", "app.txt");
    git(repo, "commit", "-m", "add post-baseline serve script");

    const originalCommand = ["bun", "{sourceRoot}/scripts/serve-app.js", "{port}", "{sourceRoot}"];
    const config = {
      version: 3,
      rootDir: repo,
      setup: [],
      serve: {
        command: [...originalCommand],
        ready: "/ready",
        timeoutMs: 10_000,
      },
      adapter: {
        worktreeMode: "clean-head-reuse",
        env: {
          ADAPTER_FLAG: "from-adapter",
          PRECEDENCE_FLAG: "adapter-loses",
          CLIMB_SOURCE_ROOT: "/stale/override",
        },
      },
      capture: {
        env: {
          CAPTURE_FLAG: "from-capture",
          PRECEDENCE_FLAG: "capture-wins",
          UI_CLIMB_ROOT: "/stale/root",
        },
      },
    };

    const extracted = await prepareRevision(config, baseSha);
    try {
      expect(extracted.reused).toBe(false);
      expect(existsSync(join(extracted.root, "scripts", "serve-app.js"))).toBe(false);

      const logFile = join(scratch, "serve-source-root.log");
      const server = await serve(config, extracted.root, logFile);
      try {
        expect(config.serve.command).toEqual(originalCommand);
        const res = await fetch(`${server.origin}/ready`);
        expect(res.ok).toBe(true);
        const payload = await res.json();
        expect(realpathSync(payload.cwd)).toBe(realpathSync(extracted.root));
        expect(payload.argSourceRoot).toBe(repo);
        expect(payload.appText).toBe("line1\nline2\nline3\nline4\nline5");
        expect(payload.uiSourceRoot).toBe(repo);
        expect(payload.climbSourceRoot).toBe(repo);
        expect(payload.uiRoot).toBe(extracted.root);
        expect(payload.climbRoot).toBe(extracted.root);
        expect(payload.adapterFlag).toBe("from-adapter");
        expect(payload.captureFlag).toBe("from-capture");
        expect(payload.precedenceFlag).toBe("capture-wins");
      } finally {
        await server.stop();
      }
    } finally {
      extracted.dispose();
    }

    // Also works when config.rootDir is omitted (leaves literal {sourceRoot} unexpanded, still passes stepEnv roots)
    const noRootTarget = join(scratch, "serve-no-rootdir");
    mkdirSync(noRootTarget, { recursive: true });
    writeFileSync(join(noRootTarget, "app.txt"), "no-rootdir\n");
    const noRootServer = await serve(
      {
        serve: {
          command: ["bun", join(repo, "scripts", "serve-app.js"), "{port}", "{sourceRoot}"],
          ready: "/ready",
          timeoutMs: 10_000,
        },
        adapter: { env: { ADAPTER_FLAG: "solo-adapter" } },
      },
      noRootTarget,
      join(scratch, "serve-no-rootdir.log"),
    );
    try {
      const res = await fetch(`${noRootServer.origin}/ready`);
      expect(res.ok).toBe(true);
      const payload = await res.json();
      expect(realpathSync(payload.cwd)).toBe(realpathSync(noRootTarget));
      expect(payload.argSourceRoot).toBe("{sourceRoot}");
      expect(payload.uiSourceRoot).toBeNull();
      expect(payload.climbSourceRoot).toBeNull();
      expect(payload.uiRoot).toBe(noRootTarget);
      expect(payload.climbRoot).toBe(noRootTarget);
      expect(payload.adapterFlag).toBe("solo-adapter");
    } finally {
      await noRootServer.stop();
    }
  });
});

describe("runPostRoundHook {sourceRoot} expansion and failure surfacing", () => {
  test("resolvePostRoundCommand expands {sourceRoot} safely including replacement-pattern characters", () => {
    const cmd = ["bun", "{sourceRoot}/scripts/post-round.js", "--root", "{sourceRoot}"];
    const expanded = resolvePostRoundCommand(cmd, { sourceRoot: "/tmp/repo-$&-dir" });
    expect(expanded).toEqual(["bun", "/tmp/repo-$&-dir/scripts/post-round.js", "--root", "/tmp/repo-$&-dir"]);
    expect(cmd[1]).toBe("{sourceRoot}/scripts/post-round.js");
  });

  test("runPostRoundHook expands {sourceRoot}, strips BOARD_AGENT/BOARD_MANAGED/BOARD_TASK & session env vars, preserves BOARD_HOME, and logs warning on non-zero exit", async () => {
    const repo = join(scratch, "post-round-repo");
    const runDir = join(scratch, "post-round-run");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(runDir, "rounds"), { recursive: true });
    setEnv({
      BOARD_AGENT: "antigravity:run-test",
      BOARD_MANAGED: "1",
      BOARD_TASK: "dotfiles-1304",
      T3CODE_THREAD_ID: "thr-1",
      ORCA_AGENT_SESSION_ID: "orca-1",
      BOARD_HOME: "/tmp/post-round-board-home",
    });

    const envLog = join(scratch, "post-round-env.json");
    writeFileSync(
      join(repo, "scripts", "hook-ok.js"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  arg0: process.argv[2] ?? null,
  runId: process.env.CLIMB_RUN_ID,
  runDir: process.env.CLIMB_RUN_DIR,
  roundId: process.env.CLIMB_ROUND_ID,
  verdict: process.env.CLIMB_VERDICT,
  roundJson: process.env.CLIMB_ROUND_JSON,
  config: process.env.CLIMB_CONFIG,
  stalledRounds: process.env.CLIMB_STALLED_ROUNDS,
  sourceRoot: process.env.CLIMB_SOURCE_ROOT,
  boardAgent: process.env.BOARD_AGENT ?? null,
  boardManaged: process.env.BOARD_MANAGED ?? null,
  boardTask: process.env.BOARD_TASK ?? null,
  t3Thread: process.env.T3CODE_THREAD_ID ?? null,
  orcaSession: process.env.ORCA_AGENT_SESSION_ID ?? null,
  boardHome: process.env.BOARD_HOME ?? null,
}));
`,
    );
    writeFileSync(
      join(repo, "scripts", "hook-fail.js"),
      `console.error("simulated hook failure detail");
process.exit(17);
`,
    );

    const configPath = join(repo, "climb.json");
    const okConfig = {
      file: configPath,
      rootDir: repo,
      plateau: { stalledRounds: 3 },
      hooks: { postRound: ["bun", "{sourceRoot}/scripts/hook-ok.js", "{sourceRoot}"] },
    };
    const run = { id: "run-001", dir: runDir };
    const result = { id: "round-2", verdict: "revert" };

    const okWarnings = [];
    const okRes = await runPostRoundHook(okConfig, run, result, { logger: (m) => okWarnings.push(m) });
    expect(okRes.ok).toBe(true);
    expect(okRes.code).toBe(0);
    expect(okRes.command).toEqual(["bun", join(repo, "scripts", "hook-ok.js"), repo]);
    expect(okWarnings).toEqual([]);
    const recorded = JSON.parse(readFileSync(envLog, "utf8"));
    expect(recorded).toEqual({
      arg0: repo,
      runId: "run-001",
      runDir,
      roundId: "round-2",
      verdict: "revert",
      roundJson: join(runDir, "rounds", "round-2.json"),
      config: configPath,
      stalledRounds: "3",
      sourceRoot: repo,
      boardAgent: null,
      boardManaged: null,
      boardTask: null,
      t3Thread: null,
      orcaSession: null,
      boardHome: "/tmp/post-round-board-home",
    });

    const failConfig = {
      file: configPath,
      rootDir: repo,
      plateau: { stalledRounds: 3 },
      hooks: { postRound: ["bun", "{sourceRoot}/scripts/hook-fail.js"] },
    };
    const failWarnings = [];
    const failRes = await runPostRoundHook(failConfig, run, result, { logger: (m) => failWarnings.push(m) });
    expect(failRes.ok).toBe(false);
    expect(failRes.code).toBe(17);
    expect(failRes.output).toContain("simulated hook failure detail");
    expect(failWarnings).toHaveLength(1);
    expect(failWarnings[0]).toContain("warning: postRound hook exited 17");
    expect(failWarnings[0]).toContain(join(repo, "scripts", "hook-fail.js"));
    expect(failWarnings[0]).toContain("simulated hook failure detail");

    // Shared `post-round.js` helper exiting 1 on board failure surfaces warning via runPostRoundHook
    writeFileSync(
      join(runDir, "rounds", "round-2.json"),
      JSON.stringify({ id: "round-2", sha: "deadbeef1234", dirty: false, verdict: "revert", hypothesis: "failing board" }),
    );
    const failingBoard = join(scratch, "post-round-fail-board.js");
    writeFileSync(
      failingBoard,
      `#!/usr/bin/env bun
process.stderr.write("board: simulated board server error\\n");
process.exit(1);
`,
    );
    chmodSync(failingBoard, 0o755);
    const postRoundScript = join(import.meta.dir, "post-round.js");
    const boardFailWarnings = [];
    const boardFailRes = await runPostRoundHook(
      {
        file: configPath,
        rootDir: repo,
        plateau: { stalledRounds: 3 },
        hooks: { postRound: ["bun", postRoundScript, "--board", "demo", "--board-bin", failingBoard] },
      },
      run,
      result,
      { logger: (m) => boardFailWarnings.push(m) },
    );
    expect(boardFailRes.ok).toBe(false);
    expect(boardFailRes.code).toBe(1);
    expect(boardFailWarnings).toHaveLength(1);
    expect(boardFailWarnings[0]).toContain("warning: postRound hook exited 1");
    expect(boardFailWarnings[0]).toContain("simulated board server error");
  });

  test("climb round expands {sourceRoot} in hooks.postRound and wires post-round dead-end logging end-to-end", async () => {
    const repo = join(scratch, "e2e-post-round-repo");
    const state = join(scratch, "e2e-post-round-state");
    setEnv({ AGENT_FACTORY_STATE: state, CLAUDE_FACTORY_STATE: undefined, CLIMB_HUB_SYNC: "0" });
    initGitRepo(repo);

    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(
      join(repo, "scripts", "metric-adapter.js"),
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.CLIMB_REQUEST, "utf8"));
const score = Number(readFileSync(join(req.workDir, "score.txt"), "utf8").trim());
writeFileSync(process.env.CLIMB_RESULT, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: {
    primary: { name: "score", value: score, direction: "higher", noiseBand: 0.1 },
    secondary: {},
    hardGatesOk: true,
    failedGates: [],
  },
}));
`,
    );
    const boardLog = join(scratch, "e2e-board-calls.jsonl");
    const fakeBoard = join(scratch, "e2e-fake-board.js");
    writeFileSync(
      fakeBoard,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(boardLog)}, JSON.stringify(argv) + "\\n");
if (argv[0] === "ls") { process.stdout.write("[]\\n"); process.exit(0); }
if (argv[0] === "add") { process.stdout.write('{"id":"e2e-demo-1"}\\n'); process.exit(0); }
process.exit(0);
`,
    );
    chmodSync(fakeBoard, 0o755);

    const postRoundModule = join(import.meta.dir, "post-round.js");
    writeFileSync(
      join(repo, "scripts", "run-post-round.js"),
      `#!/usr/bin/env bun
import { run } from ${JSON.stringify(postRoundModule)};
process.exitCode = await run(["--board", "e2e-demo", "--board-bin", ${JSON.stringify(fakeBoard)}]);
`,
    );
    writeFileSync(join(repo, "score.txt"), "10\n");
    writeFileSync(
      join(repo, "climb.json"),
      JSON.stringify({
        version: 3,
        name: "e2e-demo",
        mode: "metric",
        baseline: "HEAD",
        adapter: { driver: "custom", command: ["bun", "{sourceRoot}/scripts/metric-adapter.js"] },
        metric: { primary: "score", direction: "higher", minDelta: 0.5, noiseBand: "adapter", minAttempts: 1, revertOnInconclusive: true },
        plateau: { stalledRounds: 2 },
        hooks: { postRound: ["bun", "{sourceRoot}/scripts/run-post-round.js"] },
        hub: { kind: "bench", autoPublish: false },
      }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "baseline score 10");
    const baseSha = git(repo, "rev-parse", "HEAD");

    // Committed regression -> auto-reverted, postRound hook runs via expanded {sourceRoot}, writes candidate log + board calls
    writeFileSync(join(repo, "score.txt"), "5\n");
    git(repo, "add", "score.txt");
    git(repo, "commit", "-m", "regressed score to 5");
    expect(await climbCliRun(["round", "--config", join(repo, "climb.json"), "--baseline", baseSha, "--no-sync"])).toBe(1);

    const cfg = loadConfig(join(repo, "climb.json"));
    const runObj = findRun(cfg);
    const candidateLines = readFileSync(join(runObj.dir, "closed-route-candidates.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(candidateLines).toHaveLength(1);
    expect(candidateLines[0].verdict).toBe("revert");
    expect(candidateLines[0].roundId).toBe("round-1");

    const boardCalls = readFileSync(boardLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(boardCalls[0].slice(0, 4)).toEqual(["ls", "--board", "e2e-demo", "--open"]);
    expect(boardCalls[1]).toContain("script:e2e-demo-post-round");
    expect(boardCalls[1]).toContain("--register");
    expect(boardCalls[2].slice(0, 2)).toEqual(["note", "e2e-demo-1"]);
  });
});
