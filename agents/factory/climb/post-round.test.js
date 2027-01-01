import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as factoryMain } from "../cli.js";
import {
  BOARD_SESSION_ENV_VARS,
  CLOSED_ROUTE_TASK_TITLE,
  classifyPostRound,
  countTrailingStalledRounds,
  defaultScriptAgent,
  formatClosedRouteNote,
  formatPlateauProposal,
  PLATEAU_PROPOSAL_TITLE,
  parseDecisionVerdicts,
  run as postRoundCliRun,
  runPostRound,
  stripBoardSessionEnv,
} from "./post-round.js";

const tempDirs = [];
function makeTempDir(prefix = "climb-post-round-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeFakeBoardBin(
  dir,
  { lsOutput = "[]", lsExit = 0, lsStderr = "", lsBySearch = null, addId = "demo-99", addExit = 0, addStderr = "" } = {},
) {
  const binPath = join(dir, "fake-board.js");
  const logPath = join(dir, "board-calls.jsonl");
  const envLogPath = join(dir, "board-envs.jsonl");
  const script = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + "\\n");
appendFileSync(${JSON.stringify(envLogPath)}, JSON.stringify({
  BOARD_AGENT: process.env.BOARD_AGENT ?? null,
  BOARD_MANAGED: process.env.BOARD_MANAGED ?? null,
  BOARD_TASK: process.env.BOARD_TASK ?? null,
  BOARD_RUN_ID: process.env.BOARD_RUN_ID ?? null,
  BOARD_SESSION_ID: process.env.BOARD_SESSION_ID ?? null,
  T3CODE_THREAD_ID: process.env.T3CODE_THREAD_ID ?? null,
  ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID ?? null,
  BOARD_HOME: process.env.BOARD_HOME ?? null,
}) + "\\n");
if (argv[0] === "ls") {
  const searchIdx = argv.indexOf("--search");
  const searchTerm = searchIdx >= 0 ? argv[searchIdx + 1] : "";
  const bySearch = ${JSON.stringify(lsBySearch)};
  const out = bySearch && Object.hasOwn(bySearch, searchTerm) ? bySearch[searchTerm] : ${JSON.stringify(lsOutput)};
  if (${JSON.stringify(lsStderr)}) process.stderr.write(${JSON.stringify(lsStderr)} + "\\n");
  process.stdout.write(out + "\\n");
  process.exit(${lsExit});
}
if (argv[0] === "add") {
  if (${JSON.stringify(addStderr)}) process.stderr.write(${JSON.stringify(addStderr)} + "\\n");
  if (${addExit} !== 0) process.exit(${addExit});
  process.stdout.write(JSON.stringify({ id: ${JSON.stringify(addId)} }) + "\\n");
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return { binPath, logPath, envLogPath };
}

