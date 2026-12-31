// Antigravity session transcripts as normalized Session and Turn objects, matching
// lib/transcripts.js and lib/codex.js with harness "antigravity".
// Transcript roots, worktree roots, noise path fragments, and cockpit entrypoints are
// driven by ~/.config/agents/cockpit-paths.toml (+ optional cockpit-paths.local.toml)
// with safe fallback defaults when the registry file is absent.
import { constants, Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  activeNoiseFragments,
  enabledCockpits,
  loadCockpitPaths,
  matchTranscriptEntrypoint,
  matchWorktreeRootFromRegistry,
  resolveBrainRootsFromRegistry,
} from "../../lib/cockpit-paths.js";
import { excerpt, isAgentBrief, isAutomation, mostCommon, priceRequests, TEMP_DIRS, timestamps, topKey } from "./transcripts.js";

const TOOL_ERROR = /^(?:Command exited with code [1-9]\d*|Encountered error in (?:tool|step) execution)/im;
const TURN_OUTPUT = 800;
const BOARD_TAG = /<board[\s>]/;
const BOARD_YOU_BRANCH = /^you:\s+\S+\s+\S+\s+·\s+\S+\s+·\s+([^\s·]+)\s+·/m;
const CWD_PATTERNS = [
  /^Command Working Directory:\s*(?:\r?\n\s*)?(\/[^\r\n]+)/m,
  /^Active Workspaces:\s*\r?\n\s*-\s*(\/[^\r\n]+)/m,
  /<RULE\[(\/[^\]]+?)\/(?:AGENTS|CLAUDE|GEMINI)\.md\]>/,
];
const FILE_TOOLS = new Set([
  "read_file", "edit_file", "write_file", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "sed_file", "view_file", "view_file_outline",
  "view_code_item", "list_dir", "find_by_name", "grep_search",
]);
const FILE_PATH_KEYS = ["Path", "path", "TargetFile", "target_file", "AbsolutePath", "DirectoryPath", "SearchPath", "file_path"];
const PR_URL = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?!\d)/g;
const PR_LINK_TOOL = /(?:^|[_.:/-])link_pull_requests?$/;
const T3_PROXY_TOOLS = new Set(["mcp_t3-code_tool_call", "mcp__t3-code__tool_call", "mcp_t3_code_tool_call", "mcp__t3_code__tool_call"]);
const MAX_MCP_PROXY_DEPTH = 4;
const T3_INSTRUCTIONS_TAG = /<t3_code_instructions>/;
const ACP_BRAIN = /(?:^|\/)antigravity-acp\/brain(?:\/|$)/;
const CLI_BRAIN = /(?:^|\/)antigravity-cli\/brain(?:\/|$)/;

function resolveRegistry(env = process.env, registry = null) {
  if (registry) return registry;
  return loadCockpitPaths({ env, fallback: true });
}

function escapeRegExp(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function isNoisePath(filePath, fragments) {
  if (typeof filePath !== "string" || !filePath) return false;
  const normalized = filePath.replace(/\\/g, "/");
  for (const frag of fragments) {
    if (!frag) continue;
    const clean = frag.replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    if (new RegExp(`(?:^|/)${escapeRegExp(clean)}(?:/|$)`).test(normalized)) return true;
  }
  return false;
}

const workspaceDbCache = new Map();
export const FULL_TOOL_ARGS = Symbol("antigravityFullToolArgs");

export function isAntigravityToolError(record) {
  if (!record || typeof record !== "object") return false;
  if (record.status === "ERROR") return true;
  if (typeof record.exit_code === "number" && record.exit_code !== 0) return true;
  if (typeof record.error === "string" ? record.error.trim().length > 0 : Boolean(record.error)) return true;
  return typeof record.content === "string" && TOOL_ERROR.test(record.content);
}

export function genericOutput(record) {
  if (typeof record.content === "string" && record.content.length > 0) return record.content;
  if (typeof record.error === "string") return record.error;
  return record.error ? String(record.error) : "";
}

export function parseAntigravityArgs(rawArgs, { decoded = false } = {}) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
  if (decoded) return { ...rawArgs };
  return Object.fromEntries(Object.entries(rawArgs).map(([key, value]) => [key, parseAntigravityArg(value)]));
}

