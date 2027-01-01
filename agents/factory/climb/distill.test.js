import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAdapterCommand, validateClimbRound } from "./adapter.js";
import { run as climbRun } from "./cli.js";
import { ConfigError, loadConfig, validateConfig } from "./config.js";
import {
  canonicalizeArtifactBuffer,
  compareArtifactCanonical,
  createIsolatedDistillWorkspace,
  evaluateDistillGates,
  matchesForbiddenSeed,
  matchForbiddenPath,
  spearmanRankCorrelation,
} from "./distill.js";
import { CLIMB_DISTILL_DECISION_COLUMNS, readDecisions } from "./ledger.js";
import { baselineVersions, findRun, fullRounds, rounds } from "./run.js";
import { runTournament } from "./tournament.js";

let scratch;
let savedStateDir;
let savedHubDir;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function initRepo(name = "repo") {
  const repo = join(scratch, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# demo\n");
  mkdirSync(join(repo, "data", "holdout"), { recursive: true });
  writeFileSync(join(repo, "data", "holdout", "secret.jsonl"), '{"q":"secret","a":"42"}\n');
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "initial baseline");
  // Simulate origin/main pointing to the pre-merge baseline commit
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "checkout", "-q", "-b", "feat/distill");
  return repo;
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "climb-distill-test-"));
  savedStateDir = process.env.AGENT_FACTORY_STATE;
  savedHubDir = process.env.CLIMB_HUB_DIR;
  process.env.AGENT_FACTORY_STATE = join(scratch, "state");
  process.env.CLIMB_HUB_DIR = join(scratch, "hub");
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.AGENT_FACTORY_STATE;
  else process.env.AGENT_FACTORY_STATE = savedStateDir;
  if (savedHubDir === undefined) delete process.env.CLIMB_HUB_DIR;
  else process.env.CLIMB_HUB_DIR = savedHubDir;
  rmSync(scratch, { recursive: true, force: true });
});

describe("Pillar 1: {sourceRoot} placeholder and artifact schema normalization", () => {
  test("resolveAdapterCommand substitutes {sourceRoot} alongside {request}/{outDir}/{result}", () => {
    const { argv, expectsResultFile } = resolveAdapterCommand(
      ["bun", "run", "{sourceRoot}/scripts/adapter.ts", "--req", "{request}", "--out", "{outDir}", "--res", "{result}"],
      {
        requestPath: "/tmp/req.json",
        outDir: "/tmp/out",
        resultPath: "/tmp/res.json",
        sourceRoot: "/repo/worktree",
      },
    );
    expect(expectsResultFile).toBe(true);
    expect(argv).toEqual([
      "bun",
      "run",
      "/repo/worktree/scripts/adapter.ts",
      "--req",
      "/tmp/req.json",
      "--out",
      "/tmp/out",
      "--res",
      "/tmp/res.json",
    ]);
  });

  test("validateClimbRound normalizes both camelCase and snake_case artifact fields", () => {
    const round = validateClimbRound({
      schema: "climb.round/1",
      metric: { primary: { name: "holdout_score", value: 0.96 } },
      artifact: {
        path: "artifacts/table.json",
        manifest_path: "artifacts/artifact-manifest.json",
        artifact_sha256: "a".repeat(64),
        size_bytes: 2356,
        canonical_bytes: 2356,
        entry_count: 14,
        seed: 42,
        p99_inference_us: 8.83,
        runtime_llm_tokens: 0,
        end_to_end_latency_ms: 12.4,
        tool_calls: 0,
        cost_metrics: { db_reads: 2 },
        inputs: ["data/train.jsonl"],
        sim_fidelity: {
          sim_train_score: 0.95,
          sim_calib_score: 0.94,
          holdout_score: 0.96,
          distinct_cases: 120,
          candidates: [
            { id: "c1", sim_score: 0.7, holdout_score: 0.72 },
            { id: "c2", sim_score: 0.9, holdout_score: 0.93 },
          ],
        },
        zero_leak_attestation: true,
      },
    });
    expect(round.artifact.sha256).toBe("a".repeat(64));
    expect(round.artifact.sizeBytes).toBe(2356);
    expect(round.artifact.p99InferenceUs).toBe(8.83);
    expect(round.artifact.runtimeLlmTokens).toBe(0);
    expect(round.artifact.endToEndLatencyMs).toBe(12.4);
    expect(round.artifact.toolCalls).toBe(0);
    expect(round.artifact.costMetrics).toEqual({ db_reads: 2 });
    expect(round.artifact.simFidelity.simCalibScore).toBe(0.94);
    expect(round.artifact.simFidelity.candidates).toHaveLength(2);
    // Self-reported boolean is NEVER promoted as a trusted gate field
    expect(round.artifact.zeroLeakAttestation).toBeUndefined();
    expect(round.artifact.zero_leak_attestation).toBeUndefined();
  });
});

