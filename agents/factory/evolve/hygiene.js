// Feedback hygiene helpers and bounded, deduplicated escalation for `factory evolve`:
// 1. Stale routed-feedback hygiene: detects routed owner tasks open & untouched >= 30d
//    (excluding paused/closed boards and future `not_before` revisits) and files at most
//    one weekly cleanup/triage Proposal per owning board when count >= threshold.
// 2. Recurring declined refusals: flags declined feedback items still hitting agents
//    (>= 3 reports after decline) as refusal-message clarity candidates and files
//    bounded, deduplicated clarity Proposals on each setup's owning board.
import { call } from "../board/cli.js";
import { clip } from "../lib/proposal.js";
import { AGENT, DEFAULT_BOARD, listBoardTasksAllStatuses, UNKNOWN_REGISTER_FLAG } from "./compile.js";

export const DEFAULT_STALE_DAYS = 30;
export const DEFAULT_STALE_ESCALATE_THRESHOLD = 5;
export const DEFAULT_RECURRING_DECLINE_THRESHOLD = 3;
export const DEFAULT_MAX_STALE_TASKS = 2;
export const DEFAULT_MAX_CLARITY_TASKS = 3;
export const INACTIVE_BOARD_STATUSES = new Set(["paused", "closed"]);

const CLOSED = new Set(["done", "dropped"]);
const DAY = 24 * 3_600_000;
const STALE_COOLDOWN_DAYS = 7;
const CLARITY_INTENT = /\b(?:refusal|clarif(?:y|ication)|error\s+message|hint)\b/i;