function asObject(value) {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function unwrapProxyCall(rawArgs) {
  let current = rawArgs;
  for (let depth = 0; depth < MAX_MCP_PROXY_DEPTH; depth++) {
    const obj = asObject(current);
    const name = typeof obj?.name === "string" ? obj.name.trim() : "";
    if (!name) return { name: "", args: null };
    const nextArgs = obj.arguments !== undefined ? obj.arguments : obj.Arguments;
    if (name === "tool_call" || T3_PROXY_TOOLS.has(name)) {
      current = nextArgs;
      continue;
    }
    return { name, args: nextArgs ?? null };
  }
  return { name: "", args: null };
}

function unwrapMcpCall(call) {
  const name = typeof call?.name === "string" ? call.name.trim() : "";
  if (!name) return { name: "", args: null };
  if (name === "call_mcp_tool") {
    const input = asObject(call.input);
    const rawTool = input?.ToolName !== undefined ? input.ToolName : input?.toolName;
    const tool = typeof rawTool === "string" ? rawTool.trim() : "";
    if (!tool) return { name: "", args: null };
    const rawArgs = input.Arguments !== undefined ? input.Arguments : input.arguments;
    if (tool === "tool_call" || T3_PROXY_TOOLS.has(tool)) return unwrapProxyCall(rawArgs);
    return { name: tool, args: rawArgs ?? null };
  }
  if (name === "tool_call" || T3_PROXY_TOOLS.has(name)) return unwrapProxyCall(call.input);
  return { name, args: call.input ?? null };
}

function serializeArgText(args) {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      return typeof parsed === "string" ? parsed : JSON.stringify(parsed);
    } catch {
      return args;
    }
  }
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

export function extractAntigravityPrLinks(calls) {
  const links = new Map();
  const add = (text, at) => {
    for (const [, owner, repo, number] of String(text ?? "").matchAll(PR_URL)) {
      const key = `${owner}/${repo}#${number}`.toLowerCase();
      if (!links.has(key)) {
        links.set(key, {
          url: `https://github.com/${owner}/${repo}/pull/${number}`,
          number: Number(number),
          repository: `${owner}/${repo}`,
          at: at ?? null,
        });
      }
    }
  };
  for (const call of calls ?? []) {
    const { name, args } = unwrapMcpCall(call);
    if (!PR_LINK_TOOL.test(name)) continue;
    add(call.output, call.at);
    add(serializeArgText(args), call.at);
  }
  return [...links.values()];
}

function normalizePath(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let path = trimmed;
  if (trimmed.startsWith("file://")) {
    try {
      path = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  } else if (!trimmed.startsWith("/")) {
    return null;
  }
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function parseWorkspaceUris(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return normalizePath(raw);
  }
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    const path = normalizePath(entry);
    if (path) return path;
  }
  return null;
}

function statKey(path) {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "0:0";
  }
}

function readWorkspaceDb(dbPath) {
  const open = (target, { busyTimeout = false, uri = false } = {}) => {
    // Explicit SQLITE_OPEN_URI is required on Linux where Bun's bundled SQLite is built without SQLITE_USE_URI.
    const db = new Database(
      target,
      uri ? constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI : { readonly: true },
    );
    try {
      if (busyTimeout) db.run("PRAGMA busy_timeout = 5000");
      const rows = db.query("SELECT conversation_id, workspace_uris FROM conversation_summaries").all();
      const map = new Map();
      for (const row of rows) {
        if (typeof row?.conversation_id !== "string") continue;
        const cwd = parseWorkspaceUris(row.workspace_uris);
        if (cwd) map.set(row.conversation_id, cwd);
      }
      return map;
    } finally {
      db.close();
    }
  };
  try {
    return { map: open(dbPath, { busyTimeout: true }), ok: true };
  } catch {
    try {
      return { map: open(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { uri: true }), ok: false };
    } catch {
      return { map: new Map(), ok: false };
    }
  }
}

