// Claude Code and Antigravity Stop hook. Catches "phantom wait" / dropped-timer turns where
// the reply promises an automatic future wakeup (e.g. "Checking back in 4 minutes", "I'll
// deploy once the image job finishes", "Watching PR #308 until it merges") without any active
// timer, PR watch, delegate, subagent, or background task in the session transcript.
//
// Like open-items.js and deck-view.js, it is a once-only reminder, not an infinite gate:
// when `stop_hook_active` is true (second stop after a Stop hook continuation), it passes.
// It fails open when the transcript cannot be read or GUARD_WAKEUP=off is set.
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { detectSession } from "../bin/session-env.js";
import { visitCommands } from "./shell.js";

const HEADING = /^\s*#{1,6}\s+(.*)$/;
const OPEN_HEADING = /^\s*#{1,6}\s+(?:\*\*|__|\*)?open items(?:\s*[:：]|(?:\*\*|__|\*)?\s*(?:[:：]|\(|$))/i;
const OPEN_LABEL = /^\s*(?:(?:\*\*|__|\*)?open items\s*(?:[:：]\s*(?:\*\*|__|\*)?|(?:\*\*|__|\*)?\s*[:：])|(?:\*\*|__)open items(?:\*\*|__)\s*$)/i;
const INJECTED_USER = /^\s*<(?:local-command-stdout|local-command-stderr|system-reminder|bash-stdout|bash-stderr)>/;

const DURATION = String.raw`(?:about\s+|roughly\s+|~\s*)?(?:\d+(?:\.\d+)?|a|an|one|two|three|four|five|ten|fifteen|twenty|thirty)\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b`;

const TIMER_CLAIM_PATTERNS = [
  // "Checking back in 4 minutes", "Check back after 30s", "Rechecking back in 2 min"
  new RegExp(`\\b(?:checking|check|recheck(?:ing)?|poll(?:ing)?|follow(?:ing)?\\s+up|coming|circling)\\s+back\\s+(?:in|after)\\s+${DURATION}`, "i"),
  // "I'll check back in 4 minutes", "I will recheck in 90s", "I'll wake back up in 3m"
  new RegExp(`\\b(?:i(?:'ll|'m\\s+going\\s+to|\\s+will|\\s+am\\s+going\\s+to)|we(?:'ll|\\s+will))\\s+(?:check(?:\\s+back)?|recheck|poll(?:\\s+again)?|resume|continue|retry|run|deploy|follow\\s+up|wake(?:\\s+back)?\\s+up)\\s+(?:again\\s+)?(?:in|after)\\s+${DURATION}`, "i"),
  // "Rechecking in 3 minutes", "Polling again in 2m", "Waking back up in 5 minutes"
  new RegExp(`\\b(?:rechecking|polling\\s+again|waking(?:\\s+back)?\\s+up)\\s+(?:in|after)\\s+${DURATION}`, "i"),
  // "Scheduled a 4-minute timer to check CI", "Set a one-shot timer for 2m"
  /\b(?:i(?:'ve|\s+have)?\s+)?(?:set|scheduled|armed)\s+(?:a|an)\s+(?:(?:\d+[-\s]?(?:second|sec|s|minute|min|m|hour|hr|h)|one-shot|wakeup|wake-up|check-back)\s+)*timer\s+(?:to|for)\b/i,
];

const USER_WAIT_TARGET = String.raw`(?:(?:a|an|the|your)\s+)?(?:you|your|user|human|ask\s*#?\d+|approval|input|confirmation|feedback|reply|response)\b`;

const ASYNC_CLAIM_PATTERNS = [
  // "I'll deploy once the image job finishes", "I will resume when CI completes"
  // (excludes "once you ...", "when the approval ...", "after your input ...")
  new RegExp(`\\b(?:i(?:'ll|\\s+will)|we(?:'ll|\\s+will))\\s+(?:wake(?:\\s+back)?\\s+up|resume|continue|proceed|deploy|merge|check(?:\\s+back)?|recheck|follow\\s+up|report\\s+back)\\s+(?:once|when|after|as\\s+soon\\s+as)\\s+(?!${USER_WAIT_TARGET})`, "i"),
  // "Once it merges, I'll deploy to sai", "When CI finishes, I will run deploy/upgrade.sh"
  new RegExp(`\\b(?:once|when|as\\s+soon\\s+as)\\s+(?!${USER_WAIT_TARGET})[^.!?\\n]{1,100},\\s*(?:i(?:'ll|\\s+will)|we(?:'ll|\\s+will))\\s+(?:deploy|merge|run|check(?:\\s+back)?|recheck|resume|continue|proceed|verify|follow\\s+up|report\\s+back|close|finish)\\b`, "i"),
  // "Waiting on the main CI run to finish ... before running deploy/upgrade.sh"
  // "Waiting for the docker and image publish jobs to finish before deploying"
  // (excludes "Waiting for an approval", "Waiting on ask #200", "Waiting for you to confirm")
  new RegExp(`\\bwaiting\\s+(?:on|for)\\s+(?!${USER_WAIT_TARGET})[^.!?\\n]{1,140}\\b(?:to\\s+(?:finish|complete|pass|merge|publish|build|deploy|settle|return)|before\\s+(?:running|deploying|merging|continuing|resuming|proceeding|closing|checking))\\b`, "i"),
  // "Watching PR #308 until it merges", "Watching [syz51/agent-board#308](...) until checks pass"
  /\b(?:watching|monitoring)\s+(?:PR\s*#?\d+|pull\s+request\s*#?\d+|\[[^\]]+#\d+\]\([^)]+\)|https?:\/\/\S+\/pull\/\d+)\s+until\b/i,
];

/** Strips fenced code, blockquotes, inline code, double-quoted snippets, and Open items sections. */
export function stripNonClaimText(message) {
  if (typeof message !== "string" || !message) return "";
  const kept = [];
  let fenced = false;
  let inOpenItems = false;

  for (const line of message.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^\s*>/.test(line)) continue;

    if (OPEN_HEADING.test(line) || OPEN_LABEL.test(line)) {
      inOpenItems = true;
      continue;
    }
    if (inOpenItems) {
      if (HEADING.test(line)) {
        inOpenItems = false;
      } else {
        continue;
      }
    }

    // Strip inline code and quoted literal snippets (preserving English apostrophes like I'll).
    const cleaned = line
      .replace(/`[^`\n]*`/g, " ")
      .replace(/"[^"\n]*"/g, " ")
      .replace(/\u201c[^\u201d\n]*\u201d/g, " ");
    kept.push(cleaned);
  }
  return kept.join("\n");
}

/**
 * Detects whether `message` promises a future self-wakeup.
 * Returns `{ kind: "timer" | "async", match: string } | null`.
 */
export function detectWakeupClaim(message) {
  const text = stripNonClaimText(message);
  if (!text.trim()) return null;

  for (const re of TIMER_CLAIM_PATTERNS) {
    const m = re.exec(text);
    if (m) return { kind: "timer", match: m[0].trim() };
  }
  for (const re of ASYNC_CLAIM_PATTERNS) {
    const m = re.exec(text);
    if (m) return { kind: "async", match: m[0].trim() };
  }
  return null;
}

function unquoteArg(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall through to raw string
    }
  }
  return val;
}

function parseObjectArg(rawArgs) {
  if (typeof rawArgs === "string") {
    const unquoted = unquoteArg(rawArgs);
    try {
      const parsed = JSON.parse(unquoted);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
}

function unwrapMcpTool(name, args) {
  let resolvedName = typeof name === "string" ? name : "";
  let resolvedArgs = parseObjectArg(args);

  if (resolvedName === "call_mcp_tool") {
    const rawServer = unquoteArg(resolvedArgs?.ServerName ?? resolvedArgs?.serverName);
    const rawTool = unquoteArg(resolvedArgs?.ToolName ?? resolvedArgs?.toolName);
    const server = typeof rawServer === "string" ? rawServer.trim() : "";
    const tool = typeof rawTool === "string" ? rawTool.trim() : "";
    const rawArgs = resolvedArgs?.Arguments ?? resolvedArgs?.arguments;
    resolvedName = server && tool ? `mcp_${server}_${tool}` : resolvedName;
    resolvedArgs = parseObjectArg(rawArgs);
  }

  if (
    resolvedName === "mcp_t3-code_tool_call"
    || resolvedName === "mcp__t3-code__tool_call"
    || resolvedName === "tool_call"
  ) {
    const rawProxied = unquoteArg(resolvedArgs?.name);
    const proxied = typeof rawProxied === "string" ? rawProxied.trim() : "";
    const isKnownDirectProxy =
      resolvedName !== "tool_call"
      || T3_DIRECT_TOOL_BASE_NAMES.has(proxied)
      || proxied.startsWith("mcp_t3-code_")
      || proxied.startsWith("mcp__t3-code__");
    if (proxied && isKnownDirectProxy) {
      const prefix = resolvedName.startsWith("mcp__") ? "mcp__t3-code__" : "mcp_t3-code_";
      resolvedName =
        proxied.startsWith("mcp_t3-code_") || proxied.startsWith("mcp__t3-code__")
          ? proxied
          : `${prefix}${proxied}`;
      resolvedArgs = parseObjectArg(resolvedArgs?.arguments);
    }
  }

  return { name: resolvedName, args: resolvedArgs };
}

/** Normalizes either a PR URL or { repository, number } into a single canonical key. */
export function canonicalPrKey(urlOrArgs, maybeArgs = null) {
  const args = typeof urlOrArgs === "object" && urlOrArgs !== null ? urlOrArgs : maybeArgs;
  const rawUrl = typeof urlOrArgs === "string" ? urlOrArgs : unquoteArg(args?.url ?? "");
  if (typeof rawUrl === "string" && rawUrl.trim()) {
    const trimmed = rawUrl.trim().replace(/\/+$/, "");
    const slug = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(trimmed);
    if (slug) return `${slug[1].toLowerCase()}#${slug[2]}`;
    return trimmed.toLowerCase();
  }
  const repo = unquoteArg(args?.repository ?? "");
  const num = unquoteArg(args?.number ?? "");
  if (repo && num !== "" && num !== undefined && num !== null) {
    return `${String(repo).trim().toLowerCase()}#${String(num).trim()}`;
  }
  return "*";
}

function prKeyFromWatchOutput(body, args, payload = null) {
  if (isPlainObject(payload)) {
    if (typeof payload.url === "string" && payload.url.trim()) return canonicalPrKey(payload.url);
    if (payload.repository && payload.number !== undefined && payload.number !== null && payload.number !== "") {
      return canonicalPrKey({ repository: payload.repository, number: payload.number });
    }
  }
  // Prefer the resolved repository/number/url returned by watch_pull_request when present.
  const urlMatch = /"url"\s*:\s*"([^"]+)"/.exec(body);
  if (urlMatch) return canonicalPrKey(urlMatch[1]);
  const repoMatch = /"repository"\s*:\s*"([^"]+)"/.exec(body);
  const numMatch = /"number"\s*:\s*(\d+)/.exec(body);
  if (repoMatch && numMatch) return canonicalPrKey({ repository: repoMatch[1], number: numMatch[1] });
  return canonicalPrKey(args);
}