const string = (value) => typeof value === "string";
const time = (value) => (string(value) ? Date.parse(value) : NaN);

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(text, token) {
  if (!text || !token) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegex(token)}(?:$|[^A-Za-z0-9_-])`, "i");
  return re.test(text);
}

export const staleHygieneKey = (board) => `stale-routed:${board}`;
export const clarityHygieneKey = (feedbackId) => `refusal-clarity:${feedbackId}`;

/**
 * Extracts the board slug prefix from a task ID such as `agent-board-112` -> `agent-board`.
 */
export function boardFromTaskId(taskId) {
  if (!string(taskId)) return null;
  const match = /^([a-z0-9][a-z0-9-]*)-\d+$/.exec(taskId.trim());
  return match ? match[1] : null;
}

/**
 * UTC ISO-8601 week identifier (`YYYY-Www`), used to bound stale-routed triage proposals
 * to at most one per board per week.
 */
export function isoWeek(now = Date.now()) {
  const date = new Date(now);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc - yearStart) / DAY) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function isCoolingHistoryEvent(event) {
  if (!event || event.type !== "task_updated") return false;
  const cause = event.payload?.cause ?? event.payload?.reason;
  return cause === "ttl_cooled";
}

/**
 * Returns the last non-housekeeping activity timestamp (ISO string) for a `board show`
 * task detail. Ignores server `ttl_cooled` auto-cooling updates so 30d+ idle tasks that
 * were auto-cooled do not look recently touched.
 */
export function extractLastActivityAt(detail) {
  const task = detail?.task ?? {};
  const updatedAt = string(task.updated_at) ? task.updated_at : null;
  const createdAt = string(task.created_at) ? task.created_at : null;
  const cooledAt = string(task.cooled_at) ? task.cooled_at : null;
  const history = Array.isArray(detail?.history) ? detail.history : [];

  let latestNonCooling = NaN;
  let latestCoolingFallback = NaN;
  for (const event of history) {
    if (isCoolingHistoryEvent(event)) {
      const priorMs = time(event?.payload?.last_activity_at);
      if (!Number.isNaN(priorMs) && (Number.isNaN(latestCoolingFallback) || priorMs > latestCoolingFallback)) {
        latestCoolingFallback = priorMs;
      }
      continue;
    }
    const atMs = time(event?.at);
    if (!Number.isNaN(atMs) && (Number.isNaN(latestNonCooling) || atMs > latestNonCooling)) {
      latestNonCooling = atMs;
    }
  }

  const updatedMs = time(updatedAt);
  const cooledMs = time(cooledAt);
  const updatedOnlyByCooling = !Number.isNaN(cooledMs) && !Number.isNaN(updatedMs) && updatedMs <= cooledMs;

  let bestMs = latestNonCooling;
  if (!updatedOnlyByCooling && !Number.isNaN(updatedMs) && (Number.isNaN(bestMs) || updatedMs > bestMs)) {
    bestMs = updatedMs;
  }
  if (Number.isNaN(bestMs) && !Number.isNaN(latestCoolingFallback)) {
    bestMs = latestCoolingFallback;
  }
  if (Number.isNaN(bestMs)) {
    const createdMs = time(createdAt);
    if (updatedOnlyByCooling && !Number.isNaN(createdMs)) bestMs = createdMs;
    else if (!Number.isNaN(updatedMs)) bestMs = updatedMs;
    else if (!Number.isNaN(createdMs)) bestMs = createdMs;
  }
  return Number.isNaN(bestMs) ? null : new Date(bestMs).toISOString();
}

/**
 * Computes the number of reports received strictly after a feedback item was declined.
 * Uses `board show` notes when available (accounting for rate-limited coalesced report
 * jumps like `reported again (N reports)`), explicit `feedback.post_decline_reports`
 * when provided, or a conservative `max(1, reports - 1)` fallback when notes are absent.
 */
export function countPostDeclineReports(task, notes = null) {
  const feedback = task?.feedback;
  const total = Number.isInteger(feedback?.reports) ? feedback.reports : 0;
  if (Number.isInteger(feedback?.post_decline_reports)) return feedback.post_decline_reports;
  const declinedAt = time(feedback?.resolution?.at);
  const lastReported = time(feedback?.last_reported_at);
  if (Number.isNaN(declinedAt) || Number.isNaN(lastReported) || lastReported <= declinedAt) return 0;

  const noteList = Array.isArray(notes) ? notes : (Array.isArray(task?.notes) ? task.notes : null);
  if (noteList) {
    const feedbackNotes = noteList
      .filter((note) => note?.kind === "feedback" && !Number.isNaN(time(note.at)))
      .sort((a, b) => time(a.at) - time(b.at));
    const postNotes = feedbackNotes.filter((note) => time(note.at) > declinedAt);
    if (postNotes.length > 0) {
      const firstText = String(postNotes[0]?.text ?? postNotes[0]?.body ?? "");
      const match = /reported again \((\d+) reports?\)/i.exec(firstText);
      const firstCount = match ? Number(match[1]) : NaN;
      const delta = Number.isInteger(firstCount) && firstCount >= 1 && firstCount <= total
        ? total - firstCount + 1
        : 0;
      return Math.max(postNotes.length, delta);
    }
    const preNotes = feedbackNotes.filter((note) => time(note.at) <= declinedAt);
    if (preNotes.length > 0) {
      let maxPre = 1 + preNotes.length;
      for (const note of preNotes) {
        const match = /reported again \((\d+) reports?\)/i.exec(String(note?.text ?? note?.body ?? ""));
        if (match) maxPre = Math.max(maxPre, Number(match[1]));
      }
      return Math.max(1, total - maxPre);
    }
  }
  return Math.max(1, total - 1);
}

/**
 * Groups `staleRouted` items by owning board and splits them into boards meeting
 * `threshold` vs boards still below the escalation threshold.
 */
export function groupStaleRoutedByBoard(staleRouted = [], { threshold = DEFAULT_STALE_ESCALATE_THRESHOLD } = {}) {
  const byBoard = new Map();
  for (const item of staleRouted) {
    const board = string(item?.board) && item.board.trim() ? item.board.trim() : boardFromTaskId(item?.task);
    if (!board) continue;
    if (!byBoard.has(board)) byBoard.set(board, []);
    byBoard.get(board).push(item);
  }
  const groups = [...byBoard.entries()].map(([board, items]) => {
    const sorted = [...items].sort((a, b) => b.idleDays - a.idleDays || b.ageDays - a.ageDays || a.task.localeCompare(b.task));
    return {
      board,
      count: sorted.length,
      oldestIdleDays: sorted[0]?.idleDays ?? 0,
      items: sorted,
    };
  });
  groups.sort((a, b) => b.count - a.count || b.oldestIdleDays - a.oldestIdleDays || a.board.localeCompare(b.board));
  return {
    eligible: groups.filter((group) => group.count >= threshold),
    belowThreshold: groups.filter((group) => group.count < threshold),
  };
}

/**
 * Finds an existing stale-routed triage proposal for `board`:
 * - Any still-open/in-progress/blocked/review proposal deduplicates unconditionally so
 *   we never stack multiple unhandled stale-triage proposals on the same board.
 * - A closed (`done`/`dropped`) proposal deduplicates for the current ISO week (or within
 *   `cooldownDays`), preventing duplicate weekly filings.
 */
export function findExistingStaleProposal(tasks, board, { now = Date.now(), cooldownDays = STALE_COOLDOWN_DAYS } = {}) {
  const key = staleHygieneKey(board);
  const keyPattern = new RegExp(`Hygiene-Key:\\s*\`?${escapeRegex(key)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const week = isoWeek(now);
  const weekPattern = new RegExp(`Hygiene-Week:\\s*\`?${escapeRegex(week)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const cutoff = now - cooldownDays * DAY;

  for (const task of tasks ?? []) {
    const body = string(task?.body) ? task.body : "";
    if (!keyPattern.test(body)) continue;
    if (!CLOSED.has(task.status)) return task;
    if (weekPattern.test(body)) return task;
    const stamp = Math.max(time(task.updated_at) || 0, time(task.created_at) || 0);
    if (stamp > 0 && stamp >= cutoff) return task;
  }
  return null;
}

/**
 * Finds an existing open, closed, or icebox refusal-message clarity proposal for the
 * same declined feedback item.
 */
export function findExistingClarityProposal(tasks, candidate) {
  const feedbackId = candidate?.id;
  if (!string(feedbackId) || !feedbackId) return null;
  const key = clarityHygieneKey(feedbackId);
  const keyPattern = new RegExp(`Clarity-Key:\\s*\`?${escapeRegex(key)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const feedbackIdPattern = new RegExp(`Feedback-ID:\\s*\`?${escapeRegex(feedbackId)}\`?(?=$|[^A-Za-z0-9_-])`, "i");

  for (const task of tasks ?? []) {
    const title = string(task?.title) ? task.title : "";
    const body = string(task?.body) ? task.body : "";
    if (keyPattern.test(body)) return task;
    const combined = `${title}\n${body}`;
    if (!CLARITY_INTENT.test(combined)) continue;
    if (feedbackIdPattern.test(body)) return task;
    if (CLARITY_INTENT.test(title) && containsToken(title, feedbackId)) return task;
  }
  return null;
}