export function conversationWorkspaces(brainRoot) {
  const dbPath = join(dirname(brainRoot), "conversation_summaries.db");
  if (!existsSync(dbPath)) return new Map();
  const key = `${statKey(dbPath)}|${statKey(`${dbPath}-wal`)}`;
  const cached = workspaceDbCache.get(dbPath);
  if (cached && cached.key === key) return cached.map;
  const { map, ok } = readWorkspaceDb(dbPath);
  if (ok) workspaceDbCache.set(dbPath, { key, map });
  else workspaceDbCache.delete(dbPath);
  return map;
}

function findGitRoot(filePath) {
  const home = homedir();
  let dir = dirname(filePath);
  while (dir && dir !== "/" && dir !== home) {
    const parent = dirname(dir);
    if (existsSync(join(dir, ".git"))) return dir;
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isTempPath(path) {
  return TEMP_DIRS.some((dir) => path === dir || path.startsWith(`${dir}/`));
}

function inferRootFromFilePath(filePath, { registry = null, env = process.env } = {}) {
  const reg = resolveRegistry(env, registry);
  const worktree = matchWorktreeRootFromRegistry(filePath, reg, { env });
  if (worktree) return { root: worktree, strong: true };
  const gitRoot = findGitRoot(filePath);
  if (gitRoot) return { root: gitRoot, strong: true };
  const dir = dirname(filePath);
  return dir && dir !== "/" ? { root: dir, strong: false } : null;
}

function brainRootOfTranscript(file) {
  if (typeof file !== "string") return null;
  const logsDir = dirname(file);
  if (basename(logsDir) !== "logs") return null;
  const sysDir = dirname(logsDir);
  if (basename(sysDir) !== ".system_generated") return null;
  const convDir = dirname(sysDir);
  return { brainRoot: dirname(convDir), id: basename(convDir) };
}

export function boardBranchFromMessage(content) {
  if (typeof content !== "string" || !BOARD_TAG.test(content)) return null;
  const candidate = BOARD_YOU_BRANCH.exec(content)?.[1];
  return candidate && !/^(?:doing|idle)$/i.test(candidate) ? candidate : null;
}

export function extractAntigravityBranch(records) {
  let branch = null;
  for (const r of records) {
    if (typeof r?.gitBranch === "string" && r.gitBranch.trim()) {
      branch = r.gitBranch.trim();
      continue;
    }
    if (r?.type === "SYSTEM_MESSAGE") {
      const candidate = boardBranchFromMessage(r.content);
      if (candidate) branch = candidate;
    }
  }
  return branch;
}

export function extractAntigravityCwd(records, { file = null, id = null, workspaces = null, env = process.env, registry = null } = {}) {
  const layout = file ? brainRootOfTranscript(file) : null;
  const convId = id ?? layout?.id ?? null;
  if (convId) {
    const dbMap = workspaces ?? (layout ? conversationWorkspaces(layout.brainRoot) : null);
    const fromDb = dbMap?.get(convId);
    if (fromDb) return fromDb;
  }

  for (const r of records) {
    for (const key of ["cwd", "working_directory", "workspace", "workspace_uri"]) {
      const path = normalizePath(r?.[key]);
      if (path) return path;
    }
  }

  for (const r of records) {
    if ((r?.type === "USER_INPUT" || r?.type === "SYSTEM_MESSAGE") && typeof r.content === "string") {
      for (const pattern of CWD_PATTERNS) {
        const match = pattern.exec(r.content);
        const path = normalizePath(match?.[1]);
        if (path) return path;
      }
    }
  }

  const reg = resolveRegistry(env, registry);
  const noiseFragments = activeNoiseFragments(reg);
  const fileCandidates = [];
  for (const r of records) {
    if (r?.type !== "PLANNER_RESPONSE" || !Array.isArray(r.tool_calls)) continue;
    for (const tc of r.tool_calls) {
      if (!tc || typeof tc.name !== "string") continue;
      const args = parseAntigravityArgs(tc.args, { decoded: Boolean(r[FULL_TOOL_ARGS]) });
      const explicit = normalizePath(args.Cwd ?? args.cwd);
      if (explicit) return explicit;
      if (!FILE_TOOLS.has(tc.name)) continue;
      for (const key of FILE_PATH_KEYS) {
        const path = normalizePath(args[key]);
        if (path && !isNoisePath(path, noiseFragments)) {
          const inferred = inferRootFromFilePath(path, { registry: reg, env });
          if (inferred) fileCandidates.push(inferred);
          break;
        }
      }
    }
  }

  const nonTemp = fileCandidates.filter(({ root }) => !isTempPath(root));
  if (nonTemp.length) return mostCommon(nonTemp.map(({ root }) => root));
  const strongTemp = fileCandidates.filter(({ strong }) => strong);
  if (strongTemp.length) return mostCommon(strongTemp.map(({ root }) => root));
  return null;
}

function clipOutput(text, max = TURN_OUTPUT) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  const head = Math.floor(max * 0.35);
  return `${value.slice(0, head)}\n[... ${value.length - max} characters omitted ...]\n${value.slice(value.length - (max - head))}`;
}

function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function antigravityBrainRoots(env = process.env, { registry = null } = {}) {
  if (env.AGY_BRAIN_ROOT) return [env.AGY_BRAIN_ROOT];
  const reg = resolveRegistry(env, registry);
  return resolveBrainRootsFromRegistry(reg, { env });
}

export function antigravityTranscriptFiles(roots = antigravityBrainRoots()) {
  const seenRoots = new Set();
  const seenPaths = new Set();
  const byId = new Map();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const realRoot = safeRealpath(root);
    if (seenRoots.has(realRoot)) continue;
    seenRoots.add(realRoot);
    for (const conv of readdirSync(root, { withFileTypes: true })) {
      if (!conv.isDirectory() && !conv.isSymbolicLink()) continue;
      const file = join(root, conv.name, ".system_generated", "logs", "transcript.jsonl");
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const canonical = conv.isSymbolicLink()
        ? safeRealpath(file)
        : join(realRoot, conv.name, ".system_generated", "logs", "transcript.jsonl");
      if (seenPaths.has(canonical)) continue;
      seenPaths.add(canonical);
      const prev = byId.get(conv.name);
      if (!prev || stat.mtimeMs > prev.mtimeMs) {
        byId.set(conv.name, { id: conv.name, file, mtimeMs: stat.mtimeMs });
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readJsonlRecords(file) {
  const records = [];
  let malformed = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === "object" && !Array.isArray(rec)) records.push(rec);
      else malformed++;
    } catch {
      malformed++;
    }
  }
  return { records, malformed };
}

const LEADING_ENVELOPE_BLOCK =
  /^(?:<(t3_code_[a-z0-9_-]*|(?:[a-z0-9_-]+_)?instructions)>[\s\S]*?<\/\1>|<RULE\[([^\]]+)\]>(?:[\s\S]*?<\/RULE\[\2\]>)?)\s*/;