function readFakeBoardCalls(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("climb post-round dead-end & plateau classifier", () => {
  test("parses committed optimization verdicts and excludes +dirty, error, and budget rows", () => {
    const tsv = [
      "id\thypothesis\tcommit\tverdict\tnote",
      "round-1\tmerge static\tabc123\tkeep\tpromoted",
      "round-2\tdirty try\tdef456+dirty\trevert\tdirty",
      "round-3\tinfra err\tghi789\terror\ttimeout",
      "round-4\tbudget cap\tjkl012\tbudget\tspent",
      "round-5\ttweak a\tmno345\tinconclusive\treverted",
      "round-6\tdirty win\tpqr678+dirty\tkeep\tdirty",
      "round-7\ttweak b\tstu901\trevert\treverted",
      "round-8\ttweak c\tvwx234\tgate_fail\treverted",
    ].join("\n");

    const verdicts = parseDecisionVerdicts(tsv);
    expect(verdicts).toEqual(["keep", "inconclusive", "revert", "gate_fail"]);
    expect(countTrailingStalledRounds(verdicts)).toBe(3);
  });

  test("resets trailing stalled count after a committed keep or pass", () => {
    expect(countTrailingStalledRounds(["revert", "inconclusive", "keep"])).toBe(0);
    expect(countTrailingStalledRounds(["revert", "pass"])).toBe(0);
    expect(countTrailingStalledRounds(["keep", "tie", "physics_fail"])).toBe(2);
  });

  test("ignores dirty trial rounds, promoted rounds, and error/budget rounds", () => {
    expect(classifyPostRound({ id: "round-1", dirty: true, verdict: "revert" }, 3, 2)).toEqual({
      recordClosedRouteCandidate: false,
      escalatePlateau: false,
      trailingStalled: 3,
      reason: "dirty-trial",
    });

    expect(classifyPostRound({ id: "round-2", dirty: false, verdict: "keep" }, 0, 2).recordClosedRouteCandidate).toBe(false);
    expect(classifyPostRound({ id: "round-3", dirty: false, verdict: "pass" }, 0, 2).recordClosedRouteCandidate).toBe(false);
    expect(classifyPostRound({ id: "round-4", dirty: false, verdict: "error" }, 2, 2).recordClosedRouteCandidate).toBe(false);
    expect(classifyPostRound({ id: "round-5", dirty: false, verdict: "budget" }, 2, 2).recordClosedRouteCandidate).toBe(false);
  });

  test("triggers dead-end candidate and plateau escalation at threshold and formats metric & pairwise notes", () => {
    const metricRound = {
      id: "round-4",
      at: "2027-01-01T14:40:31.474Z",
      sha: "e934bb7c4fc671f4cb28866e",
      dirty: false,
      verdict: "inconclusive",
      hypothesis: "test hypothesis",
      revertSha: "da0ccc324887",
      metric: { name: "perf_cost_index", before: 83.995, after: 83.106, delta: -0.889, noiseBand: 2 },
    };

    const nonPlateau = classifyPostRound(metricRound, 1, 3);
    expect(nonPlateau.recordClosedRouteCandidate).toBe(true);
    expect(nonPlateau.escalatePlateau).toBe(false);

    const plateau = classifyPostRound(metricRound, 3, 3);
    expect(plateau.recordClosedRouteCandidate).toBe(true);
    expect(plateau.escalatePlateau).toBe(true);

    const note = formatClosedRouteNote("run-123", metricRound);
    expect(note).toContain("### 2027-01-01 — test hypothesis");
    expect(note).toContain("**Date:** `2027-01-01`");
    expect(note).toContain("**Status:** `CLOSED`");
    expect(note).toContain("e934bb7c4fc6");
    expect(note).toContain("CLOSED_ROUTES.md");

    const pairwiseRound = {
      id: "round-5",
      at: "2027-01-02T01:00:00Z",
      sha: "1234567890abcdef",
      dirty: false,
      verdict: "revert",
      hypothesis: "dimmer lighting",
      pairwise: { pairwiseVerdict: "champion", orderFlip: false, candidatePassed: 2, totalChecks: 3 },
      gates: { ok: false, failures: ["contrast below floor"] },
    };
    const pwNote = formatClosedRouteNote("run-456", pairwiseRound);
    expect(pwNote).toContain("pairwise=champion");
    expect(pwNote).toContain("jobs=2/3");
    expect(pwNote).toContain("contrast below floor");

    const proposal = formatPlateauProposal("run-123", metricRound, 3, "/tmp/decision.tsv");
    expect(proposal.startsWith("Proposal:")).toBe(true);
    expect(proposal).toContain("3 consecutive non-promoting");
    expect(defaultScriptAgent("My App_UI")).toBe("script:my-app-ui-post-round");
  });
});

describe("climb post-round candidate log and board escalation integration", () => {
  test("appends closed-route-candidates.jsonl, creates rolling task + finding note, and files plateau Proposal with --agent script:<repo>-post-round --register", async () => {
    const dir = makeTempDir("climb-post-round-add-");
    const roundPath = join(dir, "rounds", "round-4.json");
    const decisionPath = join(dir, "decision.tsv");
    const configPath = join(dir, "climb.json");

    writeFileSync(configPath, JSON.stringify({ name: "my-game", plateau: { stalledRounds: 3 } }));
    writeFileSync(
      decisionPath,
      [
        "id\thypothesis\tcommit\tverdict",
        "round-1\tbase\taaa111\tkeep",
        "round-2\tdry\tbbb222+dirty\trevert",
        "round-3\ttry a\tccc333\trevert",
        "round-4\ttry b\tddd444\tinconclusive",
        "round-5\ttry c\teee555\trevert",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(dir, "round-4.json"),
      JSON.stringify({
        id: "round-5",
        sha: "abcdef1234567890",
        dirty: false,
        verdict: "revert",
        hypothesis: "bad shadow tweak",
        metric: { name: "frame_p95_ms", before: 12, after: 15, delta: 3, noiseBand: 0.5 },
      }),
    );

    const { binPath, logPath } = makeFakeBoardBin(dir, { lsOutput: "[]", addId: "my-game-99" });
    const exitCode = await factoryMain([
      "climb",
      "post-round",
      "--round-json",
      join(dir, "round-4.json"),
      "--run-dir",
      dir,
      "--run-id",
      "run-test",
      "--config",
      configPath,
      "--board-bin",
      binPath,
    ]);
    expect(exitCode).toBe(0);
    expect(existsSync(roundPath)).toBe(false);

    const candidates = readFileSync(join(dir, "closed-route-candidates.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].roundId).toBe("round-5");
    expect(candidates[0].trailingStalled).toBe(3);
    expect(candidates[0].escalatePlateau).toBe(true);

    const calls = readFakeBoardCalls(logPath);
    expect(calls).toHaveLength(5);
    expect(calls[0].slice(0, 4)).toEqual(["ls", "--board", "my-game", "--open"]);
    expect(calls[1]).toContain("--agent");
    expect(calls[1]).toContain("script:my-game-post-round");
    expect(calls[1]).toContain("--register");
    expect(calls[1]).toContain(CLOSED_ROUTE_TASK_TITLE);
    expect(calls[1]).toContain("--no-proposal");
    expect(calls[2].slice(0, 5)).toEqual(["note", "my-game-99", "--agent", "script:my-game-post-round", "--register"]);
    expect(calls[3].slice(0, 4)).toEqual(["ls", "--board", "my-game", "--open"]);
    expect(calls[4]).toContain(PLATEAU_PROPOSAL_TITLE);
    expect(calls[4]).toContain("--proposal");
    expect(calls[4]).toContain("true");
    expect(calls[4]).toContain("script:my-game-post-round");
  });

  test("deduplicates existing active rolling task and plateau Proposal, and aborts add when board ls fails", () => {
    const dir = makeTempDir("climb-post-round-dedup-");
    const roundPath = join(dir, "round-3.json");
    const decisionPath = join(dir, "decision.tsv");
    writeFileSync(
      roundPath,
      JSON.stringify({
        id: "round-3",
        sha: "111222333444",
        dirty: false,
        verdict: "inconclusive",
        hypothesis: "minor tweak",
      }),
    );
    writeFileSync(
      decisionPath,
      "id\tcommit\tverdict\nround-1\taaa\tkeep\nround-2\tbbb\trevert\nround-3\tccc\tinconclusive\n",
    );

    const existingJson = JSON.stringify([
      { id: "demo-42", title: CLOSED_ROUTE_TASK_TITLE, status: "open" },
      { id: "demo-43", title: PLATEAU_PROPOSAL_TITLE, status: "open" },
    ]);
    const fake1 = makeFakeBoardBin(dir, { lsOutput: existingJson });
    const out1 = runPostRound({
      roundJson: roundPath,
      runDir: dir,
      runId: "run-dedup",
      board: "demo",
      stalledRounds: 2,
      boardBin: fake1.binPath,
    });
    expect(out1.recorded).toBe(true);
    expect(out1.board.closedRouteAction).toBe("noted");
    expect(out1.board.closedRouteTaskId).toBe("demo-42");
    expect(out1.board.plateauAction).toBe("deduplicated");
    expect(out1.board.plateauTaskId).toBe("demo-43");

    const calls1 = readFakeBoardCalls(fake1.logPath);
    expect(calls1).toHaveLength(3);
    expect(calls1[1].slice(0, 2)).toEqual(["note", "demo-42"]);
    expect(calls1.some((c) => c[0] === "add")).toBe(false);

    // Transient board ls failure must NOT fall through to board add
    const failDir = makeTempDir("climb-post-round-fail-");
    const fake2 = makeFakeBoardBin(failDir, { lsOutput: "", lsExit: 1 });
    const warnings = [];
    const out2 = runPostRound({
      roundJson: roundPath,
      runDir: dir,
      runId: "run-fail",
      board: "demo",
      stalledRounds: 2,
      boardBin: fake2.binPath,
      logger: (msg) => warnings.push(msg),
    });
    expect(out2.board.closedRouteAction).toBe("error");
    expect(out2.board.plateauAction).toBe("error");
    expect(warnings.some((w) => w.includes("skipping closed-route board update"))).toBe(true);
    expect(warnings.some((w) => w.includes("skipping plateau proposal"))).toBe(true);
    const calls2 = readFakeBoardCalls(fake2.logPath);
    expect(calls2).toHaveLength(2);
    expect(calls2.every((c) => c[0] === "ls")).toBe(true);
  });

  test("skips board calls on --dry-run and skips candidate logging on dirty or error rounds", async () => {
    const dir = makeTempDir("climb-post-round-dry-");
    const roundPath = join(dir, "round-1.json");
    writeFileSync(
      roundPath,
      JSON.stringify({ id: "round-1", sha: "abc123456789", dirty: false, verdict: "gate_fail", hypothesis: "broken gate" }),
    );
    const fake = makeFakeBoardBin(dir);
    expect(
      await postRoundCliRun([
        "--round-json",
        roundPath,
        "--run-dir",
        dir,
        "--board",
        "demo",
        "--board-bin",
        fake.binPath,
        "--dry-run",
      ]),
    ).toBe(0);
    expect(existsSync(join(dir, "closed-route-candidates.jsonl"))).toBe(true);
    expect(readFakeBoardCalls(fake.logPath)).toHaveLength(0);

    // Dirty round: does not create candidate log or call board
    const dirtyDir = makeTempDir("climb-post-round-dirty-");
    const dirtyRound = join(dirtyDir, "round-1.json");
    writeFileSync(dirtyRound, JSON.stringify({ id: "round-1", sha: "abc123", dirty: true, verdict: "revert" }));
    const dirtyOut = runPostRound({ roundJson: dirtyRound, runDir: dirtyDir, board: "demo", boardBin: fake.binPath });
    expect(dirtyOut.recorded).toBe(false);
    expect(existsSync(join(dirtyDir, "closed-route-candidates.jsonl"))).toBe(false);
  });

  test("strips BOARD_AGENT/BOARD_MANAGED/BOARD_TASK and cockpit session vars from board child env while preserving BOARD_HOME", () => {
    const sanitized = stripBoardSessionEnv({
      PATH: process.env.PATH,
      BOARD_HOME: "/tmp/custom-board-home",
      BOARD_AGENT: "antigravity:run-test",
      BOARD_MANAGED: "1",
      BOARD_TASK: "dotfiles-1304",
      BOARD_RUN_ID: "run-9",
      BOARD_SESSION_ID: "sess-9",
      T3CODE_THREAD_ID: "thr-1",
      ORCA_AGENT_SESSION_ID: "orca-1",
      UNDEF_KEY: undefined,
    });
    for (const key of [
      ...BOARD_SESSION_ENV_VARS,
      "BOARD_RUN_ID",
      "BOARD_SESSION_ID",
      "T3CODE_THREAD_ID",
      "ORCA_AGENT_SESSION_ID",
      "UNDEF_KEY",
    ]) {
      expect(Object.hasOwn(sanitized, key)).toBe(false);
    }
    expect(sanitized.BOARD_HOME).toBe("/tmp/custom-board-home");

    const dir = makeTempDir("climb-post-round-env-");
    const roundPath = join(dir, "round-1.json");
    writeFileSync(
      roundPath,
      JSON.stringify({ id: "round-1", sha: "abcdef123456", dirty: false, verdict: "revert", hypothesis: "env check" }),
    );
    const fake = makeFakeBoardBin(dir, { lsOutput: "[]", addId: "demo-101" });
    const out = runPostRound({
      roundJson: roundPath,
      runDir: dir,
      board: "demo",
      stalledRounds: 5,
      boardBin: fake.binPath,
      env: {
        ...process.env,
        BOARD_HOME: "/tmp/isolated-board-home",
        BOARD_AGENT: "antigravity:run-test",
        BOARD_MANAGED: "1",
        BOARD_TASK: "demo-1",
        BOARD_RUN_ID: "run-1",
        BOARD_SESSION_ID: "sess-1",
        T3CODE_THREAD_ID: "thr-1",
        ORCA_AGENT_SESSION_ID: "orca-1",
      },
    });
    expect(out.board.errors).toEqual([]);
    const observedEnvs = readFakeBoardCalls(fake.envLogPath);
    expect(observedEnvs.length).toBeGreaterThanOrEqual(3);
    for (const childEnvSnapshot of observedEnvs) {
      expect(childEnvSnapshot).toEqual({
        BOARD_AGENT: null,
        BOARD_MANAGED: null,
        BOARD_TASK: null,
        BOARD_RUN_ID: null,
        BOARD_SESSION_ID: null,
        T3CODE_THREAD_ID: null,
        ORCA_AGENT_SESSION_ID: null,
        BOARD_HOME: "/tmp/isolated-board-home",
      });
    }
  });

  test("postRoundCliRun exits 1 when board escalation encounters errors while still printing --json summary", async () => {
    const dir = makeTempDir("climb-post-round-exit1-");
    const roundPath = join(dir, "round-2.json");
    writeFileSync(
      roundPath,
      JSON.stringify({ id: "round-2", sha: "999888777666", dirty: false, verdict: "revert", hypothesis: "board err" }),
    );
    const fake = makeFakeBoardBin(dir, {
      lsOutput: "",
      lsExit: 1,
      lsStderr: "board: simulated auth failure",
    });

    const stdoutLines = [];
    const stderrLines = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => stdoutLines.push(a.join(" "));
    console.error = (...a) => stderrLines.push(a.join(" "));
    let exitCode;
    try {
      exitCode = await postRoundCliRun([
        "--round-json",
        roundPath,
        "--run-dir",
        dir,
        "--board",
        "demo",
        "--stalled-rounds",
        "5",
        "--board-bin",
        fake.binPath,
        "--json",
      ]);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    expect(exitCode).toBe(1);
    expect(existsSync(join(dir, "closed-route-candidates.jsonl"))).toBe(true);
    expect(stderrLines.some((line) => line.includes("simulated auth failure"))).toBe(true);
    const summary = JSON.parse(stdoutLines.join("\n"));
    expect(summary.recorded).toBe(true);
    expect(summary.board.closedRouteAction).toBe("error");
    expect(summary.board.errors).toHaveLength(1);
    expect(summary.board.errors[0]).toContain("simulated auth failure");
  });
});