/**
 * Builds one bounded weekly stale-routed feedback triage Proposal for an owning board.
 */
export function buildStaleRoutedProposal(group, { staleDays = DEFAULT_STALE_DAYS, now = Date.now() } = {}) {
  const { board, items } = group;
  const week = isoWeek(now);
  const title = clip(`Proposal: triage ${items.length} stale routed feedback tasks on ${board}`, 72);
  const maxListed = 15;
  const taskLines = items.slice(0, maxListed).map((item) => {
    const fbLabel = item.feedbackIds?.length > 1
      ? `${item.feedbackIds[0]} (+${item.feedbackIds.length - 1})`
      : item.id;
    const suffix = item.title ? `: ${clip(item.title, 70)}` : "";
    return `- \`${item.task}\` (${item.idleDays}d untouched, routed ${item.ageDays}d ago via \`${fbLabel}\`, setup \`${item.about}\`)${suffix}`;
  });
  if (items.length > maxListed) {
    taskLines.push(`- … and ${items.length - maxListed} more stale routed task(s)`);
  }

  const bodyLines = [
    `Weekly stale routed-feedback hygiene proposal for \`${board}\`: **${items.length}** routed feedback owner tasks have been \`open\` and untouched for \`>= ${staleDays} days\` (excluding paused/closed boards and \`not_before\` revisits).`,
    "",
    "## Stale Routed Tasks",
    ...taskLines,
    "",
    "## Proposed Triage",
    "1. Close or drop tasks that are already fixed, obsolete, or superseded.",
    "2. Keep still-valid tasks actionable (reprioritize or update acceptance criteria) or set `not_before` for intentional future revisits.",
    "",
    "## Metadata",
    `Hygiene-Key: ${staleHygieneKey(board)}`,
    `Hygiene-Week: ${week}`,
    `Stale-Count: ${items.length}`,
    "Filed-By: factory evolve",
  ];
  const rawBody = bodyLines.join("\n");
  const body = rawBody.length > 4000 ? `${rawBody.slice(0, 3999)}…` : rawBody;

  const accept = [
    `Triaged the stale >=${staleDays}d routed feedback tasks on ${board} (closed/dropped obsolete items, updated active ones, or scheduled revisits via not_before)`,
    "Recorded a brief triage summary note listing closed/kept/deferred counts",
  ].join("\n");

  return { title, body, accept, priority: "p3", size: "s" };
}