const TRAILING_OUTER_BLOCK = /^\s*<([A-Z][A-Z0-9_]*)>[\s\S]*?<\/\1>/;
const TRAILING_INNER_BLOCK = /^\s*<(runtime_info|t3_code_[a-z0-9_-]*|[A-Z][A-Z0-9_]*)>[\s\S]*?<\/\1>/;

function hasOnlyTrailingTagBlocks(text, blockPattern) {
  let rest = text;
  while (rest.trim().length > 0) {
    const match = blockPattern.exec(rest);
    if (!match) return false;
    rest = rest.slice(match[0].length);
  }
  return true;
}

function unwrapTagEnvelope(text, tag, trailingPattern) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  if (!text.startsWith(open)) return null;
  const closeIdx = text.lastIndexOf(close);
  if (closeIdx < open.length) return null;
  if (!hasOnlyTrailingTagBlocks(text.slice(closeIdx + close.length), trailingPattern)) return null;
  return text.slice(open.length, closeIdx).trim();
}

export function unwrapUserRequest(text) {
  if (typeof text !== "string") return "";
  let body = text.trim();
  const outer = unwrapTagEnvelope(body, "USER_REQUEST", TRAILING_OUTER_BLOCK);
  if (outer !== null) body = outer;

  let candidate = body;
  while (true) {
    const leading = LEADING_ENVELOPE_BLOCK.exec(candidate);
    if (!leading) break;
    candidate = candidate.slice(leading[0].length);
  }
  const inner = unwrapTagEnvelope(candidate, "user_request", TRAILING_INNER_BLOCK);
  if (inner !== null) return inner;
  return body;
}

