// `evolve`: how the feedback loop moved, per setup. Triage resolves feedback items within
// minutes (routed, duplicate, forwarded, declined or fixed) and closes them, so open feedback no
// longer shows the loop's health; this reads every item's `feedback` record from the
// feedback board, and each routed item's owner task, and reports per setup what came in,
// what waits for triage or for its owner, stale routed tasks, recurring post-decline
// refusal-clarity candidates, and what got fixed or came back.
// A failed `board` call is reported and makes the command exit 1; the report then holds
// what did work.
import { parseArgs } from "node:util";
import { BODY_LIST_LIMIT, BODY_LIST_MAX_PAGES, call, FEEDBACK_BOARD, listTasks } from "../board/cli.js";
import { clip } from "../lib/proposal.js";
import { loadSetups } from "../setups/cli.js";
import {
  compilationSummaryLines,
  DEFAULT_MAX_COMPILE_TASKS,
  DEFAULT_MAX_REGRESSION_TASKS,
  DEFAULT_RECURRENCE_THRESHOLD,
  fileCompilationTasks,
  fileRegressionTasks,
  regressionSummaryLines,
} from "./compile.js";
import { DEFAULT_LESSONS_DIR, evaluateLessons, evaluationSummaryLines } from "./evaluate.js";
import {
  boardFromTaskId,
  countPostDeclineReports,
  DEFAULT_MAX_CLARITY_TASKS,
  DEFAULT_MAX_STALE_TASKS,
  DEFAULT_RECURRING_DECLINE_THRESHOLD,
  DEFAULT_STALE_DAYS,
  DEFAULT_STALE_ESCALATE_THRESHOLD,
  escalateFeedbackHygiene,
  extractLastActivityAt,
  hygieneSummaryLines,
  INACTIVE_BOARD_STATUSES,
} from "./hygiene.js";

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js evolve [options]

Reports the feedback loop per setup: items and reports in the window, untriaged items,
routed items whose owner task is still open, stale routed tasks (>= ${DEFAULT_STALE_DAYS}d open & untouched),
items fixed, recurrences, declined items that kept getting reports, and refusal-message
clarity candidates (>= ${DEFAULT_RECURRING_DECLINE_THRESHOLD}x post-decline). With --evaluate, also runs \`lab evaluate\`
on scores.jsonl and tracked dotfiles/lessons/*.md for statistical before/after verdicts
and files bounded, deduplicated Stage 3 compilation, regression, and feedback hygiene
proposals on owning boards.

  --days N              window in days (default 7)
  --stale-days N        days open & untouched before a routed task is stale (default ${DEFAULT_STALE_DAYS})
  --stale-threshold N   min stale routed tasks per board to file a cleanup proposal (default ${DEFAULT_STALE_ESCALATE_THRESHOLD})
  --recurring-decline N min post-decline reports to flag a refusal-clarity candidate (default ${DEFAULT_RECURRING_DECLINE_THRESHOLD})
  --max-stale N         max weekly stale-routed triage proposals per run (default ${DEFAULT_MAX_STALE_TASKS}; 0 disables)
  --max-clarity N       max refusal-message clarity proposals per run (default ${DEFAULT_MAX_CLARITY_TASKS}; 0 disables)
  --escalate            file bounded feedback hygiene proposals without running --evaluate
  --evaluate            run statistical lesson evaluation via \`lab evaluate\` and auto-file tasks
  --scores PATH         scores.jsonl path for --evaluate (default state/scores.jsonl)
  --lessons DIR         lessons directory for --evaluate (default ${DEFAULT_LESSONS_DIR})
  --min-sessions N      minimum sessions per side for --evaluate (default 10)
  --max-compile N       max Stage 3 compilation tasks to file per run (default ${DEFAULT_MAX_COMPILE_TASKS}; 0 disables)
  --max-regressions N   max verdict:worse regression investigation proposals per run (default ${DEFAULT_MAX_REGRESSION_TASKS}; 0 disables)
  --recurrence N        post-adoption failing sessions to trigger Stage 3 or regression escalation (default ${DEFAULT_RECURRENCE_THRESHOLD})
  --dry-run             report compilation, regression, and hygiene proposal candidates without filing tasks
  --json                print the report as JSON
  --help`;