function userText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text")
      .map((block) => block.text ?? "")
      .join("\n");
  }
  return "";
}

const AGY_METADATA_HEADER_RE = /^(?:\s*(?:Created|Completed)\s+At:[^\n]*(?:\r?\n|$))+/i;
const SHELL_NONZERO_EXIT_RE = /^(?:Command exited with code\s+(?!0(?:\.|\s|$))-?\d+|Exit code\s+(?!0(?:\.|\s|$))-?\d+|Command (?:terminated|timed out)\b)/i;
const SHELL_ZERO_EXIT_PREFIX_RE = /^(?:Command exited with code 0\.?|Exit code 0\.?)(?:\r?\n(?:Command output:)?\r?\n?)*/i;
const TASK_ID_JSON_RE = /"taskId"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const JSON_ERROR_FIELD_RE = /(?:"isError"\s*:\s*true\b|"error"\s*:\s*(?!null\b|false\b|""\s*(?:[,}\r\n]|$)))/;
const ACP_MCP_RUNNERS = new Set(["acp-mcp-call", "node", "bun", "electron"]);
const T3_DIRECT_TOOL_BASE_NAMES = new Set([
  "schedule_task",
  "watch_pull_request",
  "unwatch_pull_request",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_send",
  "t3_thread_launch",
]);

function t3ToolBaseName(name) {
  if (typeof name !== "string" || !name) return "";
  if (name.startsWith("mcp_t3-code_")) return name.slice("mcp_t3-code_".length);
  if (name.startsWith("mcp__t3-code__")) return name.slice("mcp__t3-code__".length);
  return T3_DIRECT_TOOL_BASE_NAMES.has(name) ? name : "";
}

function isT3WakeupTool(name) {
  return T3_DIRECT_TOOL_BASE_NAMES.has(t3ToolBaseName(name));
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isMcpEnvelope(obj) {
  return isPlainObject(obj)
    && (typeof obj.isError === "boolean" || Array.isArray(obj.content) || isPlainObject(obj.structuredContent));
}

function tryParseJsonObject(text) {
  try {
    let parsed = JSON.parse(text);
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed.trim());
      } catch {
        return null;
      }
    }
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const ACTIVE_DELEGATE_STATUSES = new Set(["running", "queued", "starting", "waiting"]);
const TERMINAL_DELEGATE_STATUSES = new Set([
  "completed",
  "done",
  "failed",
  "cancelled",
  "canceled",
  "interrupted",
  "error",
]);
const ACTIVE_DELEGATE_WORK_STATES = new Set(["working", "waiting_for_children"]);
const TERMINAL_DELEGATE_WORK_STATES = new Set(["result_available"]);
const T3_THREAD_LINK_RE = /\bt3(?:-thread)?:\/\/[^\s<>()"'`,}\]]+/i;
const FALLBACK_DELEGATE_KEY_RE = /^delegate-\d+$/;

function scanLineJsonObjects(line, objects) {
  let i = 0;
  while (i < line.length) {
    const start = line.indexOf("{", i);
    if (start === -1) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < line.length; j += 1) {
      const ch = line[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break;
    const parsed = tryParseJsonObject(line.slice(start, end + 1));
    if (parsed) {
      objects.push(parsed);
      i = end + 1;
    } else {
      i = start + 1;
    }
  }
}

function extractJsonObjects(text) {
  if (typeof text !== "string" || !text) return [];
  const trimmedAll = text.trim();
  if (!trimmedAll) return [];
  const whole = tryParseJsonObject(trimmedAll);
  if (whole) return [whole];

  const objects = [];
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const parsed = tryParseJsonObject(trimmed);
      if (parsed) {
        objects.push(parsed);
        continue;
      }
      scanLineJsonObjects(trimmed, objects);
      continue;
    }
    if (trimmed.startsWith("{")) {
      // Potential multi-line pretty-printed JSON object starting on this line.
      let depth = 0;
      let inString = false;
      let escaped = false;
      let chunk = "";
      let endIdx = -1;
      for (let k = idx; k < lines.length && k < idx + 500; k += 1) {
        const l = k === idx ? lines[k].trimStart() : lines[k];
        let endCol = -1;
        for (let c = 0; c < l.length; c += 1) {
          const ch = l[c];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            continue;
          }
          if (ch === '"') inString = true;
          else if (ch === "{") depth += 1;
          else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              endCol = c;
              break;
            }
          }
        }
        const piece = endCol !== -1 ? l.slice(0, endCol + 1) : l;
        chunk = k === idx ? piece : `${chunk}\n${piece}`;
        if (endCol !== -1) {
          endIdx = k;
          break;
        }
      }
      if (endIdx !== -1) {
        const parsed = tryParseJsonObject(chunk);
        if (parsed) {
          objects.push(parsed);
          idx = endIdx;
          continue;
        }
      }
      scanLineJsonObjects(trimmed, objects);
      continue;
    }
    if (trimmed.includes("{") && trimmed.includes("}")) {
      scanLineJsonObjects(trimmed, objects);
    }
  }
  return objects;
}

function parseToolResultBody(body) {
  if (typeof body !== "string" || !body) return null;
  const stripped = body.replace(AGY_METADATA_HEADER_RE, "").trim();
  if (!stripped) return null;
  const parsed = tryParseJsonObject(stripped);
  return parsed ? unwrapMcpResultObject(parsed) : null;
}

function unwrapMcpResultObject(obj) {
  if (!isPlainObject(obj)) return { isError: false, mcpError: false, payload: null, text: "" };
  if (obj.isError === true) {
    return { isError: true, mcpError: true, payload: null, text: "" };
  }
  if (Boolean(obj.error)) {
    return { isError: true, mcpError: false, payload: obj, text: JSON.stringify(obj) };
  }
  if (isPlainObject(obj.structuredContent)) {
    const sc = obj.structuredContent;
    if (sc.isError === true) {
      return { isError: true, mcpError: true, payload: null, text: "" };
    }
    if (Boolean(sc.error)) {
      return { isError: true, mcpError: false, payload: sc, text: JSON.stringify(sc) };
    }
    return { isError: false, mcpError: false, payload: sc, text: JSON.stringify(sc) };
  }
  if (Array.isArray(obj.content)) {
    const joined = obj.content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (joined) {
      const inner = tryParseJsonObject(joined);
      if (inner) {
        if (inner.isError === true) {
          return { isError: true, mcpError: true, payload: null, text: "" };
        }
        if (Boolean(inner.error)) {
          return { isError: true, mcpError: false, payload: inner, text: joined };
        }
        return { isError: false, mcpError: false, payload: inner, text: joined };
      }
      if (AGY_ERROR_BODY_RE.test(joined) || JSON_ERROR_FIELD_RE.test(joined)) {
        return { isError: true, mcpError: true, payload: null, text: "" };
      }
      return { isError: false, mcpError: false, payload: null, text: joined };
    }
    return { isError: false, mcpError: false, payload: null, text: "" };
  }
  return { isError: false, mcpError: false, payload: obj, text: JSON.stringify(obj) };
}

function extractShellCommandOutput(rawBody) {
  if (typeof rawBody !== "string") return { ok: false, output: "" };
  const stripped = rawBody.replace(AGY_METADATA_HEADER_RE, "").trim();
  if (SHELL_NONZERO_EXIT_RE.test(stripped)) {
    return { ok: false, output: "" };
  }
  const output = stripped.replace(SHELL_ZERO_EXIT_PREFIX_RE, "").trim();
  return { ok: true, output };
}

function isAcpMcpRunner(cmdWord, assignments) {
  if (typeof cmdWord !== "string" || !cmdWord) return false;
  if (Array.isArray(assignments) && assignments.some((a) => /^ELECTRON_RUN_AS_NODE=/.test(a))) {
    return true;
  }
  if (/\bT3_ACP_MCP_(?:NODE|CALL)\b/.test(cmdWord)) return true;
  const base = basename(cmdWord).toLowerCase();
  if (ACP_MCP_RUNNERS.has(base) || base.startsWith("t3") || base.startsWith("node")) return true;
  return cmdWord.startsWith("$");
}

function pipedStdinJsonArg(prevWords) {
  if (!Array.isArray(prevWords) || prevWords.length < 2) return undefined;
  const cmd = basename(prevWords[0]).toLowerCase();
  if (cmd !== "printf" && cmd !== "echo") return undefined;
  for (let i = prevWords.length - 1; i >= 1; i -= 1) {
    const w = prevWords[i];
    if (typeof w === "string" && w.trim().startsWith("{")) {
      const parsed = tryParseJsonObject(w.trim());
      if (parsed) return parsed;
    }
  }
  return undefined;
}

/**
 * Extracts T3 `acp-mcp-call` invocations from a shell command string.
 * Returns an ordered array of `{ name, args }` normalized via `unwrapMcpTool`.
 */
export function extractAcpMcpCalls(command) {
  if (typeof command !== "string" || !command) return [];
  const unquoted = command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
  if (!/acp-mcp-call|T3_ACP_MCP_CALL/i.test(unquoted)) return [];
  const calls = [];
  let prevPipedWords = null;
  visitCommands(command, "/", (words, _dir, meta) => {
    const prior = meta.piped ? prevPipedWords : null;
    prevPipedWords = meta.piped && Array.isArray(words) ? words : null;
    if (!Array.isArray(words) || words.length < 2 || meta.opaque) return undefined;
    let toolName = "";
    let rawArg;
    const firstBase = basename(words[0]).toLowerCase();
    if (firstBase === "acp-mcp-call" || /\bT3_ACP_MCP_CALL\b/.test(words[0])) {
      toolName = words[1] ?? "";
      rawArg = words[2];
    } else {
      const idx = words.indexOf("acp-mcp-call", 1);
      if (idx === -1 || !isAcpMcpRunner(words[0], meta.assignments)) return undefined;
      toolName = words[idx + 1] ?? "";
      rawArg = words[idx + 2];
    }
    if (!toolName || toolName.startsWith("-")) return undefined;
    const prefixed =
      toolName.startsWith("mcp_t3-code_") || toolName.startsWith("mcp__t3-code__")
        ? toolName
        : `mcp_t3-code_${toolName}`;
    let parsedArgs = {};
    let stdinOpaque = false;
    if (rawArg === "-") {
      const piped = pipedStdinJsonArg(prior);
      if (piped) parsedArgs = piped;
      else stdinOpaque = true;
    } else if (rawArg) {
      parsedArgs = parseObjectArg(rawArg);
    }
    const unwrapped = unwrapMcpTool(prefixed, parsedArgs);
    if (stdinOpaque) unwrapped.stdinOpaque = true;
    calls.push(unwrapped);
    return undefined;
  });
  return calls;
}