// Antigravity stores each tool argument value as a JSON-encoded string inside args.
export function parseAntigravityArg(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function needsFullHydration(record) {
  const truncated = record?.truncated_fields;
  if (!Array.isArray(truncated) || !truncated.length) return false;
  if (record.type === "USER_INPUT" && truncated.includes("content")) return true;
  if (record.type === "PLANNER_RESPONSE" && truncated.includes("tool_calls")) return true;
  return false;
}

// Read an Antigravity transcript.jsonl, hydrating truncated USER_INPUT.content and
// PLANNER_RESPONSE.tool_calls from the sibling transcript_full.jsonl when present.
export function readAntigravityRecords(file) {
  const { records, malformed } = readJsonlRecords(file);
  const hydrate = [];
  for (let i = 0; i < records.length; i++) {
    if (needsFullHydration(records[i])) hydrate.push(i);
  }
  if (!hydrate.length || basename(file) !== "transcript.jsonl") return { records, malformed };
  const fullFile = join(dirname(file), "transcript_full.jsonl");
  if (!existsSync(fullFile)) return { records, malformed };
  let fullLines;
  try {
    fullLines = readFileSync(fullFile, "utf8").split("\n").filter((line) => line.trim());
  } catch (error) {
    if (error.code === "ENOENT") return { records, malformed };
    throw error;
  }
  const parseLine = (line) => {
    if (!line) return null;
    try {
      const rec = JSON.parse(line);
      return rec && typeof rec === "object" && !Array.isArray(rec) ? rec : null;
    } catch {
      return null;
    }
  };
  let byStep = null;
  const findFull = (index, rec) => {
    const direct = parseLine(fullLines[index]);
    if (direct && direct.type === rec.type && (rec.step_index === undefined || direct.step_index === rec.step_index)) {
      return direct;
    }
    if (rec.step_index === undefined) return null;
    if (!byStep) {
      byStep = new Map();
      for (const line of fullLines) {
        const parsed = parseLine(line);
        if (parsed && parsed.step_index !== undefined) byStep.set(parsed.step_index, parsed);
      }
    }
    const matched = byStep.get(rec.step_index);
    return matched && matched.type === rec.type ? matched : null;
  };
  for (const idx of hydrate) {
    const rec = records[idx];
    const fullRec = findFull(idx, rec);
    if (!fullRec) continue;
    const truncated = rec.truncated_fields;
    const next = { ...rec };
    if (rec.type === "USER_INPUT" && truncated.includes("content") && typeof fullRec.content === "string") {
      next.content = fullRec.content;
    }
    if (rec.type === "PLANNER_RESPONSE" && truncated.includes("tool_calls") && Array.isArray(fullRec.tool_calls)) {
      next.tool_calls = fullRec.tool_calls;
      next[FULL_TOOL_ARGS] = true;
    }
    records[idx] = next;
  }
  return { records, malformed };
}

export function extractAntigravityEntrypoint(records, { file = null, env = process.env, registry = null } = {}) {
  const explicit = [];
  let hasT3Instructions = false;
  for (const r of records ?? []) {
    if (typeof r?.entrypoint === "string" && r.entrypoint.trim()) {
      explicit.push(r.entrypoint.trim());
    }
    if (!hasT3Instructions && r?.type === "USER_INPUT" && typeof r.content === "string" && T3_INSTRUCTIONS_TAG.test(r.content)) {
      hasT3Instructions = true;
    }
  }
  if (explicit.length) return mostCommon(explicit);

  const reg = resolveRegistry(env, registry);
  if (typeof file === "string" && file) {
    // Check enabled cockpits first so cockpit-specific transcript roots attribute to that cockpit.
    const cockpitOnlyReg = { core: { transcript_globs: [] }, cockpits: enabledCockpits(reg) };
    const matchedCockpit = matchTranscriptEntrypoint(file, cockpitOnlyReg, { env });
    if (matchedCockpit) return matchedCockpit;
  }

  if (hasT3Instructions) return "t3-code";

  if (typeof file === "string" && file) {
    const matchedCore = matchTranscriptEntrypoint(file, { core: reg.core, cockpits: [] }, { env });
    if (matchedCore) return matchedCore;
    const normalized = file.replace(/\\/g, "/");
    if (ACP_BRAIN.test(normalized)) return "antigravity-acp";
    if (CLI_BRAIN.test(normalized)) return "antigravity-cli";
  }

  return "antigravity";
}

export function loadAntigravitySessions({ since = -Infinity, until = Infinity, roots, env = process.env, registry = null } = {}) {
  const reg = resolveRegistry(env, registry);
  const resolvedRoots = roots ?? antigravityBrainRoots(env, { registry: reg });
  const sessions = [];
  for (const { id, file, mtimeMs } of antigravityTranscriptFiles(resolvedRoots)) {
    if (mtimeMs < since) continue;
    let parsed;
    try {
      parsed = readAntigravityRecords(file);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const { records, malformed } = parsed;
    if (!records.length) continue;
    const { startedAt, endedAt } = timestamps(records.map((r) => ({ timestamp: r.created_at })));
    const endMs = Date.parse(endedAt);
    if (!Number.isFinite(endMs) || endMs <= since || endMs > until) continue;
    const startMs = Date.parse(startedAt);
    const durationMs = Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0;

    const prompts = [];
    const requests = [];
    const toolCalls = [];
    let pendingCalls = [];
    for (const r of records) {
      if (r.type === "USER_INPUT") {
        pendingCalls = [];
        if (r.source === "USER_EXPLICIT") {
          const text = unwrapUserRequest(r.content);
          if (text) prompts.push({ at: r.created_at ?? null, text, source: "user" });
        }
      } else if (r.type === "PLANNER_RESPONSE") {
        pendingCalls = [];
        if (r.model) {
          const model = String(r.model);
          const effortMatch = /-(low|medium|high|xhigh)$/.exec(model);
          requests.push({
            model,
            effort: effortMatch ? effortMatch[1] : null,
            usage: {
              input: Number(r.input_tokens ?? 0),
              output: Number(r.output_tokens ?? 0),
              cacheRead: Number(r.cache_read_tokens ?? 0),
              cacheWrite: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
            },
          });
        }
        if (Array.isArray(r.tool_calls)) {
          const decoded = Boolean(r[FULL_TOOL_ARGS]);
          for (const tc of r.tool_calls) {
            if (!tc || typeof tc.name !== "string") continue;
            const call = { id: null, name: tc.name, input: parseAntigravityArgs(tc.args, { decoded }), at: r.created_at ?? null, ok: null, output: "" };
            toolCalls.push(call);
            pendingCalls.push(call);
          }
        }
      } else if (r.type === "GENERIC" && pendingCalls.length) {
        const call = pendingCalls.shift();
        call.ok = !isAntigravityToolError(r);
        call.output = genericOutput(r);
      }
    }

    const prLinks = extractAntigravityPrLinks(toolCalls);
    for (const call of toolCalls) call.output = excerpt(call.output);

    const priced = priceRequests(requests);
    const cwd = extractAntigravityCwd(records, { file, id, env, registry: reg });
    const branch = extractAntigravityBranch(records);
    const entrypoint = extractAntigravityEntrypoint(records, { file, env, registry: reg });
    sessions.push({
      harness: "antigravity",
      id,
      file,
      project: cwd ? cwd.replace(/[^A-Za-z0-9]/g, "-") : "antigravity",
      cwd,
      branch,
      entrypoint,
      title: null,
      startedAt,
      endedAt,
      durationMs,
      automation: isAutomation(cwd),
      origin: prompts.length ? (isAgentBrief(prompts[0].text) ? "agent" : "person") : null,
      prompts,
      hostPrompts: 0,
      inheritedPrompts: [],
      model: topKey(priced.models),
      models: priced.models,
      efforts: priced.efforts,
      usage: priced.usage,
      costByModel: priced.costByModel,
      costUSD: priced.estimatedCostUSD,
      estimatedCostUSD: priced.estimatedCostUSD,
      costSource: "estimated",
      unpriced: priced.unpriced,
      linesAdded: null,
      linesRemoved: null,
      assistantMessages: requests.length,
      prLinks,
      toolCalls,
      subagents: [],
      apiErrors: {},
      interrupts: 0,
      compactions: 0,
      malformedLines: malformed,
    });
  }
  return sessions;
}

export function antigravityTurns(file) {
  const { records } = readAntigravityRecords(file);
  const turns = [];
  let turn = null;
  let pendingCalls = [];
  for (const r of records) {
    if (r.type === "USER_INPUT") {
      pendingCalls = [];
      if (r.source === "USER_EXPLICIT") {
        if (turn) turn.complete = true;
        const prompt = unwrapUserRequest(r.content);
        turn = {
          index: turns.length + 1,
          start: r.created_at ?? null,
          end: r.created_at ?? null,
          prompt,
          texts: [],
          calls: [],
          hooks: [],
          events: [],
          complete: false,
        };
        turns.push(turn);
      }
      continue;
    }
    if (!turn) continue;
    if (r.created_at) turn.end = r.created_at;
    if (r.type === "PLANNER_RESPONSE") {
      pendingCalls = [];
      const hasText = typeof r.content === "string" && r.content.trim().length > 0;
      if (hasText) {
        turn.texts.push(r.content);
        turn.events.push({ text: r.content });
      }
      let addedCalls = 0;
      if (Array.isArray(r.tool_calls)) {
        const decoded = Boolean(r[FULL_TOOL_ARGS]);
        for (const tc of r.tool_calls) {
          if (!tc || typeof tc.name !== "string") continue;
          const call = { name: tc.name, input: parseAntigravityArgs(tc.args, { decoded }), ok: null, output: "" };
          turn.calls.push(call);
          turn.events.push({ call });
          pendingCalls.push(call);
          addedCalls++;
        }
      }
      turn.complete = addedCalls === 0 && hasText;
    } else if (r.type === "GENERIC") {
      turn.complete = false;
      if (pendingCalls.length) {
        const call = pendingCalls.shift();
        call.ok = !isAntigravityToolError(r);
        call.output = clipOutput(genericOutput(r));
      }
    }
  }
  const sessionId = basename(join(file, "..", "..", ".."));
  const cwd = extractAntigravityCwd(records, { file, id: sessionId });
  return { sessionId, cwd, turns };
}