const CLOSED = new Set(["done", "dropped"]);
const SOURCES = ["agent", "capture", "signal"];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Triage runs within minutes; an item older than this without a resolution was missed.
const UNTRIAGED_AFTER = HOUR;
// Owner / declined tasks looked up at once.
const LOOKUPS = 8;
const MAX_HIGHLIGHT_ITEMS = 10;

const string = (value) => typeof value === "string";
const time = (value) => (string(value) ? Date.parse(value) : NaN);

// The board's tasks, checked: every task needs id, title and status, and a `feedback`
// record, when present, its fields as the server writes them. Tasks filed before the
// server kept feedback records have none and are only counted.
export function checkTasks(tasks) {
  if (!Array.isArray(tasks)) throw new Error("board ls: expected a list of tasks");
  for (const task of tasks) {
    if (![task?.id, task?.title, task?.status].every(string)) throw new Error("board ls: expected tasks with id, title and status");
    const feedback = task.feedback;
    if (feedback === undefined || feedback === null) continue;
    const resolution = feedback.resolution;
    const valid = string(feedback.about) && string(feedback.source) && Number.isInteger(feedback.reports) && !Number.isNaN(time(feedback.last_reported_at))
      && (resolution === undefined || resolution === null || (string(resolution.kind) && !Number.isNaN(time(resolution.at))))
      && (feedback.recurs === undefined || feedback.recurs === null || string(feedback.recurs));
    if (!valid) throw new Error(`board ls: ${task.id} has an unreadable feedback record`);
  }
  return tasks;
}

// Each owner task's status, activity timestamp, board, and deferral metadata, by id; a
// failed lookup is an error and leaves its owner unknown.
async function owners(ids, errors) {
  const found = new Map();
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const detail = await call(["show", id, "--json"], { retry: "read" });
        if (!string(detail?.task?.status)) throw new Error(`board show ${id}: expected a task with a status`);
        found.set(id, {
          status: detail.task.status,
          updatedAt: detail.task.updated_at,
          createdAt: detail.task.created_at ?? null,
          lastActivityAt: extractLastActivityAt(detail),
          notBefore: detail.task.not_before ?? null,
          cooledAt: detail.task.cooled_at ?? null,
          board: string(detail.task.board) ? detail.task.board : boardFromTaskId(id),
          title: string(detail.task.title) ? detail.task.title : null,
        });
      } catch (error) {
        errors.push(error.message);
      }
    }
  };
  await Promise.all(Array.from({ length: LOOKUPS }, worker));
  return found;
}

// Notes for declined feedback items reported again with enough total reports to potentially
// meet the post-decline threshold, so post-decline counts are exact.
async function declinedNotes(ids, errors) {
  const found = new Map();
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const detail = await call(["show", id, "--json"], { retry: "read" });
        found.set(id, Array.isArray(detail?.notes) ? detail.notes : []);
      } catch (error) {
        errors.push(error.message);
      }
    }
  };
  await Promise.all(Array.from({ length: LOOKUPS }, worker));
  return found;
}

async function loadBoardStatuses(errors) {
  try {
    const boards = await call(["boards", "--json"], { retry: "read" });
    if (!Array.isArray(boards)) throw new Error("board boards: expected a list of boards");
    const map = new Map();
    for (const board of boards) {
      if (string(board?.slug)) map.set(board.slug, string(board.status) ? board.status : "active");
    }
    return map;
  } catch (error) {
    errors.push(`board boards: ${error.message}`);
    return null;
  }
}

function setupOwnerBoard(setup) {
  const board = setup?.owner?.board;
  if (!string(board) || !board.trim() || board === "<project>") return null;
  return board.trim();
}