function normalizeNonEmptyString(val) {
  if (typeof val !== "string") return "";
  return val.trim();
}

function safeDecodeUriComponent(val) {
  if (typeof val !== "string" || !val) return "";
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function canonicalThreadId(val) {
  let cur = normalizeNonEmptyString(val);
  for (let i = 0; i < 2; i += 1) {
    const next = safeDecodeUriComponent(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function threadIdsMatch(a, b) {
  const left = normalizeNonEmptyString(a);
  const right = normalizeNonEmptyString(b);
  if (!left || !right) return false;
  return left === right || canonicalThreadId(left) === canonicalThreadId(right);
}

function threadIdFromLink(link) {
  if (typeof link !== "string" || !link) return "";
  const match = T3_THREAD_LINK_RE.exec(link);
  if (!match) return "";
  const uri = match[0].replace(/[?#].*$/, "").replace(/\/+$/, "");
  const lastSlash = uri.lastIndexOf("/");
  if (lastSlash === -1) return "";
  return safeDecodeUriComponent(uri.slice(lastSlash + 1).trim());
}

function unescapeJsonStringCapture(raw) {
  try {
    const value = JSON.parse(`"${raw}"`);
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return raw.trim();
  }
}

function extractTaskId(body, payload = null) {
  if (isPlainObject(payload)) {
    if (payload.isError === true || payload.error) return "";
    return typeof payload.taskId === "string" ? payload.taskId.trim() : "";
  }
  if (typeof body !== "string" || !body) return "";
  const stripped = body.replace(AGY_METADATA_HEADER_RE, "").trim();
  if (!stripped) return "";

  let parsed = tryParseJsonObject(stripped);
  if (!parsed) {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start !== -1 && end > start) {
      parsed = tryParseJsonObject(stripped.slice(start, end + 1));
    }
  }
  if (parsed) {
    const unwrapped = unwrapMcpResultObject(parsed);
    if (unwrapped.isError) return "";
    if (unwrapped.payload) {
      return typeof unwrapped.payload.taskId === "string" ? unwrapped.payload.taskId.trim() : "";
    }
    if (unwrapped.text) {
      if (JSON_ERROR_FIELD_RE.test(unwrapped.text)) return "";
      const m = TASK_ID_JSON_RE.exec(unwrapped.text);
      return m ? unescapeJsonStringCapture(m[1]) : "";
    }
    return "";
  }

  const objs = extractJsonObjects(stripped);
  if (objs.length > 0) {
    for (let i = objs.length - 1; i >= 0; i -= 1) {
      const unwrapped = unwrapMcpResultObject(objs[i]);
      if (!unwrapped.isError && unwrapped.payload && typeof unwrapped.payload.taskId === "string") {
        const id = unwrapped.payload.taskId.trim();
        if (id) return id;
      }
    }
    return "";
  }

  if (JSON_ERROR_FIELD_RE.test(stripped)) return "";
  const match = TASK_ID_JSON_RE.exec(stripped);
  return match ? unescapeJsonStringCapture(match[1]) : "";
}

function extractJsonStringField(payload, text, fieldName) {
  if (isPlainObject(payload)) {
    return typeof payload[fieldName] === "string" ? payload[fieldName].trim() : "";
  }
  if (typeof text !== "string" || !text || JSON_ERROR_FIELD_RE.test(text)) return "";
  const objs = extractJsonObjects(text);
  if (objs.length > 0) {
    for (let i = objs.length - 1; i >= 0; i -= 1) {
      const unwrapped = unwrapMcpResultObject(objs[i]);
      if (!unwrapped.isError && unwrapped.payload && typeof unwrapped.payload[fieldName] === "string") {
        const value = unwrapped.payload[fieldName].trim();
        if (value) return value;
      }
    }
    return "";
  }
  const re = new RegExp(`"${fieldName}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const match = re.exec(text);
  return match ? unescapeJsonStringCapture(match[1]) : "";
}

function extractChildThreadId(text, payload = null, args = null) {
  if (isPlainObject(payload)) {
    const direct = normalizeNonEmptyString(payload.childThreadId)
      || normalizeNonEmptyString(payload.remoteChild?.threadId)
      || normalizeNonEmptyString(payload.threadId);
    if (direct) return threadIdFromLink(direct) || direct;
    const fromLink = threadIdFromLink(payload.link);
    if (fromLink) return fromLink;
  } else if (typeof text === "string" && text && !JSON_ERROR_FIELD_RE.test(text)) {
    const direct = extractJsonStringField(null, text, "childThreadId")
      || extractJsonStringField(null, text, "threadId");
    if (direct) return threadIdFromLink(direct) || direct;
    const fromLink = threadIdFromLink(text);
    if (fromLink) return fromLink;
  }
  const argThread = normalizeNonEmptyString(unquoteArg(args?.threadId));
  if (argThread) return threadIdFromLink(argThread) || argThread;
  return "";
}

function isTerminalDelegateState(status, workState) {
  if (TERMINAL_DELEGATE_WORK_STATES.has(workState)) return true;
  if (TERMINAL_DELEGATE_STATUSES.has(status)) {
    return !(status === "completed" && workState === "waiting_for_children");
  }
  return false;
}

function hasNullRunId(payload, text) {
  if (isPlainObject(payload)) {
    return Object.hasOwn(payload, "runId") && !normalizeNonEmptyString(payload.runId);
  }
  if (typeof text !== "string" || !text) return false;
  const objs = extractJsonObjects(text);
  if (objs.length > 0) {
    for (let i = objs.length - 1; i >= 0; i -= 1) {
      const unwrapped = unwrapMcpResultObject(objs[i]);
      if (!unwrapped.isError && unwrapped.payload && Object.hasOwn(unwrapped.payload, "runId")) {
        return !normalizeNonEmptyString(unwrapped.payload.runId);
      }
    }
    return false;
  }
  return /"runId"\s*:\s*(?:null|"")/.test(text);
}

function addActiveDelegate(state, taskId, childThreadId = "") {
  if (!taskId) return;
  state.activeDelegates.add(taskId);
  if (childThreadId) {
    state.delegateThreads.set(taskId, childThreadId);
  }
}

function removeActiveDelegate(state, taskId, childThreadId = "") {
  if (taskId) {
    const removed = state.activeDelegates.delete(taskId);
    state.delegateThreads.delete(taskId);
    if (removed) return true;
  }
  if (childThreadId) {
    let removedAny = false;
    for (const id of [...state.activeDelegates]) {
      // When an explicit taskId was given and not found, only remove fallback keys
      // mapped to childThreadId so live follow-up tasks on the same thread stay intact.
      if (taskId && !FALLBACK_DELEGATE_KEY_RE.test(id)) continue;
      const mapped = state.delegateThreads.get(id);
      if (mapped && threadIdsMatch(mapped, childThreadId)) {
        state.activeDelegates.delete(id);
        state.delegateThreads.delete(id);
        removedAny = true;
      }
    }
    if (removedAny) return true;
  }
  return false;
}

function extractTerminalDelegateErrorPayload(resolved, body) {
  if (resolved) {
    if (resolved.mcpError || !isPlainObject(resolved.payload)) return null;
    const status = extractJsonStringField(resolved.payload, "", "status").toLowerCase();
    const workState = extractJsonStringField(resolved.payload, "", "workState").toLowerCase();
    return isTerminalDelegateState(status, workState) ? resolved.payload : null;
  }
  if (typeof body !== "string" || !body) return null;
  const objs = extractJsonObjects(body);
  for (let i = objs.length - 1; i >= 0; i -= 1) {
    const unwrapped = unwrapMcpResultObject(objs[i]);
    if (unwrapped.mcpError || !isPlainObject(unwrapped.payload)) continue;
    const status = extractJsonStringField(unwrapped.payload, "", "status").toLowerCase();
    const workState = extractJsonStringField(unwrapped.payload, "", "workState").toLowerCase();
    if (isTerminalDelegateState(status, workState)) return unwrapped.payload;
  }
  return null;
}

function applyT3WakeupTool(name, args, body, state, parsedResult = null, { stdinOpaque = false } = {}) {
  const baseName = t3ToolBaseName(name);
  if (!baseName) return false;
  const resolved = parsedResult ?? parseToolResultBody(body);
  if (resolved?.isError) {
    if (baseName === "task_status") {
      const terminalPayload = extractTerminalDelegateErrorPayload(resolved, body);
      if (terminalPayload) {
        const taskId = normalizeNonEmptyString(terminalPayload.taskId)
          || normalizeNonEmptyString(unquoteArg(args?.taskId));
        const childThreadId = extractChildThreadId("", terminalPayload, args);
        if (taskId) removeActiveDelegate(state, taskId, childThreadId);
      }
    }
    return true;
  }
  const payload = resolved?.payload ?? null;
  const text = resolved ? resolved.text : body;
  if (!resolved && JSON_ERROR_FIELD_RE.test(text)) {
    if (baseName === "task_status") {
      const terminalPayload = extractTerminalDelegateErrorPayload(null, text);
      if (terminalPayload) {
        const taskId = normalizeNonEmptyString(terminalPayload.taskId)
          || normalizeNonEmptyString(unquoteArg(args?.taskId));
        const childThreadId = extractChildThreadId("", terminalPayload, args);
        if (taskId) removeActiveDelegate(state, taskId, childThreadId);
      }
    }
    return true;
  }

  if (baseName === "schedule_task") {
    const enabled = unquoteArg(args?.enabled);
    if (enabled !== false && enabled !== "false" && payload?.enabled !== false) {
      state.currentTurnHasTimer = true;
    }
  } else if (baseName === "watch_pull_request") {
    if (payload?.watching !== false && !/"watching"\s*:\s*false/.test(text)) {
      addPrWatchKey(state.activePrWatches, prKeyFromWatchOutput(text, args, payload));
    }
  } else if (baseName === "unwatch_pull_request") {
    const key = prKeyFromWatchOutput(text, args, payload);
    if (key === "*") {
      if (!stdinOpaque || state.activePrWatches.size === 1) state.activePrWatches.clear();
    } else {
      removePrWatchKey(state.activePrWatches, key);
    }
  } else if (baseName === "delegate_task") {
    const mode = unquoteArg(args?.mode ?? payload?.mode ?? "async");
    const status = extractJsonStringField(payload, text, "status").toLowerCase();
    const workState = extractJsonStringField(payload, text, "workState").toLowerCase();
    if (mode !== "wait" && !isTerminalDelegateState(status, workState)) {
      const taskId = extractTaskId(text, payload) || `delegate-${++state.delegateFallbackSeq}`;
      addActiveDelegate(state, taskId, extractChildThreadId(text, payload, args));
    }
  } else if (baseName === "task_status") {
    const taskId = extractTaskId(text, payload) || normalizeNonEmptyString(unquoteArg(args?.taskId));
    const childThreadId = extractChildThreadId(text, payload, args);
    const status = extractJsonStringField(payload, text, "status").toLowerCase();
    const workState = extractJsonStringField(payload, text, "workState").toLowerCase();
    if (taskId) {
      if (isTerminalDelegateState(status, workState)) {
        removeActiveDelegate(state, taskId, childThreadId);
      } else if (ACTIVE_DELEGATE_STATUSES.has(status) || ACTIVE_DELEGATE_WORK_STATES.has(workState)) {
        addActiveDelegate(state, taskId, childThreadId);
      }
    }
  } else if (baseName === "task_cancel") {
    const taskId = extractTaskId(text, payload) || normalizeNonEmptyString(unquoteArg(args?.taskId));
    if (taskId) {
      removeActiveDelegate(state, taskId);
    }
  } else if (baseName === "t3_thread_send") {
    const taskId = extractTaskId(text, payload);
    const status = extractJsonStringField(payload, text, "status").toLowerCase();
    const workState = extractJsonStringField(payload, text, "workState").toLowerCase();
    if (taskId && !isTerminalDelegateState(status, workState)) {
      addActiveDelegate(state, taskId, extractChildThreadId(text, payload, args));
    }
  } else if (baseName === "t3_thread_launch") {
    if (isTruthyArg(args?.notifyOnCompletion) && !hasNullRunId(payload, text)) {
      const status = extractJsonStringField(payload, text, "status").toLowerCase();
      if (!isTerminalDelegateState(status, "")) {
        const threadId = extractChildThreadId(text, payload) || `launched-${++state.launchedFallbackSeq}`;
        state.activeLaunchedThreads.add(threadId);
      }
    }
  }
  return true;
}

function selectSingleCallObject(callName, rawObjects, envelopes) {
  if (envelopes.length === 1) return envelopes[0];
  if (envelopes.length > 1) return envelopes.at(-1);
  if (rawObjects.length === 1) return rawObjects[0];
  const baseName = t3ToolBaseName(callName);
  if (baseName === "watch_pull_request" || baseName === "unwatch_pull_request") {
    return rawObjects.findLast((obj) => Object.hasOwn(obj, "watching")) ?? null;
  }
  if (baseName === "t3_thread_send") {
    return rawObjects.findLast((obj) => Object.hasOwn(obj, "taskId") || Object.hasOwn(obj, "threadId")) ?? null;
  }
  if (baseName === "t3_thread_launch") {
    return rawObjects.findLast(
      (obj) => Object.hasOwn(obj, "threadId") || Object.hasOwn(obj, "runId") || Object.hasOwn(obj, "status"),
    ) ?? null;
  }
  if (baseName === "schedule_task") {
    return rawObjects.findLast((obj) => Object.hasOwn(obj, "enabled") || Object.hasOwn(obj, "schedule")) ?? null;
  }
  if (baseName === "delegate_task" || baseName === "task_status" || baseName === "task_cancel") {
    return rawObjects.findLast(
      (obj) => Object.hasOwn(obj, "taskId") || Object.hasOwn(obj, "threadId") || Object.hasOwn(obj, "status") || Object.hasOwn(obj, "workState"),
    ) ?? null;
  }
  return null;
}

function applyAcpMcpCalls(command, rawBody, state) {
  const calls = extractAcpMcpCalls(command);
  if (calls.length === 0) return;
  if (!calls.some((c) => isT3WakeupTool(c.name))) return;

  const { ok, output } = extractShellCommandOutput(rawBody);
  if (!ok) return;

  const rawObjects = extractJsonObjects(output);
  if (rawObjects.length === 0) return;

  const envelopes = rawObjects.filter(isMcpEnvelope);
  let paired = null;
  if (envelopes.length === calls.length) {
    paired = envelopes.map(unwrapMcpResultObject);
  } else if (rawObjects.length === calls.length) {
    paired = rawObjects.map(unwrapMcpResultObject);
  } else if (calls.length === 1) {
    const chosen = selectSingleCallObject(calls[0].name, rawObjects, envelopes);
    if (!chosen) return;
    paired = [unwrapMcpResultObject(chosen)];
  } else {
    // Ambiguous multi-call stdout (e.g. redirected or extra unrelated JSON): fail closed
    // rather than cross-contaminating tool results across sibling calls.
    return;
  }

  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i];
    if (!isT3WakeupTool(call.name)) continue;
    const result = paired[i];
    applyT3WakeupTool(call.name, call.args, result.text, state, result, { stdinOpaque: Boolean(call.stdinOpaque) });
  }
}

const PR_STOPPED_WATCH_RE = /\bso T3 Code stopped watching it\b/i;
const PR_STOPPED_EXHAUSTED_LINE_RE = /^T3 Code stopped watching\b/i;
const PR_SINGULAR_ACTIVE_FOOTER_RE = /^(?:Look into each item[^\n]*\s+)?This PR\s+stays linked and watched\b/i;
const PR_ACTIVE_FOOTER_RE = /^(?:Look into each item[^\n]*\s+)?(?:This PR|Each PR T3 Code still watches)\s+stays linked and watched\b/i;
const PR_STAYS_WATCHED_SENTENCE_RE = /(?:^|\r?\n\s*|[.!?:]\s+)(?:This PR|Each PR T3 Code still watches)\s+stays linked and watched\b/i;
const PR_UPDATE_HEADER_RE = /^Update on pull request #(\d+)(?:\s*\((https?:\/\/[^\s)]+\/pull\/\d+[^)\s]*)\))?(?:,?\s*which T3 Code is watching for you)?:?\s*$/i;
const PR_END_LINE_RE = /^Pull request #(\d+)(?:\s*\((https?:\/\/[^\s)]+\/pull\/\d+[^)\s]*)\))?[^\n]*\bso T3 Code stopped watching it\b/i;
const PR_URL_RE = /https?:\/\/[^\s)]+\/pull\/\d+[^)\s]*/i;
const PR_NUMBER_RE = /\b(?:pull request|PR)\s*#(\d+)\b/i;
const TRAILING_INJECTED_BLOCK_RE = /\s*<(system-reminder|local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>\s*$/i;
const T3_DELEGATED_PREFIX_RE = /^\[T3 Code: the agent in T3 thread\b/;
const AGY_MSG_LINE_RE = /^\[Message\][^\n]*?\bsender=([^\s\]]+)(?:[^\n]*?\bcontent=([^\n]*))?/;
const AGY_STILL_RUNNING_CONTENT_RE = /^(?:Background\s+(?:command|task)\s+(?:is\s+)?still\s+running|Task\s+id\s+"[^"]+"\s+is\s+still\s+running)\b/i;
const AGY_TRUNCATED_PREVIEW_RE = /^The tool's output was truncated due to being too long\.[^\n]*\r?\n\r?\nHere is a preview[^\n]*:\r?\n/i;
const TERMINAL_BG_TASK_STATUSES = new Set([
  "DONE",
  "COMPLETED",
  "FAILED",
  "ERROR",
  "CANCELLED",
  "CANCELED",
  "EXITED",
  "STOPPED",
  "KILLED",
]);
const AGY_BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*(\S+)/i;
const AGY_BG_CRON_RE = /Task Description:\s*Cron:/i;
const AGY_SUBAGENT_ID_RE = /"conversationId"\s*:\s*"([^"]+)"/;
const AGY_ERROR_BODY_RE = /(?:^|\n)(?:Error:|Tool error|Encountered error|Blocked by\b|MCP error\b)/i;
const SEND_MESSAGE_ERROR_RE = /^(?:Failed to\b|Cannot send\b|Unable to send\b|Unknown recipient\b|Recipient\b[^\n]*\bnot found\b)/i;
const SUBAGENT_IDLE_STATES = new Set([
  "idle",
  "waiting",
  "unspecified",
  "paused",
  "stopped",
  "done",
  "completed",
  "failed",
  "error",
  "cancelled",
  "canceled",
]);
const SUBAGENT_DEAD_STATES = new Set(["killed", "terminated"]);

function parseAgySystemMessages(body, activeSubagents, knownSubagents) {
  if (typeof body !== "string" || !body) return [];
  const messages = [];
  for (const line of body.split(/\r?\n/)) {
    // Stop scanning once untrusted command/task log output begins so quoted `[Message]` lines
    // in stdout cannot inject fake still-running notices.
    if (/^(?:Command|Log) output:/i.test(line)) break;
    const match = AGY_MSG_LINE_RE.exec(line);
    if (!match) continue;
    const sender = match[1];
    messages.push({
      sender,
      contentFirstLine: (match[2] ?? "").trim(),
    });
    // Subagent replies can contain arbitrary multi-line prose/quotes after their header line.
    if (activeSubagents.has(sender) || knownSubagents.has(sender)) break;
  }
  return messages;
}

function stripAgyToolOutputPrefix(body) {
  if (typeof body !== "string" || !body) return { text: "", truncated: false };
  const withoutMeta = body.replace(AGY_METADATA_HEADER_RE, "").trimStart();
  const truncated = AGY_TRUNCATED_PREVIEW_RE.test(withoutMeta);
  const text = truncated ? withoutMeta.replace(AGY_TRUNCATED_PREVIEW_RE, "").trimStart() : withoutMeta;
  return { text, truncated };
}

function parseManageTaskStatus(body, fallbackTaskId) {
  const { text } = stripAgyToolOutputPrefix(body);
  if (!text) return null;
  let parsedTaskId = "";
  let status = "";
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && i < 10; i += 1) {
    const line = lines[i].trim();
    if (!line || /^Log output:/i.test(line)) break;
    const taskMatch = /^Task:\s*(\S+)\s*$/i.exec(line);
    if (taskMatch && !parsedTaskId) {
      parsedTaskId = taskMatch[1];
      continue;
    }
    const statusMatch = /^Status:\s*([A-Z_]+)\s*$/i.exec(line);
    if (statusMatch && !status) {
      status = statusMatch[1].toUpperCase();
    }
  }
  const taskId = parsedTaskId || fallbackTaskId;
  return taskId && status ? { taskId, status } : null;
}

function classifyManageTaskListItem(item, { activeCrons, daemonTasks }) {
  if (!isPlainObject(item)) return null;
  const id = typeof item.taskId === "string" ? item.taskId.trim() : "";
  if (!id) return null;
  const status = typeof item.status === "string" ? item.status.trim().toUpperCase() : "";
  const isTerminal = Boolean(status && TERMINAL_BG_TASK_STATUSES.has(status));
  const desc = typeof item.description === "string" ? item.description : "";
  const toolName = typeof item.toolName === "string" ? item.toolName : "";
  const isSchedule = toolName === "schedule" || /^\s*(?:Timer|Cron):/i.test(desc);
  const isCron = /^\s*Cron:/i.test(desc) || activeCrons.has(id);
  const isDaemon = (item.isDaemon === true && !isSchedule) || daemonTasks.has(id);
  return { id, isSchedule, isCron, isDaemon, isTerminal };
}

function parseJsonArrayTail(text) {
  const jsonArrayMatch = /^\s*\[/m.exec(text);
  if (!jsonArrayMatch) return null;
  const jsonStart = jsonArrayMatch.index + jsonArrayMatch[0].indexOf("[");
  const tail = text.slice(jsonStart).trim();
  let parsed = null;
  try {
    const candidate = JSON.parse(tail);
    if (Array.isArray(candidate)) parsed = candidate;
  } catch {
    const lastBracket = tail.lastIndexOf("]");
    if (lastBracket > 0) {
      try {
        const candidate = JSON.parse(tail.slice(0, lastBracket + 1));
        if (Array.isArray(candidate)) parsed = candidate;
      } catch {
        // Fall through to partial object extraction by caller.
      }
    }
  }
  return { tail, parsed };
}

function applyManageTaskList(body, sets) {
  const {
    activeBgTasks,
    activeTimers,
    activeCrons,
    daemonTasks,
    endedTasks,
    batchActiveBgTasks = null,
    batchActiveTimers = null,
    batchActiveCrons = null,
    recordTruncated = false,
  } = sets;
  const { text, truncated: bodyTruncated } = stripAgyToolOutputPrefix(body);
  const truncated = bodyTruncated || recordTruncated;
  if (!text) return;

  const reapplyBatchTasks = () => {
    if (batchActiveBgTasks) {
      for (const id of batchActiveBgTasks) {
        if (!endedTasks.has(id) && !daemonTasks.has(id)) activeBgTasks.add(id);
      }
    }
    if (batchActiveTimers) {
      for (const id of batchActiveTimers) {
        if (!endedTasks.has(id)) activeTimers.add(id);
      }
    }
    if (batchActiveCrons) {
      for (const id of batchActiveCrons) {
        if (!endedTasks.has(id)) activeCrons.add(id);
      }
    }
  };

  if (/^No background tasks are currently running\b/i.test(text)) {
    activeBgTasks.clear();
    activeTimers.clear();
    activeCrons.clear();
    reapplyBatchTasks();
    return;
  }

  const arrayTail = parseJsonArrayTail(text);
  if (arrayTail) {
    const { tail, parsed } = arrayTail;

    if (parsed && !truncated) {
      const nextBg = new Set();
      const nextTimers = new Set();
      const nextCrons = new Set();
      for (const item of parsed) {
        const info = classifyManageTaskListItem(item, sets);
        if (!info) continue;
        if (info.isTerminal) {
          endedTasks.add(info.id);
          continue;
        }
        if (endedTasks.has(info.id)) continue;
        if (info.isDaemon) {
          daemonTasks.add(info.id);
          continue;
        }
        nextBg.add(info.id);
        if (info.isSchedule || activeTimers.has(info.id)) nextTimers.add(info.id);
        if (info.isCron) nextCrons.add(info.id);
      }
      activeBgTasks.clear();
      for (const id of nextBg) activeBgTasks.add(id);
      activeTimers.clear();
      for (const id of nextTimers) activeTimers.add(id);
      activeCrons.clear();
      for (const id of nextCrons) activeCrons.add(id);
      reapplyBatchTasks();
      return;
    }

    // Truncated or partial JSON array: recover any intact task entries without clearing unrelated state.
    let matchedAny = false;
    for (const obj of extractJsonObjects(tail)) {
      const info = classifyManageTaskListItem(obj, sets);
      if (!info) continue;
      matchedAny = true;
      if (info.isTerminal) {
        endedTasks.add(info.id);
        activeTimers.delete(info.id);
        activeCrons.delete(info.id);
        activeBgTasks.delete(info.id);
        continue;
      }
      if (info.isDaemon) {
        daemonTasks.add(info.id);
        activeBgTasks.delete(info.id);
        continue;
      }
      if (!endedTasks.has(info.id)) {
        activeBgTasks.add(info.id);
        if (info.isSchedule) activeTimers.add(info.id);
        if (info.isCron) activeCrons.add(info.id);
      }
    }
    if (matchedAny) return;
  }

  // Plain-text fallback if manage_task list ever renders non-JSON status lines.
  for (const line of text.split(/\r?\n/)) {
    if (!/\bRUNNING\b/i.test(line)) continue;
    const idMatch = /\b(\S+\/task-\d+)\b/.exec(line);
    if (idMatch && !daemonTasks.has(idMatch[1]) && !endedTasks.has(idMatch[1])) {
      activeBgTasks.add(idMatch[1]);
    }
  }
}

function classifyManageSubagentItem(item) {
  if (!isPlainObject(item)) return null;
  const id = typeof item.conversationId === "string" ? item.conversationId.trim() : "";
  if (!id) return null;
  const state = typeof item.state === "string" ? item.state.trim().toLowerCase() : "";
  return {
    id,
    isRunning: state === "running",
    isIdle: SUBAGENT_IDLE_STATES.has(state),
    isDead: SUBAGENT_DEAD_STATES.has(state),
  };
}

function applyManageSubagentsList(
  body,
  {
    activeSubagents,
    knownSubagents,
    batchActiveSubagents = null,
    batchKnownSubagents = null,
    batchKilledSubagents = null,
    batchKilledAllSubagents = false,
    recordTruncated = false,
  },
) {
  const { text, truncated: bodyTruncated } = stripAgyToolOutputPrefix(body);
  const truncated = bodyTruncated || recordTruncated;
  if (!text) return;

  const reapplyBatchSubagents = () => {
    if (batchKnownSubagents) {
      for (const id of batchKnownSubagents) knownSubagents.add(id);
    }
    if (batchActiveSubagents) {
      for (const id of batchActiveSubagents) activeSubagents.add(id);
    }
  };

  const isBatchKilled = (id) =>
    Boolean(
      (batchKilledAllSubagents && !batchKnownSubagents?.has(id) && !batchActiveSubagents?.has(id))
      || batchKilledSubagents?.has(id),
    );

  if (/^(?:No active subagents\b|You have 0 active subagent\(s\)\b)/i.test(text)) {
    activeSubagents.clear();
    knownSubagents.clear();
    reapplyBatchSubagents();
    return;
  }

  const arrayTail = parseJsonArrayTail(text);
  if (!arrayTail) return;
  const { tail, parsed } = arrayTail;

  if (parsed && !truncated) {
    if (parsed.length === 0) {
      activeSubagents.clear();
      knownSubagents.clear();
      reapplyBatchSubagents();
      return;
    }
    const nextKnown = new Set();
    const nextActive = new Set();
    let matchedAny = false;
    for (const item of parsed) {
      const info = classifyManageSubagentItem(item);
      if (!info) continue;
      matchedAny = true;
      if (info.isDead || isBatchKilled(info.id)) continue;
      nextKnown.add(info.id);
      if (info.isRunning || (!info.isIdle && activeSubagents.has(info.id))) {
        nextActive.add(info.id);
      }
    }
    if (!matchedAny) return;
    knownSubagents.clear();
    for (const id of nextKnown) knownSubagents.add(id);
    activeSubagents.clear();
    for (const id of nextActive) activeSubagents.add(id);
    reapplyBatchSubagents();
    return;
  }

  // Truncated or partial JSON array: update any intact entries without clearing unrelated state.
  for (const obj of extractJsonObjects(tail)) {
    const info = classifyManageSubagentItem(obj);
    if (!info) continue;
    if (isBatchKilled(info.id)) continue;
    if (info.isDead) {
      if (!batchKnownSubagents?.has(info.id)) knownSubagents.delete(info.id);
      if (!batchActiveSubagents?.has(info.id)) activeSubagents.delete(info.id);
      continue;
    }
    knownSubagents.add(info.id);
    if (info.isRunning) {
      activeSubagents.add(info.id);
    } else if (info.isIdle && !batchActiveSubagents?.has(info.id)) {
      activeSubagents.delete(info.id);
    }
  }
}

function isAgyErrorRecord(rec, body, name = "") {
  if (rec.status === "ERROR" || rec.status === "FAILED" || rec.status === "CANCELLED") return true;
  const checkBody =
    name === "manage_task" || (rec.status === "RUNNING" && AGY_BG_TASK_ID_RE.test(body))
      ? body.split(/\r?\nLog output:/i, 1)[0]
      : body;
  if (AGY_ERROR_BODY_RE.test(checkBody)) return true;
  return false;
}

function isTruthyArg(val) {
  const u = unquoteArg(val);
  return u === true || u === "true";
}

function extractUserPromptBody(text) {
  if (typeof text !== "string" || !text) return "";
  let body = text.trim();
  const outer = /^<USER_REQUEST>\r?\n?([\s\S]*)\r?\n?<\/USER_REQUEST>/.exec(body);
  if (outer) body = outer[1].trim();
  body = body.replace(/^<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*/, "");
  const inner = /^<user_request>\r?\n?([\s\S]*)\r?\n?<\/user_request>/.exec(body);
  if (inner) body = inner[1].trim();
  while (TRAILING_INJECTED_BLOCK_RE.test(body)) {
    body = body.replace(TRAILING_INJECTED_BLOCK_RE, "").trim();
  }
  return body;
}

function stripQuotedPromptText(text) {
  if (typeof text !== "string" || !text) return "";
  const kept = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^\s*>/.test(line)) continue;
    const cleaned = line
      .replace(/`[^`\n]*`/g, " ")
      .replace(/"[^"\n]*"/g, " ")
      .replace(/\u201c[^\u201d\n]*\u201d/g, " ")
      .replace(/(^|[\s([:])'[^'\n]*'(?=$|[\s.,;:!?)])/g, "$1 ");
    kept.push(cleaned);
  }
  return kept.join("\n");
}

function prNumberSuffix(keyOrNumber) {
  if (typeof keyOrNumber !== "string" || !keyOrNumber) return null;
  const m = /(?:^|#)(\d+)$/.exec(keyOrNumber.trim());
  return m ? `#${m[1]}` : null;
}

function addPrWatchKey(activePrWatches, key) {
  if (!key || key === "*") {
    if (activePrWatches.size === 0) activePrWatches.add("*");
    return;
  }
  const suffix = prNumberSuffix(key);
  if (key.startsWith("#")) {
    for (const existing of activePrWatches) {
      if (existing.endsWith(key)) return;
    }
    if (activePrWatches.size === 1 && activePrWatches.has("*")) activePrWatches.delete("*");
    activePrWatches.add(key);
    return;
  }
  if (suffix) activePrWatches.delete(suffix);
  if (activePrWatches.size === 1 && activePrWatches.has("*")) activePrWatches.delete("*");
  activePrWatches.add(key);
}

function removePrWatchKey(activePrWatches, key) {
  if (!key || key === "*") {
    if (activePrWatches.size === 1) activePrWatches.clear();
    else activePrWatches.delete("*");
    return;
  }
  const suffix = prNumberSuffix(key);
  if (key.startsWith("#")) {
    let removed = activePrWatches.delete(key);
    const matching = [...activePrWatches].filter((k) => k.endsWith(key));
    if (matching.length === 1) {
      activePrWatches.delete(matching[0]);
      removed = true;
    }
    if (!removed) activePrWatches.delete("*");
    return;
  }
  let removed = activePrWatches.delete(key);
  if (suffix && activePrWatches.delete(suffix)) removed = true;
  if (!removed) activePrWatches.delete("*");
}

function resolvePrWatchKey(url, prNumber = null) {
  if (url) return canonicalPrKey(url);
  if (prNumber) return `#${prNumber}`;
  return "*";
}

function reconcilePrWatchPrompt(activePrWatches, rawText) {
  const body = extractUserPromptBody(rawText);
  if (!body || T3_DELEGATED_PREFIX_RE.test(body)) return;

  const nonEmptyLines = body
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length === 0) return;

  const firstUpdate = PR_UPDATE_HEADER_RE.exec(nonEmptyLines[0]);
  const firstEnd = firstUpdate ? null : PR_END_LINE_RE.exec(nonEmptyLines[0]);
  if (firstUpdate || firstEnd) {
    // Singular T3 active-watch footer always applies to the single top-level PR update
    // (combinePullRequestWatchWakes uses the plural "Each PR T3 Code still watches..." footer),
    // so comment lines inside the update body cannot spoof additional sections or stop notices.
    if (firstUpdate && nonEmptyLines.length > 1 && PR_SINGULAR_ACTIVE_FOOTER_RE.test(nonEmptyLines.at(-1))) {
      addPrWatchKey(activePrWatches, resolvePrWatchKey(firstUpdate[2] ?? null, firstUpdate[1] ?? null));
      return;
    }

    let hasActiveFooter = false;
    if (nonEmptyLines.length > 1 && PR_ACTIVE_FOOTER_RE.test(nonEmptyLines.at(-1))) {
      hasActiveFooter = true;
      nonEmptyLines.pop();
    }

    const sections = [];
    let fenced = false;
    for (const line of nonEmptyLines) {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (fenced || /^\s*>/.test(line)) continue;
      const endMatch = PR_END_LINE_RE.exec(line);
      if (endMatch) {
        sections.push({ kind: "end", prNumber: endMatch[1] ?? null, url: endMatch[2] ?? null });
        continue;
      }
      const updateMatch = PR_UPDATE_HEADER_RE.exec(line);
      if (updateMatch) {
        sections.push({ kind: "update", prNumber: updateMatch[1] ?? null, url: updateMatch[2] ?? null, lastLine: "" });
        continue;
      }
      if (sections.length > 0 && sections.at(-1).kind === "update") {
        sections.at(-1).lastLine = line;
      }
    }

    for (const sec of sections) {
      const key = resolvePrWatchKey(sec.url, sec.prNumber);
      if (sec.kind === "end") {
        removePrWatchKey(activePrWatches, key);
      } else if (PR_STOPPED_EXHAUSTED_LINE_RE.test(sec.lastLine)) {
        removePrWatchKey(activePrWatches, key);
      } else if (hasActiveFooter || PR_ACTIVE_FOOTER_RE.test(sec.lastLine)) {
        addPrWatchKey(activePrWatches, key);
      }
    }
    return;
  }

  // Fallback for shorter / non-standard PR-watch prompt formats (ignoring quoted/code snippets).
  const unquoted = stripQuotedPromptText(body);
  if (PR_STOPPED_WATCH_RE.test(unquoted)) {
    const url = PR_URL_RE.exec(unquoted)?.[0] ?? null;
    const prNumber = PR_NUMBER_RE.exec(unquoted)?.[1] ?? null;
    removePrWatchKey(activePrWatches, resolvePrWatchKey(url, prNumber));
    return;
  }
  if (PR_STAYS_WATCHED_SENTENCE_RE.test(unquoted)) {
    const url = PR_URL_RE.exec(unquoted)?.[0] ?? null;
    const prNumber = PR_NUMBER_RE.exec(unquoted)?.[1] ?? null;
    addPrWatchKey(activePrWatches, resolvePrWatchKey(url, prNumber));
  }
}

const DELEGATE_MAILBOX_SINGLE_RE =
  /^Delegated task\s+turn ended\.\s*Read the result with task_status\s+(\{[^\n]+\})\s*$/i;
const DELEGATE_MAILBOX_MULTI_RE =
  /^Delegated tasks\s+turns ended\.\s*Call task_status once per taskId in\s+(\[[^\n]+\])\s*$/i;
const DELEGATE_TASKS_LIST_ENDED_RE =
  /^Delegated tasks\s+(.+?)\s+turns ended\.?(?:\s*$|\s+Call task_status\b)/i;
const DELEGATE_ID_TURN_ENDED_RE =
  /^Delegated task\s+([^\s"[\]]+)\s+turn ended(?:\.\s*Use task_status with taskId\s+([^\s,;]+?)\s+to read the result\.?|\.?)\s*$/i;
const DELEGATE_BRACKET_OUTCOME_RE =
  /\s\[(turn ended|completed|failed|cancelled|canceled|interrupted)\](?=\s|:|\.|$)/gi;
const DELEGATE_BRACKET_AFTER_RE =
  /^(?:in child thread\s+([^\s()]+?)(?=\s|\(|[:.]\s*$|\.\s*Use\b|$)\s*)?(?:\((?!\u2026|\.\.\.)[^)\n]*\)\s*)*(?:\((?:\u2026|\.\.\.)([^)\s]+)\)\s*)?(?::\s*$|\.\s*Use task_status with taskId\s+([^\s,;]+?)\s+to read the result\.?\s*$|\.?$)/i;
const DELEGATE_STOPPED_NOTE_HEADER_RE =
  /^Note:\s+Stop on this thread also stopped these delegated tasks before they finished\b/i;
const DELEGATE_STOPPED_NOTE_ITEM_RE = /^-\s+.*\(task\s+([^\s)]+)\)\s*$/i;
const DELEGATE_STOPPED_NOTE_MORE_RE = /^-\s+and\s+\d+\s+more\s*$/i;

function removeDelegateByMatch(state, { taskId = "", childThreadId = "", suffix = "" }) {
  const { activeDelegates, delegateThreads } = state;
  if (activeDelegates.size === 0) return;

  if (taskId) {
    if (activeDelegates.delete(taskId)) {
      delegateThreads.delete(taskId);
      return;
    }
    // Explicit taskId was not active: only clear matching fallback keys, never an unrelated live taskId.
    if (childThreadId) {
      let removedFallback = false;
      for (const id of [...activeDelegates]) {
        if (!FALLBACK_DELEGATE_KEY_RE.test(id)) continue;
        const mapped = delegateThreads.get(id);
        if (mapped && threadIdsMatch(mapped, childThreadId)) {
          activeDelegates.delete(id);
          delegateThreads.delete(id);
          removedFallback = true;
        }
      }
      if (removedFallback) return;
    }
    if (activeDelegates.size === 1) {
      const [only] = activeDelegates;
      if (FALLBACK_DELEGATE_KEY_RE.test(only)) {
        activeDelegates.delete(only);
        delegateThreads.delete(only);
      }
    }
    return;
  }

  if (childThreadId) {
    const matchingByThread = [];
    for (const id of activeDelegates) {
      const mapped = delegateThreads.get(id);
      if (mapped && threadIdsMatch(mapped, childThreadId)) {
        matchingByThread.push(id);
      }
    }
    if (matchingByThread.length > 0) {
      const toRemove = suffix
        ? matchingByThread.filter((id) => id.endsWith(suffix) || FALLBACK_DELEGATE_KEY_RE.test(id))
        : matchingByThread;
      if (toRemove.length > 0) {
        for (const id of toRemove) {
          activeDelegates.delete(id);
          delegateThreads.delete(id);
        }
        return;
      }
      // Every active task on this thread has an explicit ID contradicting the suffix; do not drop them.
      return;
    }
  }

  if (suffix) {
    const matchingBySuffix = [...activeDelegates].filter((id) => id.endsWith(suffix));
    if (matchingBySuffix.length === 1) {
      activeDelegates.delete(matchingBySuffix[0]);
      delegateThreads.delete(matchingBySuffix[0]);
      return;
    }
  }

  // If the only active delegate was recorded with a fallback key (because delegate_task omitted taskId),
  // a concrete terminal notice clears it.
  if (activeDelegates.size === 1) {
    const [only] = activeDelegates;
    if (FALLBACK_DELEGATE_KEY_RE.test(only)) {
      activeDelegates.delete(only);
      delegateThreads.delete(only);
    }
  }
}

function reconcileDelegatePrompt(state, rawText) {
  if (state.activeDelegates.size === 0) return;
  const body = extractUserPromptBody(rawText);
  if (!body || T3_DELEGATED_PREFIX_RE.test(body)) return;

  let fenced = false;
  let inStoppedTasksNote = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const trimmed = line.trimStart();
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      inStoppedTasksNote = false;
      continue;
    }
    if (fenced || !trimmed || trimmed.startsWith(">")) {
      if (!trimmed) inStoppedTasksNote = false;
      continue;
    }

    if (inStoppedTasksNote) {
      if (DELEGATE_STOPPED_NOTE_MORE_RE.test(line)) {
        state.activeDelegates.clear();
        state.delegateThreads.clear();
        inStoppedTasksNote = false;
        continue;
      }
      const itemMatch = DELEGATE_STOPPED_NOTE_ITEM_RE.exec(line);
      if (itemMatch) {
        removeDelegateByMatch(state, { taskId: itemMatch[1].trim() });
        continue;
      }
      if (line.startsWith("- ")) continue;
      inStoppedTasksNote = false;
    }

    if (DELEGATE_STOPPED_NOTE_HEADER_RE.test(line)) {
      inStoppedTasksNote = true;
      continue;
    }

    const singleMailbox = DELEGATE_MAILBOX_SINGLE_RE.exec(line);
    if (singleMailbox) {
      const parsed = tryParseJsonObject(singleMailbox[1]);
      const taskId = normalizeNonEmptyString(parsed?.taskId);
      if (taskId) removeDelegateByMatch(state, { taskId });
      continue;
    }

    const multiMailbox = DELEGATE_MAILBOX_MULTI_RE.exec(line);
    if (multiMailbox) {
      try {
        const ids = JSON.parse(multiMailbox[1]);
        if (Array.isArray(ids)) {
          for (const rawId of ids) {
            const taskId = normalizeNonEmptyString(rawId);
            if (taskId) removeDelegateByMatch(state, { taskId });
          }
        }
      } catch {
        // Ignore malformed array
      }
      continue;
    }

    const listEnded = DELEGATE_TASKS_LIST_ENDED_RE.exec(line);
    if (listEnded) {
      const rawIds = listEnded[1].trim();
      let ids = [];
      if (rawIds.startsWith("[")) {
        try {
          const parsed = JSON.parse(rawIds);
          if (Array.isArray(parsed)) ids = parsed;
        } catch {
          ids = [];
        }
      } else {
        ids = rawIds
          .split(/[\s,]+/)
          .map((token) => token.trim())
          .filter((token) => token && token.toLowerCase() !== "and");
      }
      for (const rawId of ids) {
        const taskId = normalizeNonEmptyString(rawId);
        if (taskId) removeDelegateByMatch(state, { taskId });
      }
      continue;
    }

    const idEnded = DELEGATE_ID_TURN_ENDED_RE.exec(line);
    if (idEnded) {
      const taskId = (idEnded[2] || idEnded[1] || "").trim();
      if (taskId) removeDelegateByMatch(state, { taskId });
      continue;
    }

    if (/^Delegated task\s+/i.test(line)) {
      const matches = [...line.matchAll(DELEGATE_BRACKET_OUTCOME_RE)];
      for (let i = matches.length - 1; i >= 0; i -= 1) {
        const outcomeMatch = matches[i];
        const after = line.slice(outcomeMatch.index + outcomeMatch[0].length).trim();
        const afterMatch = DELEGATE_BRACKET_AFTER_RE.exec(after);
        if (!afterMatch) continue;
        const before = line.slice("Delegated task".length, outcomeMatch.index).trim();
        let leadingTaskId = "";
        if (before && !before.startsWith('"')) {
          const tokenMatch = /^([^\s"]+)/.exec(before);
          if (tokenMatch) leadingTaskId = tokenMatch[1].trim();
        }
        const childThreadId = (afterMatch[1] ?? "").trim();
        const suffix = (afterMatch[2] ?? "").trim();
        const pointerTaskId = (afterMatch[3] ?? "").trim();
        removeDelegateByMatch(state, {
          taskId: pointerTaskId || leadingTaskId,
          childThreadId,
          suffix,
        });
        break;
      }
    }
  }
}

const FALLBACK_LAUNCHED_KEY_RE = /^launched-\d+$/;
const LAUNCHED_THREAD_ENDED_RE =
  /^The thread you launched,\s+.+?,\s+ended:\s+[^\s.]+\.\s+Read it with t3_thread_read threadId\s+([^\s]+?)(?:\s+environmentId\s+[^\s]+?)?\.?\s*$/i;

function removeLaunchedThread(activeLaunchedThreads, endedThreadId) {
  if (activeLaunchedThreads.size === 0 || !endedThreadId) return;
  for (const id of [...activeLaunchedThreads]) {
    if (threadIdsMatch(id, endedThreadId)) {
      activeLaunchedThreads.delete(id);
      return;
    }
  }
  if (activeLaunchedThreads.size === 1) {
    const [only] = activeLaunchedThreads;
    if (FALLBACK_LAUNCHED_KEY_RE.test(only)) {
      activeLaunchedThreads.delete(only);
    }
  }
}

function reconcileLaunchedThreadPrompt(activeLaunchedThreads, rawText) {
  if (activeLaunchedThreads.size === 0) return;
  const body = extractUserPromptBody(rawText);
  if (!body || T3_DELEGATED_PREFIX_RE.test(body)) return;

  let fenced = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const trimmed = line.trimStart();
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !trimmed || trimmed.startsWith(">")) continue;
    const match = LAUNCHED_THREAD_ENDED_RE.exec(line);
    if (match) {
      const endedThreadId = match[1].trim();
      if (endedThreadId) removeLaunchedThread(activeLaunchedThreads, endedThreadId);
    }
  }
}

/**
 * Scans a Claude Code or Antigravity JSONL transcript and summarizes currently active
 * wakeup mechanisms at the end of the transcript.
 * Returns `{ hasTimer: boolean, hasAsync: boolean, readable: boolean }`.
 */
export function activeWakeups(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath || !existsSync(transcriptPath)) {
    return { hasTimer: false, hasAsync: false, readable: false };
  }
  let text;
  try {
    text = readFileSync(transcriptPath, "utf8");
  } catch {
    return { hasTimer: false, hasAsync: false, readable: false };
  }

  const activeTimers = new Set(); // Antigravity task IDs for schedule/timer tasks
  const activeCrons = new Set(); // Recurring cron task IDs (stay active across fires)
  const activeBgTasks = new Set(); // Antigravity non-daemon background task IDs (RUNNING)
  const daemonTasks = new Set(); // Antigravity daemon run_command task IDs (never wakeups)
  const endedTasks = new Set(); // Antigravity task IDs confirmed finished/killed (never re-activated)
  const activeSubagents = new Set(); // Antigravity subagent conversationIds currently running
  const knownSubagents = new Set(); // Antigravity live direct subagent conversationIds (survive replies until killed)
  const activePrWatches = new Set(); // Canonical PR watch keys across turns
  const activeDelegates = new Set(); // Active T3 delegate_task / follow-up taskIds across turns
  const delegateThreads = new Map(); // taskId -> childThreadId for thread-based completion matching
  const activeLaunchedThreads = new Set(); // Active T3 t3_thread_launch(notifyOnCompletion: true) threadIds across turns

  // Per-turn flags are reserved strictly for mechanisms without persistent IDs/sets:
  // - currentTurnHasTimer: ScheduleWakeup, Monitor, schedule_task, Claude background Bash
  // - currentTurnHasAsync: untracked RUNNING run_workflow, Claude background Agent
  const wakeState = {
    activePrWatches,
    activeDelegates,
    delegateThreads,
    delegateFallbackSeq: 0,
    activeLaunchedThreads,
    launchedFallbackSeq: 0,
    currentTurnHasTimer: false,
    currentTurnHasAsync: false,
  };
  let pendingAgyCalls = []; // FIFO queue for matching Antigravity GENERIC outputs to tool_calls
  const pendingClaudeCalls = new Map(); // tool_use id -> { name, input }
  let subagentFallbackSeq = 0;

  // Same-PLANNER_RESPONSE parallel batch state: Antigravity executes sibling tool_calls
  // concurrently, so a concurrent manage_subagents("list") / manage_task("list") can capture
  // a snapshot before a sibling invoke_subagent / send_message / kill / schedule completes.
  const batchKnownSubagents = new Set();
  const batchActiveSubagents = new Set();
  const batchKilledSubagents = new Set();
  let batchKilledAllSubagents = false;
  const batchActiveBgTasks = new Set();
  const batchActiveTimers = new Set();
  const batchActiveCrons = new Set();

  function resetAgyBatchState() {
    batchKnownSubagents.clear();
    batchActiveSubagents.clear();
    batchKilledSubagents.clear();
    batchKilledAllSubagents = false;
    batchActiveBgTasks.clear();
    batchActiveTimers.clear();
    batchActiveCrons.clear();
  }

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object" || rec.isSidechain || rec.forkedFrom) continue;

    // --- Antigravity transcript records ---
    if (rec.type === "USER_INPUT") {
      wakeState.currentTurnHasTimer = false;
      wakeState.currentTurnHasAsync = false;
      pendingAgyCalls = [];
      resetAgyBatchState();
      const userBody = typeof rec.content === "string" ? rec.content : "";
      reconcilePrWatchPrompt(activePrWatches, userBody);
      reconcileDelegatePrompt(wakeState, userBody);
      reconcileLaunchedThreadPrompt(activeLaunchedThreads, userBody);
      continue;
    }

    if (rec.type === "SYSTEM_MESSAGE") {
      const body = typeof rec.content === "string" ? rec.content : "";
      const messages = parseAgySystemMessages(body, activeSubagents, knownSubagents);
      if (messages.length > 0) {
        // Only treat as a new turn boundary when no tool calls from an in-flight turn are awaiting GENERIC outputs.
        if (pendingAgyCalls.length === 0) {
          wakeState.currentTurnHasTimer = false;
          wakeState.currentTurnHasAsync = false;
        }
        for (const { sender, contentFirstLine } of messages) {
          const isStillRunningNotice =
            !activeTimers.has(sender) &&
            !activeCrons.has(sender) &&
            !activeSubagents.has(sender) &&
            !knownSubagents.has(sender) &&
            AGY_STILL_RUNNING_CONTENT_RE.test(contentFirstLine);
          if (isStillRunningNotice) {
            if (!daemonTasks.has(sender) && !endedTasks.has(sender)) {
              activeBgTasks.add(sender);
            }
          } else {
            if (!activeCrons.has(sender)) {
              if (activeBgTasks.has(sender) || activeTimers.has(sender)) {
                endedTasks.add(sender);
              }
              activeTimers.delete(sender);
              activeBgTasks.delete(sender);
              batchActiveTimers.delete(sender);
              batchActiveBgTasks.delete(sender);
            }
            activeSubagents.delete(sender);
            batchActiveSubagents.delete(sender);
          }
        }
      }
      continue;
    }

    if (rec.type === "PLANNER_RESPONSE") {
      resetAgyBatchState();
      if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) {
        pendingAgyCalls = [];
        for (const tc of rec.tool_calls) {
          pendingAgyCalls.push(unwrapMcpTool(tc?.name ?? "", tc?.args ?? {}));
        }
      }
      continue;
    }

    if (rec.type === "GENERIC") {
      const body = typeof rec.content === "string" ? rec.content : "";
      const call = pendingAgyCalls.shift();
      const name = call?.name ?? "";
      const args = call?.args ?? {};
      const errored = isAgyErrorRecord(rec, body, name);

      if (errored) continue;

      const recordTruncated = Array.isArray(rec.truncated_fields) && rec.truncated_fields.includes("content");

      // Background task started (schedule timer/cron, non-daemon run_command, run_workflow)
      const bgMatch = AGY_BG_TASK_ID_RE.exec(body);
      if (bgMatch && rec.status === "RUNNING") {
        const id = bgMatch[1];
        const isDaemonCmd = name === "run_command" && isTruthyArg(args?.IsDaemon);
        if (isDaemonCmd) {
          daemonTasks.add(id);
        } else {
          activeBgTasks.add(id);
          batchActiveBgTasks.add(id);
          if (name === "schedule" || AGY_BG_CRON_RE.test(body) || /Task Description:\s*Timer:/i.test(body)) {
            activeTimers.add(id);
            batchActiveTimers.add(id);
          }
          if (AGY_BG_CRON_RE.test(body) || (name === "schedule" && Boolean(unquoteArg(args?.CronExpression ?? "")))) {
            activeCrons.add(id);
            batchActiveCrons.add(id);
          }
        }
      }

      if (applyT3WakeupTool(name, args, body, wakeState)) {
        // Handled by shared T3 wakeup tool logic.
      } else if (name === "run_command" && rec.status !== "RUNNING") {
        const command = unquoteArg(args?.CommandLine ?? args?.command ?? "");
        applyAcpMcpCalls(command, body, wakeState);
      } else if (name === "run_workflow") {
        if (rec.status === "RUNNING" && !bgMatch) {
          wakeState.currentTurnHasAsync = true;
        }
      } else if (name === "invoke_subagent") {
        const subMatch = AGY_SUBAGENT_ID_RE.exec(body);
        if (subMatch) {
          const subId = subMatch[1].trim();
          if (subId) {
            knownSubagents.add(subId);
            activeSubagents.add(subId);
            batchKnownSubagents.add(subId);
            batchActiveSubagents.add(subId);
            batchKilledSubagents.delete(subId);
          } else {
            const fallbackId = `subagent-${++subagentFallbackSeq}`;
            activeSubagents.add(fallbackId);
            batchActiveSubagents.add(fallbackId);
          }
        } else {
          const fallbackId = `subagent-${++subagentFallbackSeq}`;
          activeSubagents.add(fallbackId);
          batchActiveSubagents.add(fallbackId);
        }
      } else if (name === "send_message") {
        const { text: strippedBody } = stripAgyToolOutputPrefix(body);
        if (!parseToolResultBody(body)?.isError && !SEND_MESSAGE_ERROR_RE.test(strippedBody)) {
          const rawRecipient = unquoteArg(args?.Recipient ?? args?.recipient ?? "");
          const recipient = typeof rawRecipient === "string" ? rawRecipient.trim() : "";
          if (recipient && knownSubagents.has(recipient)) {
            activeSubagents.add(recipient);
            batchKnownSubagents.add(recipient);
            batchActiveSubagents.add(recipient);
            batchKilledSubagents.delete(recipient);
          }
        }
      } else if (name === "manage_task") {
        const action = String(unquoteArg(args?.Action ?? "")).trim().toLowerCase();
        const taskId = String(unquoteArg(args?.TaskId ?? "")).trim();
        if (action === "kill" && taskId) {
          endedTasks.add(taskId);
          activeTimers.delete(taskId);
          activeCrons.delete(taskId);
          activeBgTasks.delete(taskId);
          batchActiveTimers.delete(taskId);
          batchActiveCrons.delete(taskId);
          batchActiveBgTasks.delete(taskId);
        } else if (action === "status") {
          const statusInfo = parseManageTaskStatus(body, taskId);
          if (statusInfo) {
            if (statusInfo.status === "RUNNING") {
              if (!daemonTasks.has(statusInfo.taskId) && !endedTasks.has(statusInfo.taskId)) {
                activeBgTasks.add(statusInfo.taskId);
              }
            } else if (TERMINAL_BG_TASK_STATUSES.has(statusInfo.status)) {
              endedTasks.add(statusInfo.taskId);
              activeTimers.delete(statusInfo.taskId);
              activeCrons.delete(statusInfo.taskId);
              activeBgTasks.delete(statusInfo.taskId);
              batchActiveTimers.delete(statusInfo.taskId);
              batchActiveCrons.delete(statusInfo.taskId);
              batchActiveBgTasks.delete(statusInfo.taskId);
            }
          }
        } else if (action === "list") {
          applyManageTaskList(body, {
            activeBgTasks,
            activeTimers,
            activeCrons,
            daemonTasks,
            endedTasks,
            batchActiveBgTasks,
            batchActiveTimers,
            batchActiveCrons,
            recordTruncated,
          });
        }
      } else if (name === "manage_subagents") {
        const action = String(unquoteArg(args?.Action ?? "")).trim().toLowerCase();
        if (action === "kill_all") {
          activeSubagents.clear();
          knownSubagents.clear();
          batchActiveSubagents.clear();
          batchKnownSubagents.clear();
          batchKilledAllSubagents = true;
        } else if (action === "kill") {
          let ids = args?.ConversationIds;
          if (typeof ids === "string") {
            try {
              ids = JSON.parse(unquoteArg(ids));
            } catch {
              ids = [];
            }
          }
          if (Array.isArray(ids)) {
            for (const id of ids) {
              const sid = String(id).trim();
              if (!sid) continue;
              activeSubagents.delete(sid);
              knownSubagents.delete(sid);
              batchActiveSubagents.delete(sid);
              batchKnownSubagents.delete(sid);
              batchKilledSubagents.add(sid);
            }
          }
        } else if (action === "list") {
          applyManageSubagentsList(body, {
            activeSubagents,
            knownSubagents,
            batchActiveSubagents,
            batchKnownSubagents,
            batchKilledSubagents,
            batchKilledAllSubagents,
            recordTruncated,
          });
        }
      }
      continue;
    }

    // --- Claude Code transcript records ---
    if (rec.type === "user") {
      if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) continue;
      const content = rec.message?.content;
      const toolResults = Array.isArray(content)
        ? content.filter((block) => block?.type === "tool_result")
        : [];
      if (toolResults.length > 0) {
        for (const tr of toolResults) {
          const call = pendingClaudeCalls.get(tr.tool_use_id);
          pendingClaudeCalls.delete(tr.tool_use_id);
          if (!call || tr.is_error === true) continue;
          const trBody = userText(tr.content);
          const { name, input } = call;
          if (name === "ScheduleWakeup" || name === "Monitor") {
            wakeState.currentTurnHasTimer = true;
          } else if (applyT3WakeupTool(name, input, trBody, wakeState)) {
            // Handled by shared T3 wakeup tool logic.
          } else if (name === "Agent" && input.run_in_background === true) {
            wakeState.currentTurnHasAsync = true;
          } else if (name === "Bash") {
            if (input.run_in_background === true) {
              wakeState.currentTurnHasTimer = true;
            } else {
              applyAcpMcpCalls(typeof input.command === "string" ? input.command : "", trBody, wakeState);
            }
          }
        }
        continue;
      }

      const textBody = userText(content);
      if (INJECTED_USER.test(textBody)) continue;

      // Both explicit user prompts and system-delivered wakeup turns start a new turn.
      wakeState.currentTurnHasTimer = false;
      wakeState.currentTurnHasAsync = false;
      pendingClaudeCalls.clear();
      reconcilePrWatchPrompt(activePrWatches, textBody);
      reconcileDelegatePrompt(wakeState, textBody);
      reconcileLaunchedThreadPrompt(activeLaunchedThreads, textBody);
      continue;
    }

    if (rec.type === "assistant") {
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type !== "tool_use" || !block.id) continue;
        const unwrapped = unwrapMcpTool(block.name ?? "", block.input);
        pendingClaudeCalls.set(block.id, {
          name: unwrapped.name,
          input: unwrapped.args,
        });
      }
    }
  }

  const hasTimer = activeTimers.size > 0 || activeBgTasks.size > 0 || wakeState.currentTurnHasTimer;
  const hasAsync =
    hasTimer
    || activePrWatches.size > 0
    || activeSubagents.size > 0
    || activeDelegates.size > 0
    || activeLaunchedThreads.size > 0
    || wakeState.currentTurnHasAsync;
  return { hasTimer, hasAsync, readable: true };
}

