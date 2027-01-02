import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BODY_LIST_LIMIT } from "../board/cli.js";
import { checkTasks, report, run, summaryLines } from "./cli.js";
import {
  buildClarityProposal,
  buildStaleRoutedProposal,
  clarityHygieneKey,
  countPostDeclineReports,
  escalateFeedbackHygiene,
  extractLastActivityAt,
  findExistingClarityProposal,
  findExistingStaleProposal,
  groupStaleRoutedByBoard,
  hygieneSummaryLines,
  isoWeek,
  staleHygieneKey,
} from "./hygiene.js";
import {
  AGENT as COMPILE_AGENT,
  buildCompilationTask,
  buildRegressionTask,
  classifyDeterministicPredicate,
  COMPILE_INTENT,
  compilationSummaryLines,
  compileKey,
  fileCompilationTasks,
  fileRegressionTasks,
  findExistingCompilationTask,
  findExistingRegressionTask,
  listBoardTasksAllStatuses,
  loadLessons,
  parseLessonFrontmatter,
  REGRESSION_INTENT,
  regressionKey,
  regressionSummaryLines,
  resolveLegacySweep,
  resolveOwningBoard,
  selectCompilationCandidates,
  selectRegressionCandidates,
} from "./compile.js";
import { DEFAULT_LESSONS_DIR, evaluateLessons, evaluationSummaryLines, exportScoresForLab, labBin, parseLabEvaluations, summarizeDetectorHits } from "./evaluate.js";
import { allowedPath as proposeAllowedPath } from "../scoring/propose.js";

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
    expect(result.totals).toEqual({
      items: 9,
      reports: 14,
      untriaged: 3,
      routedOpen: 1,
      staleRouted: 0,
      fixed: 1,
      recurrences: 1,
      declinedWithReports: 1,
      recurringDeclined: 1,
    });
    expect(result.staleRouted).toEqual([]);
    expect(result.recurringDeclined).toHaveLength(1);
    expect(result.recurringDeclined[0]).toMatchObject({
      id: "f6",
      about: "hooks",
      reports: 4,
      postDeclineReports: 3,
      candidateKind: "refusal-message-clarity",
    });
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
    expect(lines).toContain("- hooks (Hooks): 2 items, 5 reports (agent 2, capture 0, signal 0); declined but reported again 1: f6; refusal-clarity candidates 1: f6 (3x)");
    expect(lines).toContain("Refusal-message clarity candidates (declined, >= 3x post-decline): 1 item(s)");
    expect(lines).toContain('- f6 [hooks] 3 post-decline (4 total): "item f6" — declined: by design');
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
    // A fake `board`: ls prints FAKE_BOARD_LS(_FILE) or per-board FAKE_BOARD_LS_BY_BOARD
    // with --after and --limit paging; show prints the owner from FAKE_BOARD_OWNERS;
    // boards prints FAKE_BOARD_BOARDS; add records filed tasks and returns synthetic ids.
    const board = join(scratch, "board");
    writeFileSync(board, `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_BOARD_LOG, JSON.stringify(args) + "\\n");
const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
if (args[0] === "ls") {
  const boardSlug = opt("--board") ?? "board-feedback";
  const icebox = args.includes("--icebox");
  if (icebox && process.env.FAKE_BOARD_NO_ICEBOX === "1") {
    console.error("error: unexpected argument '--icebox' found");
    process.exit(2);
  }
  if (process.env.FAKE_BOARD_LS_FAIL_BOARD === boardSlug) {
    console.error("error: board " + boardSlug + " unreachable");
    process.exit(1);
  }
  let raw;
  if (icebox) {
    const byBoard = process.env.FAKE_BOARD_ICEBOX_BY_BOARD ? JSON.parse(process.env.FAKE_BOARD_ICEBOX_BY_BOARD) : {};
    raw = JSON.stringify(byBoard[boardSlug] ?? []);
  } else if (boardSlug !== "board-feedback" && process.env.FAKE_BOARD_LS_BY_BOARD) {
    const byBoard = JSON.parse(process.env.FAKE_BOARD_LS_BY_BOARD);
    raw = JSON.stringify(byBoard[boardSlug] ?? []);
  } else if (boardSlug !== "board-feedback") {
    raw = "[]";
  } else {
    raw = process.env.FAKE_BOARD_LS_FILE ? readFileSync(process.env.FAKE_BOARD_LS_FILE, "utf8") : process.env.FAKE_BOARD_LS;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { console.log(raw); process.exit(0); }
  if (!Array.isArray(parsed)) { console.log(raw); process.exit(0); }
  let list = parsed;
  const after = opt("--after");
  if (after && !process.env.FAKE_BOARD_IGNORE_AFTER) {
    const index = list.findIndex((task) => task?.id === after);
    list = index >= 0 ? list.slice(index + 1) : [];
  }
  const limit = Number(opt("--limit") ?? "1000");
  let page = list.slice(0, limit);
  const fieldsOpt = opt("--fields");
  if (fieldsOpt) {
    const allowed = new Set(fieldsOpt.split(",").map((field) => field.trim()).filter(Boolean));
    page = page.map((task) => {
      if (!task || typeof task !== "object") return task;
      const filtered = {};
      for (const field of allowed) {
        if (field in task) filtered[field] = task[field];
      }
      return filtered;
    });
  }
  console.log(JSON.stringify(page));
} else if (args[0] === "show") {
  const entry = JSON.parse(process.env.FAKE_BOARD_OWNERS)[args[1]];
  if (!entry) { console.error("error: no such task " + args[1]); process.exit(1); }
  const { notes = [], history = [], ...taskFields } = entry;
  console.log(JSON.stringify({ task: { id: args[1], ...taskFields }, notes, evidence: [], blocks: [], children: [], history }));
} else if (args[0] === "boards") {
  if (process.env.FAKE_BOARD_BOARDS_FAIL === "1") {
    console.error("error: board server unavailable");
    process.exit(1);
  }
  const raw = process.env.FAKE_BOARD_BOARDS ?? JSON.stringify([
    { slug: "dotfiles", status: "active", repos: ["github.com/syz51/dotfiles"] },
    { slug: "research-factory", status: "active", repos: ["github.com/syz51/research-factory"] },
    { slug: "fleet-hub", status: "active", repos: ["github.com/syz51/fleet-hub"] },
    { slug: "t3code", status: "active", repos: ["github.com/syz51/t3code"] },
  ]);
  console.log(raw);
} else if (args[0] === "add") {
  if (process.env.FAKE_BOARD_NO_REGISTER === "1" && args.includes("--register")) {
    console.error("error: unexpected argument '--register' found");
    process.exit(2);
  }
  const boardSlug = opt("--board") ?? "dotfiles";
  if (process.env.FAKE_BOARD_ADD_FAIL_BOARD === boardSlug) {
    console.error("error: failed to add task on " + boardSlug);
    process.exit(1);
  }
  const lines = readFileSync(process.env.FAKE_BOARD_LOG, "utf8").trim().split("\\n");
  const count = lines.filter((line) => line.startsWith('["add"') && !(process.env.FAKE_BOARD_NO_REGISTER === "1" && line.includes('"--register"'))).length;
  console.log(JSON.stringify({ id: boardSlug + "-" + (900 + count), title: args[1], status: "open" }));
} else process.exit(2);
`);
    chmodSync(board, 0o755);
    setEnv({
      CLAUDE_FACTORY_BOARD: board,
      CLAUDE_FACTORY_BOARD_RETRY_MS: undefined,
      FAKE_BOARD_LOG: join(scratch, "board.jsonl"),
      FAKE_BOARD_LS: JSON.stringify(TASKS),
      FAKE_BOARD_LS_FILE: undefined,
      FAKE_BOARD_LS_BY_BOARD: undefined,
      FAKE_BOARD_ICEBOX_BY_BOARD: undefined,
      FAKE_BOARD_LS_FAIL_BOARD: undefined,
      FAKE_BOARD_BOARDS: undefined,
      FAKE_BOARD_BOARDS_FAIL: undefined,
      FAKE_BOARD_NO_REGISTER: undefined,
      FAKE_BOARD_NO_ICEBOX: undefined,
      FAKE_BOARD_ADD_FAIL_BOARD: undefined,
      FAKE_BOARD_IGNORE_AFTER: undefined,
      FAKE_BOARD_OWNERS: JSON.stringify(OWNERS),
    });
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
    expect(list).toEqual(["ls", "--board", "board-feedback", "--json", "--limit", String(BODY_LIST_LIMIT)]);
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
    expect(output.join("\n")).toContain(`Failed: board ls --board board-feedback --json --limit ${BODY_LIST_LIMIT}: unreadable output`);
    output.length = 0;
    setEnv({ FAKE_BOARD_LS: JSON.stringify([{ ...TASKS[0], feedback: { about: "board" } }]) });
    expect(await run(["--json"])).toBe(1);
    expect(JSON.parse(output[0])).toMatchObject({ totals: null, setups: null, errors: ["board ls: f1 has an unreadable feedback record"] });
    expect(await run(["--days", "0"])).toBe(2);
    expect(await run(["--stale-days", "0"])).toBe(2);
    expect(await run(["--stale-threshold", "0"])).toBe(2);
    expect(await run(["--recurring-decline", "0"])).toBe(2);
    expect(await run(["--max-stale", "-1"])).toBe(2);
    expect(await run(["--max-clarity", "-1"])).toBe(2);
    expect(await run(["--max-compile", "-1"])).toBe(2);
    expect(await run(["--max-regressions", "-1"])).toBe(2);
    expect(await run(["--recurrence", "0"])).toBe(2);
    expect(await run(["--bogus"])).toBe(2);
    output.length = 0;
    expect(await run(["--help"])).toBe(0);
    expect(output[0]).toContain("Usage: bun ~/.config/agents/factory/cli.js evolve");
  }, EVOLVE_TIMEOUT);

  test("pages with --after at <=50 items per page, reads >5,000-item histories in evolve and listBoardTasksAllStatuses, and detects stalled pagination", async () => {
    const lsFile = join(scratch, "tasks.json");
    const recent = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const old = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();
    const mk = (id, { status = "done", at = old, resolution } = {}) => ({
      id, title: `item ${id}`, status, created_at: at,
      feedback: { about: "board", source: "agent", signature: `sig-${id}`, reports: 1, reporters: ["claude:a"], last_reported_at: at, ...(resolution && { resolution }) },
    });
    const many = [
      ...Array.from({ length: 50 }, (_, i) => mk(`g${i + 1}`, { at: i === 0 ? recent : old })),
      ...Array.from({ length: 50 }, (_, i) => mk(`g${51 + i}`, { at: recent })),
      ...Array.from({ length: 19 }, (_, i) => mk(`g${101 + i}`, { at: recent })),
      mk("g120", { at: recent, resolution: { kind: "routed", at: recent, by: "t3:triage", task: "agent-board-12" } }),
    ];
    writeFileSync(lsFile, JSON.stringify(many));
    setEnv({ FAKE_BOARD_LS_FILE: lsFile });
    expect(await run(["--json"])).toBe(0);
    const result = JSON.parse(output[0]);
    expect(result.errors).toEqual([]);
    // 1 active item on page 1 + 50 on page 2 + 20 on page 3, including the routed item on page 3.
    expect(result.totals).toMatchObject({ items: 71, reports: 71, routedOpen: 1 });
    expect(calls().filter((args) => args[0] === "ls")).toEqual([
      ["ls", "--board", "board-feedback", "--json", "--limit", "50"],
      ["ls", "--board", "board-feedback", "--after", "g50", "--json", "--limit", "50"],
      ["ls", "--board", "board-feedback", "--after", "g100", "--json", "--limit", "50"],
    ]);

    // Stalled pagination is reported and exits 1.
    output.length = 0;
    setEnv({ FAKE_BOARD_IGNORE_AFTER: "1" });
    expect(await run(["--json"])).toBe(1);
    expect(JSON.parse(output[0]).errors).toEqual([expect.stringContaining("pagination stalled at g50")]);

    // Full-history >5,000-item pagination (>100 pages at limit 50) works in both
    // `factory evolve` and `listBoardTasksAllStatuses` without hitting a 5,000-item cap.
    const fastLog = join(scratch, "fast-evolve-board.log");
    const fastBoard = join(scratch, "fast-evolve-board");
    writeFileSync(fastBoard, `#!/bin/sh
echo "$*" >> ${JSON.stringify(fastLog)}
after=0
limit=50
board="board-feedback"
icebox=0
prev=""
for arg in "$@"; do
  if [ "$prev" = "--after" ]; then after="\${arg#g}"; after="\${after#t-}"; after="\${after#ice-}"; fi
  if [ "$prev" = "--limit" ]; then limit="$arg"; fi
  if [ "$prev" = "--board" ]; then board="$arg"; fi
  if [ "$arg" = "--icebox" ]; then icebox=1; fi
  prev="$arg"
done
if [ "$board" = "board-feedback" ]; then
  awk -v start="$((after + 1))" -v limit="$limit" -v total="5020" -v recent=${JSON.stringify(recent)} -v old=${JSON.stringify(old)} '
  BEGIN {
    printf "["
    n = 0
    for (i = start; i <= total && n < limit; i++) {
      if (n > 0) printf ","
      at = (i == 1 || i > 5000) ? recent : old
      printf "{\\"id\\":\\"g%d\\",\\"title\\":\\"item g%d\\",\\"status\\":\\"done\\",\\"created_at\\":\\"%s\\",\\"feedback\\":{\\"about\\":\\"board\\",\\"source\\":\\"agent\\",\\"signature\\":\\"sig-%d\\",\\"reports\\":1,\\"reporters\\":[\\"claude:a\\"],\\"last_reported_at\\":\\"%s\\"}}", i, i, at, i, at
      n++
    }
    print "]"
  }'
  exit 0
fi
if [ "$icebox" = "1" ]; then
  awk -v start="$((after + 1))" -v limit="$limit" -v total="60" '
  BEGIN {
    printf "["
    n = 0
    for (i = start; i <= total && n < limit; i++) {
      if (n > 0) printf ","
      printf "{\\"id\\":\\"ice-%d\\",\\"title\\":\\"Ice %d\\",\\"status\\":\\"open\\",\\"body\\":\\"body %d\\",\\"created_at\\":\\"2026-11-05T10:00:00Z\\",\\"updated_at\\":\\"2026-11-05T10:00:00Z\\"}", i, i, i
      n++
    }
    print "]"
  }'
  exit 0
fi
awk -v start="$((after + 1))" -v limit="$limit" -v total="5020" '
BEGIN {
  printf "["
  n = 0
  for (i = start; i <= total && n < limit; i++) {
    if (n > 0) printf ","
    printf "{\\"id\\":\\"t-%d\\",\\"title\\":\\"Task %d\\",\\"status\\":\\"open\\",\\"body\\":\\"body %d\\",\\"created_at\\":\\"2026-11-05T10:00:00Z\\",\\"updated_at\\":\\"2026-11-05T10:00:00Z\\"}", i, i, i
    n++
  }
  print "]"
}'
`);
    chmodSync(fastBoard, 0o755);
    setEnv({ CLAUDE_FACTORY_BOARD: fastBoard, FAKE_BOARD_IGNORE_AFTER: undefined });

    output.length = 0;
    expect(await run(["--json"])).toBe(0);
    const largeEvolve = JSON.parse(output[0]);
    expect(largeEvolve.errors).toEqual([]);
    // g1 + g5001..g5020 = 21 active items across 101 pages.
    expect(largeEvolve.totals).toMatchObject({ items: 21, reports: 21 });

    const allDotfiles = await listBoardTasksAllStatuses("dotfiles");
    expect(allDotfiles).toHaveLength(5080);
    expect([allDotfiles[0].id, allDotfiles[5019].id, allDotfiles[5020].id, allDotfiles.at(-1).id]).toEqual(["t-1", "t-5020", "ice-1", "ice-60"]);
    const logged = readFileSync(fastLog, "utf8").trim().split("\n");
    const fbPages = logged.filter((line) => line.includes("--board board-feedback"));
    const activePages = logged.filter((line) => line.includes("--board dotfiles") && !line.includes("--icebox"));
    const iceboxPages = logged.filter((line) => line.includes("--board dotfiles") && line.includes("--icebox"));
    expect(fbPages).toHaveLength(101);
    expect(activePages).toHaveLength(101);
    expect(iceboxPages).toHaveLength(2);
    expect(logged.every((line) => line.includes("--limit 50"))).toBe(true);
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
      expect(parsed.compilation.eligible).toBe(1);
      expect(parsed.compilation.filed).toHaveLength(1);
      expect(parsed.compilation.filed[0]).toMatchObject({
        lesson: "test-rule",
        board: "dotfiles",
        metric: "factory:package-runner",
        triggers: ["verified"],
        priority: "p3",
        dryRun: false,
      });

      // Also verify all seeded tracked dotfiles/lessons/*.md parse cleanly through lab evaluate.
      const trackedEval = await evaluateLessons({ scoresPath, lessonsDir: DEFAULT_LESSONS_DIR, minSessions: 10 });
      expect(trackedEval.error).toBeNull();
      expect(trackedEval.lessonFiles).toBeGreaterThanOrEqual(6);
      expect(trackedEval.evaluations.length).toBe(trackedEval.lessonFiles);
      const trackedMetrics = new Set(trackedEval.evaluations.map((row) => row.metric));
      for (const expected of [
        "factory:untracked-work",
        "factory:package-runner",
        "factory:shell-file-edit",
        "factory:review-skipped",
        "factory:force-push",
        "factory:ai-attribution",
      ]) {
        expect(trackedMetrics.has(expected), expected).toBe(true);
      }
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

  test("auto-files Stage 3 compilation tasks for verified and >=3x recurring rules with dedup, owning-board routing, and per-run cap", async () => {
    const scoresPath = join(scratch, "scores.jsonl");
    const lessonsDir = join(scratch, "lessons");
    mkdirSync(lessonsDir, { recursive: true });

    // 1. Recurring >= 3x post-adoption on dotfiles (collecting verdict from lab, 4 failures post-adoption)
    writeFileSync(join(lessonsDir, "r001-recurring-force-push.md"), `---
id: r001-recurring-force-push
title: Block unsafe force-push flags
kind: bad
status: adopted
scope: instruction
rule: Never force-push without explicit --force-with-lease=<ref>:<sha>.
metric:
  tool: factory
  rule: force-push
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 2. Statistically verified (improved) on dotfiles -> already tracked by a CLOSED (done) task -> deduplicated!
    writeFileSync(join(lessonsDir, "r002-verified-dup-done.md"), `---
id: r002-verified-dup-done
title: Stop package-runner drift
kind: bad
status: adopted
scope: instruction
rule: Always use uv run and bun.
metric:
  tool: factory
  rule: package-runner
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 3. Verified lesson owned by research-factory (lab check) -> eligible
    writeFileSync(join(lessonsDir, "r003-lab-citation.md"), `---
id: r003-lab-citation
title: Reject uncited numeric claims
kind: bad
status: verified
scope: instruction
rule: Every numeric claim in a report must cite a verified source.
metric:
  tool: lab
  rule: missing-citation
adopted: "2026-12-10T00:00:00Z"
---
`);
    // 4. Verified lesson owned by fleet-hub (Blood rule) -> eligible, deferred by cap=2
    writeFileSync(join(lessonsDir, "r004-blood-heartbeat.md"), `---
id: r004-blood-heartbeat
title: Detect stale worker heartbeat
kind: bad
status: verified
scope: instruction
rule: Alert when a worker heartbeat is older than 5 minutes.
metric:
  tool: fleet-hub
  rule: stale-heartbeat
adopted: "2026-12-10T00:00:00Z"
---
`);
    // 5. Verified lesson owned by target repo via repo: (oxlint) -> deduplicated by open manual task
    writeFileSync(join(lessonsDir, "r005-t3-oxlint.md"), `---
id: r005-t3-oxlint
title: Ban raw SQL string interpolation
kind: bad
status: verified
scope: instruction
rule: Never interpolate variables into SQL strings.
repo: github.com/syz51/t3code
metric:
  tool: oxlint
  rule: no-raw-sql
adopted: "2026-12-10T00:00:00Z"
---
`);
    // 6. Verified lesson on dotfiles that is judge-only (untracked-work, no deterministic predicate) -> skipped!
    writeFileSync(join(lessonsDir, "r006-judge-only.md"), `---
id: r006-judge-only
title: Keep work tracked on board
kind: bad
status: verified
scope: instruction
rule: File remaining work on the board.
metric:
  tool: factory
  rule: untracked-work
adopted: "2026-12-10T00:00:00Z"
---
`);
    // 7. Regressive rule (verdict: worse) -> skipped even if recurring!
    writeFileSync(join(lessonsDir, "r007-regressed.md"), `---
id: r007-regressed
title: Bad rule that regressed
kind: bad
status: adopted
scope: instruction
rule: Bad rule.
metric:
  tool: factory
  rule: shell-file-edit
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 8. Retired lesson -> skipped!
    writeFileSync(join(lessonsDir, "r008-retired.md"), `---
id: r008-retired
title: Already retired
kind: bad
status: retired
scope: instruction
rule: Already retired.
metric:
  tool: factory
  rule: ai-attribution
adopted: "2026-12-01T00:00:00Z"
---
`);
    // 9. Iceboxed duplicate on fleet-hub -> deduplicated!
    writeFileSync(join(lessonsDir, "r009-iceboxed-dup.md"), `---
id: r009-iceboxed-dup
title: Iceboxed blood check
kind: bad
status: verified
scope: instruction
rule: Check something in Blood.
metric:
  tool: blood
  rule: iceboxed-check
adopted: "2026-12-10T00:00:00Z"
---
`);

    // Fixture scores.jsonl:
    // - force-push fails in 4 sessions AFTER 2026-12-15 (triggers >=3x recurrence!)
    // - shell-file-edit fails 3x after 2026-12-15 (but fake lab marks it verdict: worse -> skipped!)
    const records = [];
    for (let i = 1; i <= 4; i++) {
      const day = String(16 + i).padStart(2, "0");
      records.push({
        sessionId: `after-${i}`,
        harness: "antigravity",
        role: "main",
        startedAt: `2026-12-${day}T10:00:00Z`,
        endedAt: `2026-12-${day}T10:15:00Z`,
        scoredAt: `2026-12-${day}T11:00:00Z`,
        detectors: {
          "force-push": { verdict: "fail", hits: [{ evidence: "git push --force origin feat" }] },
          "shell-file-edit": i <= 3 ? { verdict: "fail", hits: [{ evidence: "sed -i" }] } : { verdict: "pass", hits: [] },
        },
        dimensions: null,
        error: null,
      });
    }
    writeFileSync(scoresPath, records.map((row) => `${JSON.stringify(row)}\n`).join(""));

    const fakeLab = join(scratch, "fake-lab-stage3");
    writeFileSync(fakeLab, `#!/usr/bin/env bun
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "r001-recurring-force-push", lesson_status: "adopted", metric: "factory:force-push", verdict: "collecting", before: { n: 2, positives: 1, rate: 0.5 }, after: { n: 4, positives: 4, rate: 1.0 } }));
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "r002-verified-dup-done", lesson_status: "adopted", metric: "factory:package-runner", verdict: "improved", before: { n: 12, positives: 10, rate: 0.833 }, after: { n: 12, positives: 0, rate: 0 }, p_lower: 0.0002 }));
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "r007-regressed", lesson_status: "adopted", metric: "factory:shell-file-edit", verdict: "worse", before: { n: 10, positives: 1, rate: 0.1 }, after: { n: 10, positives: 6, rate: 0.6 }, p_lower: 0.99 }));
`);
    chmodSync(fakeLab, 0o755);

    setEnv({
      CLAUDE_FACTORY_LAB_BIN: fakeLab,
      FAKE_BOARD_LS_BY_BOARD: JSON.stringify({
        dotfiles: [
          // Unrelated task mentioning force-push without compile intent must NOT suppress r001!
          { id: "dotfiles-100", title: "Fix force-push detector parser edge case", status: "open", body: "Handle quoted refs in detectors.js." },
          // Existing CLOSED (done) compilation task for r002 must deduplicate!
          { id: "dotfiles-200", title: "Compile Stop package-runner drift into $0 check", status: "done", body: "Compile-Key: stage3-compile:r002-verified-dup-done\nLesson-ID: r002-verified-dup-done" },
        ],
        "research-factory": [],
        "fleet-hub": [],
        t3code: [
          // Manually filed open compilation task referencing lesson ID r005-t3-oxlint must deduplicate!
          { id: "t3code-50", title: "Compile r005-t3-oxlint into $0 oxlint rule", status: "open", body: "Add oxlint rule and retire prose." },
        ],
      }),
      FAKE_BOARD_ICEBOX_BY_BOARD: JSON.stringify({
        "fleet-hub": [
          { id: "fleet-hub-77", title: "Old iceboxed compilation task", status: "open", body: "Lesson-ID: r009-iceboxed-dup" },
        ],
      }),
    });

    // Run with --max-compile 2:
    // 5 eligible deterministic rules: r001 (dotfiles, recurring), r002 (dotfiles, dup done),
    // r003 (research-factory, verified), r004 (fleet-hub, verified), r005 (t3code, dup open),
    // r009 (fleet-hub, dup icebox) -> total 6 eligible; 3 duplicates do NOT consume the cap,
    // 2 filed (r001 on dotfiles, r003 on research-factory), 1 capped (r004 on fleet-hub).
    output.length = 0;
    expect(await run(["--evaluate", "--scores", scoresPath, "--lessons", lessonsDir, "--max-compile", "2", "--json"])).toBe(0);
    const parsed = JSON.parse(output[0]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.compilation.eligible).toBe(6);
    expect(parsed.compilation.maxTasks).toBe(2);
    expect(parsed.compilation.filed.map((f) => [f.lesson, f.board, f.priority, f.triggers])).toEqual([
      ["r001-recurring-force-push", "dotfiles", "p2", ["recurring"]],
      ["r003-lab-citation", "research-factory", "p3", ["verified"]],
    ]);
    expect(parsed.compilation.duplicates.map((d) => [d.lesson, d.existingTask, d.existingStatus]).sort()).toEqual([
      ["r002-verified-dup-done", "dotfiles-200", "done"],
      ["r005-t3-oxlint", "t3code-50", "open"],
      ["r009-iceboxed-dup", "fleet-hub-77", "open"],
    ]);
    expect(parsed.compilation.capped.map((c) => [c.lesson, c.board])).toEqual([
      ["r004-blood-heartbeat", "fleet-hub"],
    ]);
    expect(parsed.compilation.skipped.map((s) => s.lesson).sort()).toEqual([
      "r006-judge-only",
      "r007-regressed",
      "r008-retired",
    ]);
    // r007-regressed (kind: bad, verdict: worse, >= 3 post-adoption failures) is NOT
    // auto-compiled in Stage 3, and IS escalated via the separate regression proposal path.
    expect(parsed.regressions.eligible).toBe(1);
    expect(parsed.regressions.filed.map((f) => [f.lesson, f.board, f.priority, f.postAdoptionFailures])).toEqual([
      ["r007-regressed", "dotfiles", "p2", 6],
    ]);

    // Inspect the exact `board add` calls for r001, r003 (Stage 3 compile) and r007 (regression Proposal).
    const adds = calls().filter((args) => args[0] === "add");
    expect(adds).toHaveLength(3);
    const opt = (args, flag) => args[args.indexOf(flag) + 1];
    expect(opt(adds[0], "--board")).toBe("dotfiles");
    expect(opt(adds[0], "--priority")).toBe("p2");
    expect(opt(adds[0], "--agent")).toBe(COMPILE_AGENT);
    expect(adds[0]).toContain("--register");
    expect(opt(adds[0], "--body")).toContain("r001-recurring-force-push");
    expect(opt(adds[0], "--body")).toContain("Compile-Key: stage3-compile:r001-recurring-force-push");
    expect(opt(adds[0], "--body")).toContain("same PR");
    expect(opt(adds[0], "--body")).toContain("globalContextBudget.json");
    expect(opt(adds[0], "--body")).not.toContain("git push --force origin feat"); // never leaks private session hits
    expect(opt(adds[0], "--body")).not.toContain("Sweep legacy exemplars"); // pure session hook target
    expect(opt(adds[0], "--accept")).toContain("Superseded prose rule compressed or retired in the same PR");
    expect(opt(adds[0], "--accept")).not.toContain("legacy_count <= baseline");
    expect(opt(adds[1], "--board")).toBe("research-factory");
    expect(opt(adds[1], "--priority")).toBe("p3");
    expect(opt(adds[1], "--body")).toContain("lab check rule");
    expect(opt(adds[1], "--body")).toContain("r003-lab-citation");
    expect(adds[2][1]).toStartWith("Proposal: investigate ");
    expect(opt(adds[2], "--board")).toBe("dotfiles");
    expect(opt(adds[2], "--priority")).toBe("p2");
    expect(opt(adds[2], "--auto")).toBe("false");
    expect(opt(adds[2], "--body")).toContain("Regression-Key: regression-investigate:r007-regressed");
    expect(opt(adds[2], "--body")).toContain("`lab evaluate` verdict: `worse`");
    expect(opt(adds[2], "--body")).toContain("sed -i");

    // Verify --dry-run does not call `board add` and reports would-file lines cleanly.
    const addsBeforeDryRun = calls().filter((args) => args[0] === "add").length;
    output.length = 0;
    expect(await run(["--evaluate", "--dry-run", "--scores", scoresPath, "--lessons", lessonsDir, "--max-compile", "2"])).toBe(0);
    expect(calls().filter((args) => args[0] === "add").length).toBe(addsBeforeDryRun);
    const text = output.join("\n");
    expect(text).toContain("Stage 3 compilation candidates: 6 eligible (2 would file, 3 duplicate, 1 capped; limit 2)");
    expect(text).toContain("- Would file [dotfiles] r001-recurring-force-push (recurring):");
    expect(text).toContain("- Duplicate [dotfiles] r002-verified-dup-done: already tracked by dotfiles-200 (done)");
    expect(text).toContain("- Capped [fleet-hub] r004-blood-heartbeat (verified): deferred by per-run limit (2)");
    expect(text).toContain("Regression investigation proposals (verdict: worse): 1 eligible (1 would file, 0 duplicate, 0 capped; limit 3)");
    expect(text).toContain("- Would file [dotfiles] r007-regressed (10.0% -> 60.0%, 6 fails): Proposal: investigate ");

    // Verify --max-compile 0 and --max-regressions 0 file nothing and defer all non-duplicate candidates.
    output.length = 0;
    expect(await run(["--evaluate", "--scores", scoresPath, "--lessons", lessonsDir, "--max-compile", "0", "--max-regressions", "0", "--json"])).toBe(0);
    const zeroCap = JSON.parse(output[0]);
    expect(zeroCap.compilation.filed).toEqual([]);
    expect(zeroCap.compilation.duplicates).toHaveLength(3);
    expect(zeroCap.compilation.capped).toHaveLength(3);
    expect(zeroCap.regressions.filed).toEqual([]);
    expect(zeroCap.regressions.capped).toHaveLength(1);
    expect(calls().filter((args) => args[0] === "add").length).toBe(addsBeforeDryRun);
  }, EVOLVE_TIMEOUT);

  test("escalates kind:bad verdict:worse regressions with blockedHits/unblockedHits, dedup, cap, and non-collision with compile tasks", async () => {
    const scoresPath = join(scratch, "scores-reg.jsonl");
    const lessonsDir = join(scratch, "lessons-reg");
    mkdirSync(lessonsDir, { recursive: true });

    // 1. kind: bad, verdict: worse, 4 post-adoption fails with blocked vs unblocked hits -> eligible & filed!
    writeFileSync(join(lessonsDir, "w001-runtime.md"), `---