// The report for tasks on the feedback board, given their routed owners' states.
// Window counts (items, reports, sources, recurrences, declined items reported again, fixed)
// cover items active in the last `days`; fixed counts routed items whose owner task was done
// in the window and items resolved `fixed` (fixed directly) in the window; untriaged,
// routed-open, and stale-routed items count at any age, since they are what still waits.
export function report(
  tasks,
  ownerStates,
  {
    days,
    now = Date.now(),
    setups = [],
    boardStatuses = null,
    declinedDetails = null,
    staleDays = DEFAULT_STALE_DAYS,
    recurringDeclineThreshold = DEFAULT_RECURRING_DECLINE_THRESHOLD,
  },
) {
  const since = now - days * DAY;
  const titles = new Map(setups.map((setup) => [setup.id, setup.title]));
  const ownerBoardsBySetup = new Map(setups.map((setup) => [setup.id, setupOwnerBoard(setup)]));
  const rows = new Map();
  const row = (about) => {
    if (!rows.has(about)) {
      rows.set(about, {
        id: about,
        title: titles.get(about) ?? null,
        items: 0,
        reports: 0,
        sources: Object.fromEntries(SOURCES.map((source) => [source, 0])),
        untriaged: [],
        routedOpen: [],
        staleRouted: [],
        fixed: 0,
        recurrences: 0,
        declinedWithReports: [],
        recurringDeclined: [],
      });
    }
    return rows.get(about);
  };

  const staleByTask = new Map();
  const staleBySetupTask = new Map();
  const recurringDeclinedAll = [];
  let legacy = 0;

  for (const task of tasks) {
    const feedback = task.feedback;
    if (!feedback) {
      legacy += 1;
      continue;
    }
    const resolution = feedback.resolution ?? null;
    const lastReported = time(feedback.last_reported_at);
    const active = Math.max(time(task.created_at) || 0, lastReported, resolution ? time(resolution.at) : 0) >= since;
    const entry = row(feedback.about);
    // Fixed by the triager directly: it counts as fixed when resolved in the window.
    if (resolution?.kind === "fixed" && time(resolution.at) >= since) entry.fixed += 1;
    if (active) {
      entry.items += 1;
      entry.reports += feedback.reports;
      entry.sources[feedback.source] = (entry.sources[feedback.source] ?? 0) + 1;
      if (feedback.recurs) entry.recurrences += 1;
      if (resolution?.kind === "declined" && lastReported > time(resolution.at) && lastReported >= since) {
        entry.declinedWithReports.push({ id: task.id, reports: feedback.reports });
        // Server signals (e.g., orphan-storm alerts) are not agent-facing CLI/hook refusals.
        if (feedback.source !== "signal") {
          const notes = declinedDetails instanceof Map && declinedDetails.has(task.id) ? declinedDetails.get(task.id) : null;
          const postDeclineReports = countPostDeclineReports(task, notes);
          if (postDeclineReports >= recurringDeclineThreshold) {
            const candidate = {
              id: task.id,
              about: feedback.about,
              source: feedback.source,
              title: task.title,
              reports: feedback.reports,
              postDeclineReports,
              declinedAt: resolution.at,
              lastReportedAt: feedback.last_reported_at,
              reason: string(resolution.reason) && resolution.reason.trim() ? resolution.reason.trim() : null,
              ownerBoard: ownerBoardsBySetup.get(feedback.about) ?? null,
              candidateKind: "refusal-message-clarity",
            };
            entry.recurringDeclined.push(candidate);
            recurringDeclinedAll.push(candidate);
          }
        }
      }
    }
    const created = time(task.created_at);
    if (!resolution && !CLOSED.has(task.status) && now - created > UNTRIAGED_AFTER) {
      entry.untriaged.push({ id: task.id, ageHours: Math.floor((now - created) / HOUR) });
    }
    if (resolution?.kind === "routed" && resolution.task) {
      const owner = ownerStates.get(resolution.task);
      if (!owner) continue;
      const ageDays = Math.floor((now - time(resolution.at)) / DAY);
      if (!CLOSED.has(owner.status)) {
        entry.routedOpen.push({ id: task.id, task: resolution.task, status: owner.status, ageDays });

        // Stale routed-feedback hygiene: unstarted (`open`) owner tasks untouched >= staleDays,
        // excluding paused/closed boards and intentional `not_before` scheduled revisits.
        if (owner.status === "open") {
          const board = (string(owner.board) && owner.board.trim()) || boardFromTaskId(resolution.task);
          const boardStatus = owner.boardStatus ?? (board && boardStatuses instanceof Map ? boardStatuses.get(board) : null) ?? "active";
          const notBeforeMs = time(owner.notBefore);
          const scheduledFuture = !Number.isNaN(notBeforeMs) && notBeforeMs > now;
          if (!INACTIVE_BOARD_STATUSES.has(boardStatus) && !scheduledFuture) {
            const lastActivityIso = owner.lastActivityAt ?? owner.updatedAt ?? owner.createdAt ?? resolution.at;
            const lastActivityMs = time(lastActivityIso);
            if (!Number.isNaN(lastActivityMs)) {
              const idleAnchor = !Number.isNaN(notBeforeMs) ? Math.max(lastActivityMs, notBeforeMs) : lastActivityMs;
              const idleDays = Math.floor((now - idleAnchor) / DAY);
              if (idleDays >= staleDays) {
                const mergeInto = (map, key, list) => {
                  const existing = map.get(key);
                  if (existing) {
                    if (!existing.feedbackIds.includes(task.id)) existing.feedbackIds.push(task.id);
                    if (ageDays > existing.ageDays) {
                      existing.ageDays = ageDays;
                      existing.id = task.id;
                    }
                    return;
                  }
                  const staleItem = {
                    id: task.id,
                    feedbackIds: [task.id],
                    task: resolution.task,
                    board,
                    about: feedback.about,
                    title: owner.title ?? task.title,
                    status: owner.status,
                    ageDays,
                    idleDays,
                    lastActivityAt: new Date(lastActivityMs).toISOString(),
                    ...(owner.cooledAt ? { cooledAt: owner.cooledAt } : {}),
                  };
                  map.set(key, staleItem);
                  list.push(staleItem);
                };
                mergeInto(staleBySetupTask, `${feedback.about}\0${resolution.task}`, entry.staleRouted);
                mergeInto(staleByTask, resolution.task, []);
              }
            }
          }
        }
      } else if (owner.status === "done" && time(owner.updatedAt) >= since) {
        entry.fixed += 1;
      }
    }
  }

  // Registry order first, then setups the registry does not name.
  const order = (id) => {
    const index = setups.findIndex((setup) => setup.id === id);
    return index === -1 ? setups.length : index;
  };
  const sortStale = (a, b) => b.idleDays - a.idleDays || b.ageDays - a.ageDays || a.task.localeCompare(b.task);
  const sortRecurring = (a, b) => b.postDeclineReports - a.postDeclineReports || b.reports - a.reports || a.id.localeCompare(b.id);

  const list = [...rows.values()]
    .filter((entry) => entry.items || entry.untriaged.length || entry.routedOpen.length || entry.fixed)
    .sort((a, b) => order(a.id) - order(b.id) || a.id.localeCompare(b.id));
  for (const entry of list) {
    entry.untriaged.sort((a, b) => b.ageHours - a.ageHours);
    entry.routedOpen.sort((a, b) => b.ageDays - a.ageDays);
    entry.staleRouted.sort(sortStale);
    entry.recurringDeclined.sort(sortRecurring);
  }
  const staleRouted = [...staleByTask.values()].sort(sortStale);
  recurringDeclinedAll.sort(sortRecurring);

  const sum = (pick) => list.reduce((total, entry) => total + pick(entry), 0);
  const totals = {
    items: sum((e) => e.items),
    reports: sum((e) => e.reports),
    untriaged: sum((e) => e.untriaged.length),
    routedOpen: sum((e) => e.routedOpen.length),
    staleRouted: staleRouted.length,
    fixed: sum((e) => e.fixed),
    recurrences: sum((e) => e.recurrences),
    declinedWithReports: sum((e) => e.declinedWithReports.length),
    recurringDeclined: recurringDeclinedAll.length,
  };
  return {
    days,
    staleDays,
    recurringDeclineThreshold,
    totals,
    setups: list,
    staleRouted,
    recurringDeclined: recurringDeclinedAll,
    legacy,
  };
}