describe("Pillar 2 & 3: distill config validation, kernel Layer-1 gates, zero-leak, and simFidelity", () => {
  test("validateConfig validates distill schema and defaults maxSimHoldoutGap to tight 0.15", () => {
    const cfg = validateConfig(
      {
        version: 3,
        name: "distill-demo",
        mode: "metric",
        adapter: { driver: "custom", command: ["bun", "run", "{sourceRoot}/adapter.js", "{request}", "{result}"] },
        distill: {
          command: ["bun", "run", "{sourceRoot}/distill.js", "{outArtifact}", "{outManifest}", "{seed}"],
          seed: 42,
          artifactPath: "artifacts/table.json",
          manifestPath: "artifacts/artifact-manifest.json",
          forbiddenSeeds: ["holdout", 999],
          forbiddenPaths: ["data/holdout/**"],
          maxArtifactBytes: 65536,
          maxInferenceUs: 500,
          costGuards: { db_reads: 5, cache_hit_rate: { min: 0.5, max: 1.0 } },
          simFidelity: {},
        },
      },
      join(scratch, "climb.distill.json"),
    );
    expect(cfg.distill.verifyReproducibility).toBe(true);
    expect(cfg.distill.requireZeroRuntimeTokens).toBe(true);
    expect(cfg.distill.simFidelity.enabled).toBe(true);
    expect(cfg.distill.simFidelity.maxSimHoldoutGap).toBe(0.15);
    expect(cfg.distill.costGuards.db_reads).toEqual({ min: null, max: 5 });

    // verifyReproducibility: true without command fails validation
    expect(() =>
      validateConfig(
        {
          version: 3,
          name: "bad",
          mode: "metric",
          adapter: { driver: "custom", command: ["true"] },
          distill: { artifactPath: "artifacts/table.json", verifyReproducibility: true },
        },
        join(scratch, "bad.json"),
      ),
    ).toThrow(ConfigError);

    // Path traversal rejected
    expect(() =>
      validateConfig(
        {
          version: 3,
          name: "bad-path",
          mode: "metric",
          adapter: { driver: "custom", command: ["true"] },
          distill: { artifactPath: "../escape.json", verifyReproducibility: false },
        },
        join(scratch, "bad2.json"),
      ),
    ).toThrow(ConfigError);
  });

  test("canonicalizeArtifactBuffer & compareArtifactCanonical reject whitespace-only minification while accepting real pruning", () => {
    const pretty = Buffer.from(
      JSON.stringify({ z: 1, rules: [{ id: "a", w: 1 }, { id: "b", w: 2 }] }, null, 2) + "\n",
      "utf8",
    );
    const minified = Buffer.from(
      JSON.stringify({ rules: [{ w: 1, id: "a" }, { w: 2, id: "b" }], z: 1 }),
      "utf8",
    );
    const pruned = Buffer.from(JSON.stringify({ rules: [{ id: "a", w: 1 }], z: 1 }), "utf8");

    const wsCmp = compareArtifactCanonical(pretty, minified, "artifacts/policy.json");
    expect(wsCmp.ok).toBe(true);
    expect(wsCmp.rawBytesDelta).toBeLessThan(0);
    expect(wsCmp.canonicalBytesDelta).toBe(0);
    expect(wsCmp.whitespaceOnlyChange).toBe(true);
    expect(wsCmp.shrunk).toBe(false);

    const pruneCmp = compareArtifactCanonical(minified, pruned, "artifacts/policy.json");
    expect(pruneCmp.ok).toBe(true);
    expect(pruneCmp.canonicalBytesDelta).toBeLessThan(0);
    expect(pruneCmp.entryCountDelta).toBe(-1);
    expect(pruneCmp.whitespaceOnlyChange).toBe(false);
    expect(pruneCmp.shrunk).toBe(true);

    // Binary table comparison
    const binCmp = compareArtifactCanonical(Buffer.alloc(1024, 1), Buffer.alloc(512, 2), "artifacts/policy.bin");
    expect(binCmp.ok).toBe(true);
    expect(binCmp.canonicalBytesDelta).toBe(-512);
    expect(binCmp.shrunk).toBe(true);
    expect(binCmp.whitespaceOnlyChange).toBe(false);
  });

  test("matchesForbiddenSeed, matchForbiddenPath, and createIsolatedDistillWorkspace enforce wildcard globs without throwing", () => {
    expect(matchesForbiddenSeed("holdout", ["holdout", "999"])).toBe("holdout");
    expect(matchesForbiddenSeed("holdout-v2", ["holdout"])).toBe("holdout");
    expect(matchesForbiddenSeed("999", ["999"])).toBe("999");
    expect(matchesForbiddenSeed("9990", ["999"])).toBeNull();
    expect(matchesForbiddenSeed("42", ["holdout", "999"])).toBeNull();

    // Wildcard seed globs: single-star, leading-star, double-star, ?, and regex specials
    expect(matchesForbiddenSeed("holdout_1", ["holdout_*"])).toBe("holdout_*");
    expect(matchesForbiddenSeed("HOLDOUT_v2", ["holdout_*"])).toBe("holdout_*");
    expect(matchesForbiddenSeed("train_holdout_1", ["holdout_*"])).toBeNull();
    expect(matchesForbiddenSeed("my_holdout_seed", ["*holdout*"])).toBe("*holdout*");
    expect(matchesForbiddenSeed("pre_holdout_post", ["**holdout**"])).toBe("**holdout**");
    expect(matchesForbiddenSeed("eval-01", ["eval-??"])).toBe("eval-??");
    expect(matchesForbiddenSeed("eval-1", ["eval-??"])).toBeNull();
    expect(matchesForbiddenSeed("eval-123", ["eval-??"])).toBeNull();
    expect(matchesForbiddenSeed("seed+1(foo)", ["seed+1(*)"])).toBe("seed+1(*)");

    // Wildcard path globs: single-star, double-star, leading-star, and ?
    expect(matchForbiddenPath("eval/holdout/foo.json", "eval/holdout/*.json")).toBe(true);
    expect(matchForbiddenPath("eval/holdout/sub/foo.json", "eval/holdout/*.json")).toBe(false);
    expect(matchForbiddenPath("eval/holdout/foo.txt", "eval/holdout/*.json")).toBe(false);
    expect(matchForbiddenPath("eval/holdout.json", "eval/**/holdout.json")).toBe(true);
    expect(matchForbiddenPath("eval/sub/holdout.json", "eval/**/holdout.json")).toBe(true);
    expect(matchForbiddenPath("eval/a/b/holdout.json", "eval/**/holdout.json")).toBe(true);
    expect(matchForbiddenPath("eval/a/other.json", "eval/**/holdout.json")).toBe(false);
    expect(matchForbiddenPath("my_holdout.json", "*holdout*")).toBe(true);
    expect(matchForbiddenPath("eval/my_holdout.json", "**/*holdout*")).toBe(true);
    expect(matchForbiddenPath("eval/holdout/case_1.json", "eval/holdout/case_?.json")).toBe(true);
    expect(matchForbiddenPath("eval/holdout/case_10.json", "eval/holdout/case_?.json")).toBe(false);
    expect(matchForbiddenPath("eval/holdout/case_/.json", "eval/holdout/case_?.json")).toBe(false);
    expect(matchForbiddenPath("data/v1/holdout/secret.jsonl", "data/*/holdout/**")).toBe(true);

    const repo = initRepo("iso-repo");
    mkdirSync(join(repo, "data", "train"), { recursive: true });
    mkdirSync(join(repo, "eval", "holdout"), { recursive: true });
    mkdirSync(join(repo, "eval", "nested", "deep"), { recursive: true });
    mkdirSync(join(repo, "data", "v1"), { recursive: true });
    writeFileSync(join(repo, "data", "train", "ok.jsonl"), '{"q":"train"}\n');
    writeFileSync(join(repo, "eval", "holdout", "foo.json"), '{"secret":1}\n');
    writeFileSync(join(repo, "eval", "holdout", "keep.txt"), "safe\n");
    writeFileSync(join(repo, "eval", "nested", "deep", "holdout.json"), '{"secret":2}\n');
    writeFileSync(join(repo, "root_holdout.txt"), "secret\n");
    writeFileSync(join(repo, "data", "v1", "case_9.json"), '{"secret":3}\n');
    const iso = createIsolatedDistillWorkspace(repo, [
      "data/holdout/**",
      "eval/holdout/*.json",
      "eval/**/holdout.json",
      "*holdout*",
      "data/v?/case_?.json",
    ]);
    try {
      expect(existsSync(join(iso.isoWork, ".git"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "data", "holdout"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "data", "holdout", "secret.jsonl"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "eval", "holdout", "foo.json"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "eval", "holdout", "keep.txt"))).toBe(true);
      expect(existsSync(join(iso.isoWork, "eval", "nested", "deep", "holdout.json"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "root_holdout.txt"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "data", "v1", "case_9.json"))).toBe(false);
      expect(existsSync(join(iso.isoWork, "data", "train", "ok.jsonl"))).toBe(true);
    } finally {
      iso.dispose();
    }
  });

  test("kernel evaluateDistillGates enforces hash separation, caps, costGuards, external zero-leak, and tight simFidelity", async () => {
    const dir = join(scratch, "gates-unit");
    mkdirSync(join(dir, "artifacts"), { recursive: true });

    const cleanBytes = Buffer.from('{"rules":[{"id":"r1","w":1}]}', "utf8");
    const cleanSha = sha256(cleanBytes);
    writeFileSync(join(dir, "artifacts", "table.json"), cleanBytes);
    writeFileSync(
      join(dir, "artifacts", "manifest.json"),
      JSON.stringify({ artifact_sha256: cleanSha, seed: "42", sim_train_score: 0.91, sim_calib_score: 0.90, distinct_cases: 50 }),
    );

    const makeCfg = (distillOverrides = {}) =>
      validateConfig(
        {
          version: 3,
          name: "gates-test",
          mode: "metric",
          adapter: { driver: "custom", command: ["true"] },
          distill: {
            artifactPath: "artifacts/table.json",
            manifestPath: "artifacts/manifest.json",
            seed: 42,
            verifyReproducibility: false,
            forbiddenSeeds: ["holdout", 999],
            forbiddenPaths: ["data/holdout/**"],
            maxArtifactBytes: 100,
            maxInferenceUs: 50,
            requireZeroRuntimeTokens: true,
            maxEndToEndLatencyMs: 25,
            maxToolCalls: 2,
            costGuards: { db_reads: { max: 3 } },
            simFidelity: {
              enabled: true,
              maxSimHoldoutGap: 0.15,
              minDistinctCases: 20,
              minRankCorrelation: 0.5,
            },
            ...distillOverrides,
          },
        },
        join(dir, "climb.distill.json"),
      );

    const goodRound = validateClimbRound({
      schema: "climb.round/1",
      metric: { primary: { name: "holdout_score", value: 0.92 } },
      artifact: {
        sha256: cleanSha,
        sizeBytes: cleanBytes.length,
        p99InferenceUs: 8.5,
        runtimeLlmTokens: 0,
        endToEndLatencyMs: 10.2,
        toolCalls: 1,
        costMetrics: { db_reads: 2 },
        simFidelity: {
          simTrainScore: 0.93,
          simCalibScore: 0.90,
          holdoutScore: 0.92,
          distinctCases: 50,
          candidates: [
            { simScore: 0.5, holdoutScore: 0.55 },
            { simScore: 0.7, holdoutScore: 0.75 },
            { simScore: 0.9, holdoutScore: 0.92 },
          ],
        },
      },
    });

    const pass = await evaluateDistillGates(makeCfg(), { workDir: dir, adapterRound: goodRound });
    expect(pass.ok, pass.failures.join("\n")).toBe(true);
    expect(pass.warnings).toEqual([]);
    expect(pass.summary.simFidelity.rankCorrelation).toBeCloseTo(1.0, 5);

    // 1. Volatile key embedded in runtime artifact -> rejected
    const volatileBytes = Buffer.from('{"p99_inference_us":8.5,"rules":[]}', "utf8");
    writeFileSync(join(dir, "artifacts", "table.json"), volatileBytes);
    const volFail = await evaluateDistillGates(makeCfg(), {
      workDir: dir,
      adapterRound: { ...goodRound, artifact: { ...goodRound.artifact, sha256: sha256(volatileBytes), sizeBytes: volatileBytes.length } },
    });
    expect(volFail.ok).toBe(false);
    expect(volFail.failures.some((f) => f.includes("hash-separation violation") && f.includes("p99_inference_us"))).toBe(true);
    writeFileSync(join(dir, "artifacts", "table.json"), cleanBytes);

    // 2. Cap violations (size, p99, tokens, endToEndLatencyMs, toolCalls, costGuards, simFidelity gap + rank correlation)
    const badRound = validateClimbRound({
      schema: "climb.round/1",
      metric: { primary: { name: "holdout_score", value: 0.65 } },
      artifact: {
        sha256: "f".repeat(64),
        sizeBytes: cleanBytes.length,
        p99InferenceUs: 120,
        runtimeLlmTokens: 15,
        endToEndLatencyMs: 99,
        toolCalls: 4,
        costMetrics: { db_reads: 9 },
        inputs: ["data/holdout/secret.jsonl"],
        simFidelity: {
          simTrainScore: 0.90,
          simCalibScore: 0.90,
          holdoutScore: 0.65,
          distinctCases: 5,
          candidates: [
            { simScore: 0.9, holdoutScore: 0.4 },
            { simScore: 0.7, holdoutScore: 0.7 },
            { simScore: 0.5, holdoutScore: 0.95 },
          ],
        },
        zero_leak_attestation: true, // ignored — external enforcement still rejects!
      },
    });
    const capFail = await evaluateDistillGates(makeCfg({ maxArtifactBytes: 10 }), { workDir: dir, adapterRound: badRound });
    expect(capFail.ok).toBe(false);
    expect(capFail.failures.some((f) => f.includes("sha256 mismatch"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("maxArtifactBytes exceeded"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("maxInferenceUs exceeded"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("requireZeroRuntimeTokens violated"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("maxEndToEndLatencyMs exceeded"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("maxToolCalls exceeded"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("costGuards.db_reads exceeded"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("forbiddenPaths"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("simFidelity gap exceeded"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("distinctCases"))).toBe(true);
    expect(capFail.failures.some((f) => f.includes("rank correlation too low"))).toBe(true);
    expect(capFail.warnings.some((w) => w.includes("simTrainScore (0.9) === simCalibScore (0.9)"))).toBe(true);

    // Spearman helper sanity check
    expect(spearmanRankCorrelation([{ simScore: 1, holdoutScore: 1 }, { simScore: 2, holdoutScore: 2 }])).toBeCloseTo(1, 5);

    // 3. Wildcard forbiddenSeeds & forbiddenPaths catch leaks without throwing
    const wildcardLeakRound = validateClimbRound({
      schema: "climb.round/1",
      metric: { primary: { name: "holdout_score", value: 0.92 } },
      artifact: {
        sha256: cleanSha,
        sizeBytes: cleanBytes.length,
        seed: "prod_holdout_9",
        p99InferenceUs: 8.5,
        runtimeLlmTokens: 0,
        endToEndLatencyMs: 10.2,
        toolCalls: 1,
        costMetrics: { db_reads: 2 },
        inputs: [
          "eval/holdout/foo.json",
          "eval/deep/nested/holdout.json",
          "my_holdout_cases.jsonl",
          "eval/case_3.json",
        ],
        simFidelity: goodRound.artifact.simFidelity,
      },
    });
    const wildcardFail = await evaluateDistillGates(
      makeCfg({
        forbiddenSeeds: ["*holdout*", "eval-?"],
        forbiddenPaths: ["eval/holdout/*.json", "eval/**/holdout.json", "*holdout*", "eval/case_?.json"],
      }),
      { workDir: dir, adapterRound: wildcardLeakRound },
    );
    expect(wildcardFail.ok).toBe(false);
    expect(wildcardFail.failures.some((f) => f.includes('artifact seed "prod_holdout_9" matches forbiddenSeeds "*holdout*"'))).toBe(true);
    expect(wildcardFail.failures.some((f) => f.includes('artifact input "eval/holdout/foo.json" matches forbiddenPaths "eval/holdout/*.json"'))).toBe(true);
    expect(wildcardFail.failures.some((f) => f.includes('artifact input "eval/deep/nested/holdout.json" matches forbiddenPaths "eval/**/holdout.json"'))).toBe(true);
    expect(wildcardFail.failures.some((f) => f.includes('artifact input "my_holdout_cases.jsonl" matches forbiddenPaths "*holdout*"'))).toBe(true);
    expect(wildcardFail.failures.some((f) => f.includes('artifact input "eval/case_3.json" matches forbiddenPaths "eval/case_?.json"'))).toBe(true);
  });
});

describe("End-to-end closed-loop sim-distill CLI: {sourceRoot} pre-merge baseline, climb distill, isolated 2-run verification, and canonical --simplify", () => {
  function scaffoldDistillRepo(repo) {
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });

    // Distiller script: writes canonical compact JSON rules from src/policy_spec.json
    writeFileSync(
      join(repo, "scripts", "distill.js"),
      `import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [outArtifact, outManifest, seed, workDir] = process.argv.slice(2);
const specPath = join(workDir, "src", "policy_spec.json");
const spec = JSON.parse(readFileSync(specPath, "utf8"));

if (spec.tryReadHoldout) {
  // Attempt to leak holdout data — MUST fail in isolated temp workspace!
  readFileSync(join(workDir, "data", "holdout", "secret.jsonl"), "utf8");
}

const table = {
  rules: spec.rules,
  schema: "policy-table/1",
  ...(spec.nonDeterministic ? { nonce: process.env.CLIMB_DISTILL_RUN + "-" + Math.random() } : {}),
};
const raw = spec.prettyPrint
  ? Buffer.from(JSON.stringify(table, null, 2) + "\\n", "utf8")
  : Buffer.from(JSON.stringify(table), "utf8");
mkdirSync(dirname(outArtifact), { recursive: true });
writeFileSync(outArtifact, raw);

const manifest = {
  artifact_sha256: createHash("sha256").update(raw).digest("hex"),
  seed,
  sim_train_score: spec.simTrain ?? 0.94,
  sim_calib_score: spec.simCalib ?? 0.92,
  generated_at: new Date().toISOString(),
  zero_leak_attestation: true,
};
mkdirSync(dirname(outManifest), { recursive: true });
writeFileSync(outManifest, JSON.stringify(manifest, null, 2) + "\\n");
`,
    );

    // Lean adapter using {sourceRoot}: evaluates pre-merge origin/main (where no artifact exists yet) AND candidate commits
    writeFileSync(
      join(repo, "scripts", "adapter.js"),
      `import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [requestPath, resultPath] = process.argv.slice(2);
const req = JSON.parse(readFileSync(requestPath, "utf8"));
const artPath = join(req.workDir, "artifacts", "policy-table.json");
const manPath = join(req.workDir, "artifacts", "artifact-manifest.json");
const hasArt = existsSync(artPath);
const raw = hasArt ? readFileSync(artPath) : null;
const table = raw ? JSON.parse(raw.toString("utf8")) : null;
const manifest = existsSync(manPath) ? JSON.parse(readFileSync(manPath, "utf8")) : {};

// Baseline (no artifact) scores 0.80; distilled artifact scores sum of active weights (capped at 0.96)
const score = !table ? 0.80 : Math.min(0.96, 0.80 + table.rules.reduce((s, r) => s + (r.w ?? 0), 0));
const round = {
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: {
    primary: { name: "holdout_score", value: Number(score.toFixed(4)), direction: "higher", noiseBand: 0.002 },
    secondary: {},
    hardGatesOk: true,
    failedGates: [],
  },
  artifact: raw
    ? {
        path: "artifacts/policy-table.json",
        manifestPath: "artifacts/artifact-manifest.json",
        sha256: createHash("sha256").update(raw).digest("hex"),
        sizeBytes: raw.length,
        p99InferenceUs: 9.2,
        runtimeLlmTokens: 0,
        endToEndLatencyMs: 14.5,
        toolCalls: 0,
        simFidelity: {
          simTrainScore: manifest.sim_train_score ?? 0.94,
          simCalibScore: manifest.sim_calib_score ?? 0.92,
          holdoutScore: Number(score.toFixed(4)),
        },
      }
    : null,
};
writeFileSync(resultPath, JSON.stringify(round, null, 2) + "\\n");
`,
    );

    const config = {
      version: 3,
      name: "demo-distill",
      mode: "metric",
      root: ".",
      baseline: "origin/main",
      checks: [],
      adapter: {
        driver: "custom",
        command: ["bun", "{sourceRoot}/scripts/adapter.js", "{request}", "{result}"],
        timeoutMs: 30000,
      },
      distill: {
        command: ["bun", "{sourceRoot}/scripts/distill.js", "{outArtifact}", "{outManifest}", "{seed}", "{workDir}"],
        seed: 42,
        artifactPath: "artifacts/policy-table.json",
        manifestPath: "artifacts/artifact-manifest.json",
        timeoutSec: 30,
        verifyReproducibility: true,
        forbiddenSeeds: ["holdout", "eval"],
        forbiddenPaths: ["data/holdout/**"],
        maxArtifactBytes: 1048576,
        maxInferenceUs: 100,
        requireZeroRuntimeTokens: true,
        maxEndToEndLatencyMs: 50,
        maxToolCalls: 0,
        simFidelity: { enabled: true, maxSimHoldoutGap: 0.15 },
      },
      metric: {
        primary: "holdout_score",
        direction: "higher",
        minDelta: 0.01,
        noiseBand: "adapter",
        targetScore: null,
        minAttempts: 1,
        revertOnInconclusive: true,
        requireEnvMatch: false,
      },
      plateau: { stalledRounds: 2, simplifyAfterWin: true },
      hub: { kind: "eval", autoPublish: false },
    };
    const cfgPath = join(repo, "climb.distill.json");
    writeFileSync(cfgPath, JSON.stringify(config, null, 2) + "\n");
    return cfgPath;
  }

  test("pre-merge {sourceRoot} baseline + climb distill + isolated 2-run verification + anti-whitespace & canonical --simplify", async () => {
    const repo = initRepo("e2e-distill");
    const cfgPath = scaffoldDistillRepo(repo);

    // Initial pretty-printed spec with redundant zero-weight rules so we can test BOTH
    // whitespace-only minification rejection AND genuine canonical rule pruning!
    writeFileSync(
      join(repo, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: true,
        rules: [
          { id: "core-route", w: 0.16, note: "important primary routing rule" },
          { id: "dead-rule-1", w: 0.0, note: "redundant dead rule padding bytes 111111111111" },
          { id: "dead-rule-2", w: 0.0, note: "redundant dead rule padding bytes 222222222222" },
        ],
      }),
    );

    // 1. Forbidden seed rejected by `climb distill --seed holdout`
    expect(await climbRun(["distill", "--config", cfgPath, "--seed", "holdout"])).toBe(2);

    // 2. Valid `climb distill` materializes artifact + manifest cleanly
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    expect(existsSync(join(repo, "artifacts", "policy-table.json"))).toBe(true);
    expect(existsSync(join(repo, "artifacts", "artifact-manifest.json"))).toBe(true);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "distill round 1");

    // 3. Round 1 evaluates pre-merge origin/main cleanly via {sourceRoot} (no --baseline workaround!)
    //    and verifies isolated 2-run reproducibility without dirtying the working tree.
    const r1Exit = await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "initial distilled table"]);
    expect(r1Exit).toBe(0); // keep & promoted as Champion (targetScore=null) -> exit 0
    expect(git(repo, "status", "--porcelain")).toBe(""); // pure evaluator-only!

    const cfg = loadConfig(cfgPath);
    const runObj = findRun(cfg);
    const tsv1 = readFileSync(join(runObj.dir, "decision.tsv"), "utf8");
    expect(tsv1.split("\n")[0]).toBe(CLIMB_DISTILL_DECISION_COLUMNS.join("\t"));
    const rows1 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows1).toHaveLength(1);
    expect(rows1[0].verdict).toBe("keep");
    expect(rows1[0].primary_before).toBe("0.8");
    expect(rows1[0].primary_after).toBe("0.96");

    // 4. Anti-whitespace gaming: switch prettyPrint -> false (minified JSON ONLY, identical rules -> negative raw LOC!)
    //    MUST be REJECTED by `climb round --simplify`!
    const champShaAfterR1 = git(repo, "rev-parse", "HEAD");
    writeFileSync(
      join(repo, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: false,
        rules: [
          { id: "core-route", w: 0.16, note: "important primary routing rule" },
          { id: "dead-rule-1", w: 0.0, note: "redundant dead rule padding bytes 111111111111" },
          { id: "dead-rule-2", w: 0.0, note: "redundant dead rule padding bytes 222222222222" },
        ],
      }),
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "whitespace-only minification attempt");
    const wsExit = await climbRun(["round", "--config", cfgPath, "--simplify", "--no-sync", "-m", "minify json"]);
    expect(wsExit).toBe(2); // rejected pre-flight!
    // Reset back to Champion before genuine pruning
    git(repo, "reset", "--hard", "-q", champShaAfterR1);

    // 5. Genuine canonical shrinkage: prune dead-rule-1 & dead-rule-2 (compact JSON, holdout tied at 0.96)
    //    MUST promote on tie and log negative `artifact_bytes_delta` in decision.tsv & rounds.jsonl!
    writeFileSync(
      join(repo, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: false,
        rules: [{ id: "core-route", w: 0.16, note: "important primary routing rule" }],
      }),
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "prune redundant dead rules");
    const r2Exit = await climbRun(["round", "--config", cfgPath, "--simplify", "--no-sync", "-m", "prune 2 dead rules"]);
    expect(r2Exit).toBe(0); // keep & promoted as Champion -> exit 0
    const rows2 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows2).toHaveLength(2);
    expect(rows2[1].verdict).toBe("keep");
    expect(Number(rows2[1].artifact_bytes_delta)).toBeLessThan(0);
    expect(rows2[1].note).toContain("B canonical");
    expect(rows2[1].note).toContain("-2 entries");

    const roundsJsonl = readFileSync(join(runObj.dir, "rounds.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(roundsJsonl[1].artifact_bytes_delta).toBeLessThan(0);
    expect(roundsJsonl[1].distill.reproducible).toBe(true);

    // 6. Non-deterministic distiller fails Layer-1 isolated 2-run verification (`gate_fail`)
    const champShaAfterR2 = git(repo, "rev-parse", "HEAD");
    writeFileSync(
      join(repo, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: false,
        nonDeterministic: true,
        rules: [{ id: "core-route", w: 0.16, note: "important primary routing rule" }],
      }),
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "nondeterministic distiller");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "nondet check"])).toBe(1);
    const rows3 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows3[2].verdict).toBe("gate_fail");
    expect(rows3[2].note).toContain("distill non-deterministic");
    git(repo, "reset", "--hard", "-q", champShaAfterR2);

    // 7. Distiller attempting to read forbidden holdout path fails isolated workspace execution (`gate_fail`)
    //    even though manifest reports `zero_leak_attestation: true`!
    writeFileSync(
      join(repo, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: false,
        tryReadHoldout: true,
        rules: [{ id: "core-route", w: 0.16, note: "important primary routing rule" }],
      }),
    );
    // Materialize in main checkout (where holdout exists on disk) and commit — isolated kernel verification must catch it!
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "leaky distiller reading holdout");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "holdout leak test"])).toBe(1);
    const rows4 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows4[3].verdict).toBe("gate_fail");
    expect(rows4[3].note).toContain("isolated distill run 1");
    git(repo, "reset", "--hard", "-q", champShaAfterR2);

    // 8. Tampering with the committed artifact without re-distilling fails reproducibility artifact-match check (`gate_fail`)
    const tampered = Buffer.from('{"rules":[{"id":"tampered","w":0.16}],"schema":"policy-table/1"}', "utf8");
    writeFileSync(join(repo, "artifacts", "policy-table.json"), tampered);
    writeFileSync(
      join(repo, "artifacts", "artifact-manifest.json"),
      JSON.stringify({ artifact_sha256: sha256(tampered), seed: "42", sim_train_score: 0.94, sim_calib_score: 0.92 }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "hand-tampered artifact");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "tampered artifact"])).toBe(1);
    const rows5 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows5[4].verdict).toBe("gate_fail");
    expect(rows5[4].note).toContain("distill artifact mismatch");
  });

  test("frozen origin/main boundaryGuard.scriptFromBase rejects candidate leaks externally", async () => {
    const repo = join(scratch, "bg-repo");
    mkdirSync(join(repo, "eval"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    // Frozen boundary guard on origin/main rejects any reference to "SECRET_HOLDOUT_TOKEN" in src/
    writeFileSync(
      join(repo, "eval", "boundary_guard.sh"),
      '#!/bin/sh\nif grep -rq "SECRET_HOLDOUT_TOKEN" src/ 2>/dev/null; then echo "leak detected"; exit 1; fi\n',
    );
    writeFileSync(join(repo, "README.md"), "# bg\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "baseline with frozen boundary guard");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "checkout", "-q", "-b", "feat/bg");

    const cfgPath = scaffoldDistillRepo(repo);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.name = "bg-distill";
    cfg.boundaryGuard = { immutablePaths: ["eval/boundary_guard.sh"], scriptFromBase: "eval/boundary_guard.sh" };
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
    writeFileSync(
      join(repo, "src", "policy_spec.json"),
      JSON.stringify({ rules: [{ id: "SECRET_HOLDOUT_TOKEN", w: 0.16 }] }),
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "candidate containing forbidden holdout token");

    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "frozen guard test"])).toBe(1);
    const runObj = findRun(loadConfig(cfgPath));
    const rows = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows[0].verdict).toBe("gate_fail");
    expect(rows[0].note).toContain("boundaryGuard");
  });

  test("binary table shrinkage promotes cleanly under --simplify when git diff --numstat reports `- -` (0 netLoc)", async () => {
    const repo = initRepo("e2e-binary");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, "artifacts"), { recursive: true });

    // Binary distiller & adapter
    writeFileSync(
      join(repo, "scripts", "adapter.js"),
      `import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [reqPath, resPath] = process.argv.slice(2);
const req = JSON.parse(readFileSync(reqPath, "utf8"));
const p = join(req.workDir, "artifacts", "table.bin");
const has = existsSync(p);
const raw = has ? readFileSync(p) : null;
writeFileSync(resPath, JSON.stringify({
  schema: "climb.round/1",
  commit: req.commit,
  dirty: req.dirty,
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: { primary: { name: "holdout_score", value: has ? 0.95 : 0.80, direction: "higher", noiseBand: 0.002 }, secondary: {}, hardGatesOk: true, failedGates: [] },
  artifact: raw ? { path: "artifacts/table.bin", sha256: createHash("sha256").update(raw).digest("hex"), sizeBytes: raw.length, p99InferenceUs: 3.1, runtimeLlmTokens: 0 } : null,
}));
`,
    );
    const cfgPath = join(repo, "climb.distill.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        name: "bin-distill",
        mode: "metric",
        baseline: "origin/main",
        checks: [],
        adapter: { driver: "custom", command: ["bun", "{sourceRoot}/scripts/adapter.js", "{request}", "{result}"] },
        distill: {
          artifactPath: "artifacts/table.bin",
          verifyReproducibility: false,
          maxArtifactBytes: 8192,
          maxInferenceUs: 100,
          requireZeroRuntimeTokens: true,
        },
        metric: { primary: "holdout_score", direction: "higher", minDelta: 0.01, noiseBand: "adapter", requireEnvMatch: false },
        hub: { kind: "eval", autoPublish: false },
      }),
    );

    // Round 1: 2048-byte binary table (contains NUL bytes so git treats it as binary `- -`)
    writeFileSync(join(repo, "artifacts", "table.bin"), Buffer.alloc(2048, 0));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "initial 2048B binary table");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "bin r1"])).toBe(0);

    // Round 2: compress to 512-byte binary table (git numstat is `- -`, netLoc === 0, holdout tied at 0.95)
    writeFileSync(join(repo, "artifacts", "table.bin"), Buffer.alloc(512, 0));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "compress binary table to 512B");
    expect(await climbRun(["round", "--config", cfgPath, "--simplify", "--no-sync", "-m", "compress binary table"])).toBe(0);

    const runObj = findRun(loadConfig(cfgPath));
    const rows = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows).toHaveLength(2);
    expect(rows[1].verdict).toBe("keep");
    expect(rows[1].artifact_bytes_delta).toBe("-1536");
  });

  test("monorepo subdirectory sim-distill config prefixes git artifact lookups and --simplify diff exclusions", async () => {
    const repo = join(scratch, "monorepo-distill");
    const subDir = join(repo, "packages", "policy");
    mkdirSync(join(subDir, "data", "holdout"), { recursive: true });
    writeFileSync(join(subDir, "data", "holdout", "secret.jsonl"), '{"q":"secret","a":"42"}\n');
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# monorepo\n");

    const cfgPath = scaffoldDistillRepo(subDir);
    const cfgRaw = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfgRaw.name = "subdir-distill";
    writeFileSync(cfgPath, JSON.stringify(cfgRaw, null, 2) + "\n");

    // Commit an initial pretty-printed artifact on origin/main so Round 1 exercises
    // gitShowBuffer(repo, champion.sha, <prefix>/artifacts/policy-table.json) for artifact_bytes_delta.
    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: true,
        rules: [
          { id: "core-route", w: 0.10, note: "baseline routing rule" },
          { id: "dead-rule-1", w: 0.0, note: "redundant dead rule padding bytes 111111111111" },
          { id: "dead-rule-2", w: 0.0, note: "redundant dead rule padding bytes 222222222222" },
        ],
      }) + "\n",
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "initial monorepo baseline with subdir artifact");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repo, "checkout", "-q", "-b", "feat/subdir-distill");

    // Round 1: improve score and change canonical artifact bytes relative to baseline
    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: true,
        rules: [
          { id: "core-route", w: 0.16, note: "improved primary routing rule with extra detail" },
          { id: "dead-rule-1", w: 0.0, note: "redundant dead rule padding bytes 111111111111" },
          { id: "dead-rule-2", w: 0.0, note: "redundant dead rule padding bytes 222222222222" },
        ],
      }) + "\n",
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "improve subdir policy");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "improve subdir policy"])).toBe(0);

    const runObj = findRun(loadConfig(cfgPath));
    const rows1 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows1).toHaveLength(1);
    expect(rows1[0].verdict).toBe("keep");
    expect(rows1[0].artifact_bytes_delta).not.toBe("");
    expect(Number(rows1[0].artifact_bytes_delta)).toBeGreaterThan(0);

    const rounds1 = readFileSync(join(runObj.dir, "rounds.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(typeof rounds1[0].artifact_bytes_delta).toBe("number");
    expect(rounds1[0].artifact_bytes_delta).toBeGreaterThan(0);

    // Anti-whitespace gaming: switch prettyPrint -> false (minified JSON -> large negative raw netLoc,
    // identical canonical artifact, codeNetLoc === 0). Must be rejected by --simplify!
    const champSha = git(repo, "rev-parse", "HEAD");
    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: false,
        rules: [
          { id: "core-route", w: 0.16, note: "improved primary routing rule with extra detail" },
          { id: "dead-rule-1", w: 0.0, note: "redundant dead rule padding bytes 111111111111" },
          { id: "dead-rule-2", w: 0.0, note: "redundant dead rule padding bytes 222222222222" },
        ],
      }) + "\n",
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "whitespace-only minify in subdir");
    expect(await climbRun(["round", "--config", cfgPath, "--simplify", "--no-sync", "-m", "minify subdir json"])).toBe(2);
    git(repo, "reset", "--hard", "-q", champSha);

    // Genuine canonical shrinkage: prune dead-rule-1 & dead-rule-2 while keeping codeNetLoc === 0
    // (policy_spec.json stays 1 line; raw netLoc < 0 only because the prefixed artifact/manifest shrank).
    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({
        prettyPrint: false,
        rules: [{ id: "core-route", w: 0.16, note: "improved primary routing rule with extra detail" }],
      }) + "\n",
    );
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "prune dead rules in subdir");
    expect(await climbRun(["round", "--config", cfgPath, "--simplify", "--no-sync", "-m", "prune subdir dead rules"])).toBe(0);

    const rows2 = readDecisions(join(runObj.dir, "decision.tsv"));
    expect(rows2).toHaveLength(2);
    expect(rows2[1].verdict).toBe("keep");
    expect(Number(rows2[1].artifact_bytes_delta)).toBeLessThan(0);
    expect(rows2[1].note).toContain("B canonical");
    expect(rows2[1].note).toContain("-2 entries");

    const rounds2 = readFileSync(join(runObj.dir, "rounds.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rounds2[1].artifact_bytes_delta).toBeLessThan(0);
    expect(rounds2[1].simplifyStats.artifact.shrunk).toBe(true);
    expect(rounds2[1].simplifyStats.changedFiles).toBe(3);
    expect(rounds2[1].simplifyStats.netLoc).toBeLessThan(0);
    expect(rounds2[1].simplifyStats.codeChangedFiles).toBe(1);
    expect(rounds2[1].simplifyStats.codeNetLoc).toBe(0);
  });

  test("climb tournament and runTournament forward history for cross-round simFidelity.minRankCorrelation and preserve branch.distill summaries", async () => {
    const repo = initRepo("e2e-tournament-distill");
    const cfgPath = scaffoldDistillRepo(repo);
    const cfgJson = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfgJson.name = "tournament-distill";
    cfgJson.distill.simFidelity = {
      enabled: true,
      maxSimHoldoutGap: 0.15,
      minRankCorrelation: 0.7,
    };
    writeFileSync(cfgPath, JSON.stringify(cfgJson, null, 2) + "\n");

    const writeSpec = (spec) => {
      writeFileSync(join(repo, "src", "policy_spec.json"), JSON.stringify(spec));
    };

    // Round 1: simCalib=0.85, holdout=0.86
    writeSpec({ simTrain: 0.87, simCalib: 0.85, rules: [{ id: "r1", w: 0.06 }] });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "distill round 1");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "r1"])).toBe(0);

    // Round 2: simCalib=0.90, holdout=0.91 (Champion)
    writeSpec({ simTrain: 0.92, simCalib: 0.90, rules: [{ id: "r2", w: 0.11 }] });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "distill round 2");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "r2"])).toBe(0);
    const champSha = git(repo, "rev-parse", "HEAD");

    // Candidate branch 1 (branch-bad): simCalib=0.95, holdout=0.84 -> gap 0.11 <= 0.15,
    // but inverted rank correlation vs history [(0.85,0.86), (0.90,0.91), (0.95,0.84)] -> rho = -0.5 < 0.7 -> gate_fail!
    git(repo, "checkout", "-q", "-b", "branch-bad", champSha);
    writeSpec({ simTrain: 0.96, simCalib: 0.95, rules: [{ id: "bad", w: 0.04 }] });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "branch-bad anti-correlated simFidelity");
    const badArtSha = sha256(readFileSync(join(repo, "artifacts", "policy-table.json")));

    // Candidate branch 2 (branch-good): simCalib=0.95, holdout=0.96 -> gap 0.01 <= 0.15,
    // monotonic rank correlation [(0.85,0.86), (0.90,0.91), (0.95,0.96)] -> rho = 1.0 >= 0.7 -> pass & promoted!
    git(repo, "checkout", "-q", "-b", "branch-good", champSha);
    writeSpec({ simTrain: 0.97, simCalib: 0.95, rules: [{ id: "good", w: 0.16 }] });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "branch-good monotonic simFidelity");
    const goodArtSha = sha256(readFileSync(join(repo, "artifacts", "policy-table.json")));

    // Return to feat/distill at Champion before running tournament
    git(repo, "checkout", "-q", "feat/distill");

    // 1. CLI `climb tournament` forwards run history and persists distill summaries to rounds/tournament-1.json
    const cliExit = await climbRun(["tournament", "--config", cfgPath, "--candidates", "branch-bad,branch-good"]);
    expect(cliExit).toBe(0);

    const cfg = loadConfig(cfgPath);
    const runObj = findRun(cfg);
    const savedTournament = JSON.parse(readFileSync(join(runObj.dir, "rounds", "tournament-1.json"), "utf8"));
    expect(savedTournament.promoted).toBe(true);
    expect(savedTournament.winner.ref).toBe("branch-good");
    expect(savedTournament.branches).toHaveLength(2);

    const savedBad = savedTournament.branches.find((b) => b.ref === "branch-bad");
    const savedGood = savedTournament.branches.find((b) => b.ref === "branch-good");

    expect(savedBad.ok).toBe(false);
    expect(savedBad.verdict).toBe("gate_fail");
    expect(savedBad.gates.failures.some((f) => f.includes("rank correlation too low"))).toBe(true);
    expect(savedBad.distill).toBeDefined();
    expect(savedBad.distill.sha256).toBe(badArtSha);
    expect(savedBad.distill.canonicalBytes).toBeGreaterThan(0);
    expect(savedBad.distill.reproducible).toBe(true);
    expect(savedBad.distill.simFidelity.simCalibScore).toBe(0.95);
    expect(savedBad.distill.simFidelity.holdoutScore).toBe(0.84);
    expect(savedBad.distill.simFidelity.rankCorrelation).toBeCloseTo(-0.5, 5);

    expect(savedGood.ok).toBe(true);
    expect(savedGood.distill).toBeDefined();
    expect(savedGood.distill.sha256).toBe(goodArtSha);
    expect(savedGood.distill.canonicalBytes).toBeGreaterThan(0);
    expect(savedGood.distill.reproducible).toBe(true);
    expect(savedGood.distill.simFidelity.simCalibScore).toBe(0.95);
    expect(savedGood.distill.simFidelity.holdoutScore).toBe(0.96);
    expect(savedGood.distill.simFidelity.rankCorrelation).toBeCloseTo(1.0, 5);

    // 2. Direct `runTournament` API also honors explicit `history` and attaches `branch.distill`
    const prev = fullRounds(runObj, rounds(runObj));
    const { baseline, baselineRound, baselineResultPath } = await baselineVersions(cfg, runObj);
    const directOutcome = await runTournament({
      config: cfg,
      run: runObj,
      candidates: ["branch-bad", "branch-good"],
      champion: { round: 2, sha: champSha },
      championData: { primaryMetric: { name: "holdout_score", value: 0.91, direction: "higher", noiseBand: 0.002 } },
      baseline,
      baselineRound,
      baselineResultPath,
      history: prev,
      tournamentId: "tournament-direct",
    });
    const directBad = directOutcome.branches.find((b) => b.ref === "branch-bad");
    const directGood = directOutcome.branches.find((b) => b.ref === "branch-good");
    expect(directBad.ok).toBe(false);
    expect(directBad.verdict).toBe("gate_fail");
    expect(directBad.gates.failures.some((f) => f.includes("rank correlation too low"))).toBe(true);
    expect(directBad.distill.sha256).toBe(badArtSha);
    expect(directBad.distill.simFidelity.rankCorrelation).toBeCloseTo(-0.5, 5);
    expect(directGood.ok).toBe(true);
    expect(directGood.distill.sha256).toBe(goodArtSha);
    expect(directGood.distill.simFidelity.rankCorrelation).toBeCloseTo(1.0, 5);
    expect(directOutcome.promoted).toBe(true);
    expect(directOutcome.winner.ref).toBe("branch-good");

    // Control check: without history, branch-bad passes because <3 pairs exist for cross-round rank correlation,
    // proving that history forwarding is what triggers the gate_fail rejection above.
    const noHistoryOutcome = await runTournament({
      config: cfg,
      run: runObj,
      candidates: ["branch-bad", "branch-good"],
      champion: { round: 2, sha: champSha },
      championData: { primaryMetric: { name: "holdout_score", value: 0.91, direction: "higher", noiseBand: 0.002 } },
      baseline,
      baselineRound,
      baselineResultPath,
      tournamentId: "tournament-no-history",
    });
    const noHistBad = noHistoryOutcome.branches.find((b) => b.ref === "branch-bad");
    expect(noHistBad.ok).toBe(true);
    expect(noHistBad.distill.simFidelity.rankCorrelation).toBeNull();
  });

  test("climb tournament logs signed artifact_bytes_delta to decision.tsv (including '-' when unavailable and subdir git fallback)", async () => {
    // 1. Champion from previous round + branches with positive, negative, zero, and unavailable canonicalBytes
    const repo = initRepo("e2e-tournament-bytes-delta");
    const cfgPath = scaffoldDistillRepo(repo);
    const cfgJson = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfgJson.name = "tournament-bytes-delta";
    cfgJson.checks = [["sh", "-c", "test ! -f fail-check.flag"]];
    writeFileSync(cfgPath, JSON.stringify(cfgJson, null, 2) + "\n");

    const writeSpec = (spec) => {
      writeFileSync(join(repo, "src", "policy_spec.json"), JSON.stringify(spec));
    };

    // Round 1 establishes Champion with a known canonical byte count
    writeSpec({
      rules: [
        { id: "base-rule", w: 0.10, note: "medium baseline rule" },
        { id: "extra-rule", w: 0.0, note: "padding bytes 1234567890" },
      ],
    });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "round 1 champion");
    expect(await climbRun(["round", "--config", cfgPath, "--no-sync", "-m", "r1 champ"])).toBe(0);
    const champSha = git(repo, "rev-parse", "HEAD");
    const champCanonBytes = canonicalizeArtifactBuffer(
      readFileSync(join(repo, "artifacts", "policy-table.json")),
      "artifacts/policy-table.json",
    ).canonicalBytes;

    // Branch A: larger canonical artifact (+delta)
    git(repo, "checkout", "-q", "-b", "branch-larger", champSha);
    writeSpec({
      rules: [
        { id: "base-rule", w: 0.14, note: "medium baseline rule" },
        { id: "extra-rule", w: 0.0, note: "padding bytes 1234567890" },
        { id: "added-rule", w: 0.02, note: "additional rule increasing canonical size" },
      ],
    });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "branch-larger");
    const largerCanonBytes = canonicalizeArtifactBuffer(
      readFileSync(join(repo, "artifacts", "policy-table.json")),
      "artifacts/policy-table.json",
    ).canonicalBytes;

    // Branch B: smaller canonical artifact (-delta)
    git(repo, "checkout", "-q", "-b", "branch-smaller", champSha);
    writeSpec({ rules: [{ id: "base-rule", w: 0.12, note: "slim" }] });
    expect(await climbRun(["distill", "--config", cfgPath])).toBe(0);
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "branch-smaller");
    const smallerCanonBytes = canonicalizeArtifactBuffer(
      readFileSync(join(repo, "artifacts", "policy-table.json")),
      "artifacts/policy-table.json",
    ).canonicalBytes;

    // Branch C: fails checks before evaluateDistillGates -> no branch.distill.canonicalBytes -> "-"
    git(repo, "checkout", "-q", "-b", "branch-check-fail", champSha);
    writeFileSync(join(repo, "fail-check.flag"), "fail\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "branch-check-fail");

    git(repo, "checkout", "-q", "feat/distill");
    expect(
      await climbRun([
        "tournament",
        "--config",
        cfgPath,
        "--candidates",
        "branch-larger,branch-smaller,branch-check-fail",
      ]),
    ).toBe(0);

    const runObj = findRun(loadConfig(cfgPath));
    const rows = readDecisions(join(runObj.dir, "decision.tsv"));
    const largerRow = rows.find((r) => r.hypothesis === "tournament branch branch-larger");
    const smallerRow = rows.find((r) => r.hypothesis === "tournament branch branch-smaller");
    const failRow = rows.find((r) => r.hypothesis === "tournament branch branch-check-fail");

    expect(largerCanonBytes).toBeGreaterThan(champCanonBytes);
    expect(smallerCanonBytes).toBeLessThan(champCanonBytes);
    expect(largerRow.artifact_bytes_delta).toBe(`+${largerCanonBytes - champCanonBytes}`);
    expect(smallerRow.artifact_bytes_delta).toBe(`${smallerCanonBytes - champCanonBytes}`);
    expect(failRow.verdict).toBe("gate_fail");
    expect(failRow.artifact_bytes_delta).toBe("-");

    // 2. Monorepo subdirectory where baseline is Champion (champion.round === null -> gitShowBuffer + prefix fallback)
    const subRepo = join(scratch, "monorepo-tournament-bytes");
    const subDir = join(subRepo, "packages", "policy");
    mkdirSync(join(subDir, "data", "holdout"), { recursive: true });
    writeFileSync(join(subDir, "data", "holdout", "secret.jsonl"), '{"q":"secret","a":"42"}\n');
    git(subRepo, "init", "-q", "-b", "main");
    writeFileSync(join(subRepo, "README.md"), "# monorepo\n");

    const subCfgPath = scaffoldDistillRepo(subDir);
    const subCfgRaw = JSON.parse(readFileSync(subCfgPath, "utf8"));
    subCfgRaw.name = "subdir-tournament-bytes";
    writeFileSync(subCfgPath, JSON.stringify(subCfgRaw, null, 2) + "\n");

    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({ rules: [{ id: "baseline-rule", w: 0.08, note: "baseline canonical artifact" }] }) + "\n",
    );
    expect(await climbRun(["distill", "--config", subCfgPath])).toBe(0);
    git(subRepo, "add", ".");
    git(subRepo, "commit", "-q", "-m", "subdir baseline with artifact");
    git(subRepo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const baseSha = git(subRepo, "rev-parse", "HEAD");
    const baseCanonBytes = canonicalizeArtifactBuffer(
      readFileSync(join(subDir, "artifacts", "policy-table.json")),
      "artifacts/policy-table.json",
    ).canonicalBytes;

    git(subRepo, "checkout", "-q", "-b", "feat/subdir-tourney");

    // Branch with identical canonical size (+0) and better score
    git(subRepo, "checkout", "-q", "-b", "sub-same", baseSha);
    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({ prettyPrint: true, rules: [{ id: "baseline-rule", w: 0.12, note: "baseline canonical artifact" }] }) + "\n",
    );
    expect(await climbRun(["distill", "--config", subCfgPath])).toBe(0);
    git(subRepo, "add", ".");
    git(subRepo, "commit", "-q", "-m", "sub-same canonical size");

    // Branch with smaller canonical size (-delta) and highest score
    git(subRepo, "checkout", "-q", "-b", "sub-smaller", baseSha);
    writeFileSync(
      join(subDir, "src", "policy_spec.json"),
      JSON.stringify({ rules: [{ id: "short", w: 0.16 }] }) + "\n",
    );
    expect(await climbRun(["distill", "--config", subCfgPath])).toBe(0);
    git(subRepo, "add", ".");
    git(subRepo, "commit", "-q", "-m", "sub-smaller canonical size");
    const subSmallerBytes = canonicalizeArtifactBuffer(
      readFileSync(join(subDir, "artifacts", "policy-table.json")),
      "artifacts/policy-table.json",
    ).canonicalBytes;

    git(subRepo, "checkout", "-q", "feat/subdir-tourney");
    expect(await climbRun(["tournament", "--config", subCfgPath, "--candidates", "sub-same,sub-smaller"])).toBe(0);

    const subRunObj = findRun(loadConfig(subCfgPath));
    const subRows = readDecisions(join(subRunObj.dir, "decision.tsv"));
    expect(subRows).toHaveLength(2);
    const sameRow = subRows.find((r) => r.hypothesis === "tournament branch sub-same");
    const subSmallerRow = subRows.find((r) => r.hypothesis === "tournament branch sub-smaller");
    expect(sameRow.artifact_bytes_delta).toBe("+0");
    expect(subSmallerBytes).toBeLessThan(baseCanonBytes);
    expect(subSmallerRow.artifact_bytes_delta).toBe(`${subSmallerBytes - baseCanonBytes}`);

    // 3. Baseline without artifact (champion canonical bytes unavailable) -> "-"
    const noBaseArtRepo = initRepo("e2e-tournament-no-base-art");
    const noBaseCfgPath = scaffoldDistillRepo(noBaseArtRepo);
    const noBaseCfgRaw = JSON.parse(readFileSync(noBaseCfgPath, "utf8"));
    noBaseCfgRaw.name = "tournament-no-base-art";
    writeFileSync(noBaseCfgPath, JSON.stringify(noBaseCfgRaw, null, 2) + "\n");
    writeFileSync(join(noBaseArtRepo, "src", "policy_spec.json"), JSON.stringify({ rules: [{ id: "a", w: 0.10 }] }));
    expect(await climbRun(["distill", "--config", noBaseCfgPath])).toBe(0);
    git(noBaseArtRepo, "add", ".");
    git(noBaseArtRepo, "commit", "-q", "-m", "branch-a");
    const branchASha = git(noBaseArtRepo, "rev-parse", "HEAD");
    git(noBaseArtRepo, "branch", "no-base-a", branchASha);

    writeFileSync(join(noBaseArtRepo, "src", "policy_spec.json"), JSON.stringify({ rules: [{ id: "b", w: 0.15 }] }));
    expect(await climbRun(["distill", "--config", noBaseCfgPath])).toBe(0);
    git(noBaseArtRepo, "add", ".");
    git(noBaseArtRepo, "commit", "-q", "-m", "branch-b");
    git(noBaseArtRepo, "branch", "no-base-b", "HEAD");

    expect(await climbRun(["tournament", "--config", noBaseCfgPath, "--candidates", "no-base-a,no-base-b"])).toBe(0);
    const noBaseRunObj = findRun(loadConfig(noBaseCfgPath));
    const noBaseRows = readDecisions(join(noBaseRunObj.dir, "decision.tsv"));
    expect(noBaseRows).toHaveLength(2);
    expect(noBaseRows.every((r) => r.artifact_bytes_delta === "-")).toBe(true);
  });
});