/**
 * Builds a bounded refusal-message clarity Proposal for a declined feedback item that
 * keeps getting reported (>= 3 post-decline reports).
 */
export function buildClarityProposal(candidate, { threshold = DEFAULT_RECURRING_DECLINE_THRESHOLD } = {}) {
  const shortTitle = clip(candidate.title || candidate.id, 48);
  const title = clip(`Proposal: clarify ${candidate.about} refusal for ${shortTitle}`, 72);
  const priority = candidate.postDeclineReports >= 10 ? "p2" : "p3";

  const bodyLines = [
    `Refusal-message clarity candidate: declined feedback item \`${candidate.id}\` (\`${candidate.about}\`) keeps recurring (**${candidate.postDeclineReports}** reports after decline, **${candidate.reports}** total; threshold \`>= ${threshold}\`).`,
    "",
    "## Evidence",
    `- Feedback item: \`${candidate.id}\` — ${clip(candidate.title || "(untitled)", 160)}`,
    `- Setup: \`${candidate.about}\``,
    `- Reports: ${candidate.postDeclineReports} post-decline (${candidate.reports} total); declined ${candidate.declinedAt}, last reported ${candidate.lastReportedAt}`,
    ...(candidate.reason ? [`- Decline reason: ${clip(candidate.reason, 400)}`] : []),
    "",
    "## Proposed Change",
    "1. Tighten the refusal/error message (hook denial, CLI error, or help text) so it directly states the supported command or workaround from the decline reason.",
    "2. Add or update a unit test pinning the clearer refusal message so agents stop hitting the same wall repeatedly.",
    "",
    "## Metadata",
    `Clarity-Key: ${clarityHygieneKey(candidate.id)}`,
    `Feedback-ID: ${candidate.id}`,
    `Setup: ${candidate.about}`,
    "Filed-By: factory evolve",
  ];
  const rawBody = bodyLines.join("\n");
  const body = rawBody.length > 4000 ? `${rawBody.slice(0, 3999)}…` : rawBody;

  const accept = [
    `Refusal/error message for ${candidate.id} (${candidate.about}) clearly names the supported alternative or workaround`,
    "Unit test pins the clearer refusal message",
    "Owning repo verification suite exits 0",
  ].join("\n");

  return { title, body, accept, priority, size: "s" };
}

async function addProposal(board, spec, registerState) {
  const baseArgs = [
    "add", spec.title,
    "--board", board,
    "--priority", spec.priority,
    "--size", spec.size,
    "--auto", "false",
    "--body", spec.body,
    "--accept", spec.accept,
    "--agent", AGENT,
  ];
  try {
    return await call([...baseArgs, ...(registerState.pass ? ["--register"] : []), "--json"], {
      what: `board add on ${board}`,
      retry: "connect",
    });
  } catch (error) {
    if (!registerState.pass || !UNKNOWN_REGISTER_FLAG.test(String(error?.message ?? ""))) throw error;
    registerState.pass = false;
    return call([...baseArgs, "--json"], { what: `board add on ${board}`, retry: "connect" });
  }
}

/**
 * Escalates stale routed feedback (weekly summary/cleanup Proposal per board exceeding
 * `staleThreshold`) and recurring declined refusal-clarity candidates (`>= 3x` post-decline)
 * as bounded, deduplicated `--auto false` Proposals on each owning board.
 */
