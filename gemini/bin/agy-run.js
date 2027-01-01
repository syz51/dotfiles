#!/usr/bin/env bun
/**
 * agy-run: Headless Antigravity CLI runner backed by the official first-party `agy`
 * headless mode (`agy --input-format stream-json --output-format stream-json`).
 *
 * Uses `agy`'s own native sign-in (macOS Keychain / native CLI auth) — never extracts or
 * copies OAuth tokens from T3 Code or any other application, and never wraps `agy acp`.
 *
 * Provides CLI compatibility flags and stream-json output for:
 *   - agents/factory (friction capture, scoring, proposals, weekly reviews, ui-climb judges)
 *   - ad-hoc headless prompts
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildAgyCliSettings,
  buildAgyPolicy,
  evaluateToolCall,
  expandHome,
  loadMcpConfigObject,
  runLifecycleHooks,
} from "./agy-run-policy.js";
import { SESSION_VARIABLE } from "../../agents/bin/session-env.js";
import { cockpitReadDenyPaths } from "../../agents/lib/cockpit-paths.js";

const DEFAULT_MODEL = "gemini-4-neon";
const DEFAULT_EFFORT = "low";
const DEFAULT_TIMEOUT_MS = 240_000;
export const AGY_TIMEOUT_EXIT_CODE = 124;

export class AgyTimeoutError extends Error {
  constructor(message, { partial = null } = {}) {
    super(message);
    this.name = "AgyTimeoutError";
    this.code = "ETIMEDOUT";
    this.exitCode = AGY_TIMEOUT_EXIT_CODE;
    if (partial) this.partial = partial;
  }
}

export function resolveAgyBinary(env = process.env) {
  if (env.AGY_RUN_BIN) return env.AGY_RUN_BIN;
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "agy");
    if (existsSync(candidate)) return candidate;
  }
  const home = env.HOME || homedir();
  const localAgy = join(home, ".local", "bin", "agy");
  if (existsSync(localAgy)) return localAgy;
  throw new Error(
    "Could not find official `agy` CLI (~/.local/bin/agy). Install it via `curl -fsSL https://antigravity.google/cli/install.sh | bash` and run `agy` once to sign in, or set AGY_RUN_BIN.",
  );
}

function cleanBaseEnv(env = process.env) {
  const dropExact = new Set([
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "AI_AGENT",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GEMINI_HOME",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
    "SSH_CLIENT",
    "SSH_CONNECTION",
    "SSH_TTY",
    "AGY_RUN_POLICY_FILE",
    "AGY_RUN_ACTIVE",
    "ANTIGRAVITY_CONVERSATION_ID",
    "BOARD_RUN_ID",
    "BOARD_SESSION_ID",
    "ORCA_AGENT_SESSION_ID",
    "ORCA_STRUCTURED_SESSION",
    "ORCA_ENVIRONMENT",
    "ORCA_PAIRING_CODE",
  ]);
  const dropPrefix = ["CLAUDE_", "T3CODE_", "T3_", "AGY_ACP_", "HERDR_"];
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (SESSION_VARIABLE.test(k) || dropExact.has(k) || dropPrefix.some((p) => k.startsWith(p))) {
      continue;
    }
    out[k] = v;
  }
  out.AGENT_BOARD_HOOKS = "off";
  out.AGY_RUN_ACTIVE = "1";
  return out;
}

function extForMime(mimeType) {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("webp")) return ".webp";
  if (m.includes("gif")) return ".gif";
  return ".png";
}

function mimeForPath(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

function extractLastBalancedJson(text) {
  let lastParsed;
  let found = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          try {
            lastParsed = JSON.parse(text.slice(start, i + 1));
            found = true;
          } catch {}
          start = -1;
        }
      }
    }
  }
  return found ? { found: true, value: lastParsed } : { found: false };
}

function parseFencedBlock(raw) {
  const nl = raw.indexOf("\n");
  if (nl !== -1) {
    const firstLine = raw.slice(0, nl).replace(/\r$/, "").trim();
    const rest = raw.slice(nl + 1);
    if (!firstLine) {
      return { tag: "", body: rest.trim() };
    }
    const langMatch = /^([A-Za-z][A-Za-z0-9_+.#/-]*)(?:[ \t]+(.*))?$/.exec(firstLine);
    if (langMatch) {
      const tag = langMatch[1].toLowerCase();
      const trailing = (langMatch[2] || "").trim();
      const restTrimmed = rest.trim();
      if (trailing && (!restTrimmed || trailing.startsWith("{") || trailing.startsWith("["))) {
        return { tag, body: restTrimmed ? `${trailing}\n${restTrimmed}` : trailing };
      }
      return { tag, body: restTrimmed };
    }
    return { tag: "", body: raw.trim() };
  }

  const single = raw.trim();
  const inlineMatch = /^([A-Za-z][A-Za-z0-9_+.#/-]*)[ \t]+([\s\S]+)$/.exec(single);
  if (inlineMatch) {
    return { tag: inlineMatch[1].toLowerCase(), body: inlineMatch[2].trim() };
  }
  return { tag: "", body: single };
}

export function extractJsonFromText(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const jsonFences = [];
    const untaggedFences = [];
    const otherFences = [];
    for (const match of trimmed.matchAll(/```([\s\S]*?)```/g)) {
      const { tag, body } = parseFencedBlock(match[1]);
      if (!body) continue;
      if (tag === "json") {
        jsonFences.push(body);
      } else if (tag === "") {
        untaggedFences.push(body);
      } else {
        otherFences.push(body);
      }
    }
    for (const candidates of [jsonFences, untaggedFences, otherFences]) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        try {
          return JSON.parse(candidates[i]);
        } catch {}
      }
    }
    const firstObj = trimmed.indexOf("{");
    const firstArr = trimmed.indexOf("[");
    let start = -1;
    let endChar = "}";
    if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
      start = firstObj;
      endChar = "}";
    } else if (firstArr !== -1) {
      start = firstArr;
      endChar = "]";
    }
    if (start !== -1) {
      const end = trimmed.lastIndexOf(endChar);
      if (end > start) {
        try {
          return JSON.parse(trimmed.slice(start, end + 1));
        } catch {
          // Fall through to balanced top-level JSON scanner (e.g. concatenated multi-turn outputs)
        }
      }
    }
    const balanced = extractLastBalancedJson(trimmed);
    if (balanced.found) {
      return balanced.value;
    }
    throw new Error(`Could not extract JSON from model output: ${trimmed.slice(0, 300)}`);
  }
}

export function mapEffort(effort) {
  const e = (effort || DEFAULT_EFFORT).toLowerCase();
  if (["low", "medium", "high", "xhigh"].includes(e)) return e;
  if (e === "max") return "xhigh";
  return DEFAULT_EFFORT;
}

export function normalizeModel(model) {
  if (!model) return DEFAULT_MODEL;
  const m = model.toLowerCase();
  if (m.startsWith("gemini-")) return model;
  if (m.includes("claude") || m === "opus" || m === "haiku" || m === "sonnet" || m === "fable") {
    return DEFAULT_MODEL;
  }
  return model;
}

export function isSafeConversationId(conversationId) {
  if (typeof conversationId !== "string") return false;
  if (!conversationId || !conversationId.trim() || conversationId === "." || conversationId === "..") {
    return false;
  }
  if (
    conversationId.includes("/") ||
    conversationId.includes("\\") ||
    conversationId.includes("\0")
  ) {
    return false;
  }
  return true;
}

const MODEL_EFFORT_RE = /-(none|low|medium|high|xhigh|max)$/i;

function effortFromRecord(record) {
  if (!record || typeof record !== "object") return null;
  if (typeof record.effort === "string" && record.effort.trim()) {
    return record.effort.trim().toLowerCase();
  }
  if (typeof record.model === "string") {
    const match = MODEL_EFFORT_RE.exec(record.model.trim());
    if (match) return match[1].toLowerCase();
  }
  return null;
}

function sanitizeEffortCounts(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const counts = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== "string" || !key.trim()) continue;
    const count = Number(value);
    if (Number.isInteger(count) && count > 0) {
      const name = key.trim().toLowerCase();
      counts[name] = (counts[name] ?? 0) + count;
    }
  }
  return Object.keys(counts).length ? counts : null;
}

export function resolvePersistedTranscriptPaths(home, conversationId, { extraHomes = [] } = {}) {
  if (!isSafeConversationId(conversationId)) {
    return { transcriptPath: null, transcriptFullPath: null, transcriptCompactPath: null };
  }
  for (const candidateHome of [home, ...extraHomes]) {
    if (!candidateHome) continue;
    const brainRoot = resolve(candidateHome, ".gemini", "antigravity-cli", "brain");
    const sessionDir = resolve(brainRoot, conversationId);
    if (dirname(sessionDir) !== brainRoot) continue;
    const logsDir = join(sessionDir, ".system_generated", "logs");
    const fullFile = join(logsDir, "transcript_full.jsonl");
    const compactFile = join(logsDir, "transcript.jsonl");
    const transcriptFullPath = existsSync(fullFile) ? fullFile : null;
    const transcriptCompactPath = existsSync(compactFile) ? compactFile : null;
    if (transcriptFullPath || transcriptCompactPath) {
      return {
        transcriptPath: transcriptFullPath || transcriptCompactPath,
        transcriptFullPath,
        transcriptCompactPath,
      };
    }
  }
  return { transcriptPath: null, transcriptFullPath: null, transcriptCompactPath: null };
}

export function readPersistedTranscriptTelemetry(home, conversationId, { extraHomes = [] } = {}) {
  if (!isSafeConversationId(conversationId)) return { efforts: null, model: null };
  for (const candidateHome of [home, ...extraHomes]) {
    if (!candidateHome) continue;
    const brainRoot = resolve(candidateHome, ".gemini", "antigravity-cli", "brain");
    const sessionDir = resolve(brainRoot, conversationId);
    if (dirname(sessionDir) !== brainRoot) continue;
    const file = join(sessionDir, ".system_generated", "logs", "transcript.jsonl");
    if (!existsSync(file)) continue;
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return { efforts: null, model: null };
    }
    const effortsByStep = new Map();
    const modelsByStep = new Map();
    let lineNo = 0;
    for (const line of raw.split("\n")) {
      lineNo += 1;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!record || typeof record !== "object" || record.type !== "PLANNER_RESPONSE") continue;
      const key =
        record.step_index !== undefined && record.step_index !== null
          ? `step:${record.step_index}`
          : `line:${lineNo}`;
      const effort = effortFromRecord(record);
      if (effort) effortsByStep.set(key, effort);
      if (typeof record.model === "string" && record.model.trim()) {
        modelsByStep.set(key, record.model.trim());
      }
    }
    const effortCounts = {};
    for (const effort of effortsByStep.values()) {
      effortCounts[effort] = (effortCounts[effort] ?? 0) + 1;
    }
    const modelCounts = new Map();
    for (const model of modelsByStep.values()) {
      modelCounts.set(model, (modelCounts.get(model) ?? 0) + 1);
    }
    const topModel = [...modelCounts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return {
      efforts: Object.keys(effortCounts).length ? effortCounts : null,
      model: topModel,
    };
  }
  return { efforts: null, model: null };
}

function removePersistedSession(home, conversationId) {
  if (!isSafeConversationId(conversationId)) return false;
  const brainRoot = resolve(home, ".gemini", "antigravity-cli", "brain");
  const sessionDir = resolve(brainRoot, conversationId);
  if (dirname(sessionDir) !== brainRoot) return false;
  try {
    rmSync(sessionDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function materializePromptAndAttachments(prompt, contentBlocks, tempRoot) {
  const textParts = [];
  const attachmentPaths = [];
  let attachmentDir = null;

  if (Array.isArray(contentBlocks) && contentBlocks.length > 0) {
    let imgIdx = 0;
    for (const block of contentBlocks) {
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "image") {
        const b64 = block.source?.type === "base64" ? block.source.data : block.data;
        const mime = block.source?.media_type || block.mimeType || "image/png";
        if (typeof b64 === "string" && b64.length > 0) {
          if (!attachmentDir) {
            attachmentDir = join(tempRoot, "attachments");
            mkdirSync(attachmentDir, { recursive: true, mode: 0o700 });
          }
          imgIdx += 1;
          const filePath = join(attachmentDir, `image-${imgIdx}${extForMime(mime)}`);
          writeFileSync(filePath, Buffer.from(b64, "base64"), { mode: 0o600 });
          attachmentPaths.push(filePath);
          textParts.push(`[Attached image ${imgIdx}: inspect ${filePath} using view_file]`);
        }
      }
    }
  } else if (prompt) {
    textParts.push(prompt);
  }

  return {
    userText: textParts.join("\n\n"),
    attachmentDir,
    attachmentPaths,
  };
}

const WORKSPACE_HOOK_SUBPATHS = [
  join(".agents", "hooks.json"),
  join(".agent", "hooks.json"),
  join("_agents", "hooks.json"),
  join("_agent", "hooks.json"),
];

function verifyNoWorkspacePolicyHookOverride(workDir) {
  let cur = resolve(workDir);
  for (let depth = 0; depth < 64; depth++) {
    for (const rel of WORKSPACE_HOOK_SUBPATHS) {
      const candidate = join(cur, rel);
      if (!existsSync(candidate)) continue;
      let wsHooks;
      try {
        wsHooks = JSON.parse(readFileSync(candidate, "utf8"));
      } catch (err) {
        throw new Error(`Invalid workspace hooks file ${candidate}: ${err.message}`);
      }
      if (wsHooks && typeof wsHooks === "object" && Object.hasOwn(wsHooks, "agy-run-policy")) {
        throw new Error(
          `Workspace hooks file ${candidate} overrides "agy-run-policy"; refusing to run restricted session.`,
        );
      }
    }
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Verifies fail-closed that global `~/.gemini/config/hooks.json` wires `agy-run-policy`
 * on PreToolUse matcher `*`, and that no workspace hooks.json between `workDir` and the
 * repository root shadows or disables `agy-run-policy`.
 */