async function collectWithMeta({
  days,
  staleDays = DEFAULT_STALE_DAYS,
  recurringDeclineThreshold = DEFAULT_RECURRING_DECLINE_THRESHOLD,
}) {
  const now = Date.now();
  const result = {
    collectedAt: new Date(now).toISOString(),
    days,
    staleDays,
    recurringDeclineThreshold,
    totals: null,
    setups: null,
    staleRouted: [],
    recurringDeclined: [],
    legacy: 0,
    errors: [],
  };
  let setups = [];
  // Titles and owning boards label and route the report; a broken registry costs them, not the report.
  try {
    setups = loadSetups(undefined, { paths: false });
  } catch (error) {
    result.errors.push(`setups: ${error.message}`);
  }
  let tasks;
  try {
    tasks = checkTasks(await listTasks(["--board", FEEDBACK_BOARD], { limit: BODY_LIST_LIMIT, maxPages: BODY_LIST_MAX_PAGES }));
  } catch (error) {
    result.errors.push(error.message);
    return { result, boardStatuses: null, now };
  }

  const routed = new Set(
    tasks
      .map((task) => task.feedback?.resolution)
      .filter((resolution) => resolution?.kind === "routed" && resolution.task)
      .map((resolution) => resolution.task),
  );
  const ownerStates = await owners(routed, result.errors);

  const since = now - days * DAY;
  const declinedCandidateIds = tasks
    .filter((task) => {
      const fb = task.feedback;
      const res = fb?.resolution;
      if (!fb || fb.source === "signal" || res?.kind !== "declined") return false;
      const lastReported = time(fb.last_reported_at);
      return lastReported > time(res.at) && lastReported >= since && fb.reports >= recurringDeclineThreshold + 1;
    })
    .map((task) => task.id);

  const declinedDetails = declinedCandidateIds.length
    ? await declinedNotes(declinedCandidateIds, result.errors)
    : null;

  const hasOpenRouted = [...ownerStates.values()].some((owner) => owner.status === "open");
  const needsBoardStatuses = hasOpenRouted || declinedCandidateIds.length > 0;
  const boardStatuses = needsBoardStatuses ? await loadBoardStatuses(result.errors) : new Map();

  return {
    result: {
      ...result,
      ...report(tasks, ownerStates, {
        days,
        now,
        setups,
        boardStatuses,
        declinedDetails,
        staleDays,
        recurringDeclineThreshold,
      }),
    },
    boardStatuses,
    now,
  };
}