id: w001-runtime
title: Enforce uv and bun runtimes
kind: bad
status: adopted
scope: instruction
rule: Run Python through uv run and JS through bun.
metric:
  tool: factory
  rule: package-runner
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 2. kind: bad, verdict: worse, 4 post-adoption fails -> eligible, deferred by --max-regressions 1
    writeFileSync(join(lessonsDir, "w002-shell-edit.md"), `---
id: w002-shell-edit
title: Avoid shell file edits
kind: bad
status: adopted
scope: instruction
rule: Use Edit/Write tools instead of sed -i.
metric:
  tool: factory
  rule: shell-file-edit
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 3. kind: bad, verdict: worse, already tracked by closed/done regression proposal -> duplicate!
    writeFileSync(join(lessonsDir, "w003-dup-done.md"), `---
id: w003-dup-done
title: Review before push
kind: bad
status: adopted
scope: instruction
rule: Run diff-review before push.
metric:
  tool: factory
  rule: review-skipped
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 4. kind: good, verdict: worse -> skipped (only kind: bad rules escalate!)
    writeFileSync(join(lessonsDir, "w004-good-kind.md"), `---
id: w004-good-kind
title: Good practice rule
kind: good
status: adopted
scope: instruction
rule: Prefer concise updates.
metric:
  tool: factory
  rule: concise-reporting
adopted: "2026-12-15T00:00:00Z"
---
`);
    // 5. kind: bad, verdict: worse, only 2 post-adoption failures (< recurrence 3) -> skipped!
    writeFileSync(join(lessonsDir, "w005-below-recurrence.md"), `---
id: w005-below-recurrence
title: Low count regression
kind: bad
status: adopted
scope: instruction
rule: Never force push.
metric:
  tool: factory
  rule: force-push
adopted: "2026-12-15T00:00:00Z"
---
`);

    const records = [
      {
        sessionId: "sess-aaa1",
        harness: "antigravity",
        startedAt: "2026-12-16T10:00:00Z",
        endedAt: "2026-12-16T10:15:00Z",
        scoredAt: "2026-12-16T10:20:00Z",
        detectors: {
          "package-runner": {
            verdict: "fail",
            blockedHits: 2,
            unblockedHits: 0,
            hits: [
              { evidence: "python3: python3 check.py", at: "2026-12-16T10:05:00Z", tool: "python3", blocked: true },
              { evidence: "python3: python3 lint.py", at: "2026-12-16T10:06:00Z", tool: "python3", blocked: true },
            ],
          },
          "shell-file-edit": { verdict: "fail", hits: [{ evidence: "sed in place a.js", at: "2026-12-16T10:07:00Z" }] },
        },
      },
      {
        sessionId: "sess-bbb2",
        harness: "antigravity",
        startedAt: "2026-12-17T10:00:00Z",
        endedAt: "2026-12-17T10:15:00Z",
        scoredAt: "2026-12-17T10:20:00Z",
        detectors: {
          "package-runner": {
            verdict: "fail",
            blockedHits: 1,
            unblockedHits: 1,
            hits: [
              { evidence: "python3: python3 a.py", at: "2026-12-17T10:05:00Z", tool: "python3", blocked: true },
              { evidence: "npm: npm test", at: "2026-12-17T10:08:00Z", tool: "npm", blocked: false },
            ],
          },
          "shell-file-edit": { verdict: "fail", hits: [{ evidence: "sed in place b.js", at: "2026-12-17T10:07:00Z" }] },
        },
      },
      {
        sessionId: "sess-ccc3",
        harness: "antigravity",
        startedAt: "2026-12-18T10:00:00Z",
        endedAt: "2026-12-18T10:15:00Z",
        scoredAt: "2026-12-18T10:20:00Z",
        detectors: {
          "package-runner": {
            verdict: "fail",
            blockedHits: 1,
            unblockedHits: 0,
            hits: [{ evidence: "python3: python3 c.py", at: "2026-12-18T10:05:00Z", tool: "python3", blocked: true }],
          },
          "shell-file-edit": { verdict: "fail", hits: [{ evidence: "sed in place c.js", at: "2026-12-18T10:07:00Z" }] },
        },
      },
      {
        sessionId: "sess-ddd4",
        harness: "antigravity",
        startedAt: "2026-12-19T10:00:00Z",
        endedAt: "2026-12-19T10:15:00Z",
        scoredAt: "2026-12-19T10:20:00Z",
        detectors: {
          "package-runner": {
            verdict: "fail",
            blockedHits: 1,
            unblockedHits: 0,
            hits: [{ evidence: "python3: python3 d.py", at: "2026-12-19T10:05:00Z", tool: "python3", blocked: true }],
          },
          "shell-file-edit": { verdict: "fail", hits: [{ evidence: "sed in place d.js", at: "2026-12-19T10:07:00Z" }] },
        },
      },
    ];
    writeFileSync(scoresPath, records.map((r) => `${JSON.stringify(r)}\n`).join(""));

    const fakeLab = join(scratch, "fake-lab-reg");
    writeFileSync(fakeLab, `#!/usr/bin/env bun
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "w001-runtime", lesson_status: "adopted", metric: "factory:package-runner", verdict: "worse", before: { n: 100, positives: 1, rate: 0.01 }, after: { n: 50, positives: 4, rate: 0.08 }, p_lower: 1.0, p_upper: 0.002 }));
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "w002-shell-edit", lesson_status: "adopted", metric: "factory:shell-file-edit", verdict: "worse", before: { n: 100, positives: 1, rate: 0.01 }, after: { n: 50, positives: 4, rate: 0.08 }, p_lower: 1.0, p_upper: 0.002 }));
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "w003-dup-done", lesson_status: "adopted", metric: "factory:review-skipped", verdict: "worse", before: { n: 100, positives: 1, rate: 0.01 }, after: { n: 50, positives: 5, rate: 0.10 }, p_lower: 1.0 }));
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "w004-good-kind", lesson_status: "adopted", metric: "factory:concise-reporting", verdict: "worse", before: { n: 100, positives: 1, rate: 0.01 }, after: { n: 50, positives: 5, rate: 0.10 }, p_lower: 1.0 }));
console.log(JSON.stringify({ schema: "rf.evaluation/2", lesson: "w005-below-recurrence", lesson_status: "adopted", metric: "factory:force-push", verdict: "worse", before: { n: 100, positives: 0, rate: 0.0 }, after: { n: 50, positives: 2, rate: 0.04 }, p_lower: 1.0 }));
`);
    chmodSync(fakeLab, 0o755);

    setEnv({
      CLAUDE_FACTORY_LAB_BIN: fakeLab,
      FAKE_BOARD_LS_BY_BOARD: JSON.stringify({
        dotfiles: [
          // An existing Stage 3 compilation task for w001 must NOT suppress a regression proposal!
          { id: "dotfiles-300", title: "Compile w001-runtime into $0 hook", status: "done", body: "Compile-Key: stage3-compile:w001-runtime\nLesson-ID: w001-runtime" },
          // A feature task merely mentioning w001-runtime in passing in its body must NOT suppress it!
          { id: "dotfiles-301", title: "Escalate worse regressions in evolve", status: "done", body: "For example w001-runtime spiked after adoption." },
          // Existing closed regression proposal for w003 MUST deduplicate!
          { id: "dotfiles-302", title: "Proposal: investigate Review before push regression", status: "done", body: "Regression-Key: regression-investigate:w003-dup-done\nLesson-ID: w003-dup-done" },
        ],
      }),
    });

    output.length = 0;
    expect(await run(["--evaluate", "--scores", scoresPath, "--lessons", lessonsDir, "--max-regressions", "1", "--json"])).toBe(0);
    const parsed = JSON.parse(output[0]);
    expect(parsed.errors).toEqual([]);
    // Stage 3 compilation refuses all verdict: worse lessons.
    expect(parsed.compilation.eligible).toBe(0);
    expect(parsed.compilation.filed).toEqual([]);

    // Evaluation row carries blockedHits/unblockedHits split for package-runner!
    const runtimeEval = parsed.evaluation.evaluations.find((row) => row.lesson === "w001-runtime");
    expect(runtimeEval.hitBreakdown).toEqual({ totalHits: 6, blockedHits: 5, unblockedHits: 1, unknownHits: 0 });
    expect(evaluationSummaryLines(parsed.evaluation).join("\n")).toContain("[blockedHits: 5, unblockedHits: 1]");

    // Regression escalation ranks w001 first (has unblockedHits: 1), dedups w003, caps w002, skips w004 & w005.
    expect(parsed.regressions.eligible).toBe(3);
    expect(parsed.regressions.filed).toHaveLength(1);
    expect(parsed.regressions.filed[0]).toMatchObject({
      lesson: "w001-runtime",
      board: "dotfiles",
      metric: "factory:package-runner",
      priority: "p2",
      postAdoptionFailures: 4,
      hitBreakdown: { totalHits: 6, blockedHits: 5, unblockedHits: 1, unknownHits: 0 },
    });
    expect(parsed.regressions.duplicates).toEqual([
      { lesson: "w003-dup-done", board: "dotfiles", metric: "factory:review-skipped", existingTask: "dotfiles-302", existingStatus: "done" },
    ]);
    expect(parsed.regressions.capped.map((c) => c.lesson)).toEqual(["w002-shell-edit"]);
    expect(parsed.regressions.skipped).toEqual([
      { lesson: "w004-good-kind", reason: "kind is good (not bad)" },
      { lesson: "w005-below-recurrence", reason: "post-adoption failures 2 < 3" },
    ]);

    const adds = calls().filter((args) => args[0] === "add");
    expect(adds).toHaveLength(1);
    const opt = (args, flag) => args[args.indexOf(flag) + 1];
    expect(adds[0][1]).toBe("Proposal: investigate Enforce uv and bun runtimes regression");
    expect(opt(adds[0], "--auto")).toBe("false");
    expect(opt(adds[0], "--priority")).toBe("p2");
    const body = opt(adds[0], "--body");
    expect(body).toContain("5 blockedHits at `$0`, 1 unblockedHits");
    expect(body).toContain("1 unblocked hit(s) executed without hook denial");
    expect(body).toContain("npm: npm test");
    expect(body).toContain("Regression-Key: regression-investigate:w001-runtime");
    // Unblocked sample appears before blocked samples so real bypasses are surfaced first.
    expect(body.indexOf("[sess-bbb | antigravity | npm | unblocked]")).toBeLessThan(body.indexOf("blocked]"));
  }, EVOLVE_TIMEOUT);

  test("fails closed when owning-board dedup listing fails and falls back cleanly without --register or --icebox", async () => {
    const scoresPath = join(scratch, "scores.jsonl");
    const lessonsDir = join(scratch, "lessons");
    mkdirSync(lessonsDir, { recursive: true });
    writeFileSync(scoresPath, "");
    writeFileSync(join(lessonsDir, "v001-dotfiles.md"), `---
id: v001-dotfiles
title: Verified dotfiles hook rule
kind: bad
status: verified
rule: Enforce dotfiles rule.
metric:
  tool: factory
  rule: package-runner
adopted: "2026-12-10T00:00:00Z"
---
`);
    writeFileSync(join(lessonsDir, "v002-lab.md"), `---
id: v002-lab
title: Verified lab rule
kind: bad
status: verified
rule: Enforce lab rule.
metric:
  tool: lab
  rule: missing-citation
adopted: "2026-12-10T00:00:00Z"
---
`);
    const fakeLab = join(scratch, "fake-lab-empty");
    writeFileSync(fakeLab, "#!/usr/bin/env bun\n");
    chmodSync(fakeLab, 0o755);

    // 1. Fail closed on dotfiles board ls failure: never files on dotfiles, still files on research-factory, exits 1.
    setEnv({
      CLAUDE_FACTORY_LAB_BIN: fakeLab,
      FAKE_BOARD_LS_FAIL_BOARD: "dotfiles",
      FAKE_BOARD_NO_REGISTER: "1",
      FAKE_BOARD_NO_ICEBOX: "1",
    });
    output.length = 0;
    expect(await run(["--evaluate", "--scores", scoresPath, "--lessons", lessonsDir, "--json"])).toBe(1);
    const parsed = JSON.parse(output[0]);
    expect(parsed.compilation.filed.map((f) => [f.lesson, f.board])).toEqual([["v002-lab", "research-factory"]]);
    expect(parsed.compilation.skipped).toContainEqual({ lesson: "v001-dotfiles", reason: "dedup check failed for board dotfiles" });
    expect(parsed.errors.some((err) => err.includes("compile: dotfiles:"))).toBe(true);
    // Verify --register fallback worked cleanly (first attempt with --register failed exit 2, second succeeded).
    const adds = calls().filter((args) => args[0] === "add");
    expect(adds).toHaveLength(2);
    expect(adds[0]).toContain("--register");
    expect(adds[1]).not.toContain("--register");
  }, EVOLVE_TIMEOUT);

  test("surfaces stale 30d+ routed tasks and >=3x post-decline refusal candidates with bounded deduplicated escalation", async () => {
    const now = Date.now();
    const daysAgo = (days) => new Date(now - days * 24 * 3_600_000).toISOString();
    const daysFromNow = (days) => new Date(now + days * 24 * 3_600_000).toISOString();
    const mkFeedback = (id, { about, source = "agent", title = `item ${id}`, reports = 1, createdDays = 45, reportedDays = createdDays, resolution } = {}) => ({
      id,
      title,
      status: resolution ? "done" : "open",
      created_at: daysAgo(createdDays),
      feedback: {
        about,
        source,
        signature: `sig-${id}`,
        reports,
        reporters: ["antigravity:a"],
        last_reported_at: daysAgo(reportedDays),
        ...(resolution ? { resolution } : {}),
      },
    });

    const feedbackTasks = [
      // Active board "agent-board": 2 stale open tasks (1 auto-cooled via ttl_cooled 10d ago, last real activity 45d ago; 1 untouched 34d)
      mkFeedback("bf-1", { about: "board", createdDays: 54, resolution: { kind: "routed", at: daysAgo(54), by: "t3:triage", task: "agent-board-112" } }),
      mkFeedback("bf-2", { about: "board", createdDays: 40, resolution: { kind: "routed", at: daysAgo(40), by: "t3:triage", task: "agent-board-200" } }),
      // Duplicate feedback item routed to the same stale owner agent-board-112 (must deduplicate!)
      mkFeedback("bf-3", { about: "board", createdDays: 35, resolution: { kind: "routed", at: daysAgo(35), by: "t3:triage", task: "agent-board-112" } }),
      // Active board "vps": 2 stale open tasks -> eligible, deferred by --max-stale 1
      mkFeedback("bf-4", { about: "storage", createdDays: 54, resolution: { kind: "routed", at: daysAgo(54), by: "t3:triage", task: "vps-61" } }),
      mkFeedback("bf-5", { about: "storage", createdDays: 42, resolution: { kind: "routed", at: daysAgo(42), by: "t3:triage", task: "vps-70" } }),
      // Active board "dotfiles": 2 stale open tasks -> already has open stale-triage proposal -> duplicate (does not consume cap!)
      mkFeedback("bf-6", { about: "factory", createdDays: 48, resolution: { kind: "routed", at: daysAgo(48), by: "t3:triage", task: "dotfiles-401" } }),
      mkFeedback("bf-7", { about: "factory", createdDays: 32, resolution: { kind: "routed", at: daysAgo(32), by: "t3:triage", task: "dotfiles-402" } }),
      // Active board "dotfiles": recently touched (6d ago) -> NOT stale!
      mkFeedback("bf-8", { about: "hooks", createdDays: 49, resolution: { kind: "routed", at: daysAgo(49), by: "t3:triage", task: "dotfiles-500" } }),
      // Active board "dotfiles": scheduled revisit with future not_before -> EXCLUDED!
      mkFeedback("bf-9", { about: "factory", createdDays: 50, resolution: { kind: "routed", at: daysAgo(50), by: "t3:triage", task: "dotfiles-501" } }),
      // Paused board "t3code" -> EXCLUDED!
      mkFeedback("bf-10", { about: "t3", createdDays: 50, resolution: { kind: "routed", at: daysAgo(50), by: "t3:triage", task: "t3code-128" } }),
      // Closed board "codex-commit" -> EXCLUDED!
      mkFeedback("bf-11", { about: "other", createdDays: 50, resolution: { kind: "routed", at: daysAgo(50), by: "t3:triage", task: "codex-commit-9" } }),
      // Non-open status "doing" -> EXCLUDED!
      mkFeedback("bf-12", { about: "board", createdDays: 50, resolution: { kind: "routed", at: daysAgo(50), by: "t3:triage", task: "agent-board-999" } }),

      // Recurring declined refusal-clarity candidates:
      // 1. board-feedback-1513: 6 total, 5 post-decline (hooks -> dotfiles) -> filed!
      mkFeedback("board-feedback-1513", {
        about: "hooks",
        source: "capture",
        title: "guard-pr-merge blocks gh pr merge after cd with $TMPDIR variable",
        reports: 6,
        createdDays: 24,
        reportedDays: 2,
        resolution: { kind: "declined", at: daysAgo(23), by: "triage", reason: "Working as intended: pass -R OWNER/REPO <N> instead of cd $TMPDIR." },
      }),
      // 2. board-feedback-1791: 61 total, 59 post-decline (hooks -> dotfiles, >= 10 -> p2!) -> filed!
      mkFeedback("board-feedback-1791", {
        about: "hooks",
        source: "capture",
        title: "guard-main-checkout blocks git -C commit using a shell variable path",
        reports: 61,
        createdDays: 6,
        reportedDays: 1,
        resolution: { kind: "declined", at: daysAgo(5), by: "triage", reason: "Working as intended: use a literal worktree path." },
      }),
      // 3. board-feedback-1363: 4 total, 3 post-decline (hooks -> dotfiles) -> capped by --max-clarity 2!
      mkFeedback("board-feedback-1363", {
        about: "hooks",
        source: "agent",
        title: "guard-asks pre-tool hook blocks read-only `board ask list`",
        reports: 4,
        createdDays: 34,
        reportedDays: 2,
        resolution: { kind: "declined", at: daysAgo(33), by: "triage", reason: "Use `board asks` instead of `board ask list`." },
      }),
      // 4. board-feedback-1716: 8 total, 7 post-decline -> already tracked by closed clarity proposal -> duplicate (does not consume cap!)
      mkFeedback("board-feedback-1716", {
        about: "hooks",
        source: "capture",
        title: "guard-pr-merge blocks acp-mcp-call before merge",
        reports: 8,
        createdDays: 10,
        reportedDays: 1,
        resolution: { kind: "declined", at: daysAgo(9), by: "triage", reason: "Run unwatch separately." },
      }),
      // 5. board-feedback-1769: 4 total, but first post-decline note says "(4 reports)" -> only 1 post-decline -> NOT flagged!
      mkFeedback("board-feedback-1769", {
        about: "board",
        source: "agent",
        title: "invalid_transition on unaccepted proposal",
        reports: 4,
        createdDays: 6,
        reportedDays: 2,
        resolution: { kind: "declined", at: daysAgo(5), by: "triage", reason: "Working as intended." },
      }),
      // 6. board-feedback-1554: server signal (not an agent refusal) -> NOT flagged!
      mkFeedback("board-feedback-1554", {
        about: "board",
        source: "signal",
        title: "board: research-factory had 9 agent drops",
        reports: 26,
        createdDays: 10,
        reportedDays: 1,
        resolution: { kind: "declined", at: daysAgo(9), by: "triage", reason: "Intentional migration." },
      }),
    ];

    const fakeShow = {
      "agent-board-112": {
        board: "agent-board",
        status: "open",
        title: "Let agents look up peer T3 thread",
        created_at: daysAgo(54),
        cooled_at: daysAgo(10),
        updated_at: daysAgo(10),
        history: [
          { type: "task_created", at: daysAgo(54), actor: "t3:a", payload: {} },
          { type: "task_updated", at: daysAgo(45), actor: "t3:a", payload: { fields: ["rank"] } },
          { type: "task_updated", at: daysAgo(10), actor: "server", payload: { cause: "ttl_cooled", last_activity_at: daysAgo(45) } },
        ],
      },
      "agent-board-200": { board: "agent-board", status: "open", title: "Second stale agent-board task", updated_at: daysAgo(34) },
      "agent-board-999": { board: "agent-board", status: "doing", title: "In progress task", updated_at: daysAgo(40) },
      "vps-61": { board: "vps", status: "open", title: "Cut svps Ansible rollout time", updated_at: daysAgo(54) },
      "vps-70": { board: "vps", status: "open", title: "Second stale vps task", updated_at: daysAgo(40) },
      "dotfiles-401": { board: "dotfiles", status: "open", title: "First stale dotfiles task", updated_at: daysAgo(48) },
      "dotfiles-402": { board: "dotfiles", status: "open", title: "Second stale dotfiles task", updated_at: daysAgo(32) },
      "dotfiles-500": { board: "dotfiles", status: "open", title: "Recently updated dotfiles task", cooled_at: daysAgo(9), updated_at: daysAgo(6) },
      "dotfiles-501": { board: "dotfiles", status: "open", title: "Deferred revisit task", updated_at: daysAgo(50), not_before: daysFromNow(14) },
      "t3code-128": { board: "t3code", status: "open", title: "Paused board task", updated_at: daysAgo(50) },
      "codex-commit-9": { board: "codex-commit", status: "open", title: "Closed board task", updated_at: daysAgo(50) },
      "board-feedback-1513": {
        board: "board-feedback",
        status: "done",
        notes: [
          { kind: "feedback", at: daysAgo(20), text: "reported again (2 reports): cd $TMPDIR" },
          { kind: "feedback", at: daysAgo(15), text: "reported again (3 reports): cd $TMPDIR" },
          { kind: "feedback", at: daysAgo(10), text: "reported again (4 reports): cd $TMPDIR" },
          { kind: "feedback", at: daysAgo(5), text: "reported again (5 reports): cd $TMPDIR" },
          { kind: "feedback", at: daysAgo(2), text: "reported again (6 reports): cd $TMPDIR" },
        ],
      },
      "board-feedback-1791": {
        board: "board-feedback",
        status: "done",
        notes: [
          { kind: "feedback", at: daysAgo(5.5), text: "reported again (2 reports): pre-decline" },
          { kind: "feedback", at: daysAgo(4), text: "reported again (3 reports): post-decline" },
          { kind: "feedback", at: daysAgo(1), text: "reported again (61 reports): post-decline coalesced" },
        ],
      },
      "board-feedback-1363": {
        board: "board-feedback",
        status: "done",
        notes: [
          { kind: "feedback", at: daysAgo(20), text: "reported again (2 reports): board ask list" },
          { kind: "feedback", at: daysAgo(10), text: "reported again (3 reports): board ask list" },
          { kind: "feedback", at: daysAgo(2), text: "reported again (4 reports): board ask list" },
        ],
      },
      "board-feedback-1716": {
        board: "board-feedback",
        status: "done",
        notes: [{ kind: "feedback", at: daysAgo(5), text: "reported again (2 reports): post-decline" }],
      },
      "board-feedback-1769": {
        board: "board-feedback",
        status: "done",
        notes: [{ kind: "feedback", at: daysAgo(2), text: "reported again (4 reports): single post-decline report" }],
      },
    };

    setEnv({
      FAKE_BOARD_LS: JSON.stringify(feedbackTasks),
      FAKE_BOARD_OWNERS: JSON.stringify(fakeShow),
      FAKE_BOARD_BOARDS: JSON.stringify([
        { slug: "agent-board", status: "active" },
        { slug: "dotfiles", status: "active" },
        { slug: "vps", status: "active" },
        { slug: "t3code", status: "paused" },
        { slug: "codex-commit", status: "closed" },
      ]),
      FAKE_BOARD_LS_BY_BOARD: JSON.stringify({
        "agent-board": [],
        vps: [],
        dotfiles: [
          // Existing open stale-triage proposal for dotfiles must deduplicate without consuming --max-stale!
          { id: "dotfiles-880", title: "Proposal: triage stale routed tasks", status: "open", body: "Hygiene-Key: stale-routed:dotfiles\nHygiene-Week: 2026-W50" },
          // Existing done clarity proposal for board-feedback-1716 must deduplicate without consuming --max-clarity!
          { id: "dotfiles-881", title: "Proposal: clarify hooks refusal", status: "done", body: "Clarity-Key: refusal-clarity:board-feedback-1716\nFeedback-ID: board-feedback-1716" },
          // Unrelated feature task mentioning board-feedback-1363 as an example in its body must NOT suppress board-feedback-1363!
          { id: "dotfiles-1260", title: "Add recurring-decline refusal hint surfacing", status: "doing", body: "Example: board-feedback-1363 and board-feedback-1513." },
        ],
      }),
    });

    // 1. Live escalation run with --stale-threshold 2 --max-stale 1 --max-clarity 2
    output.length = 0;
    expect(await run(["--days", "7", "--escalate", "--stale-threshold", "2", "--max-stale", "1", "--max-clarity", "2", "--json"])).toBe(0);
    const parsed = JSON.parse(output[0]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.totals.staleRouted).toBe(6);
    expect(parsed.staleRouted.map((item) => item.task)).toEqual([
      "vps-61",
      "dotfiles-401",
      "agent-board-112",
      "vps-70",
      "agent-board-200",
      "dotfiles-402",
    ]);
    // agent-board-112 merges both routed feedback items bf-1 and bf-3 and ignores ttl_cooled!
    const ab112 = parsed.staleRouted.find((item) => item.task === "agent-board-112");
    expect(ab112.feedbackIds.sort()).toEqual(["bf-1", "bf-3"]);
    expect(ab112.idleDays).toBeGreaterThanOrEqual(44);

    // Recurring declined candidates exclude board-feedback-1769 (1 post-decline) and board-feedback-1554 (signal).
    expect(parsed.totals.recurringDeclined).toBe(4);
    expect(parsed.recurringDeclined.map((item) => [item.id, item.postDeclineReports])).toEqual([
      ["board-feedback-1791", 59],
      ["board-feedback-1716", 7],
      ["board-feedback-1513", 5],
      ["board-feedback-1363", 3],
    ]);

    // Stale escalation: vps (2, oldest 54d) filed; dotfiles deduplicated by dotfiles-880; agent-board capped by --max-stale 1.
    expect(parsed.hygiene.stale.eligible).toBe(3);
    expect(parsed.hygiene.stale.filed.map((f) => [f.board, f.count, f.priority])).toEqual([["vps", 2, "p3"]]);
    expect(parsed.hygiene.stale.duplicates).toEqual([
      { board: "dotfiles", count: 2, existingTask: "dotfiles-880", existingStatus: "open" },
    ]);
    expect(parsed.hygiene.stale.capped.map((c) => c.board)).toEqual(["agent-board"]);

    // Clarity escalation: 1791 (p2, 59x) and 1513 (p3, 5x) filed; 1716 deduplicated by dotfiles-881; 1363 capped by --max-clarity 2.
    expect(parsed.hygiene.clarity.eligible).toBe(4);
    expect(parsed.hygiene.clarity.filed.map((f) => [f.id, f.board, f.priority, f.postDeclineReports])).toEqual([
      ["board-feedback-1791", "dotfiles", "p2", 59],
      ["board-feedback-1513", "dotfiles", "p3", 5],
    ]);
    expect(parsed.hygiene.clarity.duplicates.map((d) => [d.id, d.existingTask, d.existingStatus])).toEqual([
      ["board-feedback-1716", "dotfiles-881", "done"],
    ]);
    expect(parsed.hygiene.clarity.capped.map((c) => c.id)).toEqual(["board-feedback-1363"]);

    // Verify exact `board add` calls use --auto false and include Hygiene-Key / Clarity-Key metadata.
    const adds = calls().filter((args) => args[0] === "add");
    expect(adds).toHaveLength(3);
    const opt = (args, flag) => args[args.indexOf(flag) + 1];
    expect(opt(adds[0], "--board")).toBe("vps");
    expect(opt(adds[0], "--auto")).toBe("false");
    expect(opt(adds[0], "--body")).toContain("Hygiene-Key: stale-routed:vps");
    expect(opt(adds[0], "--body")).toContain("vps-61");
    expect(opt(adds[1], "--board")).toBe("dotfiles");
    expect(opt(adds[1], "--priority")).toBe("p2");
    expect(opt(adds[1], "--auto")).toBe("false");
    expect(opt(adds[1], "--body")).toContain("Clarity-Key: refusal-clarity:board-feedback-1791");
    expect(opt(adds[2], "--board")).toBe("dotfiles");
    expect(opt(adds[2], "--priority")).toBe("p3");
    expect(opt(adds[2], "--body")).toContain("Clarity-Key: refusal-clarity:board-feedback-1513");

    // 2. --dry-run prints Markdown summary sections and makes zero `board add` calls.
    const addsBeforeDryRun = calls().filter((args) => args[0] === "add").length;
    output.length = 0;
    expect(await run(["--days", "7", "--escalate", "--dry-run", "--stale-threshold", "2", "--max-stale", "1", "--max-clarity", "2"])).toBe(0);
    expect(calls().filter((args) => args[0] === "add").length).toBe(addsBeforeDryRun);
    const text = output.join("\n");
    expect(text).toContain("Stale routed feedback (>= 30d open & untouched): 6 task(s) across 3 board(s)");
    expect(text).toContain("- vps-61 [vps, storage] open");
    expect(text).toContain("Refusal-message clarity candidates (declined, >= 3x post-decline): 4 item(s)");
    expect(text).toContain("- board-feedback-1513 [hooks] 5 post-decline (6 total):");
    expect(text).toContain("Stale routed-feedback escalation (>= 2 tasks/board >= 30d): 3 board(s) eligible (1 would file, 1 duplicate, 1 capped; limit 1)");
    expect(text).toContain("Refusal-message clarity escalation (>= 3x post-decline): 4 candidate(s) eligible (2 would file, 1 duplicate, 1 capped; limit 2)");

    // 3. Fail closed when `board boards --json` fails: zero `board add` calls and exits 1.
    setEnv({ FAKE_BOARD_BOARDS_FAIL: "1" });
    output.length = 0;
    expect(await run(["--days", "7", "--escalate", "--stale-threshold", "2", "--json"])).toBe(1);
    const failedBoards = JSON.parse(output[0]);
    expect(failedBoards.hygiene.stale.filed).toEqual([]);
    expect(failedBoards.hygiene.clarity.filed).toEqual([]);
    expect(failedBoards.hygiene.stale.skipped.every((s) => s.reason === "board statuses unavailable")).toBe(true);
    expect(calls().filter((args) => args[0] === "add").length).toBe(addsBeforeDryRun);

    // 4. Fail closed when `board ls` fails for one target board (dotfiles): never files on dotfiles, still files on vps, exits 1.
    setEnv({ FAKE_BOARD_BOARDS_FAIL: undefined, FAKE_BOARD_LS_FAIL_BOARD: "dotfiles" });
    output.length = 0;
    expect(await run(["--days", "7", "--escalate", "--stale-threshold", "2", "--max-stale", "1", "--json"])).toBe(1);
    const failedLs = JSON.parse(output[0]);
    expect(failedLs.hygiene.stale.filed.map((f) => f.board)).toEqual(["vps"]);
    expect(failedLs.hygiene.clarity.filed).toEqual([]);
    expect(failedLs.hygiene.clarity.skipped.every((s) => s.reason === "dedup check failed for board dotfiles")).toBe(true);
    expect(failedLs.errors.some((err) => err.includes("hygiene: dotfiles:"))).toBe(true);

    // 5. Custom --stale-days and --recurring-decline without --escalate/--evaluate preserve effective thresholds in Markdown and JSON output.
    setEnv({ FAKE_BOARD_LS_FAIL_BOARD: undefined });
    output.length = 0;
    expect(await run(["--days", "7", "--stale-days", "45", "--recurring-decline", "5"])).toBe(0);
    const customText = output.join("\n");
    expect(customText).toContain("Stale routed feedback (>= 45d open & untouched): 3 task(s) across 3 board(s)");
    expect(customText).toContain("Refusal-message clarity candidates (declined, >= 5x post-decline): 3 item(s)");
    expect(customText).not.toContain(">= 30d");
    expect(customText).not.toContain(">= 3x");

    // 6. Cross-week 7-day closed-proposal cooldown works end-to-end with --fields filtering:
    //    - vps has a closed prior-week stale proposal updated 2d ago -> deduplicated within 7d cooldown!
    //    - agent-board has a closed prior-week stale proposal updated 10d ago -> outside 7d cooldown -> filed!
    const priorWeek = isoWeek(now - 14 * 24 * 3_600_000);
    setEnv({
      FAKE_BOARD_LS_BY_BOARD: JSON.stringify({
        vps: [
          {
            id: "vps-901",
            title: "Proposal: triage 2 stale routed feedback tasks on vps",
            status: "done",
            body: `Hygiene-Key: stale-routed:vps\nHygiene-Week: ${priorWeek}`,
            created_at: daysAgo(5),
            updated_at: daysAgo(2),
          },
        ],
        "agent-board": [
          {
            id: "agent-board-901",
            title: "Proposal: triage 2 stale routed feedback tasks on agent-board",
            status: "done",
            body: `Hygiene-Key: stale-routed:agent-board\nHygiene-Week: ${priorWeek}`,
            created_at: daysAgo(12),
            updated_at: daysAgo(10),
          },
        ],
        dotfiles: [
          { id: "dotfiles-880", title: "Proposal: triage stale routed tasks", status: "open", body: "Hygiene-Key: stale-routed:dotfiles\nHygiene-Week: 2026-W50" },
        ],
      }),
    });
    output.length = 0;
    expect(await run(["--days", "7", "--escalate", "--stale-threshold", "2", "--max-stale", "2", "--max-clarity", "0", "--json"])).toBe(0);
    const cooldownResult = JSON.parse(output[0]);
    expect(cooldownResult.errors).toEqual([]);
    expect(cooldownResult.hygiene.stale.duplicates).toContainEqual({
      board: "vps",
      count: 2,
      existingTask: "vps-901",
      existingStatus: "done",
    });
    expect(cooldownResult.hygiene.stale.filed.map((f) => f.board)).toEqual(["agent-board"]);
    const boardLsCalls = calls().filter((args) => args[0] === "ls" && args.includes("--fields"));
    expect(boardLsCalls.length).toBeGreaterThan(0);
    for (const args of boardLsCalls) {
      const fields = args[args.indexOf("--fields") + 1].split(",");
      expect(fields).toContain("created_at");
      expect(fields).toContain("updated_at");
    }
  }, EVOLVE_TIMEOUT);

  test("retries transient read errors on show/boards and connect-only errors on add, never ambiguous post-send timeouts", async () => {
    const now = Date.now();
    const daysAgo = (d) => new Date(now - d * 24 * 3_600_000).toISOString();
    const attemptLog = join(scratch, "retry-attempts.jsonl");
    writeFileSync(attemptLog, "");
    const attemptCounts = () => {
      const out = {};
      for (const line of readFileSync(attemptLog, "utf8").split("\n").filter(Boolean)) {
        const key = JSON.parse(line);
        out[key] = (out[key] ?? 0) + 1;
      }
      return out;
    };
    const fbTasks = [
      {
        id: "bf-routed",
        title: "routed stale",
        status: "done",
        created_at: daysAgo(45),
        feedback: {
          about: "board",
          source: "agent",
          signature: "sig-routed",
          reports: 1,
          reporters: ["a"],
          last_reported_at: daysAgo(45),
          resolution: { kind: "routed", at: daysAgo(45), by: "t3:triage", task: "dotfiles-10" },
        },
      },
      {
        id: "bf-declined",
        title: "declined recurring",
        status: "done",
        created_at: daysAgo(15),
        feedback: {
          about: "hooks",
          source: "agent",
          signature: "sig-declined",
          reports: 5,
          reporters: ["a"],
          last_reported_at: daysAgo(1),
          resolution: { kind: "declined", at: daysAgo(10), by: "t3:triage", reason: "use uv run" },
        },
      },
    ];
    const flakyBoard = join(scratch, "flaky-evolve-board");
    writeFileSync(flakyBoard, `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const key = args[0] === "add"
  ? "add:" + (opt("--board") ?? "") + ":" + args[1] + (args.includes("--register") ? ":reg" : "")
  : args.join(" ");
appendFileSync(${JSON.stringify(attemptLog)}, JSON.stringify(key) + "\\n");
const attempt = readFileSync(${JSON.stringify(attemptLog)}, "utf8").split("\\n").filter(Boolean).filter((line) => JSON.parse(line) === key).length;

if (args[0] === "ls") {
  const board = opt("--board");
  if (board === "board-feedback") {
    console.log(${JSON.stringify(JSON.stringify(fbTasks))});
    process.exit(0);
  }
  console.log("[]");
  process.exit(0);
}
if (args[0] === "show") {
  if (attempt === 1) {
    console.error("board: error: server answered 502 Bad Gateway");
    process.exit(1);
  }
  if (args[1] === "dotfiles-10") {
    console.log(JSON.stringify({ task: { id: "dotfiles-10", status: "open", board: "dotfiles", created_at: ${JSON.stringify(daysAgo(45))}, updated_at: ${JSON.stringify(daysAgo(40))} }, notes: [], history: [] }));
    process.exit(0);
  }
  if (args[1] === "bf-declined") {
    console.log(JSON.stringify({
      task: { id: "bf-declined", status: "done" },
      notes: [
        { kind: "feedback", at: ${JSON.stringify(daysAgo(8))}, text: "reported again (2 reports): hit" },
        { kind: "feedback", at: ${JSON.stringify(daysAgo(4))}, text: "reported again (3 reports): hit" },
        { kind: "feedback", at: ${JSON.stringify(daysAgo(2))}, text: "reported again (4 reports): hit" },
        { kind: "feedback", at: ${JSON.stringify(daysAgo(1))}, text: "reported again (5 reports): hit" },
      ],
      history: [],
    }));
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] === "boards") {
  const mode = process.env.FLAKY_BOARDS_MODE ?? "once";
  if (mode === "once" && attempt === 1) {
    console.error("board: HTTP 503 Service Unavailable");
    process.exit(1);
  }
  if (mode === "fail-next" && attempt === Number(process.env.FLAKY_BOARDS_FAIL_AT ?? "0")) {
    console.error("board: HTTP/1.1 504 Gateway Timeout");
    process.exit(1);
  }
  console.log(JSON.stringify([
    { slug: "dotfiles", status: "active", repos: ["github.com/syz51/dotfiles"] },
    { slug: "t3code", status: "active", repos: ["github.com/syz51/t3code"] },
  ]));
  process.exit(0);
}
if (args[0] === "add") {
  const mode = process.env.FLAKY_ADD_MODE ?? "connect";
  if (mode === "connect" && attempt === 1) {
    console.error("board: board server unreachable: client error (Connect): operation timed out");
    process.exit(1);
  }
  if (mode === "ambiguous") {
    console.error("board: board server did not answer within 20s: check with a read whether this change took effect before you repeat it: operation timed out");
    process.exit(1);
  }
  console.log(JSON.stringify({ id: (opt("--board") ?? "dotfiles") + "-999", title: args[1], status: "open" }));
  process.exit(0);
}
process.exit(2);
`);
    chmodSync(flakyBoard, 0o755);
    setEnv({ CLAUDE_FACTORY_BOARD: flakyBoard, CLAUDE_FACTORY_BOARD_RETRY_MS: "0,0", FLAKY_ADD_MODE: "connect", FLAKY_BOARDS_MODE: "once" });

    // 1. evolve run with --escalate: show (owners + declinedNotes), boards (loadBoardStatuses),
    //    and hygiene board add all recover from transient read / connect errors.
    output.length = 0;
    expect(await run(["--days", "7", "--escalate", "--stale-threshold", "1", "--max-stale", "1", "--max-clarity", "1", "--json"])).toBe(0);
    const evolved = JSON.parse(output[0]);
    expect(evolved.errors).toEqual([]);
    expect(evolved.hygiene.stale.filed).toHaveLength(1);
    expect(evolved.hygiene.clarity.filed).toHaveLength(1);
    let counts = attemptCounts();
    expect(counts["show dotfiles-10 --json"]).toBe(2);
    expect(counts["show bf-declined --json"]).toBe(2);
    expect(counts["boards --json"]).toBe(2);
    const hygieneAddKeys = Object.keys(counts).filter((k) => k.startsWith("add:dotfiles:"));
    expect(hygieneAddKeys).toHaveLength(2);
    for (const k of hygieneAddKeys) expect(counts[k]).toBe(2);

    // 2. Ambiguous post-send timeout in hygiene addProposal is NEVER retried (1 attempt only).
    writeFileSync(attemptLog, "");
    setEnv({ FLAKY_ADD_MODE: "ambiguous" });
    const ambHygiene = await escalateFeedbackHygiene({
      staleRouted: [{ id: "bf-a", task: "t3code-1", board: "t3code", about: "board", title: "x", status: "open", ageDays: 40, idleDays: 40 }],
      boardStatuses: new Map([["t3code", "active"]]),
      staleThreshold: 1,
      maxStale: 1,
      maxClarity: 0,
      now,
    });
    expect(ambHygiene.stale.filed).toEqual([]);
    expect(ambHygiene.errors).toEqual([expect.stringContaining("check with a read whether this change took effect")]);
    counts = attemptCounts();
    const ambHygieneKey = Object.keys(counts).find((k) => k.startsWith("add:t3code:"));
    expect(counts[ambHygieneKey]).toBe(1);

    // 3. fileCompilationTasks and fileRegressionTasks: transient `board boards` 504 + `board add`
    //    connect failure recover cleanly, while ambiguous post-send timeout on `board add` is never retried.
    const lessonsDir = join(scratch, "retry-lessons");
    mkdirSync(lessonsDir, { recursive: true });
    writeFileSync(join(lessonsDir, "c1.md"), `---
id: c1-compile
title: Enforce oxlint no-raw-sql
kind: bad
status: verified
scope: instruction
rule: Never interpolate SQL.
repo: github.com/syz51/t3code
metric:
  tool: oxlint
  rule: no-raw-sql
adopted: "2026-12-01T00:00:00Z"
---
`);
    writeFileSync(join(lessonsDir, "r1.md"), `---
id: r1-regress
title: Regressed rule
kind: bad
status: adopted
scope: instruction
rule: Avoid bad pattern.
repo: github.com/syz51/t3code
metric:
  tool: oxlint
  rule: bad-pattern
adopted: "2026-12-01T00:00:00Z"
---
`);
    const evaluation = {
      evaluations: [
        { lesson: "c1-compile", verdict: "improved", metric: "oxlint:no-raw-sql", before: { n: 10, positives: 5, rate: 0.5 }, after: { n: 10, positives: 0, rate: 0 } },
        { lesson: "r1-regress", verdict: "worse", metric: "oxlint:bad-pattern", before: { n: 10, positives: 1, rate: 0.1 }, after: { n: 10, positives: 5, rate: 0.5 } },
      ],
    };

    // Compile: boards fails on call #1 -> retries on #2; add fails once on connect -> retries and succeeds.
    writeFileSync(attemptLog, "");
    setEnv({ FLAKY_BOARDS_MODE: "fail-next", FLAKY_BOARDS_FAIL_AT: "1", FLAKY_ADD_MODE: "connect" });
    const compiled = await fileCompilationTasks({ evaluation, scoresPath: join(scratch, "no-scores.jsonl"), lessonsDir });
    expect(compiled.errors).toEqual([]);
    expect(compiled.filed).toHaveLength(1);
    expect(compiled.filed[0].board).toBe("t3code");
    counts = attemptCounts();
    expect(counts["boards --json"]).toBe(2);
    const compileAddKey = Object.keys(counts).find((k) => k.startsWith("add:t3code:Compile "));
    expect(counts[compileAddKey]).toBe(2);

    // Regression: boards fails on call #3 -> retries on #4; add fails once on connect -> retries and succeeds.
    setEnv({ FLAKY_BOARDS_MODE: "fail-next", FLAKY_BOARDS_FAIL_AT: "3", FLAKY_ADD_MODE: "connect" });
    const regressed = await fileRegressionTasks({ evaluation, scoresPath: join(scratch, "no-scores.jsonl"), lessonsDir });
    expect(regressed.errors).toEqual([]);
    expect(regressed.filed).toHaveLength(1);
    expect(regressed.filed[0].board).toBe("t3code");
    counts = attemptCounts();
    expect(counts["boards --json"]).toBe(4);
    const regressAddKey = Object.keys(counts).find((k) => k.startsWith("add:t3code:Proposal: "));
    expect(counts[regressAddKey]).toBe(2);

    // Ambiguous post-send timeout on compile & regression board add is NEVER retried.
    writeFileSync(attemptLog, "");
    setEnv({ FLAKY_BOARDS_MODE: "none", FLAKY_ADD_MODE: "ambiguous" });
    const ambCompile = await fileCompilationTasks({ evaluation, scoresPath: join(scratch, "no-scores.jsonl"), lessonsDir });
    expect(ambCompile.filed).toEqual([]);
    expect(ambCompile.errors).toEqual([expect.stringContaining("check with a read whether this change took effect")]);
    const ambRegress = await fileRegressionTasks({ evaluation, scoresPath: join(scratch, "no-scores.jsonl"), lessonsDir });
    expect(ambRegress.filed).toEqual([]);
    expect(ambRegress.errors).toEqual([expect.stringContaining("check with a read whether this change took effect")]);
    counts = attemptCounts();
    expect(counts[Object.keys(counts).find((k) => k.startsWith("add:t3code:Compile "))]).toBe(1);
    expect(counts[Object.keys(counts).find((k) => k.startsWith("add:t3code:Proposal: "))]).toBe(1);
  }, EVOLVE_TIMEOUT);
});

