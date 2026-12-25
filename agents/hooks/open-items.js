// Antigravity Stop hook. Enforces the Work board rule in ~/.gemini/config/GEMINI.md
// that each tool-using reply in a repository with a work board
// ends with an `Open items:` label whose entries name the task or ask that holds them, or say
// `none` or `no action: <reason>`. The board's own Stop reminder fires only after task_done or
// a release, so later turns, no-task threads and delegated children passed unchecked.
//
// The hook reads the reply (`last_assistant_message`) and checks only its `Open items:` label
// section (no heading scan or lead-label scan). It blocks the stop once (exit 2) when:
//   - a tool-using turn (read from `transcript_path`) has no `Open items:` label, or an empty one;
//   - an entry under `Open items:` names no task of a known board, no ask and no exempt phrase;
//   - an entry under `Open items:` claims to await user input/sign-off on a task that is still
//     `doing` with no open ask.
//
// It applies only where the repository has a work board, and never when the stop already
// continues from a Stop hook, when the turn produced no assistant reply (empty/whitespace), or in
// native Antigravity `invoke_subagent` sessions (which report to their parent instead of filing on
// the board; T3 `delegate_task`/`t3_thread_launch` child threads have `USER_INPUT` and are still
// checked). It is a reminder, not a gate: the second stop passes. The user tunes exempt phrases or
// turns it off in open-items.json. Like board-hook.sh, it does nothing with AGENT_BOARD_HOOKS=off
// (test, benchmark and nested `claude -p` sessions) or without the installed board. It fails open:
// when the board cannot answer or the transcript cannot be read, the stop goes through.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const INITIAL_READ_BYTES = 65_536;