/** Evaluates a Stop hook payload. Returns `{ block: boolean, reason?: string }`. */
export function checkStopWakeup(input, env = process.env) {
  if (!input || input.stop_hook_active) return { block: false };
  if (env?.GUARD_WAKEUP === "off") return { block: false };
  const session = detectSession(env, input);
  if (session.headless) return { block: false };
  const message = input.last_assistant_message;
  if (typeof message !== "string" || !message.trim()) return { block: false };

  const claim = detectWakeupClaim(message);
  if (!claim) return { block: false };

  const state = activeWakeups(input.transcript_path);
  if (!state.readable) return { block: false };

  if (claim.kind === "timer" && !state.hasTimer) {
    return {
      block: true,
      reason:
        `Your reply promises a timed check-back ("${claim.match}"), but this turn has no active timer or background task to wake you up (guard-wakeup hook).\n`
        + "Call `schedule` (Antigravity) / `ScheduleWakeup` (Claude Code) or start a background task before ending your turn, "
        + "or revise the reply if you are handing back to the user instead of waking up automatically.",
    };
  }

  if (claim.kind === "async" && !state.hasAsync) {
    return {
      block: true,
      reason:
        `Your reply promises an automatic wakeup or continuation ("${claim.match}"), but no timer, PR watch, delegate, subagent, or background task is active to wake you up (guard-wakeup hook).\n`
        + "Start the wake mechanism (`schedule` / `ScheduleWakeup`, `watch_pull_request`, `delegate_task`, `t3_thread_launch` with `notifyOnCompletion: true`, `invoke_subagent`, or a background command) before ending your turn, "
        + "or revise the reply if you are handing back to the user.",
    };
  }

  return { block: false };
}

if (import.meta.main) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.exit(0);
  }
  const result = checkStopWakeup(input);
  if (result.block) {
    process.stderr.write(`${result.reason}\n`);
    process.exit(2);
  }
}
