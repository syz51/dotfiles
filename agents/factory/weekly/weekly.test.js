import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonl, writeJsonAtomic } from "../lib/state.js";
import { mergeRemoteScores, parseStoragectlList, remoteSnapshotsDir, SNAPSHOT_VERSION, storagectlEnv, syncRemoteSnapshots, uploadSnapshot } from "../lib/snapshots.js";
import { Transcript, writeProjects } from "../lib/testing/transcripts.js";
import { billingSummary, DEFAULT_CLI, failed, internal, LABEL, needsAttention, plist, run, runWeekly, stepEnv, steps } from "./cli.js";

let scratch;
const saved = {};
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

// A fake factory CLI: logs its argv, prints canned output per command, and exits with
// FAKE_EXIT_<command> when set.
function fakeCli() {
  const path = join(scratch, "fake-cli.js");
  writeFileSync(path, `
const fs = require("fs");
const [command] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
if (command === "metrics") console.log(JSON.stringify({ current: { sessions: 4, origin: { agent: { sessions: 1 } }, cost: { totalUSD: 12.5 },
  prs: { merged: 2, costPerMergedUSD: 3, spendPerMergedUSD: 6.25 }, corrections: { rate: 0.1 }, toolErrors: { main: { rate: 0.02 } }, apiErrors: { 429: 3 },
  skills: [
    { name: "cheat-sheets", loads: 0, toolCalls: 0, preloads: 0, reads: 0, sessions: 0, corrections: { sessions: 0, withCorrection: 0, rate: null } },
    { name: "diff-review", loads: 3, toolCalls: 0, preloads: 2, reads: 1, sessions: 3, corrections: { sessions: 2, withCorrection: 0, rate: 0 } },
    { name: "full-stop", loads: 1, toolCalls: 1, preloads: 0, reads: 0, sessions: 1, corrections: { sessions: 1, withCorrection: 1, rate: 1 } },
    { name: "headless-browser", loads: 2, toolCalls: 2, preloads: 0, reads: 0, sessions: 2, corrections: { sessions: 2, withCorrection: 0, rate: 0 } },
    { name: "ui-climb", loads: 0, toolCalls: 0, preloads: 0, reads: 0, sessions: 0, corrections: { sessions: 0, withCorrection: 0, rate: null } },
    { name: "work-stages", loads: 1, toolCalls: 1, preloads: 0, reads: 0, sessions: 1, corrections: { sessions: 1, withCorrection: 0, rate: 0 } },
  ] }, previous: { skills: [] } }));
if (command === "audit") console.log(JSON.stringify({ findings: [
  { id: "a", severity: "high", title: "Unsandboxed review", accepted: false },
  { id: "b", severity: "low", title: "Low thing", accepted: true },
  { id: "c", severity: "info", title: "Info", accepted: false } ] }));
if (command === "score") console.log("scored 2 sessions, $0.30");
if (command === "board") console.log(JSON.stringify({ collectedAt: "2026-11-09T13:30:00.000Z", days: 7, errors: process.env.FAKE_EXIT_board ? ["board stats exited 2: unrecognized subcommand"] : [],
  stats: { days: 7, tasks_created: 9, tasks_done: 5, claims_refused: 1, tasks_taken_stale: 0, lease_conflicts: 2, asks_created: 3, asks_answered: 2, ask_answer_minutes_median: 41.5, doing_minutes_median: null, done_without_check_evidence: 1 },
  feedback: [{ id: "board-feedback-4", title: "Leases expire mid-review", body: "x", status: "open" }] }));
if (command === "evolve") console.log(JSON.stringify({ collectedAt: "2026-11-09T13:30:00.000Z", days: 7, legacy: 2, errors: [],
  totals: { items: 3, reports: 5, untriaged: 1, routedOpen: 1, fixed: 1, recurrences: 1, declinedWithReports: 0 },
  setups: [
    { id: "board", title: "Work board (agent-board)", items: 3, reports: 5, sources: { agent: 2, capture: 1, signal: 0 },
      untriaged: [{ id: "board-feedback-9", ageHours: 3 }], routedOpen: [{ id: "board-feedback-7", task: "agent-board-12", status: "doing", ageDays: 4 }],
      fixed: 1, recurrences: 1, declinedWithReports: [] },
    { id: "headless-browser", title: "Headless browser skill", items: 1, reports: 2, sources: { agent: 1, capture: 0, signal: 0 },
      untriaged: [], routedOpen: [{ id: "board-feedback-11", task: "dotfiles-19", status: "open", ageDays: 1 }],
      fixed: 0, recurrences: 0, declinedWithReports: [] },
  ] }));
if (command === "review") console.log(JSON.stringify({ days: 7, costUSD: 3.5, repos: [
  { board: "dotfiles", repo: "github.com/o/dotfiles", base: "a".repeat(40), head: "b".repeat(40), commits: 12, recipe: "high effort → 8 inline angles", reviewCostUSD: 2.5, verifyCostUSD: 1, error: null,
    confirmed: [{ title: "Fix the lock race", location: "lib/lock.js:9", task: "dotfiles-9" }], rejected: [{ summary: "Unused import", location: "a.js:1", reason: "Used on line 40." }] },
  { board: "agent-board", repo: "github.com/o/agent-board", base: "c".repeat(40), head: "c".repeat(40), commits: 0, recipe: null, reviewCostUSD: 0, verifyCostUSD: 0, error: null, confirmed: [], rejected: [] } ] }));
if (command === "propose") console.log(process.env.FAKE_PROPOSE_OUT ?? "Nothing qualifies.");
if (process.env["FAKE_STDERR_" + command]) console.error(process.env["FAKE_STDERR_" + command]);
process.exit(Number(process.env["FAKE_EXIT_" + command] ?? 0));
`);
  return path;
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-weekly-"));
  setEnv({
    CLAUDE_FACTORY_STATE: join(scratch, "state"),
    CLAUDE_FACTORY_WEEKLY_CLI: fakeCli(),
    CLAUDE_FACTORY_SNAPSHOT_SYNC: "off",
    CLAUDE_FACTORY_HOST: "host-air",
    FAKE_LOG: join(scratch, "log.jsonl"),
    API_FIRST_STATE: join(scratch, "api-state"),
  });
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  rmSync(scratch, { recursive: true, force: true });
});