export async function collect(options) {
  const { result } = await collectWithMeta(options);
  return result;
}

const ids = (list, render) => list.slice(0, 3).map(render).join(", ") + (list.length > 3 ? `, … ${list.length - 3} more` : "");

// Summary lines of a report, for the console and the weekly summary. Titles come from the
// registry; ids from the board.
export function summaryLines(result) {
  const lines = [];
  if (result.totals) {
    const t = result.totals;
    lines.push(
      `Feedback in the last ${result.days} days: ${t.items} items, ${t.reports} reports; untriaged ${t.untriaged}; routed and open ${t.routedOpen}; fixed ${t.fixed}; recurrences ${t.recurrences}; declined but reported again ${t.declinedWithReports}`,
    );
    for (const s of result.setups) {
      const parts = [`${s.items} items, ${s.reports} reports (${SOURCES.map((source) => `${source} ${s.sources[source] ?? 0}`).join(", ")})`];
      if (s.untriaged.length) parts.push(`untriaged ${s.untriaged.length}: ${ids(s.untriaged, (item) => `${item.id} ${item.ageHours} h`)}`);
      if (s.routedOpen.length) parts.push(`routed and open ${s.routedOpen.length}: ${ids(s.routedOpen, (item) => `${item.task} ${item.status} ${item.ageDays} d`)}`);
      if (s.staleRouted?.length) parts.push(`stale routed ${s.staleRouted.length}: ${ids(s.staleRouted, (item) => `${item.task} ${item.idleDays} d`)}`);
      if (s.fixed) parts.push(`fixed ${s.fixed}`);
      if (s.recurrences) parts.push(`recurrences ${s.recurrences}`);
      if (s.declinedWithReports.length) parts.push(`declined but reported again ${s.declinedWithReports.length}: ${ids(s.declinedWithReports, (item) => item.id)}`);
      if (s.recurringDeclined?.length) parts.push(`refusal-clarity candidates ${s.recurringDeclined.length}: ${ids(s.recurringDeclined, (item) => `${item.id} (${item.postDeclineReports}x)`)}`);
      lines.push(`- ${s.id}${s.title ? ` (${clip(s.title, 60)})` : " (not in setups.toml)"}: ${parts.join("; ")}`);
    }
    if (result.staleRouted?.length) {
      const boardCount = new Set(result.staleRouted.map((item) => item.board).filter(Boolean)).size;
      const staleDays = result.staleDays ?? result.hygiene?.staleDays ?? DEFAULT_STALE_DAYS;
      lines.push(`Stale routed feedback (>= ${staleDays}d open & untouched): ${result.staleRouted.length} task(s) across ${boardCount} board(s)`);
      for (const item of result.staleRouted.slice(0, MAX_HIGHLIGHT_ITEMS)) {
        const titlePart = item.title ? `: ${JSON.stringify(clip(item.title, 70))}` : "";
        lines.push(`- ${item.task} [${item.board ?? "unknown"}, ${item.about}] open ${item.idleDays} d untouched (routed ${item.ageDays} d ago, ${item.id})${titlePart}`);
      }
      if (result.staleRouted.length > MAX_HIGHLIGHT_ITEMS) {
        lines.push(`- … ${result.staleRouted.length - MAX_HIGHLIGHT_ITEMS} more stale routed task(s)`);
      }
    }
    if (result.recurringDeclined?.length) {
      const threshold = result.recurringDeclineThreshold ?? result.hygiene?.recurringDeclineThreshold ?? DEFAULT_RECURRING_DECLINE_THRESHOLD;
      lines.push(`Refusal-message clarity candidates (declined, >= ${threshold}x post-decline): ${result.recurringDeclined.length} item(s)`);
      for (const item of result.recurringDeclined.slice(0, MAX_HIGHLIGHT_ITEMS)) {
        const reasonPart = item.reason ? ` — declined: ${clip(item.reason, 80)}` : "";
        lines.push(`- ${item.id} [${item.about}] ${item.postDeclineReports} post-decline (${item.reports} total): ${JSON.stringify(clip(item.title ?? "", 70))}${reasonPart}`);
      }
      if (result.recurringDeclined.length > MAX_HIGHLIGHT_ITEMS) {
        lines.push(`- … ${result.recurringDeclined.length - MAX_HIGHLIGHT_ITEMS} more refusal-clarity candidate(s)`);
      }
    }
    if (result.legacy) lines.push(`Tasks without a feedback record (filed before the server kept them): ${result.legacy}`);
  }
  if (result.hygiene) lines.push(...hygieneSummaryLines(result.hygiene));
  if (result.evaluation) lines.push(...evaluationSummaryLines(result.evaluation));
  if (result.compilation) lines.push(...compilationSummaryLines(result.compilation));
  if (result.regressions) lines.push(...regressionSummaryLines(result.regressions));
  for (const error of result.errors ?? []) lines.push(`Failed: ${error}`);
  return lines;
}

