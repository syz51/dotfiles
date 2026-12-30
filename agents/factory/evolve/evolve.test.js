import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTasks, report, run, summaryLines } from "./cli.js";
import { DEFAULT_LESSONS_DIR, evaluateLessons, exportScoresForLab, labBin, parseLabEvaluations } from "./evaluate.js";

const NOW = Date.parse("2026-11-09T12:00:00Z");
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const SETUPS = [{ id: "board", title: "Work board" }, { id: "hooks", title: "Hooks" }, { id: "factory", title: "Factory" }];

// A feedback item: a task on the feedback board with its record.
const item = (id, { about = "board", source = "agent", reports = 1, created = 24, reported = created, status, resolution, recurs } = {}) => ({
  id, title: `item ${id}`, status: status ?? (resolution ? "done" : "open"), created_at: ago(created),
  feedback: { about, source, signature: `sig-${id}`, reports, reporters: ["claude:a"], last_reported_at: ago(reported), ...(resolution && { resolution }), ...(recurs && { recurs }) },
});
const resolved = (kind, hours, task) => ({ kind, at: ago(hours), by: "t3:triage", ...(task && { task }), ...(kind === "declined" && { reason: "by design" }), ...(kind === "fixed" && { reason: ".gitignore:48" }) });

const TASKS = [
  item("f1", { reports: 3, created: 2 }),
  item("f2", { source: "capture", created: 0.2 }),
  item("f3", { created: 96, resolution: resolved("routed", 96, "agent-board-12") }),
  item("f4", { about: "factory", created: 72, resolution: resolved("routed", 72, "dotfiles-9") }),
  item("f5", { about: "factory", source: "signal", created: 24, recurs: "f0" }),
  item("f6", { about: "hooks", reports: 4, created: 120, reported: 24, resolution: resolved("declined", 72) }),
  item("f7", { about: "hooks", created: 100, reported: 100, resolution: resolved("declined", 72) }),
  item("f8", { about: "nope:thing", created: 24 }),
  item("f9", { created: 960, resolution: resolved("routed", 959, "dotfiles-2") }),
  item("f10", { created: 24, resolution: resolved("duplicate", 23, "f1") }),
  { id: "board-feedback-1", title: "From before records", status: "open", created_at: ago(500) },
];
const OWNERS = { "agent-board-12": { status: "doing", updated_at: ago(5) }, "dotfiles-9": { status: "done", updated_at: ago(24) }, "dotfiles-2": { status: "done", updated_at: ago(720) } };