export async function escalateFeedbackHygiene({
  staleRouted = [],
  recurringDeclined = [],
  boardStatuses = null,
  staleDays = DEFAULT_STALE_DAYS,
  staleThreshold = DEFAULT_STALE_ESCALATE_THRESHOLD,
  recurringDeclineThreshold = DEFAULT_RECURRING_DECLINE_THRESHOLD,
  maxStale = DEFAULT_MAX_STALE_TASKS,
  maxClarity = DEFAULT_MAX_CLARITY_TASKS,
  dryRun = false,
  defaultBoard = DEFAULT_BOARD,
  now = Date.now(),
} = {}) {
  const { eligible: staleGroups, belowThreshold } = groupStaleRoutedByBoard(staleRouted, { threshold: staleThreshold });
  const result = {
    dryRun,
    staleDays,
    staleThreshold,
    recurringDeclineThreshold,
    maxStale,
    maxClarity,
    stale: {
      eligible: staleGroups.length,
      belowThreshold: belowThreshold.map((group) => ({ board: group.board, count: group.count })),
      filed: [],
      duplicates: [],
      capped: [],
      skipped: [],
    },
    clarity: {
      eligible: recurringDeclined.length,
      filed: [],
      duplicates: [],
      capped: [],
      skipped: [],
    },
    errors: [],
  };

  if (staleGroups.length === 0 && recurringDeclined.length === 0) return result;

  // Fail closed when board statuses could not be fetched so we never file onto paused/closed boards.
  if (!(boardStatuses instanceof Map)) {
    for (const group of staleGroups) {
      result.stale.skipped.push({ board: group.board, count: group.count, reason: "board statuses unavailable" });
    }
    for (const candidate of recurringDeclined) {
      result.clarity.skipped.push({ id: candidate.id, about: candidate.about, reason: "board statuses unavailable" });
    }
    return result;
  }

  const targetBoards = new Set();
  const activeStaleGroups = [];
  for (const group of staleGroups) {
    const status = boardStatuses.get(group.board) ?? "active";
    if (INACTIVE_BOARD_STATUSES.has(status)) {
      result.stale.skipped.push({ board: group.board, count: group.count, reason: `board is ${status}` });
      continue;
    }
    activeStaleGroups.push(group);
    targetBoards.add(group.board);
  }

  const activeClarity = [];
  for (const candidate of recurringDeclined) {
    const board = (string(candidate.ownerBoard) && candidate.ownerBoard.trim()) || defaultBoard;
    const status = boardStatuses.get(board) ?? "active";
    if (INACTIVE_BOARD_STATUSES.has(status)) {
      result.clarity.skipped.push({ id: candidate.id, about: candidate.about, board, reason: `board is ${status}` });
      continue;
    }
    activeClarity.push({ ...candidate, board });
    targetBoards.add(board);
  }

  const boardTasks = new Map();
  const boardErrors = new Map();
  for (const board of targetBoards) {
    try {
      boardTasks.set(board, await listBoardTasksAllStatuses(board));
    } catch (error) {
      const msg = `${board}: ${error.message}`;
      boardErrors.set(board, msg);
      result.errors.push(msg);
    }
  }

  const registerState = { pass: true };

  // 1. Stale routed-feedback weekly summary/cleanup proposals (at most one per board).
  for (const group of activeStaleGroups) {
    if (boardErrors.has(group.board)) {
      result.stale.skipped.push({ board: group.board, count: group.count, reason: `dedup check failed for board ${group.board}` });
      continue;
    }
    const existing = findExistingStaleProposal(boardTasks.get(group.board), group.board, { now });
    if (existing) {
      result.stale.duplicates.push({
        board: group.board,
        count: group.count,
        existingTask: existing.id ?? null,
        existingStatus: existing.status ?? "unknown",
      });
      continue;
    }
    if (result.stale.filed.length >= maxStale) {
      result.stale.capped.push({ board: group.board, count: group.count, oldestIdleDays: group.oldestIdleDays });
      continue;
    }
    const spec = buildStaleRoutedProposal(group, { staleDays, now });
    const meta = { board: group.board, count: group.count, oldestIdleDays: group.oldestIdleDays, priority: spec.priority, title: spec.title };
    if (dryRun) {
      result.stale.filed.push({ ...meta, task: null, dryRun: true });
      continue;
    }
    try {
      const added = await addProposal(group.board, spec, registerState);
      result.stale.filed.push({ ...meta, task: added?.id ?? null, dryRun: false });
      boardTasks.get(group.board).push({ id: added?.id, title: spec.title, status: "open", body: spec.body, created_at: new Date(now).toISOString() });
    } catch (error) {
      result.errors.push(`stale ${group.board}: ${error.message}`);
    }
  }

  // 2. Recurring declined refusal-message clarity proposals (bounded & deduplicated).
  const seenClarity = new Set();
  for (const candidate of activeClarity) {
    if (seenClarity.has(candidate.id)) continue;
    seenClarity.add(candidate.id);

    if (boardErrors.has(candidate.board)) {
      result.clarity.skipped.push({ id: candidate.id, about: candidate.about, board: candidate.board, reason: `dedup check failed for board ${candidate.board}` });
      continue;
    }
    const existing = findExistingClarityProposal(boardTasks.get(candidate.board), candidate);
    if (existing) {
      result.clarity.duplicates.push({
        id: candidate.id,
        about: candidate.about,
        board: candidate.board,
        postDeclineReports: candidate.postDeclineReports,
        existingTask: existing.id ?? null,
        existingStatus: existing.status ?? "unknown",
      });
      continue;
    }
    if (result.clarity.filed.length >= maxClarity) {
      result.clarity.capped.push({
        id: candidate.id,
        about: candidate.about,
        board: candidate.board,
        postDeclineReports: candidate.postDeclineReports,
      });
      continue;
    }
    const spec = buildClarityProposal(candidate, { threshold: recurringDeclineThreshold });
    const meta = {
      id: candidate.id,
      about: candidate.about,
      board: candidate.board,
      postDeclineReports: candidate.postDeclineReports,
      reports: candidate.reports,
      priority: spec.priority,
      title: spec.title,
    };
    if (dryRun) {
      result.clarity.filed.push({ ...meta, task: null, dryRun: true });
      continue;
    }
    try {
      const added = await addProposal(candidate.board, spec, registerState);
      result.clarity.filed.push({ ...meta, task: added?.id ?? null, dryRun: false });
      boardTasks.get(candidate.board).push({ id: added?.id, title: spec.title, status: "open", body: spec.body });
    } catch (error) {
      result.errors.push(`clarity ${candidate.id} (${candidate.board}): ${error.message}`);
    }
  }

  return result;
}