describe("compile helpers and safety rails", () => {
  test("parses frontmatter with nested maps, lists, booleans, and opt-out flags", () => {
    const lesson = parseLessonFrontmatter(`---
id: l099-custom
title: "Compile: enforce custom rule"
status: verified
deterministic: false
tags:
  - hooks
  - budget
compile:
  board: fleet-hub
  target: rules/check.blood
  predicate: blood
metric:
  tool: fleet-hub
  rule: custom-check
---

Body text.
`, { file: "l099-custom.md" });
    expect(lesson).toMatchObject({
      id: "l099-custom",
      title: "Compile: enforce custom rule",
      status: "verified",
      deterministic: false,
      tags: ["hooks", "budget"],
      compile: { board: "fleet-hub", target: "rules/check.blood", predicate: "blood" },
      metric: { tool: "fleet-hub", rule: "custom-check" },
      file: "l099-custom.md",
      body: "Body text.",
    });
    // Explicit deterministic: false overrides compile block.
    expect(classifyDeterministicPredicate(lesson).deterministic).toBe(false);
    expect(resolveOwningBoard(lesson)).toEqual({ board: "fleet-hub", targetHint: "rules/check.blood" });
  });

  test("dedup token boundaries avoid partial-ID collisions and catch dropped compilation tasks", () => {
    const candidate = { lessonId: "l001", metric: "factory:package-runner" };
    expect(findExistingCompilationTask([
      { id: "dotfiles-1", title: "Compile l0010 into $0 hook", status: "done", body: "Compile-Key: stage3-compile:l0010" },
    ], candidate)).toBeNull();
    const dropped = { id: "dotfiles-2", title: "Stage 3 compile l001", status: "dropped", body: "Retire prose rule for l001." };
    expect(findExistingCompilationTask([dropped], candidate)).toBe(dropped);
    const sameRule = { id: "dotfiles-3", title: "Compile package-runner into $0 hook", status: "done", body: "Metric: factory:package-runner" };
    expect(findExistingCompilationTask([sameRule], { lessonId: "l099-other", metric: "factory:package-runner" })).toBe(sameRule);
    expect(compileKey("l001")).toBe("stage3-compile:l001");
  });

  test("COMPILE_INTENT matches $0 manual tasks regardless of leading boundary and rejects unrelated text", () => {
    expect(COMPILE_INTENT.test("Add $0 hook for l002-runtime-uv-bun")).toBe(true);
    expect(COMPILE_INTENT.test("$0 hook for l002-runtime-uv-bun")).toBe(true);
    expect(COMPILE_INTENT.test("Add `$0` check for l002-runtime-uv-bun")).toBe(true);
    expect(COMPILE_INTENT.test("Enforce l002-runtime-uv-bun at $0.")).toBe(true);
    expect(COMPILE_INTENT.test("Fix l002-runtime-uv-bun parser edge case")).toBe(false);
    expect(COMPILE_INTENT.test("Reduce cost to $0.50 for l002-runtime-uv-bun")).toBe(false);
    expect(COMPILE_INTENT.test("Check $00 token in l002-runtime-uv-bun")).toBe(false);
    expect(COMPILE_INTENT.test("Inspect foo$0 variable in l002-runtime-uv-bun")).toBe(false);
    expect(COMPILE_INTENT.test("Shell $$0 expansion in l002-runtime-uv-bun")).toBe(false);

    const candidate = { lessonId: "l002-runtime-uv-bun", metric: "factory:package-runner" };
    const manualZeroDollar = {
      id: "dotfiles-4",
      title: "Add $0 hook for l002-runtime-uv-bun",
      status: "open",
      body: "Enforce uv run and bun via pre-tool hook.",
    };
    const unrelated = {
      id: "dotfiles-5",
      title: "Update docs for l002-runtime-uv-bun",
      status: "open",
      body: "Clarify wording and keep cost under $0.50.",
    };
    expect(findExistingCompilationTask([unrelated], candidate)).toBeNull();
    expect(findExistingCompilationTask([unrelated, manualZeroDollar], candidate)).toBe(manualZeroDollar);
  });

  test("factory propose remains strictly prose-only (never allows hooks or code edits)", () => {
    expect(proposeAllowedPath("gemini/GEMINI.md")).toBe(true);
    expect(proposeAllowedPath("agents/hooks/guard-runtimes.js")).toBe(false);
    expect(proposeAllowedPath("agents/factory/evolve/compile.js")).toBe(false);
  });

  test("buildCompilationTask and compilationSummaryLines produce bounded structured output", () => {
    const { candidates } = selectCompilationCandidates({
      lessons: [{
        id: "l002-runtime-uv-bun",
        file: "l002-runtime-uv-bun.md",
        title: "Enforce uv and bun",
        status: "verified",
        rule: "Use uv run and bun.",
        metric: { tool: "factory", rule: "package-runner" },
      }],
    });
    expect(candidates).toHaveLength(1);
    const spec = buildCompilationTask(candidates[0]);
    expect(spec.title.length).toBeLessThanOrEqual(72);
    expect(spec.body.length).toBeLessThanOrEqual(4000);
    expect(spec.body).toContain("Compile-Key: stage3-compile:l002-runtime-uv-bun");
    expect(spec.body).toContain("globalContextBudget.json");
    expect(spec.body).not.toContain("Sweep legacy exemplars");
    expect(spec.body).not.toContain("legacy_count <= baseline");
    expect(spec.accept).toContain("same PR");
    expect(spec.accept).not.toContain("legacy_count <= baseline");
    expect(compilationSummaryLines({ dryRun: false, maxTasks: 3, eligible: 1, filed: [], duplicates: [], capped: [] }))
      .toEqual(["Stage 3 compilation candidates: 1 eligible (0 filed, 0 duplicate, 0 capped; limit 3)"]);
  });

  test("buildCompilationTask requires legacy-exemplar sweep or count-ratchet for code-pattern targets and omits it for pure session hooks", () => {
    const codeTools = [
      { tool: "clippy", rule: "disallowed-methods", board: "agent-board" },
      { tool: "oxlint", rule: "no-restricted-imports", board: "t3code" },
      { tool: "eslint", rule: "no-restricted-syntax", board: "t3code" },
      { tool: "ruff", rule: "banned-api", board: "investment" },
      { tool: "ast-grep", rule: "no-raw-sql", board: "t3code" },
      { tool: "checker", rule: "no-legacy-client", board: "dotfiles" },
    ];

    for (const { tool, rule, board } of codeTools) {
      const { candidates } = selectCompilationCandidates({
        lessons: [{
          id: `c-${tool}`,
          file: `c-${tool}.md`,
          title: `Ban legacy ${tool} pattern`,
          status: "verified",
          board,
          rule: `Prefer canonical API over legacy ${tool} pattern.`,
          metric: { tool, rule },
        }],
      });
      expect(candidates, tool).toHaveLength(1);
      expect(resolveLegacySweep(candidates[0]).required, tool).toBe(true);
      const spec = buildCompilationTask(candidates[0]);
      expect(spec.body.length, tool).toBeLessThanOrEqual(4000);
      expect(spec.body, tool).toContain("clippy.toml");
      expect(spec.body, tool).toContain("oxlint");
      expect(spec.body, tool).toContain(`Sweep legacy exemplars in \`${board}\``);
      expect(spec.body, tool).toContain("legacy_count <= baseline");
      expect(spec.body, tool).toContain("3. Compress or retire the superseded prose rule");
      expect(spec.body, tool).toContain(`Compile-Key: stage3-compile:c-${tool}`);
      expect(spec.body, tool).toContain(`Lesson-ID: c-${tool}`);
      expect(spec.body, tool).toContain(`Metric: ${tool}:${rule}`);
      expect(spec.accept, tool).toContain(`Migrated legacy exemplars in ${board} to the canonical pattern or pinned a monotonic count-ratchet (legacy_count <= baseline, ratcheted to 0 and removed once clean)`);
      // Dedup metadata and regression separation remain intact.
      expect(findExistingCompilationTask([{ id: `${board}-1`, status: "open", title: spec.title, body: spec.body }], candidates[0])?.id).toBe(`${board}-1`);
      expect(findExistingRegressionTask([{ id: `${board}-1`, status: "open", title: spec.title, body: spec.body }], candidates[0])).toBeNull();
    }

    // Pure session/hook targets (including explicit agents/hooks target and hook/shell predicates) omit the sweep step.
    const hookLessons = [
      { id: "h-detector", status: "verified", metric: { tool: "factory", rule: "force-push" } },
      { id: "h-explicit-hook", status: "verified", compile: { board: "dotfiles", target: "agents/hooks/guard-shell.js" }, metric: { tool: "factory", rule: "shell-file-edit" } },
      { id: "h-lint-named-hook", status: "verified", compile: { board: "dotfiles", target: "agents/hooks/guard-lint-flags.js" }, metric: { tool: "factory", rule: "package-runner" } },
      { id: "h-predicate-hook", status: "verified", compile: { board: "dotfiles", predicate: "hook", target: "guard-custom.js" } },
      { id: "h-predicate-shell", status: "verified", compile: { board: "dotfiles", predicate: "shell", target: "pre-tool-check.sh" } },
      { id: "h-lab", status: "verified", metric: { tool: "lab", rule: "missing-citation" } },
      { id: "h-blood", status: "verified", metric: { tool: "fleet-hub", rule: "stale-heartbeat" } },
    ];
    for (const lesson of hookLessons) {
      const { candidates } = selectCompilationCandidates({ lessons: [lesson] });
      expect(candidates, lesson.id).toHaveLength(1);
      expect(resolveLegacySweep(candidates[0]).required, lesson.id).toBe(false);
      const spec = buildCompilationTask(candidates[0]);
      expect(spec.body, lesson.id).not.toContain("Sweep legacy exemplars");
      expect(spec.body, lesson.id).not.toContain("legacy_count <= baseline");
      expect(spec.body, lesson.id).toContain("2. Compress or retire the superseded prose rule");
      expect(spec.accept, lesson.id).not.toContain("legacy_count <= baseline");
    }

    // Explicit code-pattern target on a factory metric (e.g. clippy.toml or custom script) enables sweep.
    const customTargetLesson = parseLessonFrontmatter(`---
id: c-explicit-clippy
title: Disallow blocking std::fs in async paths
status: verified
rule: Use async filesystem helpers instead of blocking std::fs calls.
compile:
  board: agent-board
  target: clippy.toml disallowed-methods
  sweep: "migrate blocking std::fs calls under crates/board/src/daemon/"
metric:
  tool: factory
  rule: package-runner
---
`, { file: "c-explicit-clippy.md" });
    expect(customTargetLesson.compile.sweep).toBe("migrate blocking std::fs calls under crates/board/src/daemon/");
    const customCand = selectCompilationCandidates({ lessons: [customTargetLesson] }).candidates[0];
    expect(resolveLegacySweep(customCand)).toMatchObject({
      required: true,
      mode: "custom",
      hint: "migrate blocking std::fs calls under crates/board/src/daemon/",
    });
    const customSpec = buildCompilationTask(customCand);
    expect(customSpec.body).toContain("Scope: migrate blocking std::fs calls under crates/board/src/daemon/.");
    expect(customSpec.accept).toContain("legacy_count <= baseline");

    // Frontmatter compile.sweep overrides: true opts in a session hook; false opts out an oxlint rule; ratchet/migrate modes work.
    const optInHook = parseLessonFrontmatter(`---
id: h-opt-in
status: verified
rule: Migrate old config entries.
compile:
  sweep: true
metric:
  tool: factory
  rule: package-runner
---
`, { file: "h-opt-in.md" });
    const optInCand = selectCompilationCandidates({ lessons: [optInHook] }).candidates[0];
    expect(resolveLegacySweep(optInCand).required).toBe(true);
    expect(buildCompilationTask(optInCand).body).toContain("Sweep legacy exemplars");

    const optOutLint = parseLessonFrontmatter(`---
id: c-opt-out
status: verified
board: t3code
rule: New rule with no legacy exemplars.
compile:
  sweep: false
metric:
  tool: oxlint
  rule: no-new-pattern
---
`, { file: "c-opt-out.md" });
    const optOutCand = selectCompilationCandidates({ lessons: [optOutLint] }).candidates[0];
    expect(resolveLegacySweep(optOutCand).required).toBe(false);
    expect(buildCompilationTask(optOutCand).body).not.toContain("Sweep legacy exemplars");
    expect(buildCompilationTask(optOutCand).accept).not.toContain("legacy_count <= baseline");

    const ratchetMode = selectCompilationCandidates({
      lessons: [{
        id: "c-ratchet",
        status: "verified",
        board: "t3code",
        compile: { sweep: "ratchet" },
        metric: { tool: "oxlint", rule: "no-raw-sql" },
      }],
    }).candidates[0];
    expect(resolveLegacySweep(ratchetMode)).toMatchObject({ required: true, mode: "ratchet" });
    expect(buildCompilationTask(ratchetMode).body).toContain("Preferred mode: monotonic count-ratchet.");

    const migrateMode = selectCompilationCandidates({
      lessons: [{
        id: "c-migrate",
        status: "verified",
        board: "t3code",
        compile: { target: "scripts/check-legacy-sql.ts", sweep: "migrate" },
      }],
    }).candidates[0];
    expect(resolveLegacySweep(migrateMode)).toMatchObject({ required: true, mode: "migrate" });
    expect(buildCompilationTask(migrateMode).body).toContain("Preferred mode: migrate existing legacy occurrences directly.");

    const scriptChecker = selectCompilationCandidates({
      lessons: [{
        id: "c-script-checker",
        status: "verified",
        board: "t3code",
        compile: { target: "scripts/check-legacy-sql.ts" },
      }],
    }).candidates[0];
    expect(resolveLegacySweep(scriptChecker).required).toBe(true);
    expect(buildCompilationTask(scriptChecker).body).toContain("Sweep legacy exemplars in `t3code`");

    // Oversized prose rule still stays <= 4,000 chars while preserving sweep instructions AND dedup metadata.
    const hugeLesson = {
      id: "c-huge-body",
      file: "c-huge-body.md",
      title: "Huge code rule",
      status: "verified",
      board: "t3code",
      rule: "Legacy pattern guidance. ".repeat(200),
      metric: { tool: "oxlint", rule: "no-restricted-syntax" },
    };
    const hugeCand = selectCompilationCandidates({ lessons: [hugeLesson] }).candidates[0];
    const hugeSpec = buildCompilationTask(hugeCand);
    expect(hugeSpec.body.length).toBeLessThanOrEqual(4000);
    expect(hugeSpec.body).toContain("Sweep legacy exemplars in `t3code`");
    expect(hugeSpec.body).toContain("legacy_count <= baseline");
    expect(hugeSpec.body).toContain("Compile-Key: stage3-compile:c-huge-body");
    expect(hugeSpec.body).toContain("Lesson-ID: c-huge-body");
    expect(hugeSpec.body).toContain("Metric: oxlint:no-restricted-syntax");
    expect(findExistingCompilationTask([{ id: "t3code-99", status: "open", title: hugeSpec.title, body: hugeSpec.body }], hugeCand)?.id).toBe("t3code-99");
  });

  test("regression helpers keep compile and regression keys disjoint and summarize blocked-only vs unblocked hits", () => {
    const candidate = { lessonId: "l002-runtime-uv-bun", metric: "factory:package-runner" };
    const regTask = {
      id: "dotfiles-401",
      title: "Proposal: investigate runtime regression",
      status: "open",
      body: "Regression-Key: regression-investigate:l002-runtime-uv-bun\nLesson-ID: l002-runtime-uv-bun",
    };
    const compileTask = {
      id: "dotfiles-402",
      title: "Compile l002-runtime-uv-bun into $0 hook",
      status: "done",
      body: "Compile-Key: stage3-compile:l002-runtime-uv-bun\nLesson-ID: l002-runtime-uv-bun",
    };
    // Regression tasks never block future Stage 3 compilation tasks, and vice versa.
    expect(findExistingCompilationTask([regTask], candidate)).toBeNull();
    expect(findExistingRegressionTask([compileTask], candidate)).toBeNull();
    expect(findExistingRegressionTask([regTask], candidate)).toBe(regTask);
    expect(regressionKey("l002-runtime-uv-bun")).toBe("regression-investigate:l002-runtime-uv-bun");
    expect(REGRESSION_INTENT.test("Investigate verdict: worse regression")).toBe(true);

    // Blocked-only breakdown generates muscle-memory triage signal instead of bypass alarm.
    const { candidates } = selectRegressionCandidates({
      lessons: [{
        id: "l002-runtime-uv-bun",
        file: "l002-runtime-uv-bun.md",
        title: "Enforce uv and bun",
        kind: "bad",
        status: "adopted",
        adopted: "2026-12-25T00:00:00Z",
        rule: "Use uv run and bun.",
        metric: { tool: "factory", rule: "package-runner" },
      }],
      evaluations: [{
        lesson: "l002-runtime-uv-bun",
        metric: "factory:package-runner",
        verdict: "worse",
        before: { n: 100, positives: 1, rate: 0.01 },
        after: { n: 50, positives: 4, rate: 0.08 },
        p_lower: 1.0,
      }],
      records: [
        { sessionId: "s1", startedAt: "2026-12-26T00:00:00Z", detectors: { "package-runner": { verdict: "fail", hits: [{ tool: "python3", blocked: true, evidence: "python3: python3 x.py" }] } } },
        { sessionId: "s2", startedAt: "2026-12-27T00:00:00Z", detectors: { "package-runner": { verdict: "fail", hits: [{ tool: "python3", blocked: true, evidence: "python3: python3 y.py" }] } } },
        { sessionId: "s3", startedAt: "2026-12-28T00:00:00Z", detectors: { "package-runner": { verdict: "fail", hits: [{ tool: "python3", blocked: true, evidence: "python3: python3 z.py" }] } } },
      ],
    });
    expect(candidates).toHaveLength(1);
    const spec = buildRegressionTask(candidates[0]);
    expect(spec.title).toStartWith("Proposal: investigate ");
    expect(spec.body).toContain("3 blockedHits at `$0`, 0 unblockedHits");
    expect(spec.body).toContain("muscle-memory friction rather than an unblocked bypass");
    expect(regressionSummaryLines({
      dryRun: true,
      maxTasks: 3,
      eligible: 1,
      filed: [{ lesson: "l002-runtime-uv-bun", board: "dotfiles", beforeRate: 0.01, afterRate: 0.08, postAdoptionFailures: 4, title: spec.title, dryRun: true, hitBreakdown: { blockedHits: 3, unblockedHits: 0 } }],
      duplicates: [],
      capped: [],
    })).toEqual([
      "Regression investigation proposals (verdict: worse): 1 eligible (1 would file, 0 duplicate, 0 capped; limit 3)",
      `- Would file [dotfiles] l002-runtime-uv-bun (1.0% -> 8.0%, 4 fails, blockedHits: 3, unblockedHits: 0): ${spec.title}`,
    ]);
    expect(summarizeDetectorHits([], "package-runner")).toMatchObject({ failingSessions: 0, blockedHits: 0, unblockedHits: 0 });
  });

  test("seeded dotfiles/lessons/*.md files all have valid frontmatter, metric definitions, and ISO adopted timestamps", () => {
    const lessons = loadLessons(DEFAULT_LESSONS_DIR);
    const ids = lessons.map((lesson) => lesson.id);
    expect(lessons.length).toBeGreaterThanOrEqual(6);
    for (const requiredRule of ["untracked-work", "package-runner", "shell-file-edit", "review-skipped", "force-push", "ai-attribution"]) {
      expect(lessons.some((lesson) => lesson.metric?.tool === "factory" && lesson.metric?.rule === requiredRule), requiredRule).toBe(true);
    }
    expect(new Set(ids).size).toBe(ids.length);
    for (const lesson of lessons) {
      expect(typeof lesson.title).toBe("string");
      expect(lesson.title.length).toBeGreaterThan(0);
      expect(["bad", "good"]).toContain(lesson.kind);
      expect(["adopted", "verified", "retired", "observed"]).toContain(lesson.status);
      expect(typeof lesson.rule).toBe("string");
      expect(lesson.rule.length).toBeGreaterThan(0);
      expect(typeof lesson.metric?.tool).toBe("string");
      expect(typeof lesson.metric?.rule).toBe("string");
      expect(Number.isNaN(Date.parse(lesson.adopted ?? "")), lesson.id).toBe(false);
    }
  });
});