const calls = () => readFileSync(join(scratch, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

describe("steps", () => {
  test("proposals are limited to detector dimensions; --no-pr makes them a dry run", () => {
    const propose = steps().find(([name]) => name === "propose")[1];
    expect(propose.filter((arg, i) => propose[i - 1] === "--dimension").sort()).toEqual(["ai-attribution", "force-push", "package-runner", "review-skipped", "shell-file-edit", "ultra-effort"]);
    expect(propose).not.toContain("--dry-run");
    expect(steps({ pr: false }).find(([name]) => name === "propose")[1]).toContain("--dry-run");
    // The board step writes the snapshot that the proposals read.
    const all = steps({ boardSnapshot: "/s/board.json" });
    expect(all.map(([name]) => name)).toEqual(["metrics", "audit", "score", "board", "evolve", "review", "propose"]);
    expect(all[3][1]).toEqual(["board", "--days", "7", "--json", "--out", "/s/board.json"]);
    expect(all[4][1]).toEqual(["evolve", "--days", "7", "--evaluate", "--json"]);
    expect(steps({ pr: false })[4][1]).toEqual(["evolve", "--days", "7", "--evaluate", "--dry-run", "--json"]);
    // The review of main files its confirmed findings, except in a dry run.
    expect(all[5][1]).toEqual(["review", "--json"]);
    expect(steps({ pr: false })[5][1]).toEqual(["review", "--json", "--dry-run"]);
    expect(all[6][1].slice(-2)).toEqual(["--board-snapshot", "/s/board.json"]);
    expect(steps({ scoreUsd: "1", sample: "2" }).find(([name]) => name === "score")[1]).toEqual(["score", "--sample", "2", "--max-total-usd", "1"]);
  });

  test("audit exit 1 needs attention rather than failing; other nonzero exits and crashes fail", () => {
    expect(failed({ name: "audit", code: 1 })).toBe(false);
    expect(needsAttention({ name: "audit", code: 1 })).toBe(true);
    expect(needsAttention({ name: "audit", code: 0 })).toBe(false);
    expect(needsAttention({ name: "audit", code: 1, error: "unreadable output" })).toBe(false);
    expect(failed({ name: "audit", code: 2 })).toBe(true);
    expect(failed({ name: "score", code: 1 })).toBe(true);
    expect(failed({ name: "metrics", code: 0, error: "unreadable output" })).toBe(true);
    expect(failed({ name: "metrics", code: null })).toBe(true);
  });
});

describe("runWeekly", () => {
  const WEEKLY_TIMEOUT = 30_000;

  test("runs every step in order and writes a summary with the highlights", async () => {
    expect(await runWeekly({ pr: false })).toBe(0);
    expect(calls().map(([command]) => command)).toEqual(["metrics", "audit", "score", "board", "evolve", "review", "propose"]);
    expect(calls()[4]).toEqual(["evolve", "--days", "7", "--evaluate", "--dry-run", "--json"]);
    expect(calls()[5]).toEqual(["review", "--json", "--dry-run"]);
    expect(calls()[6]).toContain("--dry-run");
    const last = JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8"));
    const summary = readFileSync(last.summary, "utf8");
    expect(summary).toContain("Sessions: 4 (1 launched by an agent); cost $12.50");
    expect(summary).toContain("Merged PRs: 2; cost per merged PR $3.00 (its sessions), $6.25 (all spend)");
    expect(summary).toContain("429s 3");
    expect(summary).toContain("Unaccepted findings: 1 high, 0 medium, 0 low");
    expect(summary).toContain("- Unsandboxed review");
    expect(summary).toContain("## audit: ok (exit 0");
    expect(summary).toContain("scored 2 sessions");
    expect(summary).toContain("## board: ok (exit 0");
    expect(summary).toContain("- Tasks: 9 created, 5 done (1 without check evidence); median n/a in doing");
    expect(summary).toContain("- Claims refused 1; tasks taken from stale owners 0; lease conflicts 2");
    expect(summary).toContain("- Asks: 2 of 3 answered; median answer 42 min");
    // Agent-written titles appear quoted.
    expect(summary).toContain('- Open feedback tasks: 1\n- board-feedback-4: "Leases expire mid-review"');
    // The feedback loop per setup, after the board review.
    expect(summary).toContain("## evolve: ok (exit 0");
    expect(summary).toContain("- Feedback in the last 7 days: 3 items, 5 reports; untriaged 1; routed and open 1; fixed 1; recurrences 1; declined but reported again 0\n"
      + "- board (Work board (agent-board)): 3 items, 5 reports (agent 2, capture 1, signal 0); untriaged 1: board-feedback-9 3 h; routed and open 1: agent-board-12 doing 4 d; fixed 1; recurrences 1\n"
      + "- headless-browser (Headless browser skill): 1 items, 2 reports (agent 1, capture 0, signal 0); routed and open 1: dotfiles-19 open 1 d\n"
      + "- Tasks without a feedback record (filed before the server kept them): 2");
    expect(summary.indexOf("## board:")).toBeLessThan(summary.indexOf("## evolve:"));
    // The review of main: per repository its range, cost, filed proposals and rejected findings with reasons.
    expect(summary).toContain("## review: ok (exit 0");
    expect(summary).toContain("- github.com/o/dotfiles (aaaaaaaa..bbbbbbbb, 12 commits, $3.50, high effort): 1 confirmed, 1 rejected\n"
      + "- Filed dotfiles-9: Fix the lock race (lib/lock.js:9)\n"
      + "- Rejected: Unused import (a.js:1). Used on line 40.\n"
      + "- github.com/o/agent-board: no commits on main in 7 days\n"
      + "- Total cost $3.50");
    // Per-skill summary combining metrics loads, evolve feedback and dotfiles commits.
    expect(summary).toContain("## Dotfiles skills (last 7 days)");
    expect(summary).toContain("- diff-review: 3 loads (2 preloads, 1 read) in 3 sessions (0/2 with correction); 0 feedback reports (setup: instructions); ");
    expect(summary).toContain("- full-stop: 1 load (1 Skill) in 1 session (1/1 with correction); 0 feedback reports; ");
    expect(summary).toContain("- headless-browser: 2 loads (2 Skill) in 2 sessions (0/2 with correction); 2 feedback reports (1 item, 1 open); ");
    expect(summary).toContain("- cheat-sheets: 0 loads; 0 feedback reports; ");
    expect(existsSync(join(scratch, "state", "weekly.lock"))).toBe(false);
  }, WEEKLY_TIMEOUT);

  test("the skills section reports commits from the dotfiles repo and degrades cleanly when git fails", async () => {
    const repo = join(scratch, "repo");
    mkdirSync(join(repo, "claude", "skills", "work-stages"), { recursive: true });
    const git = (args) => Bun.spawnSync(["git", ...args], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.st", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.st" },
    });
    expect(git(["init", "-q", "-b", "main"]).exitCode).toBe(0);
    writeFileSync(join(repo, "claude", "skills", "work-stages", "SKILL.md"), "v1\n");
    expect(git(["add", "."]).exitCode).toBe(0);
    expect(git(["commit", "-q", "-m", "touch work-stages"]).exitCode).toBe(0);
    const hash = git(["rev-parse", "--short", "HEAD"]).stdout.toString().trim();

    setEnv({ CLAUDE_FACTORY_DOTFILES_REPO: repo });
    expect(await runWeekly({ pr: false })).toBe(0);
    let summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain(`- work-stages: 1 load (1 Skill) in 1 session (0/1 with correction); 0 feedback reports; 1 commit (${hash})`);
    expect(summary).toContain("- cheat-sheets: 0 loads; 0 feedback reports; 0 commits");

    setEnv({ CLAUDE_FACTORY_DOTFILES_REPO: join(scratch, "missing-repo") });
    expect(await runWeekly({ pr: false })).toBe(0);
    summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain("- work-stages: 1 load (1 Skill) in 1 session (0/1 with correction); 0 feedback reports; commits n/a");
    expect(summary).toContain("- Failed: git log agents/skills");
  }, WEEKLY_TIMEOUT);

  test("the summary reports the week's billing, or why it could not", async () => {
    const decisions = join(scratch, "api-state", "decisions.jsonl");
    mkdirSync(join(scratch, "api-state"), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(decisions, [
      { at: now, mode: "api", reason: "ok" },
      { at: now, mode: "refused", reason: "exhausted: a Claude Code run was refused (billing_error): low" },
      { at: now, mode: "subscription", reason: "exhausted: HTTP 400: credit" },
      { at: now, mode: "passthrough", reason: "caller set ANTHROPIC_API_KEY" },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await runWeekly({ pr: false });
    let summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain("## Billing (last 7 days)");
    expect(summary).toContain("1 started on the API, 1 on the subscription");
    expect(summary).toContain(`- Refusals of API runs recorded: 1; the latest ${now}: exhausted: a Claude Code run was refused (billing_error): low.`);
    expect(summary).toContain("exhausted: HTTP 400: credit. Top up API credit that Claude Code can spend to move back.");
    // Credit would not help a refusal for another reason.
    writeFileSync(decisions, `${JSON.stringify({ at: now, mode: "subscription", reason: "refused: HTTP 400: This organization has been disabled." })}\n`);
    await runWeekly({ pr: false });
    summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain("refused: HTTP 400: This organization has been disabled.\n");
    expect(summary).not.toContain("Top up");
    // A refused key needs replacing; an entry without a reason still renders.
    writeFileSync(decisions, [
      { at: now, mode: "refused" },
      { at: now, mode: "subscription", reason: "invalid: HTTP 401: invalid x-api-key." },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await runWeekly({ pr: false });
    summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain(`the latest ${now}: no reason.`);
    expect(summary).toContain("invalid: HTTP 401: invalid x-api-key. Replace the API key to move back.");
    writeFileSync(decisions, `${JSON.stringify({ at: now, mode: "subscription" })}\n`);
    await runWeekly({ pr: false });
    summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain(`- Latest fallback ${now}: no reason.\n`);
    writeFileSync(decisions, '{"at":"x","mode":"api"}\n{damaged\n');
    expect(await runWeekly({ pr: false })).toBe(0);
    summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toMatch(/- Unavailable: .*decisions\.jsonl:2: malformed/);
  }, 45_000);

  test("unaccepted audit findings mark the run as needing attention and log a stderr summary", async () => {
    const errors = [];
    const errSpy = spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    try {
      setEnv({ FAKE_EXIT_audit: "1" });
      expect(await runWeekly({ pr: false })).toBe(1);
      const last = JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8"));
      expect(readFileSync(last.summary, "utf8")).toContain("## audit: ATTENTION (exit 1");
      const logged = errors.join("\n");
      expect(logged).toContain("Needs attention: audit");
      expect(logged).toContain(`(report: ${last.summary})`);
      expect(logged).toContain("audit: ATTENTION (exit 1");
      expect(logged).toContain("Unaccepted findings: 1 high, 0 medium, 0 low");
      expect(logged).toContain("Unsandboxed review");
    } finally {
      errSpy.mockRestore();
    }
  }, WEEKLY_TIMEOUT);

  test("a failing step is reported, logged to stderr, the rest still run, and the run exits 1", async () => {
    const errors = [];
    const errSpy = spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    try {
      setEnv({ FAKE_EXIT_score: "4", FAKE_STDERR_score: "judge subprocess crashed" });
      expect(await runWeekly({ pr: false })).toBe(1);
      expect(calls().map(([command]) => command)).toEqual(["metrics", "audit", "score", "board", "evolve", "review", "propose"]);
      const last = JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8"));
      expect(readFileSync(last.summary, "utf8")).toContain("## score: FAILED (exit 4");
      const logged = errors.join("\n");
      expect(logged).toContain("Failed: score");
      expect(logged).toContain("score: FAILED (exit 4");
      expect(logged).toContain("judge subprocess crashed");
    } finally {
      errSpy.mockRestore();
    }
  }, WEEKLY_TIMEOUT);

  test("a failed text step with empty stderr logs its stdout tail to stderr, and a healthy run writes nothing to stderr", async () => {
    const errors = [];
    const errSpy = spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    try {
      expect(await runWeekly({ pr: false })).toBe(0);
      expect(errors).toEqual([]);

      setEnv({
        FAKE_EXIT_propose: "1",
        FAKE_PROPOSE_OUT: "Proposing for work-board...\n  error: main of agent-board missing required files\n  cost: $0.00",
      });
      expect(await runWeekly({ pr: false })).toBe(1);
      const logged = errors.join("\n");
      expect(logged).toContain("Failed: propose");
      expect(logged).toContain("propose: FAILED (exit 1");
      expect(logged).toContain("error: main of agent-board missing required files");
    } finally {
      errSpy.mockRestore();
    }
  }, WEEKLY_TIMEOUT);

  test("a failing board command fails the board step in the report, and the proposals still run", async () => {
    setEnv({ FAKE_EXIT_board: "1" });
    expect(await runWeekly({ pr: false })).toBe(1);
    expect(calls().map(([command]) => command)).toEqual(["metrics", "audit", "score", "board", "evolve", "review", "propose"]);
    const last = JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8"));
    const summary = readFileSync(last.summary, "utf8");
    expect(summary).toContain("## board: FAILED (exit 1");
    expect(summary).toContain("- Failed: board stats exited 2: unrecognized subcommand");
    expect(last.steps.find((step) => step.name === "board").highlights).toContain("Open feedback tasks: 1");
  }, WEEKLY_TIMEOUT);

  test("steps keep the factory's settings, CLAUDE_CONFIG_DIR, and T3CODE_HOME, not a parent session's variables, and stay off the work board", () => {
    const env = stepEnv({
      PATH: "/bin",
      CLAUDE_CONFIG_DIR: "/cfg",
      CLAUDE_FACTORY_GH: "/gh",
      CLAUDE_FACTORY_BIN: "/claude",
      T3CODE_HOME: "/t3",
      T3CODE_THREAD_ID: "thread-1",
      T3CODE_API_URL: "http://127.0.0.1:9999",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      AGY_RUN_ACTIVE: "1",
    });
    expect(env).toEqual({
      PATH: "/bin",
      AGENT_BOARD_HOOKS: "off",
      CLAUDE_CONFIG_DIR: "/cfg",
      CLAUDE_FACTORY_GH: "/gh",
      CLAUDE_FACTORY_BIN: "/claude",
      T3CODE_HOME: "/t3",
    });
  });

  test("the lock is taken atomically: a second taker fails while the first holds it", () => {
    const lock = join(scratch, "state", "race.lock");
    expect(internal.acquireLock(lock)).toBe(true);
    expect(internal.acquireLock(lock)).toBe(false);
    // A lock held by a process we may not signal (pid 1) counts as held.
    writeFileSync(lock, "1");
    expect(internal.acquireLock(lock)).toBe(false);
  });

  test("a live lock blocks a second run; a stale one is taken over", async () => {
    const lock = join(scratch, "state", "weekly.lock");
    expect(internal.acquireLock(lock)).toBe(true);
    expect(await runWeekly({ pr: false })).toBe(3);
    writeFileSync(lock, "999999999");
    expect(await runWeekly({ pr: false })).toBe(0);
  }, WEEKLY_TIMEOUT);
});

describe("billing", () => {
  test("counts the week's API and subscription calls and refused runs, and names the latest of each", () => {
    const path = join(scratch, "decisions.jsonl");
    expect(billingSummary(path, 0)).toBeNull();
    const at = (day) => `2026-11-0${day}T10:00:00.000Z`;
    writeFileSync(path, [
      { at: at(1), mode: "subscription", reason: "too old" },
      { at: at(3), mode: "api", reason: "ok" },
      { at: at(4), mode: "subscription", reason: "exhausted: HTTP 400" },
      { at: at(5), mode: "api", reason: "ok" },
      { at: at(6), mode: "refused", reason: "exhausted: a run was refused" },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const summary = billingSummary(path, Date.parse(at(2)));
    expect([summary.api, summary.subscription, summary.lastFallback.reason]).toEqual([2, 1, "exhausted: HTTP 400"]);
    expect([summary.refused, summary.lastRefusal.reason]).toEqual([1, "exhausted: a run was refused"]);
  });
});

describe("LaunchAgent", () => {
  test("the plist runs weekly run --notify on Mondays at 13:30 with escaped values and defaults cli without ~/.claude", () => {
    const defaultText = plist({ bun: "/b/bun", path: "/x:/y", home: "/h", logs: "/logs" });
    expect(DEFAULT_CLI).toEndWith("/agents/factory/cli.js");
    expect(DEFAULT_CLI).not.toContain("/.claude/");
    expect(defaultText).toContain(`<string>${DEFAULT_CLI}</string>`);
    expect(defaultText).not.toContain("/.claude/");

    const text = plist({ bun: "/b/bun", cli: "/c/cli.js", path: "/x:/y", home: "/h&o", logs: "/logs" });
    expect(text).toContain(`<string>${LABEL}</string>`);
    for (const value of ["/b/bun", "/c/cli.js", "weekly", "run", "--notify", "/x:/y", "/h&amp;o", "/logs/weekly-launchd.log", "/logs/weekly-launchd-error.log"]) expect(text).toContain(`<string>${value}</string>`);
    expect(text).toMatch(/<key>Weekday<\/key>\s*<integer>1<\/integer>\s*<key>Hour<\/key>\s*<integer>13<\/integer>\s*<key>Minute<\/key>\s*<integer>30<\/integer>/);

    // Default logs path resolves to XDG_DATA_HOME/agent-factory (never legacy claude-factory).
    const xdg = join(scratch, "xdg-default");
    setEnv({ AGENT_FACTORY_STATE: undefined, CLAUDE_FACTORY_STATE: undefined, XDG_DATA_HOME: xdg });
    const xdgPlist = plist({ bun: "/b/bun", cli: "/c/cli.js", path: "/x:/y", home: "/h" });
    expect(xdgPlist).toContain(`<key>StandardOutPath</key>\n\t<string>${join(xdg, "agent-factory", "weekly-launchd.log")}</string>`);
    expect(xdgPlist).toContain(`<key>StandardErrorPath</key>\n\t<string>${join(xdg, "agent-factory", "weekly-launchd-error.log")}</string>`);
    expect(xdgPlist).not.toContain(join(xdg, "claude-factory"));
  });

  test("multi-host snapshot sync pulls remote host snapshots via storagectl, deduplicates scores, and renders weekly sync summary", async () => {
    const pool = join(scratch, "sai-pool");
    mkdirSync(pool, { recursive: true });
    const proSnap = {
      version: SNAPSHOT_VERSION,
      host: "host-pro",
      generatedAt: "2026-11-09T12:00:00.000Z",
      window: { since: "2026-10-26T12:00:00.000Z", until: "2026-11-09T12:00:00.000Z", days: 14 },
      sessions: [],
      scores: [
        { sessionId: "pro-s1", transcriptSha: "sha1", rubricVersion: 14, scoredAt: "2026-11-08T10:00:00.000Z", endedAt: "2026-11-08T09:00:00.000Z", detectors: { "package-runner": { verdict: "pass", hits: [] } }, model: null, dimensions: null, error: null },
        { sessionId: "pro-s2", transcriptSha: "sha2", rubricVersion: 14, scoredAt: "2026-11-08T11:00:00.000Z", endedAt: "2026-11-08T10:00:00.000Z", detectors: {}, model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "pass", evidence: "ok" } }, error: null },
      ],
    };
    writeJsonAtomic(join(pool, "host-pro.json"), proSnap);
    writeJsonAtomic(join(pool, "host-air.json"), { ...proSnap, host: "host-air", scores: [{ sessionId: "air-dup", transcriptSha: "sha0", rubricVersion: 14, scoredAt: "2026-11-08T10:00:00.000Z", detectors: {} }] });

    const storagectlLog = join(scratch, "storagectl.log");
    const fakeStoragectl = join(scratch, "fake-storagectl");
    writeFileSync(fakeStoragectl, `#!/usr/bin/env bun
import { appendFileSync, copyFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(storagectlLog)}, JSON.stringify(args) + "\\n");
const pool = ${JSON.stringify(pool)};
if (args[0] === "ls") {
  for (const name of readdirSync(pool).sort()) console.log("2026-11-09 12:00:00  1234  " + name);
  process.exit(0);
}
if (args[0] === "get") {
  copyFileSync(join(pool, basename(args[1])), args[2]);
  process.exit(0);
}
if (args[0] === "put") {
  copyFileSync(args[1], join(pool, basename(args[2])));
  process.exit(0);
}
process.exit(1);
`);
    chmodSync(fakeStoragectl, 0o755);

    expect(parseStoragectlList("2026-11-09 12:00:00  -1  sub/\n2026-11-09 12:00:00  512  host-pro.json\n2026-11-09 12:00:00  10  ../evil.json\n")).toEqual(["host-pro.json"]);

    setEnv({ CLAUDE_FACTORY_SNAPSHOT_SYNC: "1", CLAUDE_FACTORY_STORAGECTL: fakeStoragectl });
    expect(await runWeekly({ pr: false })).toBe(0);

    // Local host's own snapshot was skipped; Pro snapshot downloaded and its 2 scores merged.
    const ops = readJsonl(storagectlLog);
    expect(ops).toEqual([
      ["ls", "sai:factory/snapshots"],
      ["get", "sai:factory/snapshots/host-pro.json", expect.stringContaining("host-pro.json.")],
    ]);
    expect(existsSync(join(remoteSnapshotsDir(join(scratch, "state")), "host-pro.json"))).toBe(true);
    const mergedScores = readJsonl(join(scratch, "state", "scores.jsonl"));
    expect(mergedScores.map((r) => [r.sessionId, r.host])).toEqual([["pro-s1", "host-pro"], ["pro-s2", "host-pro"]]);

    const summary = readFileSync(JSON.parse(readFileSync(join(scratch, "state", "weekly-last.json"), "utf8")).summary, "utf8");
    expect(summary).toContain("## Multi-host sync");
    expect(summary).toContain("Remote snapshots (sai:factory/snapshots): host-pro (1 downloaded this run); merged 2 new score records (0 already present).");

    // Re-running merges 0 duplicates, while upgrading pro-s1 from detector-only to judged appends 1 record.
    const scoresPath = join(scratch, "state", "scores.jsonl");
    expect(mergeRemoteScores([proSnap], { localHost: "host-air", scoresPath })).toEqual({ added: 0, skipped: 2, hosts: [] });
    const upgraded = { ...proSnap, scores: [{ ...proSnap.scores[0], model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "pass", evidence: "ok" } } }] };
    expect(mergeRemoteScores([upgraded], { localHost: "host-air", scoresPath })).toEqual({ added: 1, skipped: 0, hosts: ["host-pro"] });

    // `weekly snapshot --no-score` writes and uploads to sai:factory/snapshots/<host>.json.
    setEnv({ CLAUDE_CONFIG_DIR: join(scratch, "empty-c"), CODEX_HOME: join(scratch, "empty-x"), AGY_BRAIN_ROOT: join(scratch, "empty-a") });
    expect(await run(["snapshot", "--no-score"])).toBe(0);
    expect(readJsonl(storagectlLog).at(-1)).toEqual(["put", join(scratch, "state", "snapshots", "host-air.json"), "sai:factory/snapshots/host-air.json"]);

    // Pruning stale cache files when a retired remote host disappears from storagectl ls,
    // plus respecting explicit `env` overrides in syncRemoteSnapshots.
    const customState = join(scratch, "custom-state");
    const customRemote = remoteSnapshotsDir(customState);
    mkdirSync(customRemote, { recursive: true });
    writeJsonAtomic(join(customRemote, "retired-host.json"), { ...proSnap, host: "retired-host" });
    rmSync(join(pool, "host-pro.json"));
    const { syncRemoteSnapshots } = await import("../lib/snapshots.js");
    const pruned = await syncRemoteSnapshots({
      env: { ...process.env, CLAUDE_FACTORY_STATE: customState, CLAUDE_FACTORY_HOST: "host-air", CLAUDE_FACTORY_STORAGECTL: fakeStoragectl },
    });
    expect(pruned.ok).toBe(true);
    expect(pruned.hosts).toEqual([]);
    expect(existsSync(join(customRemote, "retired-host.json"))).toBe(false);
  }, 30_000);

  test("install writes and loads the plist; uninstall unloads and removes it", async () => {
    const agents = join(scratch, "agents");
    const xdg = join(scratch, "xdg-install");
    const log = join(scratch, "launchctl.log");
    const launchctl = join(scratch, "launchctl");
    writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> "${log}"\n[ "$1" = bootout ] && exit 3\nexit 0\n`);
    chmodSync(launchctl, 0o755);
    // The tools a run needs, as stand-ins, so the test does not depend on this machine.
    const tools = join(scratch, "tools");
    mkdirSync(tools);
    for (const tool of ["agy-run", "git", "gh", "uv"]) {
      writeFileSync(join(tools, tool), "#!/bin/sh\n");
      chmodSync(join(tools, tool), 0o755);
    }
    setEnv({ AGENT_FACTORY_STATE: undefined, CLAUDE_FACTORY_STATE: undefined, XDG_DATA_HOME: xdg, CLAUDE_FACTORY_LAUNCH_AGENTS: agents, CLAUDE_FACTORY_LAUNCHCTL: launchctl, PATH: `${tools}:/usr/bin:/bin` });
    // Without cargo, which only tests agent-board proposals, the run is still scheduled.
    expect(await run(["install"])).toBe(0);
    const file = join(agents, `${LABEL}.plist`);
    const installedXml = readFileSync(file, "utf8");
    expect(installedXml).toContain("<string>weekly</string>");
    expect(installedXml).toContain(`<key>StandardOutPath</key>\n\t<string>${join(xdg, "agent-factory", "weekly-launchd.log")}</string>`);
    expect(installedXml).toContain(`<key>StandardErrorPath</key>\n\t<string>${join(xdg, "agent-factory", "weekly-launchd-error.log")}</string>`);
    expect(installedXml).not.toContain(join(xdg, "claude-factory"));
    expect(existsSync(join(xdg, "agent-factory"))).toBe(true);
    // With it, its folder is on the job's PATH.
    const cargo = join(scratch, "cargo-bin");
    mkdirSync(cargo);
    writeFileSync(join(cargo, "cargo"), "#!/bin/sh\n");
    chmodSync(join(cargo, "cargo"), 0o755);
    setEnv({ PATH: `${tools}:${cargo}:/usr/bin:/bin` });
    expect(await run(["install"])).toBe(0);
    expect(readFileSync(file, "utf8")).toMatch(new RegExp(`<string>[^<]*${cargo}[^<]*</string>`));
    expect(readFileSync(log, "utf8")).toMatch(new RegExp(`bootout gui/\\d+/${LABEL}\\nbootstrap gui/\\d+ ${file.replace(/[.]/g, "\\.")}`));
    expect(await run(["uninstall"])).toBe(0);
    expect(existsSync(file)).toBe(false);
    // Missing agy-run fails install rather than requiring claude.
    rmSync(join(tools, "agy-run"));
    setEnv({ PATH: `${tools}:/usr/bin:/bin` });
    await expect(run(["install"])).rejects.toThrow("agy-run is not on PATH");
  }, 20_000);

  test("storagectlEnv, uploadSnapshot, and syncRemoteSnapshots resolve default STORAGE_CATALOG when unset and honor explicit overrides", async () => {
    const fakeHome = join(scratch, "home-with-catalog");
    const defaultCatalog = join(fakeHome, "Library", "Application Support", "Sai Storage", "storage.yml");
    mkdirSync(join(fakeHome, "Library", "Application Support", "Sai Storage"), { recursive: true });
    writeFileSync(defaultCatalog, "remotes: {}\n");
    const emptyHome = join(scratch, "home-without-catalog");
    mkdirSync(emptyHome, { recursive: true });

    // Unit check on storagectlEnv helper.
    const discovered = storagectlEnv({ HOME: fakeHome, PATH: "/usr/bin:/bin", STORAGE_MACHINE: "pro", STORAGE_CREDENTIAL_DIR: "/creds" });
    expect(discovered.STORAGE_CATALOG).toBe(defaultCatalog);
    expect(discovered.STORAGE_MACHINE).toBe("pro");
    expect(discovered.STORAGE_CREDENTIAL_DIR).toBe("/creds");

    const explicit = storagectlEnv({ HOME: fakeHome, PATH: "/usr/bin:/bin", STORAGE_CATALOG: "/explicit/storage.yml", STORAGE_MACHINE: "air" });
    expect(explicit.STORAGE_CATALOG).toBe("/explicit/storage.yml");
    expect(explicit.STORAGE_MACHINE).toBe("air");

    const missing = storagectlEnv({ HOME: emptyHome, PATH: "/usr/bin:/bin" });
    expect(missing.STORAGE_CATALOG).toBeUndefined();

    // End-to-end check on uploadSnapshot and syncRemoteSnapshots (ls + get).
    const pool = join(scratch, "catalog-pool");
    mkdirSync(pool, { recursive: true });
    const remoteSnap = {
      version: SNAPSHOT_VERSION,
      host: "host-pro",
      generatedAt: "2026-11-09T12:00:00.000Z",
      window: { since: "2026-10-26T12:00:00.000Z", until: "2026-11-09T12:00:00.000Z", days: 14 },
      sessions: [],
      scores: [],
    };
    writeJsonAtomic(join(pool, "host-pro.json"), remoteSnap);
    const localFile = join(scratch, "host-air.json");
    writeJsonAtomic(localFile, { ...remoteSnap, host: "host-air" });

    const envLog = join(scratch, "storagectl-env.jsonl");
    const fakeStoragectl = join(scratch, "fake-storagectl-env");
    writeFileSync(fakeStoragectl, `#!/usr/bin/env bun
import { appendFileSync, copyFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  op: args[0],
  STORAGE_CATALOG: process.env.STORAGE_CATALOG ?? null,
  STORAGE_MACHINE: process.env.STORAGE_MACHINE ?? null,
  STORAGE_CREDENTIAL_DIR: process.env.STORAGE_CREDENTIAL_DIR ?? null,
}) + "\\n");
const pool = ${JSON.stringify(pool)};
if (args[0] === "ls") {
  for (const name of readdirSync(pool).sort()) console.log("2026-11-09 12:00:00  123  " + name);
  process.exit(0);
}
if (args[0] === "get") {
  copyFileSync(join(pool, basename(args[1])), args[2]);
  process.exit(0);
}
if (args[0] === "put") {
  copyFileSync(args[1], join(pool, basename(args[2])));
  process.exit(0);
}
process.exit(1);
`);
    chmodSync(fakeStoragectl, 0o755);

    const launchdEnv = {
      HOME: fakeHome,
      PATH: process.env.PATH,
      CLAUDE_FACTORY_STATE: join(scratch, "sync-state"),
      CLAUDE_FACTORY_HOST: "host-air",
      CLAUDE_FACTORY_STORAGECTL: fakeStoragectl,
      STORAGE_MACHINE: "air",
      STORAGE_CREDENTIAL_DIR: "/vault/creds",
    };
    await uploadSnapshot(localFile, { host: "host-air", env: launchdEnv });
    const synced = await syncRemoteSnapshots({ env: launchdEnv });
    expect(synced.ok).toBe(true);
    expect(synced.downloaded).toEqual(["host-pro"]);

    const explicitEnv = { ...launchdEnv, STORAGE_CATALOG: "/custom/catalog.yml" };
    await uploadSnapshot(localFile, { host: "host-air", env: explicitEnv });
    await syncRemoteSnapshots({ env: explicitEnv });

    expect(readJsonl(envLog)).toEqual([
      { op: "put", STORAGE_CATALOG: defaultCatalog, STORAGE_MACHINE: "air", STORAGE_CREDENTIAL_DIR: "/vault/creds" },
      { op: "ls", STORAGE_CATALOG: defaultCatalog, STORAGE_MACHINE: "air", STORAGE_CREDENTIAL_DIR: "/vault/creds" },
      { op: "get", STORAGE_CATALOG: defaultCatalog, STORAGE_MACHINE: "air", STORAGE_CREDENTIAL_DIR: "/vault/creds" },
      { op: "put", STORAGE_CATALOG: "/custom/catalog.yml", STORAGE_MACHINE: "air", STORAGE_CREDENTIAL_DIR: "/vault/creds" },
      { op: "ls", STORAGE_CATALOG: "/custom/catalog.yml", STORAGE_MACHINE: "air", STORAGE_CREDENTIAL_DIR: "/vault/creds" },
      { op: "get", STORAGE_CATALOG: "/custom/catalog.yml", STORAGE_MACHINE: "air", STORAGE_CREDENTIAL_DIR: "/vault/creds" },
    ]);
  }, 20_000);

  test("weekly install forwards STORAGE_* variables when set in process.env and omits them when unset", async () => {
    const agents = join(scratch, "agents-env");
    const launchctl = join(scratch, "launchctl-env");
    writeFileSync(launchctl, "#!/bin/sh\nexit 0\n");
    chmodSync(launchctl, 0o755);
    const tools = join(scratch, "tools-env");
    mkdirSync(tools);
    for (const tool of ["agy-run", "git", "gh", "uv"]) {
      writeFileSync(join(tools, tool), "#!/bin/sh\n");
      chmodSync(join(tools, tool), 0o755);
    }

    setEnv({
      CLAUDE_FACTORY_LAUNCH_AGENTS: agents,
      CLAUDE_FACTORY_LAUNCHCTL: launchctl,
      PATH: `${tools}:/usr/bin:/bin`,
      STORAGE_CATALOG: "/Users/test/Library/Application Support/Sai & Storage/storage.yml",
      STORAGE_MACHINE: "air",
      STORAGE_CREDENTIAL_DIR: "/Users/test/.config/storage-creds",
    });
    expect(await run(["install"])).toBe(0);
    const file = join(agents, `${LABEL}.plist`);
    let content = readFileSync(file, "utf8");
    expect(content).toContain("<key>STORAGE_CATALOG</key>\n\t\t<string>/Users/test/Library/Application Support/Sai &amp; Storage/storage.yml</string>");
    expect(content).toContain("<key>STORAGE_MACHINE</key>\n\t\t<string>air</string>");
    expect(content).toContain("<key>STORAGE_CREDENTIAL_DIR</key>\n\t\t<string>/Users/test/.config/storage-creds</string>");

    setEnv({ STORAGE_CATALOG: undefined, STORAGE_MACHINE: undefined, STORAGE_CREDENTIAL_DIR: undefined });
    expect(await run(["install"])).toBe(0);
    content = readFileSync(file, "utf8");
    expect(content).not.toContain("STORAGE_CATALOG");
    expect(content).not.toContain("STORAGE_MACHINE");
    expect(content).not.toContain("STORAGE_CREDENTIAL_DIR");
  }, 20_000);

  test("weekly snapshot catches publishHostSnapshot failures and logs a single concise stderr line without a Bun codeframe", async () => {
    const failingStoragectl = join(scratch, "failing-storagectl");
    writeFileSync(failingStoragectl, `#!/bin/sh\necho "storagectl: cannot read catalog infra/environments/production/storage.yml: No such file or directory (os error 2)" >&2\necho "second detail line" >&2\nexit 1\n`);
    chmodSync(failingStoragectl, 0o755);

    const proc = Bun.spawnSync([process.execPath, DEFAULT_CLI, "weekly", "snapshot", "--no-score"], {
      env: {
        HOME: join(scratch, "no-catalog-home"),
        PATH: process.env.PATH,
        CLAUDE_FACTORY_STATE: join(scratch, "snap-fail-state"),
        CLAUDE_FACTORY_HOST: "host-pro",
        CLAUDE_FACTORY_STORAGECTL: failingStoragectl,
        CLAUDE_CONFIG_DIR: join(scratch, "empty-c"),
        CODEX_HOME: join(scratch, "empty-x"),
        AGY_BRAIN_ROOT: join(scratch, "empty-a"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(1);
    const stderr = proc.stderr.toString().trim();
    const lines = stderr.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Snapshot failed:");
    expect(lines[0]).toContain("storagectl: cannot read catalog infra/environments/production/storage.yml");
    expect(lines[0]).toContain("second detail line");
    expect(stderr).not.toMatch(/^\s*\d+\s*\|/m);
    expect(stderr).not.toContain("throw new Error");
  }, 20_000);

  test("weekly snapshot catches local scoring exceptions, logs a single-line warning without a Bun codeframe, and still writes and uploads the snapshot", async () => {
    const state = join(scratch, "score-throw-state");
    const claudeConfig = join(scratch, "score-throw-claude");
    const t3Home = join(scratch, "score-throw-t3");
    const pool = join(scratch, "score-throw-pool");
    mkdirSync(state, { recursive: true });
    mkdirSync(join(t3Home, "userdata"), { recursive: true });
    mkdirSync(pool, { recursive: true });

    // Eligible Claude session (>30m old, within 14d) with a git push so review-skipped calls t3Projects().
    const start = Date.now() - 2 * 3_600_000;
    const transcript = new Transcript({ sessionId: "session-push-1", start })
      .prompt("Push the change")
      .tool("Bash", { command: "git push origin main" }, "Everything up-to-date");
    writeProjects([{ transcript }], join(claudeConfig, "projects"));

    // Corrupt T3 SQLite file causes t3Projects() inside runScore() to throw.
    writeFileSync(join(t3Home, "userdata", "statev2.sqlite"), "not a sqlite database\n");

    // Pre-existing local score record that should still be exported despite scoring throwing.
    const existingScore = {
      sessionId: "prev-scored-1",
      transcriptSha: "sha-prev",
      rubricVersion: 14,
      scoredAt: new Date(start).toISOString(),
      endedAt: new Date(start).toISOString(),
      detectors: { "package-runner": { verdict: "pass", hits: [] } },
      model: null,
      dimensions: null,
      error: null,
    };
    writeFileSync(join(state, "scores.jsonl"), `${JSON.stringify(existingScore)}\n`);

    const storagectlLog = join(scratch, "score-throw-storagectl.log");
    const fakeStoragectl = join(scratch, "score-throw-storagectl");
    writeFileSync(fakeStoragectl, `#!/usr/bin/env bun
import { appendFileSync, copyFileSync } from "node:fs";
import { basename, join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(storagectlLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "put") {
  copyFileSync(args[1], join(${JSON.stringify(pool)}, basename(args[2])));
  process.exit(0);
}
process.exit(1);
`);
    chmodSync(fakeStoragectl, 0o755);

    const proc = Bun.spawnSync([process.execPath, DEFAULT_CLI, "weekly", "snapshot"], {
      env: {
        HOME: join(scratch, "score-throw-home"),
        PATH: process.env.PATH,
        CLAUDE_FACTORY_STATE: state,
        CLAUDE_FACTORY_HOST: "host-pro",
        CLAUDE_FACTORY_STORAGECTL: fakeStoragectl,
        CLAUDE_CONFIG_DIR: claudeConfig,
        CODEX_HOME: join(scratch, "empty-x"),
        AGY_BRAIN_ROOT: join(scratch, "empty-a"),
        BOARD_HOME: join(scratch, "no-board"),
        T3CODE_HOME: t3Home,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    const stderr = proc.stderr.toString().trim();
    const lines = stderr.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Local scoring failed \(.+\); exporting available score records anyway\.$/);
    expect(lines[0]).toContain("T3 Code project list in");
    expect(stderr).not.toMatch(/^\s*\d+\s*\|/m);
    expect(stderr).not.toContain("throw new Error");

    const localFile = join(state, "snapshots", "host-pro.json");
    const uploadedFile = join(pool, "host-pro.json");
    expect(existsSync(localFile)).toBe(true);
    expect(existsSync(uploadedFile)).toBe(true);
    expect(readJsonl(storagectlLog)).toEqual([["put", localFile, "sai:factory/snapshots/host-pro.json"]]);

    const snapshot = JSON.parse(readFileSync(uploadedFile, "utf8"));
    expect(snapshot.host).toBe("host-pro");
    expect(snapshot.sessions.map((s) => s.id)).toEqual(["session-push-1"]);
    expect(snapshot.scores.map((s) => s.sessionId)).toEqual(["prev-scored-1"]);
    expect(proc.stdout.toString()).toContain(`Snapshot for host-pro: 1 sessions, 1 scores -> ${localFile} (uploaded to sai:factory/snapshots/host-pro.json)`);
  }, 20_000);

  test("usage errors exit 2", async () => {
    expect(await run([])).toBe(2);
    expect(await run(["nope"])).toBe(2);
    expect(await run(["run", "--sample", "0"])).toBe(2);
    expect(await run(["run", "--bogus"])).toBe(2);
  });

  test("preserves legacy claude-factory weekly-last.json in status and keeps legacy fallback enabled for child steps under XDG_DATA_HOME", async () => {
    const xdg = join(scratch, "xdg-weekly");
    const legacyDir = join(xdg, "claude-factory");
    mkdirSync(legacyDir, { recursive: true });
    writeJsonAtomic(join(legacyDir, "weekly-last.json"), {
      startedAt: "2026-11-02T13:30:00.000Z",
      summary: join(legacyDir, "reports", "weekly-2026-11-02.md"),
      steps: [{ name: "metrics", code: 0 }],
    });

    const envLog = join(scratch, "step-envs.jsonl");
    const envCli = join(scratch, "env-cli.js");
    writeFileSync(envCli, `
const fs = require("fs");
const [command] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({
  command,
  CLAUDE_FACTORY_STATE: process.env.CLAUDE_FACTORY_STATE ?? null,
  AGENT_FACTORY_STATE: process.env.AGENT_FACTORY_STATE ?? null,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? null,
}) + "\\n");
if (command === "metrics") console.log(JSON.stringify({ current: { sessions: 0, origin: { agent: { sessions: 0 } }, cost: { totalUSD: 0 }, prs: { merged: 0, costPerMergedUSD: null, spendPerMergedUSD: null }, corrections: { rate: null }, toolErrors: { main: { rate: null } }, apiErrors: {}, skills: [] }, previous: { skills: [] } }));
if (command === "audit") console.log(JSON.stringify({ findings: [] }));
if (command === "score") console.log("ok");
if (command === "board") console.log(JSON.stringify({ collectedAt: "2026-11-09T13:30:00.000Z", days: 7, errors: [], stats: { days: 7, tasks_created: 0, tasks_done: 0, claims_refused: 0, tasks_taken_stale: 0, lease_conflicts: 0, asks_created: 0, asks_answered: 0, ask_answer_minutes_median: null, doing_minutes_median: null, done_without_check_evidence: 0 }, feedback: [] }));
if (command === "evolve") console.log(JSON.stringify({ collectedAt: "2026-11-09T13:30:00.000Z", days: 7, legacy: 0, errors: [], totals: { items: 0, reports: 0, untriaged: 0, routedOpen: 0, fixed: 0, recurrences: 0, declinedWithReports: 0 }, setups: [] }));
if (command === "review") console.log(JSON.stringify({ days: 7, costUSD: 0, repos: [] }));
if (command === "propose") console.log("Nothing qualifies.");
`);

    const launchctl = join(scratch, "launchctl-noop");
    writeFileSync(launchctl, "#!/bin/sh\nexit 1\n");
    chmodSync(launchctl, 0o755);

    setEnv({
      AGENT_FACTORY_STATE: undefined,
      CLAUDE_FACTORY_STATE: undefined,
      XDG_DATA_HOME: xdg,
      CLAUDE_FACTORY_WEEKLY_CLI: envCli,
      CLAUDE_FACTORY_LAUNCHCTL: launchctl,
    });

    const out = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args) => out.push(args.join(" ")));
    try {
      expect(await run(["status"])).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
    expect(out.join("\n")).toContain("Last run: 2026-11-02T13:30:00.000Z");
    expect(existsSync(join(xdg, "agent-factory", "weekly-last.json"))).toBe(false);

    expect(await runWeekly({ pr: false })).toBe(0);
    const seen = readJsonl(envLog);
    expect(seen).toHaveLength(7);
    for (const entry of seen) {
      expect(entry.CLAUDE_FACTORY_STATE).toBeNull();
      expect(entry.AGENT_FACTORY_STATE).toBeNull();
      expect(entry.XDG_DATA_HOME).toBe(xdg);
    }
  }, 30_000);
});