/**
 * Renders concise console / Markdown summary lines for feedback hygiene escalations.
 */
export function hygieneSummaryLines(hygiene) {
  if (!hygiene) return [];
  const verb = hygiene.dryRun ? "would file" : "filed";
  const lines = [];

  if (hygiene.stale && (hygiene.stale.eligible > 0 || hygiene.stale.filed.length > 0 || hygiene.stale.duplicates.length > 0 || hygiene.stale.capped.length > 0)) {
    const s = hygiene.stale;
    lines.push(
      `Stale routed-feedback escalation (>= ${hygiene.staleThreshold} tasks/board >= ${hygiene.staleDays}d): ${s.eligible} board(s) eligible`
        + ` (${s.filed.length} ${verb}, ${s.duplicates.length} duplicate, ${s.capped.length} capped; limit ${hygiene.maxStale})`,
    );
    for (const item of s.filed) {
      const tag = item.dryRun ? "Would file" : `Filed ${item.task ?? "(unknown id)"}`;
      lines.push(`- ${tag} [${item.board}] (${item.count} stale, oldest ${item.oldestIdleDays}d): ${item.title}`);
    }
    for (const item of s.duplicates) {
      lines.push(`- Duplicate [${item.board}] (${item.count} stale): already tracked by ${item.existingTask ?? "earlier proposal"} (${item.existingStatus})`);
    }
    for (const item of s.capped) {
      lines.push(`- Capped [${item.board}] (${item.count} stale): deferred by per-run limit (${hygiene.maxStale})`);
    }
  }

  if (hygiene.clarity && (hygiene.clarity.eligible > 0 || hygiene.clarity.filed.length > 0 || hygiene.clarity.duplicates.length > 0 || hygiene.clarity.capped.length > 0)) {
    const c = hygiene.clarity;
    lines.push(
      `Refusal-message clarity escalation (>= ${hygiene.recurringDeclineThreshold}x post-decline): ${c.eligible} candidate(s) eligible`
        + ` (${c.filed.length} ${verb}, ${c.duplicates.length} duplicate, ${c.capped.length} capped; limit ${hygiene.maxClarity})`,
    );
    for (const item of c.filed) {
      const tag = item.dryRun ? "Would file" : `Filed ${item.task ?? "(unknown id)"}`;
      lines.push(`- ${tag} [${item.board}] ${item.id} (${item.postDeclineReports} post-decline): ${item.title}`);
    }
    for (const item of c.duplicates) {
      lines.push(`- Duplicate [${item.board}] ${item.id}: already tracked by ${item.existingTask ?? "earlier proposal"} (${item.existingStatus})`);
    }
    for (const item of c.capped) {
      lines.push(`- Capped [${item.board}] ${item.id} (${item.postDeclineReports} post-decline): deferred by per-run limit (${hygiene.maxClarity})`);
    }
  }

  return lines;
}