describe("report", () => {
  const owners = new Map(Object.entries(OWNERS).map(([id, task]) => [id, { status: task.status, updatedAt: task.updated_at }]));
  const result = report(TASKS, owners, { days: 7, now: NOW, setups: SETUPS });
  const of = (id) => result.setups.find((setup) => setup.id === id);

  test("counts per setup what came in, what waits and what got fixed", () => {
    // Registry order, then setups it does not name.
    expect(result.setups.map((setup) => setup.id)).toEqual(["board", "hooks", "factory", "nope:thing"]);
    // f1, f2, f3 and f10 are active this week; f9 is old and its owner finished long ago.
    expect(of("board")).toMatchObject({ title: "Work board", items: 4, reports: 6, sources: { agent: 3, capture: 1, signal: 0 }, fixed: 0, recurrences: 0, declinedWithReports: [] });
    // f2 is minutes old, so triage has not missed it yet.
    expect(of("board").untriaged).toEqual([{ id: "f1", ageHours: 2 }]);
    expect(of("board").routedOpen).toEqual([{ id: "f3", task: "agent-board-12", status: "doing", ageDays: 4 }]);
    expect(of("factory")).toMatchObject({ items: 2, fixed: 1, recurrences: 1, sources: { agent: 1, capture: 0, signal: 1 } });
    // f6 was reported again after it was declined; f7 was not.
    expect(of("hooks").declinedWithReports).toEqual([{ id: "f6", reports: 4 }]);
    expect(of("nope:thing").title).toBeNull();
    expect(of("factory").untriaged).toEqual([{ id: "f5", ageHours: 24 }]);
    expect(result.totals).toEqual({ items: 9, reports: 14, untriaged: 3, routedOpen: 1, fixed: 1, recurrences: 1, declinedWithReports: 1 });
    expect(result.legacy).toBe(1);
  });

  test("items the triager fixed directly count as fixed in the window, not as declined", () => {
    const fixed = [
      // Fixed, then reported again: fixed, never "declined but reported again".
      item("g1", { about: "hooks", reports: 2, created: 48, reported: 12, resolution: resolved("fixed", 40) }),
      // Fixed long ago: outside the window.
      item("g2", { about: "hooks", created: 900, reported: 900, resolution: resolved("fixed", 899) }),
    ];
    const hooks = report(fixed, new Map(), { days: 7, now: NOW, setups: SETUPS }).setups.find((setup) => setup.id === "hooks");
    expect(hooks).toMatchObject({ items: 1, fixed: 1, declinedWithReports: [], routedOpen: [], untriaged: [] });
    // A kind this script does not know is neither fixed nor declined.
    const other = report([item("g3", { resolution: resolved("superseded", 2) })], new Map(), { days: 7, now: NOW, setups: SETUPS });
    expect(other.totals).toMatchObject({ items: 1, fixed: 0, declinedWithReports: 0 });
  });

  test("untriaged and routed-open items count at any age; a shorter window drops old activity", () => {
    const day = report(TASKS, owners, { days: 1, now: NOW, setups: SETUPS });
    const board = day.setups.find((setup) => setup.id === "board");
    expect(board.items).toBe(3);
    expect(board.routedOpen).toHaveLength(1);
    // f4's owner finished exactly a day ago, still inside the window.
    expect(day.setups.find((setup) => setup.id === "factory").fixed).toBe(1);
  });

  test("summary lines name each setup with its title and the ids that wait", () => {
    const lines = summaryLines({ ...result, errors: ["board show dotfiles-1 exited 1: no such task"] });
    expect(lines[0]).toBe("Feedback in the last 7 days: 9 items, 14 reports; untriaged 3; routed and open 1; fixed 1; recurrences 1; declined but reported again 1");
    expect(lines).toContain("- board (Work board): 4 items, 6 reports (agent 3, capture 1, signal 0); untriaged 1: f1 2 h; routed and open 1: agent-board-12 doing 4 d");
    expect(lines).toContain("- hooks (Hooks): 2 items, 5 reports (agent 2, capture 0, signal 0); declined but reported again 1: f6");
    expect(lines).toContain("- factory (Factory): 2 items, 2 reports (agent 1, capture 0, signal 1); untriaged 1: f5 24 h; fixed 1; recurrences 1");
    expect(lines).toContain("- nope:thing (not in setups.toml): 1 items, 1 reports (agent 1, capture 0, signal 0); untriaged 1: f8 24 h");
    expect(lines).toContain("Tasks without a feedback record (filed before the server kept them): 1");
    expect(lines.at(-1)).toBe("Failed: board show dotfiles-1 exited 1: no such task");
  });

  test("checkTasks accepts tasks with and without a record and refuses unreadable ones", () => {
    expect(checkTasks(TASKS)).toBe(TASKS);
    expect(() => checkTasks({})).toThrow("expected a list of tasks");
    expect(() => checkTasks([{ id: "x", status: "open" }])).toThrow("id, title and status");
    expect(() => checkTasks([{ ...TASKS[0], feedback: { ...TASKS[0].feedback, reports: "3" } }])).toThrow("f1 has an unreadable feedback record");
    expect(() => checkTasks([{ ...TASKS[0], feedback: { ...TASKS[0].feedback, resolution: { kind: "routed" } } }])).toThrow("unreadable feedback record");
  });
});

