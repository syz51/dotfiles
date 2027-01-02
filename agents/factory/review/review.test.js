import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../cli.js";
import { readJsonl } from "../lib/state.js";
import {
  AGENT, boardRepos, CONFIG_FILE, createBoardBudget, DEFAULT_LIMITS, DIFF_REVIEW_SKILL, diffReviewInstructions,
  effectiveTimeout, isEmptyReview, loadConfig, nextRotationKey, openTitles, prepare, proposalBody,
  remoteUrl, resolveTargets, reviewPrompt, reviewRepo, rotateTargets, summaryLines, targetKey,
  verifyPrompt, verifySchema,
} from "./cli.js";

const FAKE = join(import.meta.dir, "..", "lib", "testing", "fake-claude.js");
const SCRIPT = join(import.meta.dir, "testing", "fake-session.js");
const DAY = 86_400_000;
// The command reads the clock, so the remotes' commits are dated from it.
const NOW = Date.now();
const DEFAULT_REVIEW_JSON = JSON.stringify([
  { file: "a.js", line: 1, category: "correctness", summary: "lock race REAL", failure_scenario: "Two callers race." },
  { file: "a.js", line: 2, category: "conventions", summary: "naming", failure_scenario: "Style nit." },
]);
let scratch;
let remotes;
let commits;
const saved = {};
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

// A repository under remotes with main commits at the given ages in days: [sha, ...].
function makeRemote(name, ages) {
  const dir = join(remotes, name);
  mkdirSync(dir, { recursive: true });
  const git = (args, date) => {
    const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  git(["init", "-q", "-b", "main"]);
  return ages.map((age, i) => {
    const date = new Date(NOW - age * DAY).toISOString();
    writeFileSync(join(dir, "a.js"), `export const a = ${i};\n`);
    git(["add", "."], date);
    git(["commit", "-q", "-m", `c${i}`], date);
    return git(["rev-parse", "HEAD"], date);
  });
}

const ACTIVE_AUTOPILOT_BOARDS = [
  "dotfiles",
  "agent-board",
  "fleet-hub",
  "vps",
  "kb-rag",
  "investment",
  "agent-desktop",
  "orca-plugins",
  "research-factory",
];

// A fake board CLI: logs its argv to FAKE_BOARD_LOG and answers boards, ls and add.
function fakeBoard() {
  const path = join(scratch, "fake-board.js");
  writeFileSync(path, `#!/usr/bin/env bun
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_BOARD_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "boards") {
  const list = process.env.FAKE_BOARD_BOARDS_FILE
    ? JSON.parse(fs.readFileSync(process.env.FAKE_BOARD_BOARDS_FILE, "utf8"))
    : [
        { slug: "dotfiles", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/dotfiles"] },
        { slug: "agent-board", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/agent-board"] },
        { slug: "fleet-hub", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/fleet-hub"] },
        { slug: "vps", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/vps"] },
        { slug: "kb-rag", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/kb-rag"] },
        { slug: "investment", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/investment"] },
        { slug: "agent-desktop", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/agent-desktop"] },
        { slug: "orca-plugins", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/orca-plugins"] },
        { slug: "research-factory", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/research-factory"] },
        { slug: "board-feedback", status: "active", autopilot: true, kind: "inbox", repos: [] },
        { slug: "paused-proj", status: "paused", autopilot: false, kind: "project", repos: ["github.com/o/paused-proj"] },
        { slug: "empty", status: "active", autopilot: false, kind: "project", repos: [] },
      ];
  console.log(JSON.stringify(list));
}
if (args[0] === "ls") {
  const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  let list = process.env.FAKE_BOARD_LS_FILE
    ? JSON.parse(fs.readFileSync(process.env.FAKE_BOARD_LS_FILE, "utf8"))
    : [{ id: "dotfiles-1", title: "Existing task", status: "open" }, { id: "dotfiles-2", title: "Finished task", status: "done" }];
  if (args.includes("--open")) list = list.filter((task) => task.status !== "done" && task.status !== "dropped");
  const after = opt("--after");
  if (after) {
    const index = list.findIndex((task) => task.id === after);
    list = index >= 0 ? list.slice(index + 1) : [];
  }
  const limit = Number(opt("--limit") ?? "1000");
  console.log(JSON.stringify(list.slice(0, limit)));
}
if (args[0] === "add") {
  if (process.env.FAKE_BOARD_NO_REGISTER === "1" && args.includes("--register")) { console.error("error: unexpected argument '--register' found"); process.exit(2); }
  if (process.env.FAKE_BOARD_ADD_FAIL_ON) {
    const failures = JSON.parse(process.env.FAKE_BOARD_ADD_FAIL_ON);
    for (const [needle, message] of Object.entries(failures)) {
      if (args[1]?.includes(needle)) { console.error(message); process.exit(1); }
    }
  }
  if (process.env.FAKE_BOARD_ADD_FAIL === "1") { console.error("board unreachable"); process.exit(1); }
  const count = fs.readFileSync(process.env.FAKE_BOARD_LOG, "utf8").trim().split("\\n").filter((line) => line.startsWith('["add"') && !(process.env.FAKE_BOARD_NO_REGISTER === "1" && line.includes('"--register"'))).length;
  console.log(JSON.stringify({ id: "dotfiles-" + (500 + count), title: args[1] }));
}
`);
  chmodSync(path, 0o755);
  return path;
}

// A fake agy-run binary: verifies the Antigravity ACP runner path end to end.
function fakeAgyRun() {
  const path = join(scratch, "fake-agy-run");
  writeFileSync(path, `#!/usr/bin/env bun
const fs = require("fs");
const args = process.argv.slice(2);
const stdin = await Bun.stdin.text();
const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const verify = opt("--json-schema") !== undefined;
fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ kind: verify ? "verify" : "review", args, stdin }) + "\\n");
const model = opt("--model") || "gemini-4-neon";
const init = { type: "system", subtype: "init", session_id: "agy-test", model, tools: [], mcp_servers: [] };
if (verify) {
  const findings = [{ summary: "lock race REAL", location: "a.js:1", verdict: "confirmed", reason: "verified in code", title: "Fix lock race REAL", change: "Use a lock.", size: "S", priority: "p2" }];
  const final = { type: "result", subtype: "success", is_error: false, duration_ms: 10, result: JSON.stringify({ findings }), structured_output: { findings }, total_cost_usd: 0, session_id: "agy-test" };
  console.log(JSON.stringify(init));
  console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: final.result }] } }));
  console.log(JSON.stringify(final));
} else {
  const text = process.env.FAKE_REVIEW_TEXT || "[]";
  const final = { type: "result", subtype: "success", is_error: false, duration_ms: 10, result: text, total_cost_usd: 0, session_id: "agy-test" };
  console.log(JSON.stringify(init));
  console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }));
  console.log(JSON.stringify(final));
}
`);
  chmodSync(path, 0o755);
  return path;
}

const HOOK_TIMEOUT = 30_000;
const GIT_TIMEOUT = 20_000;
const REVIEW_TIMEOUT = 30_000;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "claude-factory-review-main-test-")));
  remotes = join(scratch, "remotes");
  commits = makeRemote("dotfiles", [10, 3, 1]);
  setEnv({
    CLAUDE_FACTORY_BIN: FAKE, CLAUDE_FACTORY_AGY_BIN: undefined, CLAUDE_FACTORY_PROVIDER: undefined,
    CLAUDE_FACTORY_STATE: join(scratch, "state"), FAKE_CLAUDE_MODE: "script", FAKE_CLAUDE_SCRIPT: SCRIPT,
    CLAUDE_FACTORY_BOARD: fakeBoard(), CLAUDE_FACTORY_BOARD_RETRY_MS: undefined, FAKE_BOARD_LOG: join(scratch, "board.jsonl"), FAKE_BOARD_BOARDS_FILE: undefined, FAKE_BOARD_LS_FILE: undefined, CLAUDE_FACTORY_REVIEW_REMOTE: remotes,
    FAKE_REVIEW_LOG: join(scratch, "sessions.jsonl"), FAKE_REVIEW_TEXT: DEFAULT_REVIEW_JSON,
    FAKE_REVIEW_FAIL: undefined, FAKE_REVIEW_EMPTY: undefined, FAKE_VERIFY_NONE: undefined, FAKE_BOARD_ADD_FAIL: undefined, FAKE_BOARD_ADD_FAIL_ON: undefined, FAKE_BOARD_NO_REGISTER: undefined,
  });
}, HOOK_TIMEOUT);
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  rmSync(scratch, { recursive: true, force: true });
});