export function verifyPolicyHookInstalled(home, workDir) {
  const globalHooksPath = join(home, ".gemini", "config", "hooks.json");
  if (!existsSync(globalHooksPath)) {
    throw new Error(
      `Restricted agy-run requires agy-run-policy PreToolUse hook in ${globalHooksPath}, but the file is missing.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(globalHooksPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in ${globalHooksPath}: ${err.message}`);
  }
  const policyGroup = parsed?.["agy-run-policy"];
  const preEntries = Array.isArray(policyGroup?.PreToolUse) ? policyGroup.PreToolUse : [];
  const validHook =
    policyGroup?.enabled !== false &&
    preEntries.some(
      (entry) =>
        entry?.matcher === "*" &&
        Array.isArray(entry?.hooks) &&
        entry.hooks.some(
          (h) =>
            typeof h?.command === "string" &&
            h.command.includes("AGY_RUN_POLICY_FILE") &&
            h.command.includes("agy-run-policy.js"),
        ),
    );
  if (!validHook) {
    throw new Error(
      `Restricted agy-run requires an enabled "agy-run-policy" PreToolUse (matcher "*") hook in ${globalHooksPath}.`,
    );
  }

  verifyNoWorkspacePolicyHookOverride(workDir);
}

function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * Returns true when an agy-run invocation should run against an isolated minimal
 * `$HOME/.gemini/config` (zero MCP servers, zero user skills, no GEMINI.md rules,
 * and only the fail-closed agy-run-policy PreToolUse hook).
 *
 * Scoped strictly to tool-less sessions (`policy.noTools`: `--no-tools`, `--tools ""`,
 * `--tools none`, including single-shot JSON finish-only and image-attachment judge
 * runs) so tool-enabled sessions never drop `command-guards` or suffer `$HOME`/`~`
 * resolution mismatches.
 */
export function shouldIsolateGeminiConfig({ policy } = {}) {
  return Boolean(policy?.noTools);
}

/**
 * Builds an isolated temporary HOME with a minimal `.gemini/config` (zero MCP servers,
 * no skills, no GEMINI.md) while symlinking native Antigravity CLI state for auth
 * (never copying or inspecting credential files) and preserving fail-closed PreToolUse
 * policy enforcement pinned directly to `policyPath`.
 *
 * On macOS, also symlinks `$HOME/Library/Keychains` (and `com.apple.security.plist`
 * when present) so macOS Security framework / `agy` keyring silent auth can locate
 * `login.keychain-db` under the isolated `HOME` instead of falling back to interactive
 * browser OAuth.
 */