export async function run(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: {
      days: { type: "string", default: "7" },
      "stale-days": { type: "string", default: String(DEFAULT_STALE_DAYS) },
      "stale-threshold": { type: "string", default: String(DEFAULT_STALE_ESCALATE_THRESHOLD) },
      "recurring-decline": { type: "string", default: String(DEFAULT_RECURRING_DECLINE_THRESHOLD) },
      "max-stale": { type: "string", default: String(DEFAULT_MAX_STALE_TASKS) },
      "max-clarity": { type: "string", default: String(DEFAULT_MAX_CLARITY_TASKS) },
      escalate: { type: "boolean", default: false },
      evaluate: { type: "boolean", default: false },
      scores: { type: "string" },
      lessons: { type: "string" },
      "min-sessions": { type: "string", default: "10" },
      "max-compile": { type: "string", default: String(DEFAULT_MAX_COMPILE_TASKS) },
      "max-regressions": { type: "string", default: String(DEFAULT_MAX_REGRESSION_TASKS) },
      recurrence: { type: "string", default: String(DEFAULT_RECURRENCE_THRESHOLD) },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    } }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    console.error("--days must be a whole number from 1 to 365");
    return 2;
  }
  const staleDays = Number(values["stale-days"]);
  if (!Number.isInteger(staleDays) || staleDays < 1) {
    console.error("--stale-days must be a positive whole number");
    return 2;
  }
  const staleThreshold = Number(values["stale-threshold"]);
  if (!Number.isInteger(staleThreshold) || staleThreshold < 1) {
    console.error("--stale-threshold must be a positive whole number");
    return 2;
  }
  const recurringDecline = Number(values["recurring-decline"]);
  if (!Number.isInteger(recurringDecline) || recurringDecline < 1) {
    console.error("--recurring-decline must be a positive whole number");
    return 2;
  }
  const maxStale = Number(values["max-stale"]);
  if (!Number.isInteger(maxStale) || maxStale < 0) {
    console.error("--max-stale must be a non-negative whole number");
    return 2;
  }
  const maxClarity = Number(values["max-clarity"]);
  if (!Number.isInteger(maxClarity) || maxClarity < 0) {
    console.error("--max-clarity must be a non-negative whole number");
    return 2;
  }
  const minSessions = Number(values["min-sessions"]);
  if (!Number.isInteger(minSessions) || minSessions < 1) {
    console.error("--min-sessions must be a positive whole number");
    return 2;
  }
  const maxCompile = Number(values["max-compile"]);
  if (!Number.isInteger(maxCompile) || maxCompile < 0) {
    console.error("--max-compile must be a non-negative whole number");
    return 2;
  }
  const maxRegressions = Number(values["max-regressions"]);
  if (!Number.isInteger(maxRegressions) || maxRegressions < 0) {
    console.error("--max-regressions must be a non-negative whole number");
    return 2;
  }
  const recurrence = Number(values.recurrence);
  if (!Number.isInteger(recurrence) || recurrence < 1) {
    console.error("--recurrence must be a positive whole number");
    return 2;
  }

  const { result, boardStatuses, now } = await collectWithMeta({
    days,
    staleDays,
    recurringDeclineThreshold: recurringDecline,
  });

  if ((values.evaluate || values.escalate) && result.setups !== null) {
    result.hygiene = await escalateFeedbackHygiene({
      staleRouted: result.staleRouted,
      recurringDeclined: result.recurringDeclined,
      boardStatuses,
      staleDays,
      staleThreshold,
      recurringDeclineThreshold: recurringDecline,
      maxStale,
      maxClarity,
      dryRun: values["dry-run"],
      now,
    });
    for (const error of result.hygiene.errors) result.errors.push(`hygiene: ${error}`);
  }

  if (values.evaluate) {
    result.evaluation = await evaluateLessons({
      ...(values.scores ? { scoresPath: values.scores } : {}),
      ...(values.lessons ? { lessonsDir: values.lessons } : {}),
      minSessions,
    });
    if (result.evaluation.error) {
      result.errors.push(`evaluate: ${result.evaluation.error}`);
    } else {
      result.compilation = await fileCompilationTasks({
        evaluation: result.evaluation,
        ...(values.scores ? { scoresPath: values.scores } : {}),
        ...(values.lessons ? { lessonsDir: values.lessons } : {}),
        maxTasks: maxCompile,
        recurrenceThreshold: recurrence,
        dryRun: values["dry-run"],
      });
      for (const error of result.compilation.errors) result.errors.push(`compile: ${error}`);
      result.regressions = await fileRegressionTasks({
        evaluation: result.evaluation,
        ...(values.scores ? { scoresPath: values.scores } : {}),
        ...(values.lessons ? { lessonsDir: values.lessons } : {}),
        maxTasks: maxRegressions,
        recurrenceThreshold: recurrence,
        dryRun: values["dry-run"],
      });
      for (const error of result.regressions.errors) result.errors.push(`regression: ${error}`);
    }
  }
  if (values.json) console.log(JSON.stringify(result));
  else console.log(summaryLines(result).join("\n"));
  for (const error of result.errors) console.error(error);
  return result.errors.length ? 1 : 0;
}