// An ask as "ask #31", or "ask 31" when no word follows (so "ask 3 reviewers" is not one).
const ASK = /\bask\s*#\d+\b|\bask \d+\b(?!\s+\p{L})/iu;
const ASK_ID = /\bask\s*#(\d+)\b|\bask (\d+)\b(?!\s+\p{L})/giu;
const NEGATED_WAIT = "(?<!\\b(?:not|never|no\\s+longer|doesn['’]t|does\\s+not|don['’]t|do\\s+not|without)\\s+)";
const WAIT_VERB = "(?:await(?:ing|s)?|wait(?:ing|s)?(?:\\s+(?:on|for))?|pending|paused(?:\\s+(?:for|on|awaiting|waiting(?:\\s+(?:on|for))?|pending))?|blocked(?:\\s+(?:on|by))?|hold(?:ing)?(?:\\s+(?:for|on))?|on\\s+hold(?:\\s+(?:for|pending|awaiting))?|need(?:s|ing)?)";
const USER_POSSESSIVE = "(?:your|(?:the\\s+)?(?:user|human)(?:['’]s)?)";
const USER_NOUNS = "(?:input|sign[\\s-]?off|approval|confirmation|decision|reply|response|answer|feedback|review|go[\\s-]?ahead|ok|okay|ack(?:nowledg(?:e?ment)?)?|guidance|choice|preference|selection|direction|word|permission|authorization|consent|verification)";
const BARE_USER_NOUNS = "(?:input|sign[\\s-]?off|approval|confirmation|decision|reply|response|answer|feedback|go[\\s-]?ahead)";
const AWAITING_USER = new RegExp(
  [
    `${NEGATED_WAIT}\\b${WAIT_VERB}\\s+${USER_POSSESSIVE}\\s+(?:[a-z-]+\\s+)?${USER_NOUNS}\\b`,
    `${NEGATED_WAIT}\\b(?:await(?:ing|s)?|wait(?:ing|s)?\\s+(?:on|for)|pending|paused\\s+(?:for|on)|blocked\\s+on|on\\s+hold\\s+(?:for|pending))\\s+(?:a\\s+|an\\s+)?${BARE_USER_NOUNS}\\b`,
    `${NEGATED_WAIT}\\bneed(?:s|ing)?\\s+(?:a\\s+)?(?:sign[\\s-]?off|go[\\s-]?ahead)\\b`,
    `${NEGATED_WAIT}\\b(?:await(?:ing|s)?|wait(?:ing|s)?\\s+(?:on|for)|blocked\\s+on|paused\\s+(?:for|on)|hold(?:ing)?\\s+(?:for|on)|pending)\\s+(?:you|(?:the\\s+)?user)\\b`,
    `${NEGATED_WAIT}\\bneed(?:s|ing)?\\s+(?:you|(?:the\\s+)?user)\\s+to\\b`,
  ].join("|"),
  "i",
);
const MAX_DOING_CHECKS = 5;
const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
const HRULE = /^\s*(?:[-*_]\s*){3,}$/;
// `## Open items`, `## Open items: ...`, `## **Open items:** ...`, `## Open items (no action...)`
// (does not match topic headings such as `## Open items hook`).
const OPEN_HEADING = /^\s*#{1,6}\s+(?:\*\*|__|\*)?open items(?:\s*[:：]\s*(?:\*\*|__|\*)?\s*(.*)|(?:\*\*|__|\*)?\s*(?:[:：]\s*(.*)|\(([^)]+)\)\s*)?)$/i;
// `Open items:`, `Open items: ...`, `**Open items:** ...`, `**Open items**: ...`, `**Open items: none**`, or `**Open items**`.
const OPEN_LABEL = /^\s*(?:(?:\*\*|__|\*)?open items\s*(?:[:：]\s*(?:\*\*|__|\*)?|(?:\*\*|__|\*)?\s*[:：])\s*(.*)|(?:\*\*|__)open items(?:\*\*|__)\s*())$/i;
// Closing statements after an Open items list or entry are not open-item entries.
const CLOSING_LINE = /^(?:(?:i\s+)?settled\s+(?:this|the)\s+thread|(?:this|the)\s+thread\s+is\s+settled|thread\s+settled|no repository file changed and no check ran in this turn)(?:[.!?](?:\s|$)|$)/i;
const INJECTED_USER = /^\s*<(?:local-command-stdout|local-command-stderr|system-reminder|bash-stdout|bash-stderr)>/;
const AGY_MESSAGE = /\[Message\][^\n]*\bsender=/;
const plain = (text) => text.replace(/[*_`]/g, "").replace(/[\s.:：]+$/, "").trim();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function userText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((block) => block?.type === "text").map((block) => block.text ?? "").join("\n");
  return "";
}

function readTranscriptLines(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) return null;
  try {
    return readFileSync(transcriptPath, "utf8").split("\n");
  } catch {
    return null;
  }
}

export function scanTranscriptTail(transcriptPath, scanLines, initialBytes = INITIAL_READ_BYTES) {
  if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) return undefined;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return scanLines([], { isStartOfFile: true }).value;
    let windowBytes = Math.min(size, initialBytes);
    while (true) {
      const start = Math.max(0, size - windowBytes);
      const length = size - start;
      const buf = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const bytesRead = readSync(fd, buf, offset, length - offset, start + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const rawLines = buf.subarray(0, offset).toString("utf8").split("\n");
      const lines = start > 0 ? rawLines.slice(1) : rawLines;
      const res = scanLines(lines, { isStartOfFile: start === 0 });
      if (res.done || start === 0) return res.value;
      windowBytes = Math.min(size, windowBytes * 4);
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function isAgySubagentLines(lines) {
  if (!lines) return false;
  let sawAgyParentMessage = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || record.isSidechain || record.forkedFrom) continue;
    if (record.type === "USER_INPUT" || record.type === "user" || record.type === "assistant") {
      return false;
    }
    if (
      record.type === "SYSTEM_MESSAGE" &&
      record.source !== "SYSTEM_SDK" &&
      typeof record.content === "string" &&
      AGY_MESSAGE.test(record.content)
    ) {
      sawAgyParentMessage = true;
    }
  }
  return sawAgyParentMessage;
}

/**
 * Whether `transcriptPath` belongs to an Antigravity native `invoke_subagent` session.
 * Top-level and T3 threads (`delegate_task`, `t3_thread_launch`, interactive) always contain a
 * `USER_INPUT` record (and Claude Code transcripts contain `user`/`assistant` records), whereas
 * Antigravity `invoke_subagent` sessions start from a parent `[Message] ... sender=` system
 * message and never receive `USER_INPUT`.
 */
export function isAgySubagentTranscript(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) return false;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const headLen = Math.min(size, INITIAL_READ_BYTES);
    const buf = Buffer.allocUnsafe(headLen);
    let offset = 0;
    while (offset < headLen) {
      const bytesRead = readSync(fd, buf, offset, headLen - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const rawLines = buf.subarray(0, offset).toString("utf8").split("\n");
    const completeHead = headLen < size ? rawLines.slice(0, -1) : rawLines;
    let sawAgyParentMessage = false;
    for (const rawLine of completeHead) {
      const line = rawLine.trim();
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== "object" || record.isSidechain || record.forkedFrom) continue;
      if (record.type === "USER_INPUT" || record.type === "user" || record.type === "assistant") {
        return false;
      }
      if (
        record.type === "SYSTEM_MESSAGE" &&
        record.source !== "SYSTEM_SDK" &&
        typeof record.content === "string" &&
        AGY_MESSAGE.test(record.content)
      ) {
        sawAgyParentMessage = true;
      }
    }
    if (headLen >= size) return sawAgyParentMessage;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
  return isAgySubagentLines(readTranscriptLines(transcriptPath));
}

function scanTurnUsedToolsLines(lines, isStartOfFile) {
  let seenAgyMessage = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || record.isSidechain || record.forkedFrom) continue;
    // Antigravity transcript records.
    if (record.type === "USER_INPUT") return { done: true, value: false };
    if (record.type === "ERROR_MESSAGE") {
      // PreInvocation hook terminations (SYSTEM_SDK) end the turn; transient mid-turn API retry
      // records (source: "SYSTEM") do not erase the active turn's tools.
      if (record.source === "SYSTEM_SDK") return { done: true, value: false };
      continue;
    }
    if (record.type === "SYSTEM_MESSAGE") {
      if (
        record.source !== "SYSTEM_SDK" &&
        typeof record.content === "string" &&
        AGY_MESSAGE.test(record.content)
      ) {
        seenAgyMessage = true;
      }
      continue;
    }
    if (record.type === "GENERIC") return { done: true, value: true };
    if (record.type === "PLANNER_RESPONSE") {
      if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) return { done: true, value: true };
      if (record.status === "ERROR") continue;
      // A completed no-tool PLANNER_RESPONSE before a `[Message] ... sender=` wakeup ended the previous turn.
      if (seenAgyMessage) return { done: true, value: false };
      continue;
    }
    // Claude Code transcript records.
    if (record.type === "assistant") {
      const content = record.message?.content;
      if (Array.isArray(content) && content.some((block) => block?.type === "tool_use")) return { done: true, value: true };
      continue;
    }
    if (record.type === "user") {
      if (record.isMeta || record.isCompactSummary || record.isVisibleInTranscriptOnly) continue;
      const content = record.message?.content;
      if (Array.isArray(content) && content.some((block) => block?.type === "tool_result")) return { done: true, value: true };
      if (record.promptSource === "system") continue;
      if (INJECTED_USER.test(userText(content))) continue;
      return { done: true, value: false };
    }
  }
  return { done: isStartOfFile, value: false };
}

/** Whether tools ran in the transcript's latest turn (Claude Code or Antigravity JSONL). */
export function turnUsedTools(transcriptPath) {
  return scanTranscriptTail(transcriptPath, (lines, { isStartOfFile }) => scanTurnUsedToolsLines(lines, isStartOfFile)) === true;
}

/**
 * Parses `message`'s `Open items:` label section(s).
 * Returns `{ present, empty, items }`:
 * - `present`: true if an `Open items:` label or heading was found outside code/quotes/tables.
 * - `empty`: true if `present` is true but no non-closing entry appeared in it.
 * - `items`: non-exempt entries under `Open items:` that still require a task or ask id.
 */
export function openItemsSection(message, config) {
  const exempt = (config.exempt ?? []).map((source) => new RegExp(source, "i"));
  const isExempt = (text) => exempt.some((pattern) => pattern.test(plain(text)));
  const isClosing = (text) => CLOSING_LINE.test(plain(text));

  let present = false;
  let hasEntry = false;
  const items = [];

  let mode = "none"; // "none" | "block" | "inline"
  let seenBullet = false;
  let seenExempt = false;
  let current = null;
  let fenced = false;

  const flush = () => {
    if (!current) return;
    const entry = current;
    current = null;
    if (!entry.bullet) {
      if (isClosing(entry.text)) return;
      if (!isExempt(entry.text) && /[:：]\s*$/.test(entry.text.replace(/[*_`]+$/, "").trim())) return;
    }
    hasEntry = true;
    if (isExempt(entry.text)) {
      seenExempt = true;
    } else {
      items.push(entry.text);
    }
  };

  for (const line of message.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      fenced = !fenced;
      if (fenced) mode = "none";
      continue;
    }
    if (fenced) continue;
    if (/^\s*\|/.test(line)) { flush(); continue; }
    if (/^\s*>/.test(line)) { flush(); mode = "none"; continue; }

    if (line.trim() === "") {
      flush();
      if (mode === "inline") mode = "none";
      continue;
    }

    if (HRULE.test(line)) {
      flush();
      mode = "none";
      continue;
    }

    const headingMatch = OPEN_HEADING.exec(line);
    const labelMatch = headingMatch ? null : OPEN_LABEL.exec(line);
    if (headingMatch || labelMatch) {
      flush();
      present = true;
      seenBullet = false;
      seenExempt = false;
      const rawInline = (headingMatch ? (headingMatch[1] ?? headingMatch[2] ?? headingMatch[3] ?? "") : (labelMatch[1] ?? "")).trim();
      if (rawInline === "") {
        mode = "block";
      } else if (!isExempt(rawInline) && /[:：]\s*$/.test(rawInline.replace(/[*_`]+$/, "").trim())) {
        // Intro text leading into a list, e.g. `Open items: two follow-ups:`.
        mode = "block";
      } else {
        current = { text: rawInline, bullet: false, indent: 0 };
        mode = "inline";
      }
      continue;
    }

    if (HEADING.test(line)) {
      flush();
      mode = "none";
      continue;
    }

    if (mode === "none") continue;

    const bullet = BULLET.exec(line);
    const indent = bullet ? bullet[1].length : line.match(/^(\s*)/)[1].length;

    if (mode === "inline") {
      // Only indented non-bullet continuation lines wrap onto an inline `Open items: ...` entry.
      if (!bullet && indent > 0 && current && !isClosing(line)) {
        current.text += ` ${line.trim()}`;
        continue;
      }
      flush();
      mode = "none";
      continue;
    }

    if (bullet) {
      const text = line.replace(BULLET, "").trim();
      const nested = current?.bullet && indent > current.indent;
      if (nested) {
        current.text += ` ${text}`;
      } else {
        flush();
        seenBullet = true;
        current = { text, bullet: true, indent };
      }
      continue;
    }

    if (isClosing(line)) {
      flush();
      mode = "none";
      continue;
    }
    if (!current) {
      // After a bullet list or an exempt entry and a blank line, a plain paragraph is a closing line, not an entry.
      if (seenBullet || seenExempt) {
        mode = "none";
        continue;
      }
      current = { text: line.trim(), bullet: false, indent };
    } else {
      current.text += ` ${line.trim()}`;
    }
  }
  flush();
  return { present, empty: present && !hasEntry, items };
}

/** The non-exempt entries of `message`'s `Open items:` section(s). */
export const openItems = (message, config) => openItemsSection(message, config).items;

/** The open items that name no task of the boards `slugs` and no ask. */
export function unfiledItems(items, slugs) {
  const task = slugs.length > 0 ? new RegExp(`\\b(?:${slugs.map(escape).join("|")})-\\d+\\b`, "i") : null;
  return items.filter((item) => !(task && task.test(item)) && !ASK.test(item));
}

/** Whether an `Open items:` entry claims to await user input or sign-off. */
export function isAwaitingUserItem(item) {
  return AWAITING_USER.test(plain(item));
}

/**
 * Extracts canonical `{ id, slug }` task references from `item` for known board `slugs`.
 * Sorts slugs longest-first and checks identifier boundaries so `agent-board-1` never
 * matches a shorter `board` slug.
 */
export function extractTaskRefs(item, slugs) {
  const canonical = new Map();
  for (const slug of slugs) {
    if (typeof slug === "string" && slug.length > 0) canonical.set(slug.toLowerCase(), slug);
  }
  if (canonical.size === 0) return [];
  const ordered = [...canonical.values()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])(${ordered.map(escape).join("|")})-(\\d+)\\b`, "gi");
  const seen = new Set();
  const refs = [];
  for (const match of item.matchAll(pattern)) {
    const slug = canonical.get(match[1].toLowerCase()) ?? match[1].toLowerCase();
    const id = `${slug}-${match[2]}`;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ id, slug });
  }
  return refs;
}

function extractCitedAskIds(item) {
  const ids = new Set();
  for (const match of item.matchAll(ASK_ID)) {
    const num = Number(match[1] ?? match[2]);
    if (Number.isInteger(num) && num > 0) ids.add(num);
  }
  return ids;
}

function isOpenAsk(entry) {
  return Boolean(entry && typeof entry === "object" && (entry.status === undefined || entry.status === "open"));
}

/**
 * Finds tasks referenced by awaiting-user `Open items:` entries that are still `doing`
 * with no open ask on the board. Fails open on any missing or invalid board answer and
 * makes zero extra board calls when no entry claims to await user input/sign-off.
 */
export function unparkedAwaitingItems(items, slugs, queryBoard) {
  if (slugs.length === 0) return [];
  const candidateMap = new Map();
  for (const item of items) {
    if (!isAwaitingUserItem(item)) continue;
    const refs = extractTaskRefs(item, slugs);
    if (refs.length === 0) continue;
    const citedAskIds = extractCitedAskIds(item);
    for (const ref of refs) {
      const key = ref.id.toLowerCase();
      const existing = candidateMap.get(key);
      if (existing) {
        for (const askId of citedAskIds) existing.citedAskIds.add(askId);
        continue;
      }
      if (candidateMap.size >= MAX_DOING_CHECKS) continue;
      candidateMap.set(key, { ...ref, item, citedAskIds: new Set(citedAskIds) });
    }
  }
  if (candidateMap.size === 0) return [];

  const boardAsksCache = new Map();
  const unparked = [];
  for (const { id, slug, item, citedAskIds } of candidateMap.values()) {
    const shown = queryBoard(["show", id]);
    if (!shown || typeof shown !== "object" || shown.task?.status !== "doing") continue;

    if (Array.isArray(shown.asks) && shown.asks.some(isOpenAsk)) continue;

    if (!boardAsksCache.has(slug)) {
      boardAsksCache.set(slug, queryBoard(["asks", "--board", slug]));
    }
    const openAsks = boardAsksCache.get(slug);
    if (!Array.isArray(openAsks)) continue;

    const idLower = id.toLowerCase();
    const hasOpenAsk = openAsks.some(
      (entry) =>
        isOpenAsk(entry)
        && ((typeof entry.task === "string" && entry.task.toLowerCase() === idLower)
          || citedAskIds.has(Number(entry.id))),
    );
    if (!hasOpenAsk) {
      unparked.push({ id, item });
    }
  }
  return unparked;
}

/** The board's JSON answer to `args` in `cwd`, or undefined when it fails or is not JSON. */
export function ask(board, args, cwd, env = process.env) {
  let run;
  try {
    run = Bun.spawnSync([board, ...args, "--json"], { cwd, env, timeout: 3000, stderr: "ignore" });
  } catch {
    return undefined; // Missing cwd or unusable board binary: fail open.
  }
  if (run.exitCode !== 0) return undefined;
  try {
    return JSON.parse(run.stdout.toString());
  } catch {
    return undefined; // An old or broken board: fail open, as board-hook.sh does without one.
  }
}

/** Evaluates a Stop hook payload in-process. Returns `{ block: boolean, reason?: string }`. */
export function checkOpenItems(input, { configPath, boardBin, env = process.env } = {}) {
  const resolvedConfigPath = configPath ?? env.OPEN_ITEMS ?? join(import.meta.dir, "open-items.json");
  const config = JSON.parse(readFileSync(resolvedConfigPath, "utf8"));
  const board = boardBin ?? env.BOARD_BIN ?? join(homedir(), ".cargo/bin/board");
  const message = input?.last_assistant_message;
  const active = config.enabled && env.AGENT_BOARD_HOOKS !== "off" && !input?.stop_hook_active;
  if (!active || typeof message !== "string" || !message.trim() || !existsSync(board)) {
    return { block: false };
  }

  const section = openItemsSection(message, config);
  const needsTranscript = !section.present;
  const hasCandidateIssue = section.empty || section.items.length > 0;
  if (!needsTranscript && !hasCandidateIssue) return { block: false };

  if (isAgySubagentTranscript(input.transcript_path)) return { block: false };

  const missingLabel = section.empty || (!section.present && turnUsedTools(input.transcript_path));
  if (!missingLabel && section.items.length === 0) return { block: false };

  if (!ask(board, ["status"], input.cwd, env)?.board) return { block: false };

  if (missingLabel) {
    const why = section.empty
      ? "Your reply has an empty `Open items:` label (open-items hook)."
      : "Your tool-using reply has no `Open items:` label (open-items hook).";
    return {
      block: true,
      reason:
        `${why}\n`
        + "If the thread is settled, unsettle it first. "
        + "Then send a short follow-up (do not repeat your previous reply) with only `Open items:` "
        + "listing the filed task ids or `ask #<n>`, `none`, or `no action: <reason>` "
        + "(an agent's cut or verdict is no reason), on one short line when possible.",
    };
  }

  const boards = ask(board, ["boards"], input.cwd, env);
  const slugs = Array.isArray(boards)
    ? boards.map((entry) => entry?.slug).filter((slug) => typeof slug === "string" && slug.length > 0)
    : [];
  const unfiled = Array.isArray(boards) ? unfiledItems(section.items, slugs) : [];
  if (unfiled.length > 0) {
    const shown = unfiled.slice(0, 5).map((item) => `- ${item.length > 90 ? `${item.slice(0, 90)}…` : item}`).join("\n");
    const more = unfiled.length > 5 ? `\n(and ${unfiled.length - 5} more)` : "";
    return {
      block: true,
      reason:
        `Your reply lists open items that name no task or ask (open-items hook):\n${shown}${more}\n`
        + "Do the item now, or put it on the board (a sub-task, a proposal, or a task blocked on an ask; "
        + "a note where a task already covers it; batch board commands in one call when possible). "
        + "If the thread is settled, unsettle it first. "
        + "Then send a short follow-up (do not repeat your previous reply) with only `Open items:` "
        + "listing the filed task ids or `ask #<n>`, or `no action: <reason>` where no work is needed, "
        + "on one short line when possible.",
    };
  }

  const unparked = Array.isArray(boards)
    ? unparkedAwaitingItems(section.items, slugs, (args) => ask(board, args, input.cwd, env))
    : [];
  if (unparked.length > 0) {
    const shown = unparked
      .slice(0, 5)
      .map(({ id, item }) => `- ${id}: ${item.length > 90 ? `${item.slice(0, 90)}…` : item}`)
      .join("\n");
    const more = unparked.length > 5 ? `\n(and ${unparked.length - 5} more)` : "";
    return {
      block: true,
      reason:
        `Your reply's \`Open items:\` states it is awaiting user input/sign-off on a \`doing\` task with no open ask (open-items hook):\n${shown}${more}\n`
        + "Do not leave a `doing` task unparked while waiting on the user — `agent-board`'s `idle_doing` wake may fire and proceed past your question. "
        + "Park the task as `blocked` first (file `ask_user` and set `status=blocked`, or for a policy-backed interactive chat question set `status=blocked` with `blocked_reason`), "
        + "or if no `ask-policy.json` reason applies, take the sensible default, record a `decision` note, and continue. "
        + "If you are pausing after parking it, send a short follow-up (do not repeat your previous reply) with only `Open items:` naming the parked task or `ask #<n>`.",
    };
  }

  return { block: false };
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const result = checkOpenItems(input);
  if (result.block) {
    process.stderr.write(`${result.reason}\n`);
    process.exit(2);
  }
}