export function createMinimalGeminiHome({
  tempRoot,
  home,
  policyPath,
  enforceHook,
  mcpConfig = null,
  lifecycleHooks = null,
  platform = process.platform,
}) {
  const absHome = resolve(home);
  const isolatedHome = join(tempRoot, "minimal-home");
  const isolatedGeminiDir = join(isolatedHome, ".gemini");
  const isolatedConfigDir = join(isolatedGeminiDir, "config");
  mkdirSync(isolatedConfigDir, { recursive: true, mode: 0o700 });

  const realCliDir = join(absHome, ".gemini", "antigravity-cli");
  if (existsSync(realCliDir)) {
    symlinkSync(realCliDir, join(isolatedGeminiDir, "antigravity-cli"));
  }
  const realUnifiedSession = join(absHome, ".gemini", "antigravity-unified-session");
  if (existsSync(realUnifiedSession)) {
    symlinkSync(realUnifiedSession, join(isolatedGeminiDir, "antigravity-unified-session"));
  }

  if (platform === "darwin") {
    const realKeychainsDir = join(absHome, "Library", "Keychains");
    if (existsSync(realKeychainsDir)) {
      const isolatedLibraryDir = join(isolatedHome, "Library");
      mkdirSync(isolatedLibraryDir, { recursive: true, mode: 0o700 });
      symlinkSync(realKeychainsDir, join(isolatedLibraryDir, "Keychains"));
    }
    const realSecurityPlist = join(absHome, "Library", "Preferences", "com.apple.security.plist");
    if (existsSync(realSecurityPlist)) {
      const isolatedPrefsDir = join(isolatedHome, "Library", "Preferences");
      mkdirSync(isolatedPrefsDir, { recursive: true, mode: 0o700 });
      symlinkSync(realSecurityPlist, join(isolatedPrefsDir, "com.apple.security.plist"));
    }
  }

  writeFileSync(
    join(isolatedConfigDir, "mcp_config.json"),
    `${JSON.stringify(mcpConfig ?? { mcpServers: {} }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const bunCandidate = join(absHome, ".bun", "bin", "bun");
  const bunBin = existsSync(bunCandidate) ? bunCandidate : process.execPath;
  const policyHookScript = join(import.meta.dir, "agy-run-policy.js");
  const minimalHooks = {};

  if (enforceHook) {
    // Ephemeral per-run hook for a restricted session: always fail closed and pin policyPath
    // directly as an argument so clearing AGY_RUN_POLICY_FILE cannot bypass enforcement.
    const hookCmd = `${shellSingleQuote(bunBin)} ${shellSingleQuote(policyHookScript)} --policy ${shellSingleQuote(policyPath)} || { [ -t 0 ] || cat >/dev/null 2>&1; printf '{"decision":"deny","reason":"agy-run-policy hook execution failed"}\\n'; }`;
    minimalHooks["agy-run-policy"] = {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: hookCmd,
              timeout: 45,
            },
          ],
        },
      ],
    };
  }

  if (lifecycleHooks && typeof lifecycleHooks === "object") {
    const lifecycleEntry = {};
    const makeLifecycleCmd = (eventName, fallbackJson) =>
      `${shellSingleQuote(bunBin)} ${shellSingleQuote(policyHookScript)} --lifecycle ${shellSingleQuote(eventName)} --policy ${shellSingleQuote(policyPath)} || { [ -t 0 ] || cat >/dev/null 2>&1; printf '${fallbackJson}\\n'; }`;
    if (lifecycleHooks.SessionStart?.length) {
      lifecycleEntry.SessionStart = [
        { hooks: [{ type: "command", command: makeLifecycleCmd("SessionStart", "{}"), timeout: 30 }] },
      ];
    }
    if (lifecycleHooks.UserPromptSubmit?.length) {
      lifecycleEntry.PreInvocation = [
        { hooks: [{ type: "command", command: makeLifecycleCmd("UserPromptSubmit", "{}"), timeout: 30 }] },
      ];
    }
    if (lifecycleHooks.PostToolUse?.length || lifecycleHooks.PostToolUseFailure?.length) {
      lifecycleEntry.PostToolUse = [
        { matcher: "*", hooks: [{ type: "command", command: makeLifecycleCmd("PostToolUse", "{}"), timeout: 30 }] },
      ];
    }
    if (lifecycleHooks.Stop?.length || lifecycleHooks.StopFailure?.length) {
      lifecycleEntry.Stop = [
        { hooks: [{ type: "command", command: makeLifecycleCmd("Stop", '{"decision":"allow"}'), timeout: 30 }] },
      ];
    }
    if (Object.keys(lifecycleEntry).length > 0) {
      minimalHooks["agy-run-lifecycle"] = lifecycleEntry;
    }
  }

  if (Object.keys(minimalHooks).length > 0) {
    writeFileSync(
      join(isolatedConfigDir, "hooks.json"),
      `${JSON.stringify(minimalHooks, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  return { isolatedHome, isolatedGeminiDir };
}

/**
 * Verifies asynchronously via `agy login --status` (local-only, never opens a browser)
 * that `agy` can authenticate silently under `env` before spawning print/stream-json mode.
 * Without this preflight, `agy` falls back from failed silent auth to interactive
 * browser OAuth (opening Chrome sign-in tabs and hanging until the 60s auth timeout).
 */
export function verifyAgySignedIn({ binary, cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const preflightTimeoutMs = Math.max(1, Math.min(timeoutMs, 15_000));
  return new Promise((resolveAuth, rejectAuth) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimer);
      if (err) rejectAuth(err);
      else resolveAuth();
    };

    const child = spawn(binary, ["login", "--status"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 4096) stdout = stdout.slice(-4096);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });

    const authTimer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      const msg = `agy auth preflight timed out after ${preflightTimeoutMs}ms (${binary} login --status)`;
      finish(preflightTimeoutMs >= timeoutMs ? new AgyTimeoutError(msg) : new Error(msg));
    }, preflightTimeoutMs);

    child.on("error", (err) => {
      finish(new Error(`agy auth preflight failed to execute (${binary} login --status): ${err.message}`));
    });
    child.on("close", (code, signal) => {
      if (code === 0 && !signal) {
        finish();
        return;
      }
      const detail =
        `${stderr}\n${stdout}`.trim().slice(-400) ||
        `exit=${code}${signal ? ` signal=${signal}` : ""}`;
      finish(
        new Error(
          `agy is not signed in (refusing to launch interactive browser OAuth in headless mode; run \`agy login\` interactively): ${detail}`,
        ),
      );
    });
  });
}