describe("feedback hygiene (staleRouted and recurringDeclined)", () => {
  const daysBefore = (days) => new Date(NOW - days * 24 * 3_600_000).toISOString();
  const daysAfter = (days) => new Date(NOW + days * 24 * 3_600_000).toISOString();

  test("staleRouted detects >=30d open untouched tasks and excludes paused/closed boards, future/recent not_before, and non-open tasks", () => {
    const tasks = [
      item("s1", { about: "board", created: 45 * 24, resolution: resolved("routed", 45 * 24, "agent-board-10") }),
      item("s2", { about: "board", created: 30 * 24, resolution: resolved("routed", 30 * 24, "agent-board-11") }),
      item("s3", { about: "board", created: 40 * 24, resolution: resolved("routed", 40 * 24, "agent-board-12") }),
      item("s4", { about: "board", created: 40 * 24, resolution: resolved("routed", 40 * 24, "agent-board-13") }),
      item("s5", { about: "board", created: 50 * 24, resolution: resolved("routed", 50 * 24, "agent-board-14") }),
      item("s6", { about: "board", created: 70 * 24, resolution: resolved("routed", 70 * 24, "agent-board-15") }),
      item("s7", { about: "hooks", created: 50 * 24, resolution: resolved("routed", 50 * 24, "t3code-10") }),
      item("s8", { about: "hooks", created: 50 * 24, resolution: resolved("routed", 50 * 24, "codex-commit-10") }),
      item("s9", { about: "hooks", created: 50 * 24, resolution: resolved("routed", 50 * 24, "dotfiles-10") }),
    ];
    const ownerStates = new Map([
      // 45d untouched, active board -> INCLUDED
      ["agent-board-10", { status: "open", board: "agent-board", updatedAt: daysBefore(45), title: "Old task" }],
      // Exact 30d boundary, active board -> INCLUDED
      ["agent-board-11", { status: "open", board: "agent-board", updatedAt: daysBefore(30), title: "Boundary task" }],
      // 29d untouched -> EXCLUDED (< 30d)
      ["agent-board-12", { status: "open", board: "agent-board", updatedAt: daysBefore(29), title: "Not quite stale" }],
      // Future not_before revisit -> EXCLUDED
      ["agent-board-13", { status: "open", board: "agent-board", updatedAt: daysBefore(40), notBefore: daysAfter(7), title: "Future revisit" }],
      // Past not_before only 10d ago (effective idle = 10d < 30d) -> EXCLUDED
      ["agent-board-14", { status: "open", board: "agent-board", updatedAt: daysBefore(50), notBefore: daysBefore(10), title: "Recently un-deferred" }],
      // Past not_before 35d ago (effective idle = 35d >= 30d) -> INCLUDED
      ["agent-board-15", { status: "open", board: "agent-board", updatedAt: daysBefore(70), notBefore: daysBefore(35), title: "Expired revisit" }],
      // Paused board -> EXCLUDED
      ["t3code-10", { status: "open", board: "t3code", updatedAt: daysBefore(50), title: "Paused board task" }],
      // Closed board -> EXCLUDED
      ["codex-commit-10", { status: "open", board: "codex-commit", updatedAt: daysBefore(50), title: "Closed board task" }],
      // Non-open status (blocked) -> EXCLUDED
      ["dotfiles-10", { status: "blocked", board: "dotfiles", updatedAt: daysBefore(50), title: "Blocked task" }],
    ]);
    const boardStatuses = new Map([
      ["agent-board", "active"],
      ["dotfiles", "active"],
      ["t3code", "paused"],
      ["codex-commit", "closed"],
    ]);

    const res = report(tasks, ownerStates, { days: 7, now: NOW, setups: SETUPS, boardStatuses });
    expect(res.totals.staleRouted).toBe(3);
    expect(res.staleRouted.map((entry) => [entry.task, entry.idleDays])).toEqual([
      ["agent-board-10", 45],
      ["agent-board-15", 35],
      ["agent-board-11", 30],
    ]);
    expect(res.setups.find((s) => s.id === "board").staleRouted.map((e) => e.task)).toEqual([
      "agent-board-10",
      "agent-board-15",
      "agent-board-11",
    ]);
    expect(res.setups.find((s) => s.id === "hooks").staleRouted).toEqual([]);

    // Custom thresholds on report() flow into summaryLines() even without result.hygiene.
    const custom = report(
      [
        item("c1", { about: "board", created: 50 * 24, resolution: resolved("routed", 50 * 24, "agent-board-10") }),
        item("c2", { about: "hooks", reports: 7, created: 100, reported: 12, resolution: resolved("declined", 72) }),
      ],
      ownerStates,
      { days: 7, now: NOW, setups: SETUPS, boardStatuses, staleDays: 45, recurringDeclineThreshold: 5 },
    );
    expect(custom.staleDays).toBe(45);
    expect(custom.recurringDeclineThreshold).toBe(5);
    const customLines = summaryLines(custom).join("\n");
    expect(customLines).toContain("Stale routed feedback (>= 45d open & untouched): 1 task(s) across 1 board(s)");
    expect(customLines).toContain("Refusal-message clarity candidates (declined, >= 5x post-decline): 1 item(s)");
  });

  test("extractLastActivityAt ignores ttl_cooled server housekeeping but respects later real edits", () => {
    const cooledOnly = extractLastActivityAt({
      task: { status: "open", created_at: daysBefore(54), cooled_at: daysBefore(24), updated_at: daysBefore(24) },
      history: [
        { type: "task_created", at: daysBefore(54), actor: "user", payload: {} },
        { type: "note_added", at: daysBefore(40), actor: "t3:a", payload: {} },
        { type: "task_updated", at: daysBefore(24), actor: "server", payload: { cause: "ttl_cooled", last_activity_at: daysBefore(40) } },
      ],
    });
    expect(cooledOnly).toBe(daysBefore(40));

    const editedAfterCooling = extractLastActivityAt({
      task: { status: "open", created_at: daysBefore(54), cooled_at: daysBefore(10), updated_at: daysBefore(6) },
      history: [
        { type: "task_updated", at: daysBefore(10), actor: "server", payload: { cause: "ttl_cooled", last_activity_at: daysBefore(40) } },
        { type: "task_updated", at: daysBefore(6), actor: "t3:b", payload: { fields: ["body"] } },
      ],
    });
    expect(editedAfterCooling).toBe(daysBefore(6));
  });

  test("countPostDeclineReports handles exact notes, coalesced counts, pre-decline reports, and fallback", () => {
    const declinedAt = daysBefore(10);
    const baseTask = (reports, extra = {}) => ({
      id: "bf-test",
      feedback: {
        about: "hooks",
        source: "agent",
        reports,
        last_reported_at: daysBefore(1),
        resolution: { kind: "declined", at: declinedAt },
        ...extra,
      },
    });
    // 4 total, first post-decline note is (2 reports) -> 3 post-decline
    expect(countPostDeclineReports(baseTask(4), [
      { kind: "feedback", at: daysBefore(8), text: "reported again (2 reports): x" },
      { kind: "feedback", at: daysBefore(4), text: "reported again (3 reports): x" },
      { kind: "feedback", at: daysBefore(1), text: "reported again (4 reports): x" },
    ])).toBe(3);
    // 61 total, pre-decline note (2 reports), first post-decline note (3 reports) -> 59 post-decline
    expect(countPostDeclineReports(baseTask(61), [
      { kind: "feedback", at: daysBefore(11), text: "reported again (2 reports): pre" },
      { kind: "feedback", at: daysBefore(9), text: "reported again (3 reports): post" },
    ])).toBe(59);
    // 4 total, only 1 post-decline note saying (4 reports) -> 1 post-decline
    expect(countPostDeclineReports(baseTask(4), [
      { kind: "feedback", at: daysBefore(1), text: "reported again (4 reports): x" },
    ])).toBe(1);
    // Fallback without notes -> reports - 1
    expect(countPostDeclineReports(baseTask(4), null)).toBe(3);
    expect(countPostDeclineReports(baseTask(3), null)).toBe(2);
    // Explicit override
    expect(countPostDeclineReports(baseTask(5, { post_decline_reports: 1 }), null)).toBe(1);
  });

  test("stale and clarity dedup helpers enforce weekly cooldown, open-proposal dedup, and strict token boundaries", () => {
    const week = isoWeek(NOW);
    expect(week).toBe("2026-W46");
    expect(staleHygieneKey("dotfiles")).toBe("stale-routed:dotfiles");
    expect(clarityHygieneKey("board-feedback-1363")).toBe("refusal-clarity:board-feedback-1363");

    // Open stale proposal always deduplicates even from an older week.
    const oldOpen = { id: "dotfiles-1", status: "open", body: "Hygiene-Key: stale-routed:dotfiles\nHygiene-Week: 2026-W40", created_at: daysBefore(40) };
    expect(findExistingStaleProposal([oldOpen], "dotfiles", { now: NOW })).toBe(oldOpen);
    // Closed stale proposal from same week deduplicates.
    const sameWeekDone = { id: "dotfiles-2", status: "done", body: `Hygiene-Key: stale-routed:dotfiles\nHygiene-Week: ${week}`, created_at: daysBefore(2) };
    expect(findExistingStaleProposal([sameWeekDone], "dotfiles", { now: NOW })).toBe(sameWeekDone);
    // Closed stale proposal from prior week within 7d cooldown still deduplicates.
    const priorWeekCooldownDone = { id: "dotfiles-2b", status: "done", body: "Hygiene-Key: stale-routed:dotfiles\nHygiene-Week: 2026-W45", created_at: daysBefore(4), updated_at: daysBefore(2) };
    expect(findExistingStaleProposal([priorWeekCooldownDone], "dotfiles", { now: NOW })).toBe(priorWeekCooldownDone);
    // Closed stale proposal from an earlier week outside cooldown allows a fresh weekly proposal.
    const oldDone = { id: "dotfiles-3", status: "done", body: "Hygiene-Key: stale-routed:dotfiles\nHygiene-Week: 2026-W40", created_at: daysBefore(40), updated_at: daysBefore(39) };
    expect(findExistingStaleProposal([oldDone], "dotfiles", { now: NOW })).toBeNull();

    // Clarity dedup avoids partial ID collisions and body-only mentions in feature tasks.
    const candidate = { id: "board-feedback-136", about: "hooks", title: "x", reports: 5, postDeclineReports: 4, declinedAt: daysBefore(10), lastReportedAt: daysBefore(1) };
    const partial = { id: "dotfiles-4", status: "done", title: "Proposal: clarify refusal for board-feedback-1363", body: "Clarity-Key: refusal-clarity:board-feedback-1363" };
    const bodyMention = { id: "dotfiles-5", status: "doing", title: "Add refusal surfacing to evolve", body: "For example board-feedback-136 keeps firing." };
    const manualTitle = { id: "dotfiles-6", status: "open", title: "Clarify refusal message for board-feedback-136", body: "Update guard." };
    expect(findExistingClarityProposal([partial, bodyMention], candidate)).toBeNull();
    expect(findExistingClarityProposal([partial, bodyMention, manualTitle], candidate)).toBe(manualTitle);

    const { eligible, belowThreshold } = groupStaleRoutedByBoard([
      { task: "a-1", board: "a", idleDays: 40, ageDays: 45, id: "f1", about: "board" },
      { task: "a-2", board: "a", idleDays: 31, ageDays: 35, id: "f2", about: "board" },
      { task: "b-1", board: "b", idleDays: 50, ageDays: 50, id: "f3", about: "hooks" },
    ], { threshold: 2 });
    expect(eligible.map((g) => g.board)).toEqual(["a"]);
    expect(belowThreshold.map((g) => g.board)).toEqual(["b"]);

    const staleSpec = buildStaleRoutedProposal(eligible[0], { staleDays: 30, now: NOW });
    expect(staleSpec.title).toStartWith("Proposal: triage 2 stale routed feedback tasks on a");
    expect(staleSpec.body).toContain("Hygiene-Key: stale-routed:a");
    expect(staleSpec.body).toContain(`Hygiene-Week: ${week}`);

    const claritySpec = buildClarityProposal(candidate);
    expect(claritySpec.title).toStartWith("Proposal: clarify hooks refusal for ");
    expect(claritySpec.priority).toBe("p3");
    expect(claritySpec.body).toContain("Clarity-Key: refusal-clarity:board-feedback-136");
    expect(hygieneSummaryLines({
      dryRun: true,
      staleDays: 30,
      staleThreshold: 5,
      recurringDeclineThreshold: 3,
      maxStale: 2,
      maxClarity: 3,
      stale: { eligible: 1, filed: [{ board: "a", count: 6, oldestIdleDays: 45, title: staleSpec.title, dryRun: true }], duplicates: [], capped: [] },
      clarity: { eligible: 1, filed: [{ id: "board-feedback-136", board: "dotfiles", postDeclineReports: 4, title: claritySpec.title, dryRun: true }], duplicates: [], capped: [] },
    })).toEqual([
      "Stale routed-feedback escalation (>= 5 tasks/board >= 30d): 1 board(s) eligible (1 would file, 0 duplicate, 0 capped; limit 2)",
      `- Would file [a] (6 stale, oldest 45d): ${staleSpec.title}`,
      "Refusal-message clarity escalation (>= 3x post-decline): 1 candidate(s) eligible (1 would file, 0 duplicate, 0 capped; limit 3)",
      `- Would file [dotfiles] board-feedback-136 (4 post-decline): ${claritySpec.title}`,
    ]);
  });
});