describe("evolve command", () => {
  let scratch;
  let output;
  const saved = {};
  const setEnv = (values) => {
    for (const [name, value] of Object.entries(values)) {
      if (!(name in saved)) saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const calls = () => (existsSync(join(scratch, "board.jsonl")) ? readFileSync(join(scratch, "board.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "claude-factory-evolve-test-"));
    // A fake `board`: ls prints FAKE_BOARD_LS(_FILE) with --after and --limit paging;
    // show prints the owner from FAKE_BOARD_OWNERS and fails for an id it lacks.
    const board = join(scratch, "board");
    writeFileSync(board, `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_BOARD_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "ls") {
  const raw = process.env.FAKE_BOARD_LS_FILE ? readFileSync(process.env.FAKE_BOARD_LS_FILE, "utf8") : process.env.FAKE_BOARD_LS;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { console.log(raw); process.exit(0); }
  if (!Array.isArray(parsed)) { console.log(raw); process.exit(0); }
  const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  let list = parsed;
  const after = opt("--after");
  if (after && !process.env.FAKE_BOARD_IGNORE_AFTER) {
    const index = list.findIndex((task) => task?.id === after);
    list = index >= 0 ? list.slice(index + 1) : [];
  }
  const limit = Number(opt("--limit") ?? "1000");
  console.log(JSON.stringify(list.slice(0, limit)));
} else if (args[0] === "show") {
  const task = JSON.parse(process.env.FAKE_BOARD_OWNERS)[args[1]];
  if (!task) { console.error("error: no such task " + args[1]); process.exit(1); }
  console.log(JSON.stringify({ task: { id: args[1], ...task }, notes: [], evidence: [], blocks: [], children: [], history: [] }));
} else process.exit(2);
`);
    chmodSync(board, 0o755);
    setEnv({ CLAUDE_FACTORY_BOARD: board, FAKE_BOARD_LOG: join(scratch, "board.jsonl"), FAKE_BOARD_LS: JSON.stringify(TASKS), FAKE_BOARD_LS_FILE: undefined, FAKE_BOARD_IGNORE_AFTER: undefined, FAKE_BOARD_OWNERS: JSON.stringify(OWNERS) });
    output = [];
    spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
    spyOn(console, "error").mockImplementation((line) => output.push(String(line)));
  });
  afterEach(() => {
    console.log.mockRestore();
    console.error.mockRestore();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete saved[name];
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  const EVOLVE_TIMEOUT = 20_000;

  test("reads the feedback board and each routed owner once, and prints the report", async () => {
    expect(await run(["--days", "7"])).toBe(0);
    const [list, ...shows] = calls();
    expect(list).toEqual(["ls", "--board", "board-feedback", "--json", "--limit", "1000"]);
    // Duplicates and declined items have no owner to look up.
    expect(shows.map((args) => args[1]).sort()).toEqual(["agent-board-12", "dotfiles-2", "dotfiles-9"]);
    expect(shows.every((args) => args[0] === "show" && args[2] === "--json")).toBe(true);
    const text = output.join("\n");
    expect(text).toMatch(/^Feedback in the last 7 days: \d+ items/);
    // Titles come from the repository's setups.toml.
    expect(text).toContain("- board (Work board (agent-board)): ");
    expect(text).toContain("routed and open 1: agent-board-12 doing");
    expect(text).toContain("- factory (Factory: ");
  }, EVOLVE_TIMEOUT);

  test("--json prints the report; a failed owner lookup is reported, exits 1 and costs only that owner", async () => {
    setEnv({ FAKE_BOARD_OWNERS: JSON.stringify({ "agent-board-12": OWNERS["agent-board-12"] }) });
    expect(await run(["--json"])).toBe(1);
    const result = JSON.parse(output[0]);
    expect(result.days).toBe(7);
    // Lookups run together, so errors arrive in any order.
    expect([...result.errors].sort()).toEqual([expect.stringContaining("board show dotfiles-2 --json exited 1: error: no such task dotfiles-2"), expect.stringContaining("board show dotfiles-9")]);
    expect(result.totals.routedOpen).toBe(1);
    expect(result.totals.fixed).toBe(0);
  }, EVOLVE_TIMEOUT);

  test("an unreadable list fails the report; bad options exit 2", async () => {
    setEnv({ FAKE_BOARD_LS: "not json" });
    expect(await run([])).toBe(1);
    expect(output.join("\n")).toContain("Failed: board ls --board board-feedback --json --limit 1000: unreadable output");
    output.length = 0;
    setEnv({ FAKE_BOARD_LS: JSON.stringify([{ ...TASKS[0], feedback: { about: "board" } }]) });
    expect(await run(["--json"])).toBe(1);
    expect(JSON.parse(output[0])).toMatchObject({ totals: null, setups: null, errors: ["board ls: f1 has an unreadable feedback record"] });
    expect(await run(["--days", "0"])).toBe(2);
    expect(await run(["--bogus"])).toBe(2);
    output.length = 0;
    expect(await run(["--help"])).toBe(0);
    expect(output[0]).toContain("Usage: bun ~/.config/agents/factory/cli.js evolve");
  }, EVOLVE_TIMEOUT);

  test("pages with --after when more than 1000 tasks exist and counts items on every page", async () => {
    const lsFile = join(scratch, "tasks.json");
    const recent = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const old = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();
    const mk = (id, { status = "done", at = old, resolution } = {}) => ({
      id, title: `item ${id}`, status, created_at: at,
      feedback: { about: "board", source: "agent", signature: `sig-${id}`, reports: 1, reporters: ["claude:a"], last_reported_at: at, ...(resolution && { resolution }) },
    });
    const many = [
      ...Array.from({ length: 1000 }, (_, i) => mk(`g${i + 1}`, { at: i === 0 ? recent : old })),
      ...Array.from({ length: 49 }, (_, i) => mk(`g${1001 + i}`, { at: recent })),
      mk("g1050", { at: recent, resolution: { kind: "routed", at: recent, by: "t3:triage", task: "agent-board-12" } }),
    ];
    writeFileSync(lsFile, JSON.stringify(many));
    setEnv({ FAKE_BOARD_LS_FILE: lsFile });
    expect(await run(["--json"])).toBe(0);
    const result = JSON.parse(output[0]);
    expect(result.errors).toEqual([]);
    // 1 active item on page 1 + 50 active items on page 2, including the routed item on page 2.
    expect(result.totals).toMatchObject({ items: 51, reports: 51, routedOpen: 1 });
    expect(calls().filter((args) => args[0] === "ls")).toEqual([
      ["ls", "--board", "board-feedback", "--json", "--limit", "1000"],
      ["ls", "--board", "board-feedback", "--after", "g1000", "--json", "--limit", "1000"],
    ]);

    // Stalled pagination is reported and exits 1.
    output.length = 0;
    setEnv({ FAKE_BOARD_IGNORE_AFTER: "1" });
    expect(await run(["--json"])).toBe(1);
    expect(JSON.parse(output[0]).errors).toEqual([expect.stringContaining("pagination stalled at g1000")]);
  }, EVOLVE_TIMEOUT);

  test("--evaluate bridges scores.jsonl and lessons/*.md to lab evaluate and returns structured statistical verdicts", async () => {
    const scoresPath = join(scratch, "scores.jsonl");
    const lessonsDir = join(scratch, "lessons");
    mkdirSync(lessonsDir, { recursive: true });
    const adoptedTs = "2026-12-15T00:00:00Z";
    writeFileSync(
      join(lessonsDir, "test-rule.md"),
      `---
id: test-rule
title: Stop package-runner drift
kind: bad
status: adopted
scope: instruction
rule: Always run Python through uv run and JavaScript through bun.
metric:
  tool: factory
  rule: package-runner
created: "2026-12-15"
updated: "2026-12-15"
adopted: "${adoptedTs}"
---

Fixture lesson.
`,
    );

    // 12 sessions before adoption (10 fail package-runner), 12 sessions after adoption (0 fail) -> improved!
    const records = [];
    for (let i = 1; i <= 12; i++) {
      const fail = i <= 10;
      const day = String(i).padStart(2, "0");
      records.push({
        sessionId: `before-${i}`,
        harness: "antigravity",
        role: "main",
        startedAt: `2026-12-${day}T10:00:00Z`,
        endedAt: `2026-12-${day}T10:15:00Z`,
        scoredAt: `2026-12-${day}T11:00:00Z`,
        detectors: {
          "package-runner": fail
            ? { verdict: "fail", hits: [{ evidence: "npm test" }] }
            : { verdict: "pass", hits: [] },
        },
        dimensions: null,
        error: null,
      });
    }
    for (let i = 1; i <= 12; i++) {
      const day = String(15 + i).padStart(2, "0");
      records.push({
        sessionId: `after-${i}`,
        harness: "antigravity",
        role: "main",
        startedAt: `2026-12-${day}T10:00:00Z`,
        endedAt: `2026-12-${day}T10:15:00Z`,
        scoredAt: `2026-12-${day}T11:00:00Z`,
        detectors: { "package-runner": { verdict: "pass", hits: [] } },
        dimensions: null,
        error: null,
      });
    }
    writeFileSync(scoresPath, records.map((row) => `${JSON.stringify(row)}\n`).join(""));

    // Verify exportScoresForLab produces valid rf.session/1 + rf.finding/1
    const exportDir = join(scratch, "exported");
    const exp = exportScoresForLab(records, exportDir, { lessonsDir, minSessions: 10 });
    expect(exp.sessions).toBe(24);
    expect(exp.findings).toBe(10);
    expect(exp.lessonFiles).toBe(1);
    const firstSession = JSON.parse(readFileSync(exp.sessionsPath, "utf8").trim().split("\n")[0]);
    const firstFinding = JSON.parse(readFileSync(exp.findingsPath, "utf8").trim().split("\n")[0]);
    expect(firstSession).toMatchObject({ schema: "rf.session/1", source: "antigravity", id: "before-1", role: "main" });
    expect(firstFinding).toMatchObject({ schema: "rf.finding/1", tool: "factory", rule: "package-runner", subject: "antigravity:before-1" });

    // Exercise the bridge deterministically with a fake `lab` binary that validates the
    // generated research.toml, sessions.jsonl, findings.jsonl, and every copied lessons/*.md
    // frontmatter (covers CI environments where ~/.cargo/bin/lab is not installed).
    const fakeLab = join(scratch, "fake-lab");
    writeFileSync(
      fakeLab,
      `#!/usr/bin/env bun
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] !== "evaluate") { console.error("expected evaluate subcommand"); process.exit(2); }
const configPath = opt("--config");
if (!configPath || opt("--format") !== "jsonl") { console.error("missing --config or --format jsonl"); process.exit(2); }

const dir = dirname(configPath);
const readLines = (p) => readFileSync(p, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
const sessions = readLines(join(dir, "sessions.jsonl"));
const findings = readLines(join(dir, "findings.jsonl"));
const minSessionsMatch = readFileSync(configPath, "utf8").match(/min_sessions\\s*=\\s*(\\d+)/);
const minSessions = minSessionsMatch ? Number(minSessionsMatch[1]) : 10;

const lessonsDir = join(dir, "lessons");
const files = readdirSync(lessonsDir).filter((f) => f.endsWith(".md")).sort();
for (const file of files) {
  const text = readFileSync(join(lessonsDir, file), "utf8");
  const fm = text.match(/^---\\n([\\s\\S]*?)\\n---/);
  if (!fm) { console.error("missing frontmatter in " + file); process.exit(1); }
  const block = fm[1];
  const field = (name) => block.match(new RegExp("^" + name + ":\\\\s*\\"?" + "([^\\"\\\\n]+)" + "\\"?", "m"))?.[1]?.trim();
  const metricTool = block.match(/^\\s+tool:\\s*"?([^"\\n]+)"?/m)?.[1]?.trim();
  const metricRule = block.match(/^\\s+rule:\\s*"?([^"\\n]+)"?/m)?.[1]?.trim();
  const id = field("id");
  const status = field("status") ?? "adopted";
  const adopted = field("adopted");
  if (!id || !metricTool || !metricRule || !adopted) {
    console.error("incomplete lesson frontmatter in " + file);
    process.exit(1);
  }
  const cutoff = Date.parse(adopted);
  const matching = new Set(
    findings.filter((f) => f.tool === metricTool && f.rule === metricRule).map((f) => f.subject),
  );
  const before = { n: 0, positives: 0 };
  const after = { n: 0, positives: 0 };
  for (const s of sessions) {
    const t = Date.parse(s.start ?? "");
    const bucket = t < cutoff ? before : after;
    bucket.n += 1;
    if (matching.has(s.source + ":" + s.id)) bucket.positives += 1;
  }
  before.rate = before.n ? before.positives / before.n : 0;
  after.rate = after.n ? after.positives / after.n : 0;
  const verdict = before.n < minSessions || after.n < minSessions
    ? "collecting"
    : after.rate < before.rate ? "improved" : "inconclusive";
  console.log(JSON.stringify({
    schema: "rf.evaluation/2",
    lesson: id,
    lesson_status: status,
    metric: metricTool + ":" + metricRule,
    verdict,
    before,
    after,
    ...(verdict === "improved" ? { p_lower: 0.0001 } : {}),
  }));
}
`,
    );
    chmodSync(fakeLab, 0o755);

    const verifyEvaluate = async () => {
      output.length = 0;
      expect(await run(["--evaluate", "--scores", scoresPath, "--lessons", lessonsDir, "--min-sessions", "10", "--json"])).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.errors).toEqual([]);
      expect(parsed.evaluation.error).toBeNull();
      expect(parsed.evaluation.sessions).toBe(24);
      expect(parsed.evaluation.findings).toBe(10);
      expect(parsed.evaluation.summary).toMatchObject({ total: 1, improved: 1, worse: 0 });
      expect(parsed.evaluation.evaluations[0]).toMatchObject({
        schema: "rf.evaluation/2",
        lesson: "test-rule",
        verdict: "improved",
        metric: "factory:package-runner",
      });

      // Also verify tracked dotfiles/lessons/*.md parse cleanly through lab evaluate.
      const trackedEval = await evaluateLessons({ scoresPath, lessonsDir: DEFAULT_LESSONS_DIR, minSessions: 10 });
      expect(trackedEval.error).toBeNull();
      expect(trackedEval.lessonFiles).toBeGreaterThanOrEqual(2);
      expect(trackedEval.evaluations.length).toBeGreaterThanOrEqual(2);
    };

    const realLab = labBin();
    setEnv({ CLAUDE_FACTORY_LAB_BIN: fakeLab });
    await verifyEvaluate();

    // When real ~/.cargo/bin/lab is installed, also verify the real binary end-to-end.
    if (existsSync(realLab)) {
      setEnv({ CLAUDE_FACTORY_LAB_BIN: realLab });
      await verifyEvaluate();
    }

    expect(parseLabEvaluations(JSON.stringify([{ lesson: "a", verdict: "collecting" }]))).toEqual([{ lesson: "a", verdict: "collecting" }]);
  }, EVOLVE_TIMEOUT);
});