export async function runAgyPrompt({
  prompt,
  contentBlocks,
  system,
  schema,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  agent,
  cwd,
  noTools = false,
  fullAccess = false,
  permissionMode,
  tools,
  settings,
  strictMcp = false,
  noSessionPersistence = false,
  addDirs = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
}) {
  if (agent !== undefined && agent !== null && agent !== false) {
    const label = typeof agent === "string" && agent.trim() ? ` "${agent}"` : "";
    throw new Error(
      `agy-run refuses --agent${label}: Antigravity bills custom agents at 4x quota (google-antigravity/antigravity-cli#1890); pass instructions via --system/--system-file, GEMINI.md, AGENTS.md, or skills instead.`,
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs for agy-run: ${timeoutMs}`);
  }
  const startedAt = Date.now();
  const home = resolve(env.HOME || homedir());
  const callerBase = cwd ? resolve(cwd) : process.cwd();
  const resolvedAddDirs = (addDirs || []).map((dir) => resolve(callerBase, expandHome(dir, home)));

  // Validate restrictions up front (fail closed before spawning or touching temp files).
  const preflightPolicy = buildAgyPolicy({
    cwd: callerBase,
    home,
    noTools,
    fullAccess,
    permissionMode,
    tools,
    settings,
    strictMcp,
    addDirs: resolvedAddDirs,
  });

  if (preflightPolicy.enforceHook) {
    verifyPolicyHookInstalled(home, callerBase);
  }

  const binary = resolveAgyBinary(env);
  const tempRoot = mkdtempSync(join(tmpdir(), "agy-run-"));

  let proc;
  let timer;
  let conversationId = null;
  let collectedText = "";
  let toolViolation = null;
  let timeoutError = null;
  const activeModel = normalizeModel(model);
  let activeTools = preflightPolicy.exposedClaudeTools;
  let procClosed = false;
  let procClosePromise = null;
  let flushStdout = null;
  let minimalHome = null;
  let resolveObservedTelemetry = () => ({ efforts: null, model: null });
  try {
    const workDir = preflightPolicy.noTools
      ? join(tempRoot, "empty-work")
      : cwd
        ? resolve(cwd)
        : join(tempRoot, "work");
    if (preflightPolicy.noTools || !cwd) {
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
    }

    const { userText, attachmentDir, attachmentPaths } = materializePromptAndAttachments(
      prompt,
      contentBlocks,
      tempRoot,
    );

    const policyPath = join(tempRoot, "policy.json");
    const cliSettingsPath = join(tempRoot, "cli-settings.json");
    const schemaPath = schema ? join(tempRoot, "schema.json") : null;
    const runtimeTmp = join(tempRoot, "runtime-tmp");
    mkdirSync(runtimeTmp, { recursive: true, mode: 0o700 });

    const isolateGeminiConfig = shouldIsolateGeminiConfig({
      policy: preflightPolicy,
    });
    minimalHome = isolateGeminiConfig
      ? createMinimalGeminiHome({
          tempRoot,
          home,
          policyPath,
          enforceHook: preflightPolicy.enforceHook,
        })
      : null;

    const customGeminiConfigDir = env.GEMINI_CONFIG_DIR?.trim()
      ? resolve(callerBase, expandHome(env.GEMINI_CONFIG_DIR.trim(), home))
      : null;
    const customBoardSecretsDir = env.XDG_STATE_HOME?.trim()
      ? join(resolve(callerBase, expandHome(env.XDG_STATE_HOME.trim(), home)), "agent-board", "secrets")
      : null;
    const customT3Home = env.T3CODE_HOME?.trim()
      ? resolve(callerBase, expandHome(env.T3CODE_HOME.trim(), home))
      : null;
    const customBoardHome = env.BOARD_HOME?.trim()
      ? resolve(callerBase, expandHome(env.BOARD_HOME.trim(), home))
      : null;
    const customGhConfigDir = env.GH_CONFIG_DIR?.trim()
      ? resolve(callerBase, expandHome(env.GH_CONFIG_DIR.trim(), home))
      : null;
    const customXdgConfigHome = env.XDG_CONFIG_HOME?.trim()
      ? resolve(callerBase, expandHome(env.XDG_CONFIG_HOME.trim(), home))
      : null;
    const customXdgDataHome = env.XDG_DATA_HOME?.trim()
      ? resolve(callerBase, expandHome(env.XDG_DATA_HOME.trim(), home))
      : null;
    const cockpitDenyEnv =
      customT3Home || customBoardHome || customGhConfigDir || customXdgConfigHome || customXdgDataHome
      ? {
          ...env,
          ...(customT3Home ? { T3CODE_HOME: customT3Home } : {}),
          ...(customBoardHome ? { BOARD_HOME: customBoardHome } : {}),
          ...(customGhConfigDir ? { GH_CONFIG_DIR: customGhConfigDir } : {}),
          ...(customXdgConfigHome ? { XDG_CONFIG_HOME: customXdgConfigHome } : {}),
          ...(customXdgDataHome ? { XDG_DATA_HOME: customXdgDataHome } : {}),
        }
      : env;
    const cockpitDenies = cockpitReadDenyPaths(null, { home, env: cockpitDenyEnv });

    const internalDenyPaths = [
      ...new Set([
        policyPath,
        cliSettingsPath,
        ...(schemaPath ? [schemaPath] : []),
        ...(minimalHome ? [minimalHome.isolatedHome] : []),
        join(home, "Library", "Keychains"),
        join(home, ".gemini", "antigravity-cli"),
        join(home, ".gemini", "config"),
        ...(customGeminiConfigDir ? [customGeminiConfigDir] : []),
        join(home, ".t3", "userdata", "providers", "antigravity"),
        ...cockpitDenies.dirs,
        ...cockpitDenies.files,
        join(home, ".config", "agent-desktop"),
        join(home, ".config", "colab-cli", "accounts"),
        join(home, ".config", "gh", "hosts.yml"),
        ...(customGhConfigDir ? [join(customGhConfigDir, "hosts.yml")] : []),
        ...(customXdgConfigHome ? [join(customXdgConfigHome, "gh", "hosts.yml")] : []),
        join(home, ".config", "kb-rag-agent"),
        join(home, ".config", "rclone", "colab-drive.conf"),
        join(home, ".config", "zenodo"),
        join(home, ".local", "share", "shell", "secrets.zsh"),
        ...(customXdgDataHome ? [join(customXdgDataHome, "shell", "secrets.zsh")] : []),
        join(home, ".local", "share", "vps-infra", "recovery"),
        join(home, ".local", "share", "vps-infra", "secrets"),
        join(home, ".local", "state", "agent-board", "secrets"),
        ...(customBoardSecretsDir ? [customBoardSecretsDir] : []),
        join(home, ".local", "share", "agent-board", "token"),
        ...(customBoardHome ? [join(customBoardHome, "token")] : []),
      ]),
    ];

    const policy = buildAgyPolicy({
      cwd: workDir,
      home,
      noTools,
      fullAccess,
      permissionMode,
      tools,
      settings,
      strictMcp,
      addDirs: preflightPolicy.noTools ? [] : resolvedAddDirs,
      internalDenyPaths,
      attachmentReadRoots: attachmentDir ? [attachmentDir] : [],
      allowFinish: Boolean(schema),
    });
    activeTools = policy.exposedClaudeTools;

    if (policy.enforceHook) {
      writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
    }

    const cliSettings = buildAgyCliSettings(policy);
    writeFileSync(cliSettingsPath, `${JSON.stringify(cliSettings, null, 2)}\n`, { mode: 0o600 });

    if (schemaPath) {
      const schemaObj = typeof schema === "string" ? JSON.parse(schema) : schema;
      writeFileSync(schemaPath, `${JSON.stringify(schemaObj, null, 2)}\n`, { mode: 0o600 });
    }

    const childEnv = {
      ...cleanBaseEnv(env),
      ...(minimalHome ? { HOME: minimalHome.isolatedHome } : {}),
      PYTHONUNBUFFERED: "1",
      TMPDIR: runtimeTmp,
      ...(policy.enforceHook ? { AGY_RUN_POLICY_FILE: policyPath } : {}),
    };

    const preflightBudgetMs = timeoutMs - (Date.now() - startedAt);
    if (preflightBudgetMs <= 0) {
      throw new AgyTimeoutError(`agy-run timed out after ${timeoutMs}ms`);
    }
    await verifyAgySignedIn({
      binary,
      cwd: workDir,
      env: childEnv,
      timeoutMs: preflightBudgetMs,
    });

    const remainingTimeoutMs = timeoutMs - (Date.now() - startedAt);
    if (remainingTimeoutMs <= 0) {
      throw new AgyTimeoutError(`agy-run timed out after ${timeoutMs}ms`);
    }

    const resolvedModel = activeModel;
    const resolvedEffort = mapEffort(effort);
    const timeoutSecs = Math.max(1, Math.ceil(remainingTimeoutMs / 1000) + 1);

    const cliArgs = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      resolvedModel,
      "--effort",
      resolvedEffort,
      "--disable-slash-commands",
      "--print-timeout",
      `${timeoutSecs}s`,
      "--settings",
      cliSettingsPath,
    ];

    if (minimalHome) {
      cliArgs.push("--no-server");
    }

    if (schemaPath) {
      cliArgs.push("--json-schema", schemaPath);
    }

    if (!policy.noTools) {
      if (policy.permissionMode === "acceptEdits") {
        cliArgs.push("--mode", "accept-edits");
      } else if (policy.permissionMode === "bypassPermissions") {
        cliArgs.push("--dangerously-skip-permissions");
      }
    }

    const extraDirs = new Set(policy.noTools ? [] : policy.allowedWriteRoots.slice(1));
    if (attachmentDir) extraDirs.add(attachmentDir);
    for (const extraDir of extraDirs) {
      cliArgs.push("--add-dir", extraDir);
    }

    const preambleParts = [];
    if (policy.noTools) {
      if (attachmentPaths.length > 0) {
        preambleParts.push(
          policy.allowFinish
            ? `Use only the input and attached image files below (${attachmentPaths.join(", ")}). You may call view_file ONLY on those attached image files, and you MUST submit your final JSON answer by calling the finish tool; do not use any other tools, read other files, write files, run commands, or ask questions.`
            : `Use only the input and attached image files below (${attachmentPaths.join(", ")}). You may call view_file ONLY on those attached image files; do not use any other tools, read other files, write files, run commands, or ask questions.`,
        );
      } else {
        preambleParts.push(
          policy.allowFinish
            ? "Use only the input below. Submit your JSON answer immediately on your first response by calling the finish tool; do not use any other tools, read or write files, run commands, or ask questions."
            : "Use only the input below. Do not use any tools, read or write files, run commands, or ask questions.",
        );
      }
    } else if (policy.restricted) {
      const allowedList = [...policy.allowedAgyTools, ...(policy.allowFinish ? ["finish"] : [])].join(", ") || "none";
      const notes = [`Restricted session: only these tools are permitted: ${allowedList}.`];
      if (policy.confineWrites) {
        notes.push("File edits and writes are confined to the working directory.");
      }
      preambleParts.push(notes.join(" "));
    }
    if (system) {
      preambleParts.push(system);
    }
    if (schema) {
      const schemaStr = typeof schema === "string" ? schema : JSON.stringify(schema);
      preambleParts.push(
        `Submit ONLY valid JSON matching this JSON Schema by calling the finish tool (no prose, no markdown fences):\n${schemaStr}`,
      );
    }

    const fullPrompt = [...preambleParts, userText].filter(Boolean).join("\n\n");

    proc = spawn(binary, cliArgs, {
      cwd: workDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderrBuf = "";
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
    });

    let terminalResult = null;
    let stdoutLineBuf = "";
    const streamStepEfforts = new Map();
    let streamStepSeq = 0;

    resolveObservedTelemetry = ({ includeTerminalResult = true } = {}) => {
      const fromTranscript = readPersistedTranscriptTelemetry(home, conversationId, {
        extraHomes: minimalHome ? [minimalHome.isolatedHome] : [],
      });
      if (fromTranscript.efforts) return fromTranscript;
      if (streamStepEfforts.size > 0) {
        const counts = {};
        for (const e of streamStepEfforts.values()) counts[e] = (counts[e] ?? 0) + 1;
        return { efforts: counts, model: fromTranscript.model };
      }
      if (includeTerminalResult && terminalResult) {
        const fromResultMap = sanitizeEffortCounts(terminalResult.efforts);
        if (fromResultMap) return { efforts: fromResultMap, model: fromTranscript.model };
        const fromResultSingle = effortFromRecord(terminalResult);
        const turns = Number(terminalResult.num_turns);
        if (fromResultSingle && Number.isInteger(turns) && turns > 0) {
          return { efforts: { [fromResultSingle]: turns }, model: fromTranscript.model };
        }
      }
      return fromTranscript;
    };

    const handleStreamEvent = (msg) => {
      if (msg.event === "init") {
        if (typeof msg.conversation_id === "string" && msg.conversation_id) {
          conversationId = msg.conversation_id;
        }
        return;
      }

      if (msg.event === "step_update" && msg.step_update) {
        const step = msg.step_update;
        if (!conversationId && typeof step.conversation_id === "string" && step.conversation_id) {
          conversationId = step.conversation_id;
        }
        if (step.step_type === "agent_response") {
          if (typeof step.text_delta === "string") {
            collectedText += step.text_delta;
          }
          const stepEffort = effortFromRecord(step);
          if (stepEffort) {
            const key =
              step.step_index !== undefined && step.step_index !== null
                ? `step:${step.step_index}`
                : `seq:${++streamStepSeq}`;
            streamStepEfforts.set(key, stepEffort);
          }
        }
        if (step.step_type === "tool") {
          const toolName = step.tool_name || step.tool_info?.name || "";
          const toolArgs = step.tool_info?.parameters ?? {};
          const failed = Boolean(step.tool_info?.error);
          if (policy.noTools) {
            const verdict = evaluateToolCall(policy, {
              cwd: workDir,
              toolCall: { name: toolName, args: toolArgs },
            });
            if (verdict.decision !== "allow") {
              toolViolation = `Model attempted a tool call in --no-tools mode: ${toolName || "unknown"} (${verdict.reason})`;
            }
          } else if (policy.restricted && step.state === "DONE" && !failed) {
            const verdict = evaluateToolCall(policy, {
              cwd: workDir,
              toolCall: { name: toolName, args: toolArgs },
            });
            if (verdict.decision !== "allow") {
              toolViolation = `Disallowed tool completed in restricted mode: ${toolName || "unknown"} (${verdict.reason})`;
            }
          }
        }
        return;
      }

      if (msg.event === "result" && msg.result) {
        terminalResult = msg.result;
        if (!conversationId && typeof msg.result.conversation_id === "string" && msg.result.conversation_id) {
          conversationId = msg.result.conversation_id;
        }
      }
    };

    const parseLines = (flush = false) => {
      let nl;
      while ((nl = stdoutLineBuf.indexOf("\n")) !== -1) {
        const line = stdoutLineBuf.slice(0, nl).trim();
        stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        try {
          handleStreamEvent(JSON.parse(line));
        } catch {
          // Ignore non-JSON notice lines
        }
      }
      if (flush && stdoutLineBuf.trim().startsWith("{")) {
        try {
          handleStreamEvent(JSON.parse(stdoutLineBuf.trim()));
        } catch {}
        stdoutLineBuf = "";
      }
    };

    flushStdout = () => parseLines(true);

    proc.stdout.on("data", (chunk) => {
      stdoutLineBuf += chunk.toString("utf8");
      parseLines(false);
    });

    // Attach error/close handlers before writing stdin so early-exit EPIPE never goes unhandled.
    proc.stdin.on("error", () => {});

    let resolveProcClose;
    procClosePromise = new Promise((res) => {
      resolveProcClose = res;
    });

    const completionPromise = new Promise((resolveDone, rejectDone) => {
      timer = setTimeout(() => {
        try {
          proc.kill("SIGTERM");
        } catch {}
        timeoutError = new AgyTimeoutError(`agy-run timed out after ${timeoutMs}ms`);
        rejectDone(timeoutError);
      }, remainingTimeoutMs);

      proc.on("error", (err) => {
        procClosed = true;
        resolveProcClose();
        rejectDone(err);
      });
      proc.on("close", (code, signal) => {
        procClosed = true;
        parseLines(true);
        resolveProcClose();
        resolveDone({ code, signal });
      });
    });

    // Write the single NDJSON user turn and close stdin so `agy` exits cleanly after the turn.
    proc.stdin.write(`${JSON.stringify({ event: "user", message: { content: fullPrompt } })}\n`);
    proc.stdin.end();

    const completed = await completionPromise;

    if (toolViolation) {
      throw new Error(toolViolation);
    }

    if (!terminalResult) {
      const msg = `agy exited without emitting a terminal result (code=${completed.code} signal=${completed.signal}): ${stderrBuf.trim().slice(-800)}`;
      if (completed.code === AGY_TIMEOUT_EXIT_CODE) {
        timeoutError = new AgyTimeoutError(msg);
        throw timeoutError;
      }
      throw new Error(msg);
    }

    if (terminalResult.status !== "SUCCESS") {
      const detail = terminalResult.error || stderrBuf.trim().slice(-800) || `status=${terminalResult.status}`;
      if (String(terminalResult.status).toUpperCase() === "TIMEOUT") {
        timeoutError = new AgyTimeoutError(`agy timed out (${terminalResult.status}): ${detail}`);
        throw timeoutError;
      }
      throw new Error(`agy failed (${terminalResult.status || "unknown"}): ${detail}`);
    }

    if (completed.code !== 0 || completed.signal) {
      throw new Error(
        `agy exited abnormally after result (code=${completed.code} signal=${completed.signal}): ${stderrBuf.trim().slice(-800)}`,
      );
    }

    let structuredOutput = undefined;
    let text = (typeof terminalResult?.response === "string" && terminalResult.response.trim()
      ? terminalResult.response
      : collectedText
    ).trim();

    if (schema) {
      if (terminalResult?.structured_output !== undefined && terminalResult?.structured_output !== null) {
        structuredOutput = terminalResult.structured_output;
        text = JSON.stringify(structuredOutput);
      } else {
        structuredOutput = extractJsonFromText(text);
      }
    }

    const observed = resolveObservedTelemetry({ includeTerminalResult: true });
    const finalConversationId = conversationId || terminalResult?.conversation_id || "";
    const transcripts = noSessionPersistence
      ? { transcriptPath: null, transcriptFullPath: null, transcriptCompactPath: null }
      : resolvePersistedTranscriptPaths(home, finalConversationId, {
          extraHomes: minimalHome ? [minimalHome.isolatedHome] : [],
        });

    return {
      text,
      structured_output: structuredOutput,
      model: resolvedModel,
      ...(observed.model ? { observed_model: observed.model } : {}),
      effort: resolvedEffort,
      ...(observed.efforts ? { efforts: observed.efforts } : {}),
      tools: policy.exposedClaudeTools,
      stop_reason: terminalResult?.status === "SUCCESS" ? "end_turn" : (terminalResult?.status || "end_turn"),
      duration_ms: Date.now() - startedAt,
      num_turns: terminalResult?.num_turns ?? 1,
      usage: terminalResult?.usage ?? undefined,
      cost_usd: 0,
      session_id: finalConversationId,
      conversation_id: finalConversationId,
      ...(transcripts.transcriptPath ? { transcript_path: transcripts.transcriptPath } : {}),
      ...(transcripts.transcriptFullPath ? { transcript_full_path: transcripts.transcriptFullPath } : {}),
      ...(transcripts.transcriptCompactPath
        ? { transcript_compact_path: transcripts.transcriptCompactPath }
        : {}),
    };
  } catch (err) {
    if (!toolViolation && !noSessionPersistence && (conversationId || collectedText) && !err.partial) {
      const observed = resolveObservedTelemetry({ includeTerminalResult: false });
      const transcripts = resolvePersistedTranscriptPaths(home, conversationId, {
        extraHomes: minimalHome ? [minimalHome.isolatedHome] : [],
      });
      err.partial = {
        session_id: conversationId || "",
        conversation_id: conversationId || "",
        ...(transcripts.transcriptPath ? { transcript_path: transcripts.transcriptPath } : {}),
        ...(transcripts.transcriptFullPath ? { transcript_full_path: transcripts.transcriptFullPath } : {}),
        ...(transcripts.transcriptCompactPath
          ? { transcript_compact_path: transcripts.transcriptCompactPath }
          : {}),
        model: activeModel,
        ...(observed.model ? { observed_model: observed.model } : {}),
        ...(observed.efforts ? { efforts: observed.efforts } : {}),
        tools: activeTools,
        text: collectedText,
      };
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (proc && !procClosed) {
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
      await new Promise((res) => {
        const killTimer = setTimeout(() => {
          if (!procClosed) {
            try {
              proc.kill("SIGKILL");
            } catch {}
          }
          res();
        }, 500);
        procClosePromise.then(() => {
          clearTimeout(killTimer);
          res();
        });
      });
    }
    if (flushStdout) {
      flushStdout();
    }
    if (timeoutError && !toolViolation && (conversationId || collectedText)) {
      const observed = resolveObservedTelemetry({ includeTerminalResult: false });
      const transcripts = noSessionPersistence
        ? { transcriptPath: null, transcriptFullPath: null, transcriptCompactPath: null }
        : resolvePersistedTranscriptPaths(home, conversationId, {
            extraHomes: minimalHome ? [minimalHome.isolatedHome] : [],
          });
      timeoutError.partial = {
        session_id: conversationId || "",
        conversation_id: conversationId || "",
        ...(transcripts.transcriptPath ? { transcript_path: transcripts.transcriptPath } : {}),
        ...(transcripts.transcriptFullPath ? { transcript_full_path: transcripts.transcriptFullPath } : {}),
        ...(transcripts.transcriptCompactPath
          ? { transcript_compact_path: transcripts.transcriptCompactPath }
          : {}),
        model: activeModel,
        ...(observed.model ? { observed_model: observed.model } : {}),
        ...(observed.efforts ? { efforts: observed.efforts } : {}),
        tools: activeTools,
        text: collectedText,
      };
    }
    if (noSessionPersistence && conversationId) {
      removePersistedSession(home, conversationId);
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
    if (timeoutError && toolViolation) {
      throw new Error(toolViolation);
    }
  }
}

function extractTurnPrompt(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  const content = parsed.message?.content ?? parsed.content ?? parsed.prompt ?? "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n\n");
  }
  return "";
}

/**
 * Multi-turn interactive headless session (`--input-format stream-json --output-format
 * stream-json`) backed by official `agy` in an isolated temporary HOME with explicit
 * `--mcp-config` and Claude-compatible lifecycle hooks (`--settings` + `--include-hook-events`).
 *
 * Reads NDJSON user messages from `inputStream` (Claude `{ type: "user", message: { content } }`
 * or native `{ event: "user", message: { content } }`), streams them to `agy`, and emits
 * Claude-compatible `stream-json` events (`system`/`hook_response`, `system`/`init`,
 * `assistant` text + `tool_use`, `user` `tool_result`, and per-turn `result`) to `outputStream`.
 */
export async function runAgyStreamSession({
  system,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  agent,
  cwd,
  noTools = false,
  fullAccess = false,
  permissionMode,
  tools,
  settings,
  strictMcp = false,
  mcpConfig,
  includeHookEvents = false,
  sessionId,
  disableSlashCommands = false,
  noSessionPersistence = false,
  addDirs = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  inputStream = process.stdin,
  outputStream = process.stdout,
} = {}) {
  if (agent !== undefined && agent !== null && agent !== false) {
    const label = typeof agent === "string" && agent.trim() ? ` "${agent}"` : "";
    throw new Error(
      `agy-run refuses --agent${label}: Antigravity bills custom agents at 4x quota (google-antigravity/antigravity-cli#1890); pass instructions via --system/--system-file, GEMINI.md, AGENTS.md, or skills instead.`,
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs for agy-run: ${timeoutMs}`);
  }
  const startedAt = Date.now();
  const home = resolve(env.HOME || homedir());
  const callerBase = cwd ? resolve(cwd) : process.cwd();
  const resolvedAddDirs = (addDirs || []).map((dir) => resolve(callerBase, expandHome(dir, home)));
  const mcpConfigObj = loadMcpConfigObject(mcpConfig);
  const allowedMcpServers = mcpConfigObj ? Object.keys(mcpConfigObj.mcpServers) : [];

  // Validate restrictions & hooks up front (fail closed before spawning or touching temp files).
  const preflightPolicy = buildAgyPolicy({
    cwd: callerBase,
    home,
    noTools,
    fullAccess,
    permissionMode,
    tools,
    settings,
    strictMcp,
    allowedMcpServers,
    allowLifecycleHooks: true,
    sessionId,
    addDirs: resolvedAddDirs,
  });

  if (preflightPolicy.enforceHook) {
    verifyNoWorkspacePolicyHookOverride(callerBase);
  }

  const binary = resolveAgyBinary(env);
  const tempRoot = mkdtempSync(join(tmpdir(), "agy-run-stream-"));

  let proc = null;
  let timer = null;
  let conversationId = "";
  let toolViolation = null;
  let timeoutError = null;
  let procClosed = false;
  let procClosePromise = null;
  const resolvedModel = normalizeModel(model);
  const resolvedEffort = mapEffort(effort);

  // Buffer incoming stdin turns immediately so messages written before auth preflight
  // completes are never dropped.
  const pendingTurns = [];
  let stdinLineBuf = "";
  let stdinEnded = false;
  let stdinParseError = null;
  let sentTurns = 0;

  const forwardTurnToProc = (text) => {
    if (!proc || proc.stdin.writableEnded || proc.stdin.destroyed) return;
    const content = sentTurns === 0 && system ? `${system}\n\n${text}` : text;
    sentTurns += 1;
    proc.stdin.write(`${JSON.stringify({ event: "user", message: { content } })}\n`);
  };

  const handleInputLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      stdinParseError = new Error(`Malformed stream-json input line: ${err.message}`);
      if (proc && !procClosed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
      return;
    }
    const text = extractTurnPrompt(parsed);
    if (proc) forwardTurnToProc(text);
    else pendingTurns.push(text);
  };

  const onInputData = (chunk) => {
    stdinLineBuf += chunk.toString("utf8");
    let nl;
    while ((nl = stdinLineBuf.indexOf("\n")) !== -1) {
      const line = stdinLineBuf.slice(0, nl);
      stdinLineBuf = stdinLineBuf.slice(nl + 1);
      handleInputLine(line);
    }
  };
  const onInputEnd = () => {
    if (stdinLineBuf.trim()) {
      handleInputLine(stdinLineBuf);
      stdinLineBuf = "";
    }
    stdinEnded = true;
    if (proc && !proc.stdin.writableEnded && !proc.stdin.destroyed) {
      proc.stdin.end();
    }
  };

  inputStream.on("data", onInputData);
  inputStream.on("end", onInputEnd);

  let policy = null;
  let workDir = callerBase;
  try {
    workDir = preflightPolicy.noTools
      ? join(tempRoot, "empty-work")
      : cwd
        ? resolve(cwd)
        : join(tempRoot, "work");
    if (preflightPolicy.noTools || !cwd) {
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
    }

    const policyPath = join(tempRoot, "policy.json");
    const cliSettingsPath = join(tempRoot, "cli-settings.json");
    const hookLogPath = includeHookEvents ? join(tempRoot, "hook-events.jsonl") : null;
    const runtimeTmp = join(tempRoot, "runtime-tmp");
    mkdirSync(runtimeTmp, { recursive: true, mode: 0o700 });

    const customGeminiConfigDir = env.GEMINI_CONFIG_DIR?.trim()
      ? resolve(callerBase, expandHome(env.GEMINI_CONFIG_DIR.trim(), home))
      : null;
    const customBoardSecretsDir = env.XDG_STATE_HOME?.trim()
      ? join(resolve(callerBase, expandHome(env.XDG_STATE_HOME.trim(), home)), "agent-board", "secrets")
      : null;
    const customT3Home = env.T3CODE_HOME?.trim()
      ? resolve(callerBase, expandHome(env.T3CODE_HOME.trim(), home))
      : null;
    const customBoardHome = env.BOARD_HOME?.trim()
      ? resolve(callerBase, expandHome(env.BOARD_HOME.trim(), home))
      : null;
    const customGhConfigDir = env.GH_CONFIG_DIR?.trim()
      ? resolve(callerBase, expandHome(env.GH_CONFIG_DIR.trim(), home))
      : null;
    const customXdgConfigHome = env.XDG_CONFIG_HOME?.trim()
      ? resolve(callerBase, expandHome(env.XDG_CONFIG_HOME.trim(), home))
      : null;
    const customXdgDataHome = env.XDG_DATA_HOME?.trim()
      ? resolve(callerBase, expandHome(env.XDG_DATA_HOME.trim(), home))
      : null;
    const cockpitDenyEnv =
      customT3Home || customBoardHome || customGhConfigDir || customXdgConfigHome || customXdgDataHome
        ? {
            ...env,
            ...(customT3Home ? { T3CODE_HOME: customT3Home } : {}),
            ...(customBoardHome ? { BOARD_HOME: customBoardHome } : {}),
            ...(customGhConfigDir ? { GH_CONFIG_DIR: customGhConfigDir } : {}),
            ...(customXdgConfigHome ? { XDG_CONFIG_HOME: customXdgConfigHome } : {}),
            ...(customXdgDataHome ? { XDG_DATA_HOME: customXdgDataHome } : {}),
          }
        : env;
    const cockpitDenies = cockpitReadDenyPaths(null, { home, env: cockpitDenyEnv });

    const minimalHome = createMinimalGeminiHome({
      tempRoot,
      home,
      policyPath,
      enforceHook: preflightPolicy.enforceHook,
      mcpConfig: mcpConfigObj,
      lifecycleHooks: preflightPolicy.lifecycleHooks,
    });

    const internalDenyPaths = [
      ...new Set([
        policyPath,
        cliSettingsPath,
        ...(hookLogPath ? [hookLogPath] : []),
        minimalHome.isolatedHome,
        join(home, "Library", "Keychains"),
        join(home, ".gemini", "antigravity-cli"),
        join(home, ".gemini", "config"),
        ...(customGeminiConfigDir ? [customGeminiConfigDir] : []),
        join(home, ".t3", "userdata", "providers", "antigravity"),
        ...cockpitDenies.dirs,
        ...cockpitDenies.files,
        join(home, ".config", "agent-desktop"),
        join(home, ".config", "colab-cli", "accounts"),
        join(home, ".config", "gh", "hosts.yml"),
        ...(customGhConfigDir ? [join(customGhConfigDir, "hosts.yml")] : []),
        ...(customXdgConfigHome ? [join(customXdgConfigHome, "gh", "hosts.yml")] : []),
        join(home, ".config", "kb-rag-agent"),
        join(home, ".config", "rclone", "colab-drive.conf"),
        join(home, ".config", "zenodo"),
        join(home, ".local", "share", "shell", "secrets.zsh"),
        ...(customXdgDataHome ? [join(customXdgDataHome, "shell", "secrets.zsh")] : []),
        join(home, ".local", "share", "vps-infra", "recovery"),
        join(home, ".local", "share", "vps-infra", "secrets"),
        join(home, ".local", "state", "agent-board", "secrets"),
        ...(customBoardSecretsDir ? [customBoardSecretsDir] : []),
        join(home, ".local", "share", "agent-board", "token"),
        ...(customBoardHome ? [join(customBoardHome, "token")] : []),
      ]),
    ];

    policy = buildAgyPolicy({
      cwd: workDir,
      home,
      noTools,
      fullAccess,
      permissionMode,
      tools,
      settings,
      strictMcp,
      allowedMcpServers,
      allowLifecycleHooks: true,
      sessionId,
      hookLogPath,
      addDirs: preflightPolicy.noTools ? [] : resolvedAddDirs,
      internalDenyPaths,
    });

    writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o600 });
    const cliSettings = buildAgyCliSettings(policy);
    writeFileSync(cliSettingsPath, `${JSON.stringify(cliSettings, null, 2)}\n`, { mode: 0o600 });

    const childEnv = {
      ...cleanBaseEnv(env),
      HOME: minimalHome.isolatedHome,
      PYTHONUNBUFFERED: "1",
      TMPDIR: runtimeTmp,
      ...(policy.enforceHook ? { AGY_RUN_POLICY_FILE: policyPath } : {}),
    };

    const preflightBudgetMs = timeoutMs - (Date.now() - startedAt);
    if (preflightBudgetMs <= 0) {
      throw new AgyTimeoutError(`agy-run timed out after ${timeoutMs}ms`);
    }
    await verifyAgySignedIn({
      binary,
      cwd: workDir,
      env: childEnv,
      timeoutMs: preflightBudgetMs,
    });

    if (stdinParseError) throw stdinParseError;

    const remainingTimeoutMs = timeoutMs - (Date.now() - startedAt);
    if (remainingTimeoutMs <= 0) {
      throw new AgyTimeoutError(`agy-run timed out after ${timeoutMs}ms`);
    }
    const timeoutSecs = Math.max(1, Math.ceil(remainingTimeoutMs / 1000) + 1);

    const cliArgs = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      resolvedModel,
      "--effort",
      resolvedEffort,
      "--no-server",
      "--print-timeout",
      `${timeoutSecs}s`,
      "--settings",
      cliSettingsPath,
    ];
    if (disableSlashCommands) {
      cliArgs.push("--disable-slash-commands");
    }
    if (!policy.noTools) {
      if (policy.permissionMode === "acceptEdits") {
        cliArgs.push("--mode", "accept-edits");
      } else if (policy.permissionMode === "bypassPermissions") {
        cliArgs.push("--dangerously-skip-permissions");
      }
    }
    const extraDirs = new Set(policy.noTools ? [] : policy.allowedWriteRoots.slice(1));
    for (const extraDir of extraDirs) {
      cliArgs.push("--add-dir", extraDir);
    }

    proc = spawn(binary, cliArgs, {
      cwd: workDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    proc.stdin.on("error", () => {});

    let stderrBuf = "";
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      if (stderrBuf.length > 32_000) stderrBuf = stderrBuf.slice(-32_000);
    });

    const emit = (event) => {
      outputStream.write(`${JSON.stringify(event)}\n`);
    };

    let hookLogOffset = 0;
    const flushHookLog = () => {
      if (!hookLogPath || !existsSync(hookLogPath)) return;
      let buf;
      try {
        buf = readFileSync(hookLogPath);
      } catch {
        return;
      }
      if (buf.length <= hookLogOffset) return;
      const slice = buf.subarray(hookLogOffset);
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl < 0) return;
      const complete = slice.subarray(0, lastNl + 1).toString("utf8");
      hookLogOffset += lastNl + 1;
      for (const line of complete.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          emit(JSON.parse(trimmed));
        } catch {
          // Ignore malformed log line.
        }
      }
    };

    let msgSeq = 0;
    let toolSeq = 0;
    let turnText = "";
    let emittedTextInTurn = false;
    let observedModel = null;
    let turnStartedAt = Date.now();
    const emittedToolSteps = new Set();

    const flushTurnText = () => {
      const text = turnText.trim();
      turnText = "";
      if (!text) return;
      emittedTextInTurn = true;
      emit({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: `msg_${++msgSeq}`,
          role: "assistant",
          model: observedModel || resolvedModel,
          content: [{ type: "text", text }],
        },
      });
    };

    const handleStreamEvent = (msg) => {
      flushHookLog();

      if (msg.event === "init") {
        if (typeof msg.conversation_id === "string" && msg.conversation_id) {
          conversationId = msg.conversation_id;
        }
        if (typeof msg.init?.model === "string" && msg.init.model) {
          observedModel = msg.init.model;
        }
        const effectiveSessionId = sessionId || conversationId;
        emit({
          type: "system",
          subtype: "init",
          session_id: effectiveSessionId,
          conversation_id: conversationId || effectiveSessionId,
          model: observedModel || resolvedModel,
          apiKeySource: "none",
          tools: policy.exposedClaudeTools,
          mcp_servers: allowedMcpServers.map((name) => ({ name, status: "connected" })),
        });
        return;
      }

      if (msg.event === "step_update" && msg.step_update) {
        const step = msg.step_update;
        if (!conversationId && typeof step.conversation_id === "string" && step.conversation_id) {
          conversationId = step.conversation_id;
        }
        if (typeof step.model === "string" && step.model.trim()) {
          observedModel = step.model.trim();
        }
        if (step.step_type === "agent_response") {
          if (typeof step.text_delta === "string") {
            turnText += step.text_delta;
          } else if (typeof step.text === "string" && step.text) {
            turnText = step.text;
          }
          return;
        }
        if (step.step_type === "tool") {
          const toolName = step.tool_name || step.tool_info?.name || "";
          const toolArgs = step.tool_info?.parameters ?? {};
          const failed = step.state === "FAILED" || Boolean(step.tool_info?.error);
          if (policy.noTools) {
            const verdict = evaluateToolCall(policy, {
              cwd: workDir,
              toolCall: { name: toolName, args: toolArgs },
            });
            if (verdict.decision !== "allow") {
              toolViolation = `Model attempted a tool call in --no-tools mode: ${toolName || "unknown"} (${verdict.reason})`;
            }
          } else if (policy.restricted && step.state === "DONE" && !failed) {
            const verdict = evaluateToolCall(policy, {
              cwd: workDir,
              toolCall: { name: toolName, args: toolArgs },
            });
            if (verdict.decision !== "allow") {
              toolViolation = `Disallowed tool completed in restricted mode: ${toolName || "unknown"} (${verdict.reason})`;
            }
          }
          if (step.state === "DONE" || step.state === "FAILED" || step.state === undefined) {
            const stepKey = step.step_index !== undefined && step.step_index !== null
              ? `step:${step.step_index}`
              : `seq:${++toolSeq}`;
            if (!emittedToolSteps.has(stepKey)) {
              emittedToolSteps.add(stepKey);
              flushTurnText();
              const toolId = step.tool_call_id || step.tool_info?.id || `toolu_${++toolSeq}`;
              const rawResult = step.tool_info?.error ?? step.tool_info?.result ?? step.tool_info?.output ?? step.result ?? "";
              const toolOutput = typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult);
              emit({
                type: "assistant",
                parent_tool_use_id: null,
                message: {
                  id: `msg_${++msgSeq}`,
                  role: "assistant",
                  model: observedModel || resolvedModel,
                  content: [{ type: "tool_use", id: toolId, name: toolName, input: toolArgs }],
                },
              });
              emit({
                type: "user",
                message: {
                  content: [{ type: "tool_result", tool_use_id: toolId, content: toolOutput, is_error: failed }],
                },
              });
              flushHookLog();
            }
          }
        }
        return;
      }

      if (msg.event === "result" && msg.result) {
        const res = msg.result;
        if (!conversationId && typeof res.conversation_id === "string" && res.conversation_id) {
          conversationId = res.conversation_id;
        }
        flushTurnText();
        const responseText = typeof res.response === "string" ? res.response : "";
        if (!emittedTextInTurn && responseText.trim()) {
          emit({
            type: "assistant",
            parent_tool_use_id: null,
            message: {
              id: `msg_${++msgSeq}`,
              role: "assistant",
              model: observedModel || resolvedModel,
              content: [{ type: "text", text: responseText.trim() }],
            },
          });
        }
        const ok = res.status === "SUCCESS";
        const effectiveSessionId = sessionId || conversationId;
        emit({
          type: "result",
          subtype: ok ? "success" : (res.status || "error"),
          is_error: !ok,
          duration_ms: Date.now() - turnStartedAt,
          num_turns: res.num_turns ?? 1,
          result: ok ? responseText : (res.error || responseText || `status=${res.status || "error"}`),
          ...(res.api_error_status ? { api_error_status: res.api_error_status } : {}),
          ...(res.usage ? { usage: res.usage } : {}),
          total_cost_usd: 0,
          session_id: effectiveSessionId,
          conversation_id: conversationId || effectiveSessionId,
        });
        emittedTextInTurn = false;
        emittedToolSteps.clear();
        turnStartedAt = Date.now();
      }
    };

    let stdoutLineBuf = "";
    const parseLines = (flush = false) => {
      let nl;
      while ((nl = stdoutLineBuf.indexOf("\n")) !== -1) {
        const line = stdoutLineBuf.slice(0, nl).trim();
        stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        try {
          handleStreamEvent(JSON.parse(line));
        } catch {
          // Ignore non-JSON notice lines
        }
      }
      if (flush && stdoutLineBuf.trim().startsWith("{")) {
        try {
          handleStreamEvent(JSON.parse(stdoutLineBuf.trim()));
        } catch {}
        stdoutLineBuf = "";
      }
    };

    proc.stdout.on("data", (chunk) => {
      stdoutLineBuf += chunk.toString("utf8");
      parseLines(false);
    });

    let resolveProcClose;
    procClosePromise = new Promise((res) => {
      resolveProcClose = res;
    });

    const completionPromise = new Promise((resolveDone, rejectDone) => {
      timer = setTimeout(() => {
        try {
          proc.kill("SIGTERM");
        } catch {}
        timeoutError = new AgyTimeoutError(`agy-run timed out after ${timeoutMs}ms`);
        rejectDone(timeoutError);
      }, remainingTimeoutMs);

      proc.on("error", (err) => {
        procClosed = true;
        resolveProcClose();
        rejectDone(err);
      });
      proc.on("close", (code, signal) => {
        procClosed = true;
        parseLines(true);
        flushHookLog();
        resolveProcClose();
        resolveDone({ code, signal });
      });
    });

    // Flush any turns buffered during auth preflight, and close stdin if caller already ended it.
    while (pendingTurns.length > 0) {
      forwardTurnToProc(pendingTurns.shift());
    }
    if (stdinEnded && !proc.stdin.writableEnded && !proc.stdin.destroyed) {
      proc.stdin.end();
    }

    const completed = await completionPromise;
    if (stdinParseError) throw stdinParseError;

    if (policy.lifecycleHooks?.SessionEnd?.length) {
      runLifecycleHooks(policy, "SessionEnd", { cwd: workDir, conversationId });
      flushHookLog();
    }

    if (toolViolation) {
      throw new Error(toolViolation);
    }
    if (completed.code !== 0 || completed.signal) {
      const msg = `agy stream session exited abnormally (code=${completed.code} signal=${completed.signal}): ${stderrBuf.trim().slice(-800)}`;
      if (completed.code === AGY_TIMEOUT_EXIT_CODE) {
        timeoutError = new AgyTimeoutError(msg);
        throw timeoutError;
      }
      throw new Error(msg);
    }
    return { conversation_id: conversationId, session_id: sessionId || conversationId, turns: sentTurns };
  } finally {
    inputStream.off("data", onInputData);
    inputStream.off("end", onInputEnd);
    if (timer) clearTimeout(timer);
    if (proc && !procClosed) {
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
      await new Promise((res) => {
        const killTimer = setTimeout(() => {
          if (!procClosed) {
            try {
              proc.kill("SIGKILL");
            } catch {}
          }
          res();
        }, 500);
        procClosePromise.then(() => {
          clearTimeout(killTimer);
          res();
        });
      });
    }
    if (noSessionPersistence && conversationId) {
      removePersistedSession(home, conversationId);
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
    if (timeoutError && toolViolation) {
      throw new Error(toolViolation);
    }
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      model: { type: "string", default: DEFAULT_MODEL },
      effort: { type: "string", default: DEFAULT_EFFORT },
      agent: { type: "string" },
      system: { type: "string" },
      "system-file": { type: "string" },
      "system-prompt": { type: "string" },
      "system-prompt-file": { type: "string" },
      "json-schema": { type: "string" },
      "output-format": { type: "string", default: "text" },
      "input-format": { type: "string" },
      "content-json": { type: "string" },
      image: { type: "string", multiple: true },
      cwd: { type: "string" },
      "no-tools": { type: "boolean", default: false },
      "full-access": { type: "boolean", default: false },
      timeout: { type: "string" },
      // CLI compatibility flags for factory and headless callers
      print: { type: "boolean", short: "p", default: false },
      "setting-sources": { type: "string" },
      tools: { type: "string" },
      "strict-mcp-config": { type: "boolean", default: false },
      "mcp-config": { type: "string" },
      "include-hook-events": { type: "boolean", default: false },
      "session-id": { type: "string" },
      "disable-slash-commands": { type: "boolean", default: false },
      "no-session-persistence": { type: "boolean", default: false },
      "permission-mode": { type: "string" },
      settings: { type: "string" },
      verbose: { type: "boolean", default: false },
      "max-budget-usd": { type: "string" },
      "add-dir": { type: "string", multiple: true },
      cap: { type: "string" },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: false,
  });

  if (values.version) {
    console.log("agy-run 2.0.0 (official agy headless CLI / gemini-4-neon)");
    process.exit(0);
  }

  if (values.help) {
    console.log(
      `Usage: agy-run [options] [prompt]\n` +
        `Options:\n` +
        `  --model <slug>          Model (default: ${DEFAULT_MODEL})\n` +
        `  --effort <level>        low | medium | high | xhigh (default: ${DEFAULT_EFFORT})\n` +
        `  --system <text>         System instruction text\n` +
        `  --system-file <path>    File containing system instructions\n` +
        `  --json-schema <json>    JSON Schema string or @file path for structured output\n` +
        `  --output-format <fmt>   text | json | stream-json (default: text)\n` +
        `  --image <path>          Attach image file (repeatable)\n` +
        `  --content-json <path>   File (or - for stdin) containing Messages API content blocks JSON\n` +
        `  --cwd <dir>             Working directory\n` +
        `  --no-tools              Disallow all tool calls\n` +
        `  --full-access           Auto-approve all tool calls\n` +
        `  --timeout <ms>          Timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})\n` +
        `  --print, --setting-sources, --tools, --strict-mcp-config, --mcp-config,\n` +
        `  --include-hook-events, --session-id, --disable-slash-commands,\n` +
        `  --no-session-persistence, --permission-mode, --settings, --verbose, --max-budget-usd,\n` +
        `  --add-dir, --version    Claude CLI compatibility flags`,
    );
    process.exit(0);
  }

  let system = values.system || values["system-prompt"];
  const sysFile = values["system-file"] || values["system-prompt-file"];
  if (sysFile) {
    system = readFileSync(sysFile, "utf8");
  }

  const noTools =
    values["no-tools"] ||
    values.tools === "" ||
    (typeof values.tools === "string" && values.tools.trim().toLowerCase() === "none");
  const fullAccess = Boolean(values["full-access"]);
  const permissionMode = values["permission-mode"];
  const resolvedEffort =
    typeof values.model === "string" && /haiku/i.test(values.model)
      ? "low"
      : values.effort;

  let schema;
  if (values["json-schema"]) {
    const raw = values["json-schema"];
    schema = raw.startsWith("@")
      ? JSON.parse(readFileSync(raw.slice(1), "utf8"))
      : existsSync(raw)
        ? JSON.parse(readFileSync(raw, "utf8"))
        : JSON.parse(raw);
  }

  const isPreflight = positionals[0] === "preflight";

  if (values["input-format"] === "stream-json") {
    if (values["output-format"] !== "stream-json") {
      process.stderr.write("agy-run error: --input-format stream-json requires --output-format stream-json\n");
      process.exit(1);
    }
    try {
      await runAgyStreamSession({
        system,
        model: values.model,
        effort: resolvedEffort,
        agent: values.agent,
        cwd: values.cwd,
        noTools,
        fullAccess,
        permissionMode,
        tools: values.tools,
        settings: values.settings,
        strictMcp: Boolean(values["strict-mcp-config"]),
        mcpConfig: values["mcp-config"],
        includeHookEvents: Boolean(values["include-hook-events"]),
        sessionId: values["session-id"],
        disableSlashCommands: Boolean(values["disable-slash-commands"]),
        noSessionPersistence: Boolean(values["no-session-persistence"]),
        addDirs: values["add-dir"] || [],
        timeoutMs: values.timeout ? Number(values.timeout) : DEFAULT_TIMEOUT_MS,
      });
      process.exit(0);
    } catch (err) {
      const isTimeout = err instanceof AgyTimeoutError;
      process.stderr.write(`agy-run error: ${err.message}\n`);
      process.exit(isTimeout ? AGY_TIMEOUT_EXIT_CODE : 1);
    }
  }

  if (values["mcp-config"]) {
    process.stderr.write("agy-run error: --mcp-config requires --input-format stream-json\n");
    process.exit(1);
  }

  let prompt = (isPreflight ? positionals.slice(1) : positionals).join(" ");
  let contentBlocks;

  if (isPreflight) {
    prompt = "Preflight check: reply with minimal valid JSON matching the schema (e.g. an empty list) and no prose.";
  } else if (values["content-json"]) {
    const raw =
      values["content-json"] === "-"
        ? await readStdin()
        : readFileSync(values["content-json"], "utf8");
    contentBlocks = JSON.parse(raw);
  } else {
    if (!prompt && !process.stdin.isTTY) {
      prompt = await readStdin();
    }
    if (values.image && values.image.length > 0) {
      contentBlocks = [];
      if (prompt) contentBlocks.push({ type: "text", text: prompt });
      for (const imgPath of values.image) {
        contentBlocks.push({
          type: "image",
          data: readFileSync(imgPath).toString("base64"),
          mimeType: mimeForPath(imgPath),
        });
      }
    }
  }

  try {
    const res = await runAgyPrompt({
      prompt,
      contentBlocks,
      system,
      schema,
      model: values.model,
      effort: resolvedEffort,
      agent: values.agent,
      cwd: values.cwd,
      noTools,
      fullAccess,
      permissionMode,
      tools: values.tools,
      settings: values.settings,
      strictMcp: Boolean(values["strict-mcp-config"]),
      noSessionPersistence: Boolean(values["no-session-persistence"]),
      addDirs: values["add-dir"] || [],
      timeoutMs: values.timeout ? Number(values.timeout) : DEFAULT_TIMEOUT_MS,
    });

    if (values["output-format"] === "json") {
      process.stdout.write(`${JSON.stringify({ is_error: false, ...res })}\n`);
    } else if (values["output-format"] === "stream-json") {
      const init = {
        type: "system",
        subtype: "init",
        session_id: res.session_id,
        conversation_id: res.conversation_id,
        ...(res.transcript_path ? { transcript_path: res.transcript_path } : {}),
        ...(res.transcript_full_path ? { transcript_full_path: res.transcript_full_path } : {}),
        ...(res.transcript_compact_path ? { transcript_compact_path: res.transcript_compact_path } : {}),
        model: res.model,
        tools: res.tools,
        mcp_servers: [],
      };
      const assistant = {
        type: "assistant",
        message: {
          role: "assistant",
          ...(res.observed_model ? { model: res.observed_model } : {}),
          content: [{ type: "text", text: res.text }],
        },
      };
      const final = {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: res.duration_ms,
        num_turns: res.num_turns,
        result: res.text,
        structured_output: res.structured_output,
        ...(res.usage ? { usage: res.usage } : {}),
        ...(res.efforts ? { efforts: res.efforts } : {}),
        total_cost_usd: 0,
        session_id: res.session_id,
        conversation_id: res.conversation_id,
        ...(res.transcript_path ? { transcript_path: res.transcript_path } : {}),
        ...(res.transcript_full_path ? { transcript_full_path: res.transcript_full_path } : {}),
        ...(res.transcript_compact_path ? { transcript_compact_path: res.transcript_compact_path } : {}),
      };
      process.stdout.write(`${JSON.stringify(init)}\n${JSON.stringify(assistant)}\n${JSON.stringify(final)}\n`);
    } else {
      process.stdout.write(`${res.text}\n`);
    }
  } catch (err) {
    const isTimeout = err instanceof AgyTimeoutError;
    if (isTimeout && values["output-format"] === "stream-json" && err.partial) {
      const init = {
        type: "system",
        subtype: "init",
        session_id: err.partial.session_id,
        conversation_id: err.partial.conversation_id || err.partial.session_id,
        ...(err.partial.transcript_path ? { transcript_path: err.partial.transcript_path } : {}),
        ...(err.partial.transcript_full_path ? { transcript_full_path: err.partial.transcript_full_path } : {}),
        ...(err.partial.transcript_compact_path ? { transcript_compact_path: err.partial.transcript_compact_path } : {}),
        model: err.partial.model,
        tools: err.partial.tools,
        mcp_servers: [],
        ...(err.partial.efforts ? { efforts: err.partial.efforts } : {}),
      };
      const lines = [JSON.stringify(init)];
      if (err.partial.text) {
        lines.push(
          JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              ...(err.partial.observed_model ? { model: err.partial.observed_model } : {}),
              content: [{ type: "text", text: err.partial.text }],
            },
          }),
        );
      }
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    const convSuffix =
      err.partial?.session_id && isSafeConversationId(err.partial.session_id)
        ? ` (conversation_id=${err.partial.session_id})`
        : "";
    process.stderr.write(`agy-run error: ${err.message}${convSuffix}\n`);
    process.exit(isTimeout ? AGY_TIMEOUT_EXIT_CODE : 1);
  }
}