const config = () => loadConfig();
const sessions = () => readJsonl(join(scratch, "sessions.jsonl"));
const boardCalls = () => readJsonl(join(scratch, "board.jsonl"));
const target = { board: "dotfiles", repo: "github.com/o/dotfiles" };

describe("config", () => {
  test("the shipped config covers all active autopilot boards on gemini-4-neon at high with bounded run and per-board caps", () => {
    const shipped = loadConfig(CONFIG_FILE);
    expect(shipped.boards).toEqual(ACTIVE_AUTOPILOT_BOARDS);
    expect([shipped.discoverAutopilot, shipped.rotate, shipped.excludeBoards]).toEqual([true, true, []]);
    expect([shipped.days, shipped.branch, shipped.model, shipped.level, shipped.verifyModel, shipped.verifyEffort])
      .toEqual([7, "main", "gemini-4-neon", "high", "gemini-4-neon", "high"]);
    expect(shipped.reviewBudgetUsd + shipped.verifyBudgetUsd).toBeLessThanOrEqual(10);
    expect(shipped.maxCalls).toBeLessThanOrEqual(DEFAULT_LIMITS.maxCalls);
    expect(shipped.maxUncachedInputTokens).toBeLessThanOrEqual(DEFAULT_LIMITS.maxUncachedInputTokens);
    expect(shipped.maxOutputTokens).toBeLessThanOrEqual(DEFAULT_LIMITS.maxOutputTokens);
    expect(shipped.maxWallMs).toBeLessThanOrEqual(DEFAULT_LIMITS.maxWallMs);
    expect(shipped.perBoard.maxCalls).toBeGreaterThanOrEqual(2);
    expect(shipped.perBoard.maxCalls).toBeLessThanOrEqual(shipped.maxCalls);
    expect(shipped.perBoard.maxWallMs).toBeGreaterThan(0);
    expect(shipped.perBoard.maxWallMs).toBeLessThanOrEqual(shipped.maxWallMs);
  });

  test("loadConfig accepts both gemini-* and claude-* full model IDs, discovery/budget fields, and rejects invalid values", () => {
    const okFile = join(scratch, "ok.json");
    writeFileSync(okFile, JSON.stringify({
      boards: ["dotfiles"], days: 7, branch: "main",
      model: "gemini-4-neon", level: "high", verifyModel: "claude-opus-5-5", verifyEffort: "medium",
      reviewBudgetUsd: 5, verifyBudgetUsd: 2,
      maxCalls: 16, maxWallMs: 3_600_000,
      perBoard: { maxCalls: 4, maxWallMs: 900_000 },
    }));
    expect(loadConfig(okFile).model).toBe("gemini-4-neon");

    const dynamicFile = join(scratch, "dynamic.json");
    writeFileSync(dynamicFile, JSON.stringify({
      boards: [], discoverAutopilot: true, excludeBoards: ["investment"], rotate: true,
      days: 7, branch: "main", model: "gemini-4-neon", level: "high",
      verifyModel: "gemini-4-neon", verifyEffort: "high", reviewBudgetUsd: 5, verifyBudgetUsd: 2,
    }));
    expect(loadConfig(dynamicFile).discoverAutopilot).toBe(true);

    const badFile = join(scratch, "bad.json");
    writeFileSync(badFile, JSON.stringify({
      boards: [], days: 0, branch: "main", model: "opus", level: "ultra",
      verifyModel: "neon", verifyEffort: "high", reviewBudgetUsd: 0, verifyBudgetUsd: 1,
      discoverAutopilot: "yes", rotate: 1, excludeBoards: ["BAD_SLUG"],
      maxCalls: -1, maxWallMs: 1.5, perBoard: { maxCalls: "4", maxOutputTokens: -10 },
    }));
    expect(() => loadConfig(badFile)).toThrow(/discoverAutopilot must be.*rotate must be.*excludeBoards must be.*boards must be.*days must be.*model must be.*verifyModel must be.*level must be.*reviewBudgetUsd must be.*maxCalls must be.*maxWallMs must be.*perBoard\.maxCalls must be.*perBoard\.maxOutputTokens must be/);

    const allExcludedFile = join(scratch, "excluded.json");
    writeFileSync(allExcludedFile, JSON.stringify({
      boards: ["dotfiles"], excludeBoards: ["dotfiles"], days: 7, branch: "main",
      model: "gemini-4-neon", level: "high", verifyModel: "gemini-4-neon", verifyEffort: "high",
      reviewBudgetUsd: 5, verifyBudgetUsd: 2,
    }));
    expect(() => loadConfig(allExcludedFile)).toThrow(/excludeBoards/);
  });

  test("resolveTargets discovers active autopilot project boards with GitHub repos, skips inboxes/non-GitHub/excluded, and filters --board", async () => {
    const sampleBoards = [
      { slug: "dotfiles", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/dotfiles"] },
      { slug: "board-feedback", status: "active", autopilot: true, kind: "inbox", repos: [] },
      { slug: "local-only", status: "active", autopilot: true, kind: "project", repos: ["local://foo"] },
      { slug: "zeta", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/zeta", "local://ignored"] },
      { slug: "alpha", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/alpha"] },
      { slug: "excluded", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/excluded"] },
      { slug: "paused", status: "paused", autopilot: true, kind: "project", repos: ["github.com/o/paused"] },
      { slug: "manual", status: "active", autopilot: false, kind: "project", repos: ["github.com/o/manual"] },
    ];
    const cfg = { boards: ["dotfiles"], discoverAutopilot: true, excludeBoards: ["excluded"] };
    const resolved = await resolveTargets(cfg, { boards: sampleBoards });
    expect(resolved.unknown).toEqual([]);
    expect(resolved.boards).toEqual(["dotfiles", "alpha", "zeta"]);
    expect(resolved.targets).toEqual([
      { board: "dotfiles", repo: "github.com/o/dotfiles" },
      { board: "alpha", repo: "github.com/o/alpha" },
      { board: "zeta", repo: "github.com/o/zeta" },
    ]);

    const onlyDiscovered = await resolveTargets(cfg, { onlyBoards: ["zeta"], boards: sampleBoards });
    expect(onlyDiscovered.unknown).toEqual([]);
    expect(onlyDiscovered.targets).toEqual([{ board: "zeta", repo: "github.com/o/zeta" }]);

    const rejected = await resolveTargets(cfg, { onlyBoards: ["paused", "excluded", "board-feedback"], boards: sampleBoards });
    expect(rejected.unknown).toEqual(["paused", "excluded", "board-feedback"]);
  });

  test("rotateTargets, nextRotationKey, createBoardBudget, and effectiveTimeout bound and rotate cleanly", () => {
    const targets = [
      { board: "dotfiles", repo: "github.com/o/dotfiles" },
      { board: "fleet-hub", repo: "github.com/o/fleet-hub" },
      { board: "vps", repo: "github.com/o/vps" },
    ];
    expect(rotateTargets(targets, targetKey(targets[1]))).toEqual([targets[1], targets[2], targets[0]]);
    expect(rotateTargets(targets, "missing:github.com/o/missing")).toEqual(targets);
    expect(nextRotationKey([
      { ...targets[0], skipped: null, error: null },
      { ...targets[1], skipped: "per-board budget reached (maxCalls (2 + 1 > 2))", error: null },
      { ...targets[2], skipped: "quota budget reached (maxCalls (4 + 1 > 4))", error: null },
    ])).toBe("fleet-hub:github.com/o/fleet-hub");
    expect(nextRotationKey([
      { ...targets[0], skipped: null, error: null },
      { ...targets[1], skipped: "main has no commit older than 7 days", error: null },
    ])).toBeNull();

    // Per-board stopwatch counts only active intervals inside enter/leave.
    let clock = 1000;
    const bb = createBoardBudget({ maxCalls: 4, maxWallMs: 5000 }, () => clock);
    bb.enter();
    clock += 2000;
    bb.leave();
    // 10 seconds pass on another board while paused: board elapsed stays 2000ms.
    clock += 10_000;
    expect(bb.elapsedMs()).toBe(2000);
    expect(effectiveTimeout(40_000, [bb])).toBe(3000);
    bb.enter();
    clock += 3000;
    expect(bb.check({ nextCalls: 1 }).ok).toBe(false);
    expect(bb.check({ nextCalls: 1 }).reason).toContain("maxWallMs");
    bb.leave();
  });

  test("repositories clone from GitHub over SSH, or from the test folder", () => {
    expect(remoteUrl("github.com/o/n", {})).toBe("git@github.com:o/n.git");
    expect(remoteUrl("github.com/o/n", { CLAUDE_FACTORY_REVIEW_REMOTE: "/r" })).toBe("/r/n");
    expect(() => remoteUrl("gitlab.com/o/n", {})).toThrow("only github.com");
  });
});

describe("prepare", () => {
  test("clones the branch's head with no remote; base is the last commit before the window", async () => {
    const dir = join(scratch, "clone");
    expect(await prepare(join(remotes, "dotfiles"), dir, { branch: "main", days: 7, now: NOW })).toEqual({ base: commits[0], head: commits[2], commits: 2 });
    const git = (args) => Bun.spawnSync(["git", ...args], { cwd: dir }).stdout.toString().trim();
    expect(git(["rev-parse", "HEAD"])).toBe(commits[2]);
    expect(git(["remote"])).toBe("");
  }, GIT_TIMEOUT);

  test("base is null when the branch has no commit that old", async () => {
    const result = await prepare(join(remotes, "dotfiles"), join(scratch, "clone"), { branch: "main", days: 30, now: NOW });
    expect(result).toEqual({ base: null, head: commits[2], commits: null });
  }, GIT_TIMEOUT);
});

describe("reviewRepo", () => {
  test("reviews the window with diff-review, verifies against main and files the confirmed findings as proposals", async () => {
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBeNull();
    expect([record.base, record.head, record.commits]).toEqual([commits[0], commits[2], 2]);
    expect([record.reviewCostUSD, record.verifyCostUSD, record.recipe]).toEqual([0.7, 0.4, "diff-review (high)"]);
    const [review, verify] = sessions();
    // The review session embeds diff-review on the window in a clone with no remote.
    expect(review.kind).toBe("review");
    expect(review.stdin).toContain(`Target: ${commits[0]}...${commits[2]}`);
    expect(review.stdin).toContain("# Diff review");
    expect([review.head, review.remotes]).toEqual([commits[2], ""]);
    expect(review.args.slice(review.args.indexOf("--model"), review.args.indexOf("--model") + 4)).toEqual(["--model", "gemini-4-neon", "--effort", "high"]);
    expect(review.args[review.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");
    expect(review.args[review.args.indexOf("--max-budget-usd") + 1]).toBe("5");
    // The verify session reads the code at main with read-only tools and sees the open tasks.
    expect(verify.kind).toBe("verify");
    expect(verify.head).toBe(commits[2]);
    expect(verify.args.slice(verify.args.indexOf("--model"), verify.args.indexOf("--model") + 4)).toEqual(["--model", "gemini-4-neon", "--effort", "high"]);
    expect(verify.args[verify.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");
    expect(JSON.parse(verify.args[verify.args.indexOf("--json-schema") + 1])).toEqual(verifySchema);
    expect(verify.stdin).toContain("lock race REAL");
    expect(verify.stdin).toContain("- Existing task");
    expect(verify.stdin).not.toContain("Finished task");
    // One proposal for the confirmed finding; the rejected one is kept with its reason.
    const adds = boardCalls().filter(([command]) => command === "add");
    expect(adds.length).toBe(1);
    const [, title, ...rest] = adds[0];
    expect(title).toBe("Fix lock race REAL");
    const option = (name) => rest[rest.indexOf(name) + 1];
    expect(AGENT).toBe("script:factory-weekly-review");
    expect([option("--board"), option("--auto"), option("--agent"), option("--priority")]).toEqual(["dotfiles", "false", AGENT, "p2"]);
    expect(rest.slice(rest.indexOf("--agent"), rest.indexOf("--agent") + 3)).toEqual(["--agent", AGENT, "--register"]);
    expect(option("--body")).toMatch(/^Proposal: lock race REAL\n\nEvidence: the weekly review \(diff-review high\) of github.com\/o\/dotfiles main [0-9a-f]{8}\.\.[0-9a-f]{8} reported it at a\.js:1\. A verify pass on [0-9a-f]{8} confirmed it: reason 1\n\nChange: Change it\.\n\nSize: S\n\nFound by the factory's weekly review of main on \d{4}-\d{2}-\d{2}\.$/);
    expect(record.confirmed.map((finding) => [finding.title, finding.task])).toEqual([["Fix lock race REAL", "dotfiles-501"]]);
    expect(record.rejected.map((finding) => [finding.summary, finding.reason])).toEqual([["naming", "reason 2"]]);
  }, REVIEW_TIMEOUT);

  test("routes through agy-run (Antigravity / Gemini 4 Neon) by default when CLAUDE_FACTORY_BIN is unset", async () => {
    const agyLog = join(scratch, "agy.jsonl");
    setEnv({ CLAUDE_FACTORY_BIN: undefined, CLAUDE_FACTORY_AGY_BIN: fakeAgyRun(), FAKE_AGY_LOG: agyLog });
    const record = await reviewRepo(target, config(), { now: NOW, file: false });
    expect(record.error).toBeNull();
    expect(record.recipe).toBe("diff-review (high)");
    expect(record.confirmed.map((f) => f.title)).toEqual(["Fix lock race REAL"]);
    const calls = readJsonl(agyLog);
    expect(calls.map((c) => c.kind)).toEqual(["review", "verify"]);
    expect(calls[0].args).toEqual(expect.arrayContaining(["--full-access", "--model", "gemini-4-neon", "--effort", "high", "--output-format", "stream-json", "--tools", "Read,Grep,Glob,Bash", "--settings"]));
    expect(calls[0].stdin).toContain(`Target: ${commits[0]}...${commits[2]}`);
    expect(calls[1].args).toEqual(expect.arrayContaining(["--full-access", "--model", "gemini-4-neon", "--effort", "high", "--output-format", "stream-json", "--tools", "Read,Grep,Glob,Bash", "--settings", "--json-schema"]));
  }, REVIEW_TIMEOUT);

  test("an empty diff-review array skips the verify session", async () => {
    setEnv({ FAKE_REVIEW_TEXT: "[]" });
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBeNull();
    expect([record.confirmed, record.rejected, record.verifyCostUSD]).toEqual([[], [], 0]);
    expect(sessions().map((s) => s.kind)).toEqual(["review"]);
  }, REVIEW_TIMEOUT);

  test("openTitles and reviewRepo read every non-closed title across pages without a 200-title cap", async () => {
    const lsFile = join(scratch, "tasks.json");
    const statuses = ["open", "doing", "blocked", "review"];
    const tasks = [
      ...Array.from({ length: 1050 }, (_, i) => ({ id: `dotfiles-${i + 1}`, title: `Open task ${i + 1}`, status: statuses[i % statuses.length] })),
      ...Array.from({ length: 50 }, (_, i) => ({ id: `dotfiles-closed-${i + 1}`, title: `Closed task ${i + 1}`, status: i % 2 === 0 ? "done" : "dropped" })),
    ];
    writeFileSync(lsFile, JSON.stringify(tasks));
    setEnv({ FAKE_BOARD_LS_FILE: lsFile });

    const titles = await openTitles("dotfiles");
    expect(titles).toHaveLength(1050);
    expect([titles[0], titles[200], titles[1049]]).toEqual(["Open task 1", "Open task 201", "Open task 1050"]);
    expect(titles.some((title) => title.startsWith("Closed task"))).toBe(false);
    expect(boardCalls().filter(([command]) => command === "ls")).toEqual([
      ["ls", "--board", "dotfiles", "--open", "--fields", "id,title,status", "--json", "--limit", "1000"],
      ["ls", "--board", "dotfiles", "--open", "--fields", "id,title,status", "--after", "dotfiles-1000", "--json", "--limit", "1000"],
    ]);

    const record = await reviewRepo(target, config(), { now: NOW, file: false });
    expect(record.error).toBeNull();
    const verify = sessions().find((session) => session.kind === "verify");
    expect(verify.stdin).toContain("- Open task 1\n");
    expect(verify.stdin).toContain("- Open task 201\n");
    expect(verify.stdin).toContain("- Open task 1050");
    expect(verify.stdin).not.toContain("Closed task");
  }, REVIEW_TIMEOUT);

  test("falls back cleanly without --register only when an older board binary lacks the flag", async () => {
    setEnv({ FAKE_BOARD_NO_REGISTER: "1" });
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBeNull();
    expect(record.confirmed.map((finding) => [finding.title, finding.task])).toEqual([["Fix lock race REAL", "dotfiles-501"]]);
    const adds = boardCalls().filter(([command]) => command === "add");
    expect(adds.length).toBe(2);
    expect(adds[0].slice(adds[0].indexOf("--agent"), adds[0].indexOf("--agent") + 3)).toEqual(["--agent", AGENT, "--register"]);
    expect(adds[1].slice(adds[1].indexOf("--agent"), adds[1].indexOf("--agent") + 2)).toEqual(["--agent", AGENT]);
    expect(adds[1]).not.toContain("--register");
  }, REVIEW_TIMEOUT);

  test("a dry run verifies but files nothing", async () => {
    const record = await reviewRepo(target, config(), { now: NOW, file: false });
    expect(record.confirmed.map((finding) => finding.task)).toEqual([null]);
    expect(boardCalls().filter(([command]) => command === "add")).toEqual([]);
  }, REVIEW_TIMEOUT);

  test("a window with no commits runs no session", async () => {
    makeRemote("quiet", [20, 10]);
    const record = await reviewRepo({ board: "dotfiles", repo: "github.com/o/quiet" }, config(), { now: NOW });
    expect([record.commits, record.error, record.reviewCostUSD]).toEqual([0, null, 0]);
    expect(existsSync(join(scratch, "sessions.jsonl"))).toBe(false);
  }, REVIEW_TIMEOUT);

  test("a repository younger than the window is skipped, not failed or reviewed in full", async () => {
    makeRemote("young", [2, 1]);
    const record = await reviewRepo({ board: "dotfiles", repo: "github.com/o/young" }, config(), { now: NOW });
    expect([record.skipped, record.error]).toEqual(["main has no commit older than 7 days", null]);
    expect(existsSync(join(scratch, "sessions.jsonl"))).toBe(false);
    expect(summaryLines({ days: 7, costUSD: 0, repos: [record] })[0]).toBe("github.com/o/young: skipped: main has no commit older than 7 days");
  }, REVIEW_TIMEOUT);

  test("failures end the repository with the reason and what it spent", async () => {
    setEnv({ FAKE_REVIEW_FAIL: "1" });
    let record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBe("review session ended without a result (error_max_budget_usd, is_error)");
    expect([record.reviewCostUSD, record.verifyCostUSD]).toEqual([0.3, 0]);

    setEnv({ FAKE_REVIEW_FAIL: undefined, FAKE_REVIEW_EMPTY: "1" });
    record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBe("review session returned no output");

    setEnv({ FAKE_REVIEW_EMPTY: undefined, FAKE_VERIFY_NONE: "1" });
    record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBe("verify session ended without findings (no structured output)");
    expect(record.verifyCostUSD).toBe(0.4);

    setEnv({ FAKE_VERIFY_NONE: undefined, FAKE_BOARD_ADD_FAIL: "1" });
    record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toMatch(/^board add on dotfiles exited 1: board unreachable/);
    expect(record.confirmed.map((finding) => [finding.title, finding.task, finding.error])).toEqual([
      ["Fix lock race REAL", null, "board add on dotfiles exited 1: board unreachable"],
    ]);
    expect(record.rejected.length).toBe(1);
    const failedAdds = boardCalls().filter(([command]) => command === "add");
    expect(failedAdds.length).toBe(1);
    expect(failedAdds[0]).toContain("--register");
  }, 45_000);

  test("one failed board add keeps the failed finding and still files later confirmed findings", async () => {
    setEnv({
      FAKE_REVIEW_TEXT: JSON.stringify([
        { file: "a.js", line: 1, category: "correctness", summary: "first race REAL", failure_scenario: "Race 1." },
        { file: "a.js", line: 2, category: "correctness", summary: "second race REAL", failure_scenario: "Race 2." },
        { file: "a.js", line: 3, category: "conventions", summary: "naming", failure_scenario: "Style nit." },
      ]),
      FAKE_BOARD_ADD_FAIL_ON: JSON.stringify({ "first race": "first add failed" }),
    });
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBe("board add on dotfiles exited 1: first add failed");
    expect(record.confirmed.map((finding) => [finding.title, finding.task, finding.error ?? null])).toEqual([
      ["Fix first race REAL", null, "board add on dotfiles exited 1: first add failed"],
      ["Fix second race REAL", "dotfiles-502", null],
    ]);
    expect(record.rejected.length).toBe(1);
    expect(boardCalls().filter(([command]) => command === "add").length).toBe(2);

    const lines = summaryLines({ days: 7, costUSD: 1.1, repos: [record] });
    expect(lines[0]).toContain("github.com/o/dotfiles: FAILED");
    expect(lines[0]).toContain("first add failed");
    expect(lines).toContain("- Not filed (board add on dotfiles exited 1: first add failed): Fix first race REAL (a.js:1)");
    expect(lines).toContain("- Filed dotfiles-502: Fix second race REAL (a.js:2)");
    expect(lines.join("\n")).not.toContain("(dry run, not filed)");
  }, REVIEW_TIMEOUT);

  test("multiple failed board adds keep every confirmed finding and record every error", async () => {
    setEnv({
      FAKE_REVIEW_TEXT: JSON.stringify([
        { file: "a.js", line: 1, category: "correctness", summary: "first race REAL", failure_scenario: "Race 1." },
        { file: "a.js", line: 2, category: "correctness", summary: "second race REAL", failure_scenario: "Race 2." },
        { file: "a.js", line: 3, category: "conventions", summary: "naming", failure_scenario: "Style nit." },
      ]),
      FAKE_BOARD_ADD_FAIL_ON: JSON.stringify({ "first race": "first failure", "second race": "second failure" }),
    });
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBe("board add on dotfiles exited 1: first failure; board add on dotfiles exited 1: second failure");
    expect(record.confirmed.map((finding) => [finding.title, finding.task, finding.error])).toEqual([
      ["Fix first race REAL", null, "board add on dotfiles exited 1: first failure"],
      ["Fix second race REAL", null, "board add on dotfiles exited 1: second failure"],
    ]);
    expect(record.rejected.length).toBe(1);
    expect(boardCalls().filter(([command]) => command === "add").length).toBe(2);
  }, REVIEW_TIMEOUT);

  test("a failed retry after --register fallback does not abort filing later findings", async () => {
    setEnv({
      FAKE_REVIEW_TEXT: JSON.stringify([
        { file: "a.js", line: 1, category: "correctness", summary: "first race REAL", failure_scenario: "Race 1." },
        { file: "a.js", line: 2, category: "correctness", summary: "second race REAL", failure_scenario: "Race 2." },
      ]),
      FAKE_BOARD_NO_REGISTER: "1",
      FAKE_BOARD_ADD_FAIL_ON: JSON.stringify({ "first race": "retry failed" }),
    });
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.error).toBe("board add on dotfiles exited 1: retry failed");
    expect(record.confirmed.map((finding) => [finding.title, finding.task, finding.error ?? null])).toEqual([
      ["Fix first race REAL", null, "board add on dotfiles exited 1: retry failed"],
      ["Fix second race REAL", "dotfiles-502", null],
    ]);
    const adds = boardCalls().filter(([command]) => command === "add");
    expect(adds.length).toBe(3);
    expect(adds[0]).toContain("--register");
    expect(adds[1]).not.toContain("--register");
    expect(adds[2]).not.toContain("--register");
  }, REVIEW_TIMEOUT);

  test("retries transient read errors on board boards and connect-only errors on board add, never ambiguous post-send timeouts", async () => {
    const counterFile = join(scratch, "review-retry-counts.json");
    writeFileSync(counterFile, JSON.stringify({}));
    const flakyBoard = join(scratch, "flaky-review-board.js");
    writeFileSync(flakyBoard, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const counts = JSON.parse(readFileSync(${JSON.stringify(counterFile)}, "utf8"));
const key = args[0] === "add" ? "add:" + args[1] + (args.includes("--register") ? ":reg" : "") : args.join(" ");
counts[key] = (counts[key] ?? 0) + 1;
writeFileSync(${JSON.stringify(counterFile)}, JSON.stringify(counts));

if (args[0] === "boards") {
  if (counts[key] === 1 || counts[key] === 3) {
    console.error(counts[key] === 1 ? "board: error: server answered 502" : "board: HTTP/1.1 504 Gateway Timeout");
    process.exit(1);
  }
  console.log(JSON.stringify([{ slug: "dotfiles", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/dotfiles"] }]));
  process.exit(0);
}
if (args[0] === "ls") {
  console.log("[]");
  process.exit(0);
}
if (args[0] === "add") {
  if (args[1]?.includes("first race") && counts[key] === 1) {
    console.error("board: board server unreachable: client error (Connect): operation timed out");
    process.exit(1);
  }
  if (args[1]?.includes("second race")) {
    console.error("board: board server did not answer within 20s: check with a read whether this change took effect before you repeat it: operation timed out");
    process.exit(1);
  }
  console.log(JSON.stringify({ id: "dotfiles-777", title: args[1] }));
  process.exit(0);
}
process.exit(2);
`);
    chmodSync(flakyBoard, 0o755);
    setEnv({
      CLAUDE_FACTORY_BOARD: flakyBoard,
      CLAUDE_FACTORY_BOARD_RETRY_MS: "0,0",
      FAKE_REVIEW_TEXT: JSON.stringify([
        { file: "a.js", line: 1, category: "correctness", summary: "first race REAL", failure_scenario: "Race 1." },
        { file: "a.js", line: 2, category: "correctness", summary: "second race REAL", failure_scenario: "Race 2." },
      ]),
    });

    // boardRepos() recovers from 502 on attempt 1 -> succeeds on attempt 2.
    expect(await boardRepos(["dotfiles"])).toEqual([{ board: "dotfiles", repo: "github.com/o/dotfiles" }]);
    // resolveTargets() recovers from 504 on attempt 3 -> succeeds on attempt 4.
    const resolved = await resolveTargets({ boards: ["dotfiles"], discoverAutopilot: false });
    expect(resolved.targets).toEqual([{ board: "dotfiles", repo: "github.com/o/dotfiles" }]);

    // reviewRepo() retries connect error for finding 1 (succeeds on attempt 2) and does NOT retry
    // ambiguous post-send timeout for finding 2 (stops after attempt 1).
    const record = await reviewRepo(target, config(), { now: NOW });
    expect(record.confirmed.map((f) => [f.title, f.task, f.error ? "err" : null])).toEqual([
      ["Fix first race REAL", "dotfiles-777", null],
      ["Fix second race REAL", null, "err"],
    ]);
    expect(record.error).toContain("check with a read whether this change took effect");

    const counts = JSON.parse(readFileSync(counterFile, "utf8"));
    expect(counts["boards --json"]).toBe(4);
    expect(counts["add:Fix first race REAL:reg"]).toBe(2);
    expect(counts["add:Fix second race REAL:reg"]).toBe(1);
  }, REVIEW_TIMEOUT);
});

describe("prompts and report", () => {
  test("reviewPrompt embeds diff-review instructions without YAML frontmatter", () => {
    expect(existsSync(DIFF_REVIEW_SKILL)).toBe(true);
    const body = diffReviewInstructions();
    expect(body.startsWith("# Diff review")).toBe(true);
    expect(body).not.toMatch(/^---/);
    const text = reviewPrompt({ base: "aaa", head: "bbb" });
    expect(text).toContain("Target: aaa...bbb");
    expect(text).toContain(body);
  });

  test("isEmptyReview matches bare or fenced empty JSON arrays only", () => {
    expect(isEmptyReview("[]")).toBe(true);
    expect(isEmptyReview("```json\n[]\n```")).toBe(true);
    expect(isEmptyReview(DEFAULT_REVIEW_JSON)).toBe(false);
    expect(isEmptyReview("")).toBe(false);
  });

  test("the verify prompt cuts a long review and says when there are no open tasks", () => {
    const text = verifyPrompt({ base: "a", head: "b", output: "x".repeat(70_000), titles: [] });
    expect(text).toContain("[review output cut at 60000 characters]");
    expect(text).toContain("Open tasks on this repository's board:\n(none)");
  });

  test("the proposal body starts with Proposal: and cites the range and diff-review", () => {
    const body = proposalBody({ summary: "s", location: "f:1", reason: "r", change: "c", size: "M" }, { repo: "github.com/o/n", base: "1".repeat(40), head: "2".repeat(40), level: "high", date: "2026-11-09" });
    expect(body.startsWith("Proposal: s\n\nEvidence:")).toBe(true);
    expect(body).toContain("weekly review (diff-review high) of github.com/o/n main 11111111..22222222 reported it at f:1");
  });

  test("summary lines name a failed repository with its range and cost", () => {
    const lines = summaryLines({ days: 7, costUSD: 0.3, repos: [{ repo: "github.com/o/n", base: "1".repeat(40), head: "2".repeat(40), commits: 3, reviewCostUSD: 0.3, verifyCostUSD: 0, error: "timed out", confirmed: [], rejected: [] }] });
    expect(lines).toEqual(["github.com/o/n: FAILED (11111111..22222222, 3 commits, $0.30): timed out", "Total cost $0.30"]);
  });
});

describe("the review command", () => {
  async function capture(fn) {
    const out = [];
    const original = console.log;
    console.log = (text) => out.push(text);
    try {
      return { code: await fn(), out: out.join("\n") };
    } finally {
      console.log = original;
    }
  }

  test("reviews active autopilot boards, skips zero-commit repos with zero calls, and keeps the result in the state folder", async () => {
    makeRemote("agent-board", [9, 2]);
    // Quiet boards have no commits in the 7-day window and must consume 0 LLM sessions.
    for (const quiet of ["fleet-hub", "vps", "kb-rag", "investment", "agent-desktop", "orca-plugins", "research-factory"]) {
      makeRemote(quiet, [20, 12]);
    }
    const { code, out } = await capture(() => main(["review", "--json", "--dry-run"]));
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result.boards).toEqual(ACTIVE_AUTOPILOT_BOARDS);
    expect(result.repos).toHaveLength(9);
    const active = result.repos.filter((repo) => repo.commits > 0);
    const quiet = result.repos.filter((repo) => repo.commits === 0);
    expect(active.map((repo) => [repo.repo, repo.commits, repo.confirmed.length, repo.rejected.length])).toEqual([
      ["github.com/o/dotfiles", 2, 1, 1],
      ["github.com/o/agent-board", 1, 1, 1],
    ]);
    expect(quiet).toHaveLength(7);
    expect(quiet.every((repo) => repo.reviewCostUSD === 0 && repo.verifyCostUSD === 0 && repo.error === null)).toBe(true);
    expect(result.quota.calls).toBe(4);
    expect(result.costUSD).toBeCloseTo(2.2);
    expect(boardCalls().filter(([command]) => command === "add")).toEqual([]);
    const kept = JSON.parse(readFileSync(join(scratch, "state", "review", `main-${result.startedAt.slice(0, 10)}.json`), "utf8"));
    expect(kept.repos.length).toBe(9);
    // Dry run must not persist rotation state.
    expect(existsSync(join(scratch, "state", "review", "rotation.json"))).toBe(false);
  }, REVIEW_TIMEOUT);

  test("enforces quota caps (--max-calls and --max-wall-ms) across repositories on $0 runs without cloning skipped repos", async () => {
    makeRemote("agent-board", [9, 2]);
    setEnv({ FAKE_CLAUDE_COST: "0" });
    const { code, out } = await capture(() => main(["review", "--json", "--dry-run", "--max-calls", "2"]));
    expect(code).toBe(0);
    const result = JSON.parse(out);
    // First repo uses 2 calls (review + verify), hitting maxCalls=2 so all remaining repos are skipped without cloning.
    expect(result.repos).toHaveLength(9);
    expect(result.repos[0].confirmed).toHaveLength(1);
    expect(result.repos[1].skipped).toContain("maxCalls");
    expect(result.repos[1].base).toBeNull();
    expect(result.repos.slice(1).every((repo) => repo.skipped?.includes("maxCalls") && repo.error === null)).toBe(true);

    // Wall-time cap (0ms) immediately skips every repository with 0 calls.
    const wall = await capture(() => main(["review", "--json", "--dry-run", "--max-wall-ms", "0"]));
    expect(wall.code).toBe(0);
    const wallResult = JSON.parse(wall.out);
    expect(wallResult.quota.calls).toBe(0);
    expect(wallResult.repos.every((repo) => repo.skipped?.includes("maxWallMs") && repo.error === null)).toBe(true);
  }, REVIEW_TIMEOUT);

  test("enforces per-board caps on multi-repo boards without starving other boards, and rotates skipped targets across runs", async () => {
    const boardsFile = join(scratch, "boards.json");
    writeFileSync(boardsFile, JSON.stringify([
      { slug: "research-factory", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/rf-a", "github.com/o/rf-b"] },
      { slug: "dotfiles", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/dotfiles"] },
      { slug: "fleet-hub", status: "active", autopilot: true, kind: "project", repos: ["github.com/o/fleet-hub"] },
    ]));
    const cfgFile = join(scratch, "rotate-config.json");
    writeFileSync(cfgFile, JSON.stringify({
      boards: ["research-factory", "dotfiles"],
      discoverAutopilot: true,
      rotate: true,
      days: 7,
      branch: "main",
      model: "gemini-4-neon",
      level: "high",
      verifyModel: "gemini-4-neon",
      verifyEffort: "high",
      reviewBudgetUsd: 5,
      verifyBudgetUsd: 2,
      maxCalls: 8,
      maxWallMs: 7_200_000,
      perBoard: { maxCalls: 2, maxWallMs: 1_800_000 },
    }));
    makeRemote("rf-a", [10, 2]);
    makeRemote("rf-b", [10, 2]);
    makeRemote("fleet-hub", [10, 2]);
    setEnv({ FAKE_BOARD_BOARDS_FILE: boardsFile, FAKE_CLAUDE_COST: "0" });

    // Run 1: rf-a uses 2 calls (hits research-factory per-board cap), rf-b is skipped by per-board cap,
    // dotfiles (2 calls) and fleet-hub (discovered autopilot board, 2 calls) both still complete!
    const run1 = await capture(() => main(["review", "--json", "--config", cfgFile]));
    expect(run1.code).toBe(0);
    const res1 = JSON.parse(run1.out);
    expect(res1.boards).toEqual(["research-factory", "dotfiles", "fleet-hub"]);
    expect(res1.repos.map((r) => [r.board, r.repo, r.skipped])).toEqual([
      ["research-factory", "github.com/o/rf-a", null],
      ["research-factory", "github.com/o/rf-b", expect.stringContaining("per-board budget reached")],
      ["dotfiles", "github.com/o/dotfiles", null],
      ["fleet-hub", "github.com/o/fleet-hub", null],
    ]);
    expect(res1.rotation).toEqual({ startedFrom: null, nextKey: "research-factory:github.com/o/rf-b" });
    const rotFile = join(scratch, "state", "review", "rotation.json");
    expect(JSON.parse(readFileSync(rotFile, "utf8")).nextKey).toBe("research-factory:github.com/o/rf-b");

    // Run 2 starts from rf-b (previously skipped), runs rf-b, dotfiles, fleet-hub, and skips rf-a by per-board cap.
    const run2 = await capture(() => main(["review", "--json", "--config", cfgFile]));
    expect(run2.code).toBe(0);
    const res2 = JSON.parse(run2.out);
    expect(res2.repos.map((r) => [r.board, r.repo, r.skipped])).toEqual([
      ["research-factory", "github.com/o/rf-b", null],
      ["dotfiles", "github.com/o/dotfiles", null],
      ["fleet-hub", "github.com/o/fleet-hub", null],
      ["research-factory", "github.com/o/rf-a", expect.stringContaining("per-board budget reached")],
    ]);
    expect(res2.rotation).toEqual({ startedFrom: "research-factory:github.com/o/rf-b", nextKey: "research-factory:github.com/o/rf-a" });

    // A --board targeted run neither rotates nor overwrites rotation.json.
    const targeted = await capture(() => main(["review", "--json", "--config", cfgFile, "--board", "fleet-hub"]));
    expect(targeted.code).toBe(0);
    expect(JSON.parse(targeted.out).repos.map((r) => r.board)).toEqual(["fleet-hub"]);
    expect(JSON.parse(readFileSync(rotFile, "utf8")).nextKey).toBe("research-factory:github.com/o/rf-a");

    // When a subsequent run completes without hitting any cap, rotation resets nextKey to null.
    const generousCfg = join(scratch, "generous-config.json");
    writeFileSync(generousCfg, JSON.stringify({
      ...JSON.parse(readFileSync(cfgFile, "utf8")),
      perBoard: { maxCalls: 6, maxWallMs: 1_800_000 },
    }));
    const run3 = await capture(() => main(["review", "--json", "--config", generousCfg]));
    expect(run3.code).toBe(0);
    const res3 = JSON.parse(run3.out);
    expect(res3.repos.every((r) => r.skipped === null && r.error === null)).toBe(true);
    expect(res3.rotation).toEqual({ startedFrom: "research-factory:github.com/o/rf-a", nextKey: null });
    expect(JSON.parse(readFileSync(rotFile, "utf8")).nextKey).toBeNull();
  }, REVIEW_TIMEOUT);

  test("--board limits the run; a board outside the config is refused; a failed repository exits 1", async () => {
    const errors = [];
    const original = console.error;
    console.error = (text) => errors.push(text);
    try {
      expect(await main(["review", "--board", "empty"])).toBe(2);
      expect(errors.join("\n")).toContain("Not in the config's boards: empty");
    } finally {
      console.error = original;
    }
    setEnv({ FAKE_REVIEW_FAIL: "1" });
    const { code, out } = await capture(() => main(["review", "--board", "dotfiles"]));
    expect(code).toBe(1);
    expect(out).toContain("github.com/o/dotfiles: FAILED");
    expect(out).not.toContain("agent-board");

    setEnv({
      FAKE_REVIEW_FAIL: undefined,
      FAKE_REVIEW_TEXT: JSON.stringify([
        { file: "a.js", line: 1, category: "correctness", summary: "first race REAL", failure_scenario: "Race 1." },
        { file: "a.js", line: 2, category: "correctness", summary: "second race REAL", failure_scenario: "Race 2." },
      ]),
      FAKE_BOARD_ADD_FAIL_ON: JSON.stringify({ "first race": "board unreachable" }),
    });
    const partial = await capture(() => main(["review", "--board", "dotfiles"]));
    expect(partial.code).toBe(1);
    expect(partial.out).toContain("- Not filed (board add on dotfiles exited 1: board unreachable): Fix first race REAL (a.js:1)");
    expect(partial.out).toContain("- Filed dotfiles-502: Fix second race REAL (a.js:2)");
    const stateDir = join(scratch, "state", "review");
    const kept = JSON.parse(readFileSync(join(stateDir, readdirSync(stateDir).sort().at(-1)), "utf8"));
    expect(kept.repos[0].confirmed).toHaveLength(2);
  }, REVIEW_TIMEOUT);
});
