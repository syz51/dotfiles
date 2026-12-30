#!/usr/bin/env bun
/**
 * Policy builder, validator, and fail-closed PreToolUse hook for agy-run.
 *
 * Enforces Claude-compatible tool allowlists (--tools), permission modes
 * (--permission-mode acceptEdits|bypassPermissions|default), --strict-mcp-config,
 * and --settings (permissions.deny, permissions.blockWritesOutsideWorkingDirectories,
 * permissions.additionalDirectories, hooks.PreToolUse). Fails closed on any setting,
 * deny rule, tool name, permission mode, or hook payload it cannot faithfully enforce.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { expandHome, resolveRealPath } from "../../agents/lib/realpath.js";

export { expandHome, resolveRealPath };

export const LIFECYCLE_HOOK_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "SessionEnd",
  "PreCompact",
]);

export const CLAUDE_TO_AGY = {
  Read: ["read_file", "view_file", "view_file_outline", "view_code_item"],
  Edit: ["edit_file", "replace_file_content", "multi_replace_file_content", "sed_file"],
  Write: ["write_file", "write_to_file"],
  Glob: [],
  Grep: [],
  Bash: ["run_command", "command_status", "manage_task"],
  WebSearch: ["search_web"],
  WebFetch: ["read_url", "read_url_content"],
  Agent: ["invoke_subagent", "define_subagent", "manage_subagents", "send_message", "swarm"],
  Task: ["invoke_subagent", "define_subagent", "manage_subagents", "send_message", "swarm"],
  Workflow: ["run_workflow"],
  ScheduleWakeup: ["schedule"],
  NotebookEdit: [],
  AskUserQuestion: ["ask_question"],
};

export const UNRESTRICTED_CLAUDE_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "WebSearch",
  "Agent",
  "Workflow",
  "ScheduleWakeup",
  "AskUserQuestion",
];

const ACCEPT_EDITS_CLAUDE_TOOLS = new Set(["Read", "Edit", "Write"]);
const VALID_PERMISSION_MODES = new Set(["bypassPermissions", "acceptEdits", "default"]);
const MCP_TOOLS = new Set(["call_mcp_tool", "list_resources", "read_resource"]);
const READ_TOOLS = new Set(["read_file", "view_file", "view_file_outline", "view_code_item"]);
const EDIT_TOOLS = new Set(["edit_file", "replace_file_content", "multi_replace_file_content", "sed_file"]);
const WRITE_TOOLS = new Set(["write_file", "write_to_file"]);
const AGY_TO_CLAUDE = {
  read_file: "Read",
  view_file: "Read",
  view_file_outline: "Read",
  view_code_item: "Read",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  sed_file: "Edit",
  write_file: "Write",
  write_to_file: "Write",
  run_command: "Bash",
  command_status: "Bash",
  manage_task: "Bash",
  search_web: "WebSearch",
  read_url: "WebFetch",
  read_url_content: "WebFetch",
  invoke_subagent: "Agent",
  define_subagent: "Agent",
  manage_subagents: "Agent",
  send_message: "Agent",
  swarm: "Agent",
  run_workflow: "Workflow",
  schedule: "ScheduleWakeup",
  ask_question: "AskUserQuestion",
};

const CASE_INSENSITIVE = process.platform === "darwin";

export function resolveCandidatePaths(rawPath, { cwd, home = homedir() }) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("Missing or empty path argument");
  }
  const expanded = expandHome(rawPath, home);
  const lexical = resolve(cwd, expanded);
  const real = resolveRealPath(expanded, cwd);
  return { lexical, real };
}

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegexSource(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegex(ch);
    }
  }
  return `${out}$`;
}

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function expandPatternVariants(rawPattern, { cwd, home }) {
  const trimmed = rawPattern.trim();
  const candidates = [];
  if (trimmed.startsWith("//")) {
    candidates.push(trimmed.slice(1));
  } else if (trimmed === "~" || trimmed.startsWith("~/")) {
    candidates.push(expandHome(trimmed, home));
  } else if (trimmed.startsWith("/")) {
    // Claude settings treat single leading `/` as project-relative; also match absolute defensively.
    candidates.push(resolve(cwd, trimmed.slice(1)));
    candidates.push(trimmed);
  } else {
    candidates.push(resolve(cwd, trimmed));
  }

  const expanded = new Set();
  for (const pat of candidates) {
    const cleaned = stripTrailingSlashes(pat);
    expanded.add(cleaned);
    // Resolve static prefix realpath (e.g. /var -> /private/var, /tmp -> /private/tmp).
    const wildIdx = cleaned.search(/[*?]/);
    const staticPrefix = wildIdx === -1
      ? cleaned
      : cleaned.slice(0, cleaned.lastIndexOf("/", wildIdx) + 1).replace(/\/+$/, "") || "/";
    const suffix = wildIdx === -1 ? "" : cleaned.slice(staticPrefix === "/" ? 1 : staticPrefix.length);
    try {
      const realPrefix = resolveRealPath(staticPrefix);
      if (realPrefix && realPrefix !== staticPrefix) {
        const joined = suffix
          ? (realPrefix === "/" ? `/${suffix.replace(/^\/+/, "")}` : `${realPrefix}${suffix.startsWith("/") ? suffix : `/${suffix}`}`)
          : realPrefix;
        expanded.add(stripTrailingSlashes(joined));
      }
    } catch {
      // Unresolvable prefix: keep lexical pattern only.
    }
  }
  return [...expanded];
}

export function compilePathPattern(rawPattern, { cwd, home = homedir() }) {
  const flags = CASE_INSENSITIVE ? "i" : "";
  const regexes = [];
  for (const variant of expandPatternVariants(rawPattern, { cwd, home })) {
    if (variant.endsWith("/**")) {
      const base = stripTrailingSlashes(variant.slice(0, -3));
      const baseSrc = globToRegexSource(base).slice(0, -1); // strip trailing $
      regexes.push(new RegExp(`${baseSrc}(?:/.*)?$`, flags));
    } else if (!/[*?]/.test(variant)) {
      const exactSrc = `^${escapeRegex(variant)}(?:/.*)?$`;
      regexes.push(new RegExp(exactSrc, flags));
    } else {
      regexes.push(new RegExp(globToRegexSource(variant), flags));
    }
  }
  return regexes;
}

export function matchesCompiledPatterns(paths, compiledList) {
  for (const regex of compiledList) {
    if (regex.test(paths.lexical) || regex.test(paths.real)) return true;
  }
  return false;
}

function normalizeForComparison(p) {
  const clean = stripTrailingSlashes(p);
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

export function isWithinAllowedRoots(paths, allowedRoots) {
  const target = normalizeForComparison(paths.real);
  for (const root of allowedRoots) {
    const normRoot = normalizeForComparison(root);
    if (normRoot === "/") return true;
    if (target === normRoot || target.startsWith(`${normRoot}/`)) return true;
  }
  return false;
}

export function loadSettingsObject(settingsInput) {
  if (settingsInput === undefined || settingsInput === null || settingsInput === "") return null;
  if (typeof settingsInput === "object" && !Array.isArray(settingsInput)) {
    return settingsInput;
  }
  if (typeof settingsInput !== "string") {
    throw new Error("settings must be a JSON string, file path, or object");
  }
  const trimmed = settingsInput.trim();
  let raw = trimmed;
  if (!trimmed.startsWith("{")) {
    if (!existsSync(trimmed)) {
      throw new Error(`settings file not found: ${trimmed}`);
    }
    raw = readFileSync(trimmed, "utf8");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid settings JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("settings JSON must be an object");
  }
  return parsed;
}

export function loadMcpConfigObject(mcpConfigInput) {
  if (mcpConfigInput === undefined || mcpConfigInput === null || mcpConfigInput === "") return null;
  let parsed = mcpConfigInput;
  if (typeof mcpConfigInput === "string") {
    const trimmed = mcpConfigInput.trim();
    let raw = trimmed;
    if (!trimmed.startsWith("{")) {
      if (!existsSync(trimmed)) {
        throw new Error(`mcp-config file not found: ${trimmed}`);
      }
      raw = readFileSync(trimmed, "utf8");
    }
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid mcp-config JSON: ${err.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("mcp-config JSON must be an object");
  }
  const servers = parsed.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error("mcp-config JSON must have an mcpServers object");
  }
  for (const [name, entry] of Object.entries(servers)) {
    if (!name.trim() || !entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid mcp-config server entry: "${name}"`);
    }
    const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
    const hasUrl = typeof entry.url === "string" && entry.url.trim().length > 0;
    if (!hasCommand && !hasUrl) {
      throw new Error(`mcp-config server "${name}" must specify a non-empty command or url`);
    }
  }
  return { mcpServers: servers };
}

function parseHookGroupList(eventName, groups) {
  if (!Array.isArray(groups)) {
    throw new Error(`settings.hooks.${eventName} must be an array`);
  }
  const parsed = [];
  for (const group of groups) {
    if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
      throw new Error(`Each settings.hooks.${eventName} entry must have a hooks array`);
    }
    if (group.matcher !== undefined && typeof group.matcher !== "string") {
      throw new Error(`settings.hooks.${eventName} matcher must be a string`);
    }
    for (const handler of group.hooks) {
      if (
        !handler ||
        typeof handler !== "object" ||
        (handler.type !== undefined && handler.type !== "command") ||
        typeof handler.command !== "string" ||
        !handler.command.trim()
      ) {
        throw new Error(`Only command hooks with a non-empty command string are supported in settings.hooks.${eventName}`);
      }
      parsed.push({
        matcher: group.matcher ?? "",
        command: handler.command,
        timeout: typeof handler.timeout === "number" && handler.timeout > 0 ? handler.timeout : 30,
      });
    }
  }
  return parsed;
}

function parseSettings(settingsObj, { allowLifecycleHooks = false } = {}) {
  const result = {
    deniedClaudeTools: new Set(),
    denyReadPatterns: [],
    denyEditPatterns: [],
    denyWritePatterns: [],
    blockWritesOutsideWorkingDirectories: false,
    additionalDirectories: [],
    preToolUseHooks: [],
    lifecycleHooks: {},
  };
  if (!settingsObj) return result;

  const allowedTop = new Set(["$schema", "permissions", "hooks"]);
  for (const key of Object.keys(settingsObj)) {
    if (key === "sandbox") {
      throw new Error(
        'agy-run cannot enforce Claude Code "sandbox" settings; set CLAUDE_FACTORY_PROVIDER=claude or omit sandbox settings',
      );
    }
    if (!allowedTop.has(key)) {
      throw new Error(`Unsupported settings key for agy-run: "${key}"`);
    }
  }

  if (settingsObj.permissions !== undefined) {
    const perms = settingsObj.permissions;
    if (!perms || typeof perms !== "object" || Array.isArray(perms)) {
      throw new Error("settings.permissions must be an object");
    }
    const allowedPermKeys = new Set([
      "deny",
      "blockWritesOutsideWorkingDirectories",
      "additionalDirectories",
    ]);
    for (const key of Object.keys(perms)) {
      if (!allowedPermKeys.has(key)) {
        throw new Error(`Unsupported settings.permissions key for agy-run: "${key}"`);
      }
    }
    if (perms.blockWritesOutsideWorkingDirectories !== undefined) {
      if (typeof perms.blockWritesOutsideWorkingDirectories !== "boolean") {
        throw new Error("settings.permissions.blockWritesOutsideWorkingDirectories must be a boolean");
      }
      result.blockWritesOutsideWorkingDirectories = perms.blockWritesOutsideWorkingDirectories;
    }
    if (perms.additionalDirectories !== undefined) {
      if (
        !Array.isArray(perms.additionalDirectories) ||
        !perms.additionalDirectories.every((d) => typeof d === "string" && d.trim())
      ) {
        throw new Error("settings.permissions.additionalDirectories must be an array of paths");
      }
      result.additionalDirectories.push(...perms.additionalDirectories);
    }
    if (perms.deny !== undefined) {
      if (!Array.isArray(perms.deny) || !perms.deny.every((r) => typeof r === "string")) {
        throw new Error("settings.permissions.deny must be an array of strings");
      }
      for (const rule of perms.deny) {
        const trimmed = rule.trim();
        if (Object.hasOwn(CLAUDE_TO_AGY, trimmed)) {
          result.deniedClaudeTools.add(trimmed);
          continue;
        }
        const match = /^(Read|Edit|Write)\((.+)\)$/.exec(trimmed);
        if (match) {
          const [, kind, pattern] = match;
          const cleanPattern = pattern.trim();
          if (!cleanPattern) {
            throw new Error(`Empty path pattern in permissions.deny rule: "${rule}"`);
          }
          if (/[{}[\]]/.test(cleanPattern) || cleanPattern.startsWith("!")) {
            throw new Error(`Unsupported glob syntax in permissions.deny rule for agy-run: "${rule}"`);
          }
          if (kind === "Read") result.denyReadPatterns.push(cleanPattern);
          else if (kind === "Edit") result.denyEditPatterns.push(cleanPattern);
          else if (kind === "Write") result.denyWritePatterns.push(cleanPattern);
          continue;
        }
        throw new Error(`Unsupported permissions.deny rule for agy-run: "${rule}"`);
      }
    }
  }

  if (settingsObj.hooks !== undefined) {
    const hooks = settingsObj.hooks;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
      throw new Error("settings.hooks must be an object");
    }
    for (const key of Object.keys(hooks)) {
      if (key === "PreToolUse") continue;
      if (allowLifecycleHooks && LIFECYCLE_HOOK_EVENTS.has(key)) continue;
      throw new Error(`Unsupported settings.hooks event for agy-run: "${key}"`);
    }
    if (hooks.PreToolUse !== undefined) {
      result.preToolUseHooks.push(...parseHookGroupList("PreToolUse", hooks.PreToolUse));
    }
    if (allowLifecycleHooks) {
      for (const key of Object.keys(hooks)) {
        if (key === "PreToolUse" || hooks[key] === undefined) continue;
        result.lifecycleHooks[key] = parseHookGroupList(key, hooks[key]);
      }
    }
  }

  return result;
}

export function parseToolsInput(toolsInput) {
  if (toolsInput === undefined || toolsInput === null) return undefined;
  let list = null;
  if (Array.isArray(toolsInput)) {
    list = toolsInput;
  } else if (typeof toolsInput === "string") {
    const trimmed = toolsInput.trim();
    list =
      trimmed === "" || trimmed.toLowerCase() === "none"
        ? []
        : trimmed.split(",").map((t) => t.trim());
  }
  if (!list) throw new Error("tools must be a comma-separated string or array of tool names");
  for (const name of list) {
    if (typeof name !== "string" || !Object.hasOwn(CLAUDE_TO_AGY, name)) {
      throw new Error(`Unsupported tool in --tools for agy-run: "${name}"`);
    }
  }
  return list;
}

/**
 * Validates all restriction options and builds the serializable policy object shared by
 * agy-run.js (for CLI --settings permissions, init.tools, and stream-json violation checks)
 * and the env-gated PreToolUse hook.
 */
export function buildAgyPolicy({
  cwd,
  home = homedir(),
  noTools = false,
  fullAccess = false,
  permissionMode,
  tools,
  settings,
  strictMcp = false,
  allowedMcpServers = [],
  allowLifecycleHooks = false,
  sessionId = null,
  hookLogPath = null,
  addDirs = [],
  internalDenyPaths = [],
  attachmentReadRoots = [],
  allowFinish = false,
} = {}) {
  const workDir = resolve(cwd || process.cwd());
  if (fullAccess && permissionMode && permissionMode !== "bypassPermissions") {
    throw new Error(`Cannot combine --full-access with --permission-mode ${permissionMode}`);
  }
  const effectiveMode = permissionMode || (fullAccess ? "bypassPermissions" : "default");
  if (!VALID_PERMISSION_MODES.has(effectiveMode)) {
    throw new Error(`Unsupported --permission-mode for agy-run: "${effectiveMode}"`);
  }

  if (!Array.isArray(allowedMcpServers) || !allowedMcpServers.every((s) => typeof s === "string" && s.trim())) {
    throw new Error("allowedMcpServers must be an array of non-empty server names");
  }
  const normalizedMcpServers = [...new Set(allowedMcpServers.map((s) => s.trim()))];

  const parsedTools = parseToolsInput(tools);
  const effectiveNoTools = Boolean(noTools) || (Array.isArray(parsedTools) && parsedTools.length === 0);
  const settingsObj = loadSettingsObject(settings);
  const parsedSettings = parseSettings(settingsObj, { allowLifecycleHooks: Boolean(allowLifecycleHooks) });

  const restricted =
    effectiveNoTools ||
    parsedTools !== undefined ||
    Boolean(strictMcp) ||
    normalizedMcpServers.length > 0 ||
    effectiveMode !== "bypassPermissions" ||
    settingsObj !== null;

  let exposedClaudeTools;
  let allowedAgyTools;
  if (effectiveNoTools) {
    exposedClaudeTools = [];
    allowedAgyTools = [];
  } else {
    let claudeTools = parsedTools !== undefined
      ? [...new Set(parsedTools.filter((name) => CLAUDE_TO_AGY[name].length > 0))]
      : [...UNRESTRICTED_CLAUDE_TOOLS];
    if (effectiveMode === "acceptEdits") {
      claudeTools = claudeTools.filter((name) => ACCEPT_EDITS_CLAUDE_TOOLS.has(name));
    }
    claudeTools = claudeTools.filter((name) => !parsedSettings.deniedClaudeTools.has(name));
    exposedClaudeTools = claudeTools;
    allowedAgyTools = [...new Set(claudeTools.flatMap((name) => CLAUDE_TO_AGY[name]))];
  }

  const confineWrites =
    effectiveMode === "acceptEdits" || parsedSettings.blockWritesOutsideWorkingDirectories;

  const rawRoots = [workDir, ...(addDirs || []), ...parsedSettings.additionalDirectories];
  const allowedWriteRoots = [...new Set(rawRoots.map((dir) => resolveRealPath(resolve(workDir, expandHome(dir, home)))))];
  const resolvedAttachmentReadRoots = [
    ...new Set((attachmentReadRoots || []).filter(Boolean).map((dir) => resolveRealPath(resolve(workDir, expandHome(dir, home))))),
  ];

  const internalPatterns = (internalDenyPaths || [])
    .filter(Boolean)
    .map((p) => `/${resolve(p)}/**`);

  return {
    cwd: workDir,
    home,
    noTools: effectiveNoTools,
    allowFinish: Boolean(allowFinish),
    permissionMode: effectiveMode,
    restricted,
    enforceHook: restricted,
    strictMcp: Boolean(strictMcp) || restricted,
    allowedMcpServers: effectiveNoTools ? [] : normalizedMcpServers,
    confineWrites,
    allowedWriteRoots,
    attachmentReadRoots: resolvedAttachmentReadRoots,
    allowedAgyTools,
    exposedClaudeTools,
    denyReadPatterns: [...parsedSettings.denyReadPatterns, ...internalPatterns],
    denyEditPatterns: [...parsedSettings.denyEditPatterns, ...internalPatterns],
    denyWritePatterns: [...parsedSettings.denyWritePatterns, ...internalPatterns],
    preToolUseHooks: parsedSettings.preToolUseHooks,
    lifecycleHooks: parsedSettings.lifecycleHooks,
    sessionId: typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null,
    hookLogPath: typeof hookLogPath === "string" && hookLogPath.trim() ? hookLogPath.trim() : null,
  };
}

/**
 * Builds an official Antigravity CLI `--settings` JSON object enforcing coarse native
 * permission boundaries alongside the fine-grained PreToolUse policy hook.
 */
export function buildAgyCliSettings(policy) {
  const allow = [];
  const deny = [];
  const hasAttachments = Array.isArray(policy.attachmentReadRoots) && policy.attachmentReadRoots.length > 0;

  if (policy.noTools) {
    if (hasAttachments) {
      for (const root of policy.attachmentReadRoots) {
        allow.push(`read_file(${root})`);
      }
      deny.push("write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "command(*)", "mcp(*)");
    } else {
      deny.push("read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "command(*)", "mcp(*)");
    }
    return {
      // Headless `agy` auto-denies workspace reads under `toolPermission: "strict"` because
      // `read_file(<dir>)` does not match child attachment files and headless mode cannot prompt.
      // When image attachments exist, `request-review` allows reading only the `--add-dir`
      // temp attachment files while `allowNonWorkspaceAccess: false`, `deny`, and the
      // fail-closed `agy-run-policy` PreToolUse hook block every other path and tool.
      toolPermission: hasAttachments ? "request-review" : "strict",
      allowNonWorkspaceAccess: false,
      permissions: { ...(allow.length ? { allow } : {}), deny },
    };
  }

  const allowed = new Set(policy.allowedAgyTools || []);
  const allowRead = [...READ_TOOLS].some((t) => allowed.has(t));
  const allowWrite = [...EDIT_TOOLS, ...WRITE_TOOLS].some((t) => allowed.has(t));
  const allowCommand = allowed.has("run_command");
  const allowWeb = allowed.has("read_url") || allowed.has("read_url_content");

  const hasAllowedMcp = Array.isArray(policy.allowedMcpServers) && policy.allowedMcpServers.length > 0;

  if (!allowRead) deny.push("read_file(*)");
  if (!allowWrite) deny.push("write_file(*)");
  if (!allowCommand) deny.push("command(*)");
  if (!allowWeb) deny.push("read_url(*)", "execute_url(*)", "download_url(*)");
  if (policy.strictMcp && !hasAllowedMcp) deny.push("mcp(*)");

  if (policy.permissionMode === "acceptEdits") {
    for (const root of policy.allowedWriteRoots || []) {
      if (allowRead) allow.push(`read_file(${root})`);
      if (allowWrite) allow.push(`write_file(${root})`);
    }
  }

  if (hasAttachments && allowRead) {
    for (const root of policy.attachmentReadRoots) {
      allow.push(`read_file(${root})`);
    }
  }

  return {
    toolPermission: policy.permissionMode === "default" && !(hasAttachments && allowRead) ? "strict" : "request-review",
    allowNonWorkspaceAccess: !policy.confineWrites,
    permissions: {
      ...(allow.length ? { allow } : {}),
      ...(deny.length ? { deny } : {}),
    },
  };
}

function isMcpToolName(name) {
  return MCP_TOOLS.has(name) || name.startsWith("mcp_") || name.startsWith("mcp__");
}

function parseEnvelope(rawArgs) {
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : null;
}

export function isMcpToolAllowed(toolName, args, allowedMcpServers) {
  if (!Array.isArray(allowedMcpServers) || allowedMcpServers.length === 0) return false;
  if (MCP_TOOLS.has(toolName)) {
    const envelope = parseEnvelope(args);
    if (!envelope) return false;
    const rawServer = envelope.ServerName !== undefined ? envelope.ServerName : envelope.serverName;
    return typeof rawServer === "string" && rawServer.trim().length > 0 && allowedMcpServers.includes(rawServer.trim());
  }
  if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const sep = rest.indexOf("__");
    return sep > 0 && allowedMcpServers.includes(rest.slice(0, sep));
  }
  if (toolName.startsWith("mcp_")) {
    return allowedMcpServers.some((srv) => toolName.startsWith(`mcp_${srv}_`));
  }
  return false;
}

function extractPathArg(args) {
  if (!args || typeof args !== "object") return null;
  for (const key of [
    "Path",
    "path",
    "file_path",
    "AbsolutePath",
    "TargetFile",
    "DirectoryPath",
    "SearchPath",
    "SearchDirectory",
  ]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key];
  }
  return null;
}

function translateToClaudePreToolUse(toolName, args, cwd) {
  const safeArgs = args && typeof args === "object" ? args : {};
  if (toolName === "run_command") {
    const command = typeof safeArgs.CommandLine === "string"
      ? safeArgs.CommandLine
      : typeof safeArgs.command === "string"
        ? safeArgs.command
        : "";
    return { cwd, tool_name: "Bash", tool_input: { command } };
  }
  if (READ_TOOLS.has(toolName)) {
    return { cwd, tool_name: "Read", tool_input: { file_path: extractPathArg(safeArgs) ?? "" } };
  }
  if (EDIT_TOOLS.has(toolName)) {
    return { cwd, tool_name: "Edit", tool_input: { file_path: extractPathArg(safeArgs) ?? "" } };
  }
  if (WRITE_TOOLS.has(toolName)) {
    return { cwd, tool_name: "Write", tool_input: { file_path: extractPathArg(safeArgs) ?? "" } };
  }
  if (toolName === "search_web") {
    return { cwd, tool_name: "WebSearch", tool_input: { query: safeArgs.query ?? "" } };
  }
  if (toolName === "read_url" || toolName === "read_url_content") {
    return { cwd, tool_name: "WebFetch", tool_input: { url: safeArgs.url ?? safeArgs.Url ?? "" } };
  }
  return { cwd, tool_name: AGY_TO_CLAUDE[toolName] ?? toolName, tool_input: safeArgs };
}

function appendHookLog(policy, event, stdout, extra = {}) {
  if (!policy?.hookLogPath || typeof stdout !== "string" || !stdout.trim()) return;
  try {
    appendFileSync(
      policy.hookLogPath,
      `${JSON.stringify({ type: "system", subtype: "hook_response", hook_event: event, ...extra, stdout })}\n`,
    );
  } catch {
    // Non-fatal: do not break hook execution if log append fails.
  }
}

export function extractAdditionalContexts(stdout) {
  const trimmed = typeof stdout === "string" ? stdout.trim() : "";
  if (!trimmed.startsWith("{")) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const out = [];
    const ctx = parsed?.hookSpecificOutput?.additionalContext;
    if (typeof ctx === "string" && ctx) out.push(ctx);
    if (Array.isArray(parsed?.injectSteps)) {
      for (const step of parsed.injectSteps) {
        const msg = step?.systemMessage?.systemMessage;
        if (typeof msg === "string" && msg) out.push(msg);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function runSettingsPreToolUseHooks(policy, toolName, args, cwd, agyInput = null) {
  if (!policy.preToolUseHooks?.length) return null;
  const sessionId = policy.sessionId || agyInput?.conversationId || "";
  const claudePayload = {
    ...translateToClaudePreToolUse(toolName, args, cwd),
    ...(sessionId ? { session_id: sessionId } : {}),
  };
  const stdinText = JSON.stringify(claudePayload);
  for (const hook of policy.preToolUseHooks) {
    if (hook.matcher && hook.matcher !== "*") {
      let re;
      try {
        re = new RegExp(hook.matcher);
      } catch (err) {
        return `Invalid settings PreToolUse matcher "${hook.matcher}": ${err.message}`;
      }
      if (!re.test(claudePayload.tool_name)) continue;
    }
    const res = spawnSync("/bin/sh", ["-c", hook.command], {
      cwd,
      input: stdinText,
      encoding: "utf8",
      timeout: (hook.timeout ?? 30) * 1000,
      env: policy.home ? { ...process.env, HOME: policy.home } : process.env,
    });
    if (res.error) {
      return `Settings PreToolUse hook failed to execute: ${res.error.message}`;
    }
    if (res.signal) {
      return `Settings PreToolUse hook terminated by signal ${res.signal}`;
    }
    if (res.status === 2) {
      return (res.stderr || res.stdout || "Blocked by settings PreToolUse hook").trim();
    }
    if (res.status !== 0) {
      return `Settings PreToolUse hook exited ${res.status}: ${(res.stderr || res.stdout || "").trim()}`.trim();
    }
    const stdout = (res.stdout || "").trim();
    if (stdout) appendHookLog(policy, "PreToolUse", res.stdout);
    if (stdout.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch (err) {
        return `Settings PreToolUse hook printed invalid JSON: ${err.message}`;
      }
      const permDecision = parsed?.hookSpecificOutput?.permissionDecision;
      if (permDecision === "deny" || permDecision === "ask") {
        return (parsed?.hookSpecificOutput?.permissionDecisionReason || parsed?.reason || `Blocked by settings PreToolUse hook (${permDecision})`).trim();
      }
      if (parsed?.decision === "block" || parsed?.decision === "deny" || parsed?.decision === "ask") {
        return (parsed?.reason || `Blocked by settings PreToolUse hook (${parsed.decision})`).trim();
      }
      if (parsed?.continue === false) {
        return (parsed?.stopReason || parsed?.reason || "Blocked by settings PreToolUse hook (continue=false)").trim();
      }
    }
  }
  return null;
}

/**
 * Executes Claude-format lifecycle hooks stored in `policy.lifecycleHooks` for an
 * Antigravity lifecycle event (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`,
 * `SessionEnd`, `PreCompact`), translating stdin/stdout between Antigravity and Claude
 * hook conventions and optionally recording `hook_response` events to `policy.hookLogPath`.
 */
export function runLifecycleHooks(policy, eventName, agyInput = {}) {
  if (!policy || typeof policy !== "object") {
    return eventName === "Stop" ? { decision: "allow" } : {};
  }
  const cwd = typeof agyInput?.cwd === "string" && agyInput.cwd ? agyInput.cwd : policy.cwd;
  const sessionId = policy.sessionId || agyInput?.conversationId || "";
  const lifecycle = policy.lifecycleHooks && typeof policy.lifecycleHooks === "object" ? policy.lifecycleHooks : {};
  const env = policy.home ? { ...process.env, HOME: policy.home } : process.env;

  const eventsToRun = [];
  if (eventName === "SessionStart") {
    const source = typeof agyInput?.source === "string" && agyInput.source ? agyInput.source : "startup";
    eventsToRun.push({
      hookEvent: "SessionStart",
      matchValue: source,
      extraLog: { hook_name: `SessionStart:${source}` },
      payload: { hook_event_name: "SessionStart", source, cwd, ...(sessionId ? { session_id: sessionId } : {}) },
    });
  } else if (eventName === "UserPromptSubmit" || eventName === "PreInvocation") {
    eventsToRun.push({
      hookEvent: "UserPromptSubmit",
      matchValue: "",
      extraLog: {},
      payload: {
        hook_event_name: "UserPromptSubmit",
        cwd,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(typeof agyInput?.prompt === "string" ? { prompt: agyInput.prompt } : {}),
      },
    });
  } else if (eventName === "PostToolUse") {
    const toolName = agyInput?.toolCall?.name || "";
    const toolArgs = agyInput?.toolCall?.args;
    const translated = translateToClaudePreToolUse(toolName, toolArgs, cwd);
    const isFailure = Boolean(agyInput?.toolResult?.isError || agyInput?.error);
    eventsToRun.push({
      hookEvent: "PostToolUse",
      matchValue: translated.tool_name,
      extraLog: {},
      payload: {
        ...translated,
        hook_event_name: "PostToolUse",
        ...(sessionId ? { session_id: sessionId } : {}),
      },
    });
    if (isFailure) {
      eventsToRun.push({
        hookEvent: "PostToolUseFailure",
        matchValue: translated.tool_name,
        extraLog: {},
        payload: {
          ...translated,
          hook_event_name: "PostToolUseFailure",
          ...(sessionId ? { session_id: sessionId } : {}),
        },
      });
    }
  } else if (eventName === "Stop") {
    const isError = Boolean(agyInput?.error);
    eventsToRun.push({
      hookEvent: "Stop",
      matchValue: "",
      extraLog: {},
      payload: { hook_event_name: "Stop", cwd, ...(sessionId ? { session_id: sessionId } : {}) },
    });
    if (isError) {
      eventsToRun.push({
        hookEvent: "StopFailure",
        matchValue: String(agyInput?.error || ""),
        extraLog: {},
        payload: { hook_event_name: "StopFailure", cwd, error: agyInput.error, ...(sessionId ? { session_id: sessionId } : {}) },
      });
    }
  } else if (LIFECYCLE_HOOK_EVENTS.has(eventName)) {
    eventsToRun.push({
      hookEvent: eventName,
      matchValue: typeof agyInput?.source === "string" ? agyInput.source : "",
      extraLog: {},
      payload: { hook_event_name: eventName, cwd, ...(sessionId ? { session_id: sessionId } : {}) },
    });
  }

  const contexts = [];
  for (const spec of eventsToRun) {
    const hooks = Array.isArray(lifecycle[spec.hookEvent]) ? lifecycle[spec.hookEvent] : [];
    const stdinText = JSON.stringify(spec.payload);
    for (const hook of hooks) {
      if (hook.matcher && hook.matcher !== "*") {
        let re;
        try {
          re = new RegExp(hook.matcher);
        } catch {
          continue;
        }
        if (!re.test(spec.matchValue)) continue;
      }
      const res = spawnSync("/bin/sh", ["-c", hook.command], {
        cwd,
        input: stdinText,
        encoding: "utf8",
        timeout: (hook.timeout ?? 30) * 1000,
        env,
      });
      if (res.status === 0 && res.stdout && res.stdout.trim()) {
        appendHookLog(policy, spec.hookEvent, res.stdout, spec.extraLog);
        contexts.push(...extractAdditionalContexts(res.stdout));
      }
      if (eventName === "Stop" && res.status === 2) {
        return {
          decision: "continue",
          reason: (res.stderr || res.stdout || "Continue before stopping").trim(),
        };
      }
    }
  }

  if (eventName === "Stop") return { decision: "allow" };
  return contexts.length
    ? { injectSteps: contexts.map((ctx) => ({ systemMessage: { systemMessage: ctx } })) }
    : {};
}

/**
 * Evaluates an Antigravity PreToolUse payload against a policy object.
 * Always fails closed on missing tool names, missing path args, or evaluation errors.
 */
export function evaluateToolCall(policy, agyInput) {
  try {
    if (!policy || typeof policy !== "object") {
      return { decision: "deny", reason: "Policy object is missing or invalid" };
    }
    const toolName = agyInput?.toolCall?.name;
    const args = agyInput?.toolCall?.args;
    const cwd = typeof agyInput?.cwd === "string" && agyInput.cwd ? agyInput.cwd : policy.cwd;

    if (typeof toolName !== "string" || !toolName) {
      return { decision: "deny", reason: "Missing toolCall.name in PreToolUse payload" };
    }
    // Antigravity CLI's built-in `finish` tool emits structured output for `--json-schema`
    // (equivalent to Claude Code's `StructuredOutput`) and has no external side effects.
    // Allowed only when `--json-schema` is active, and still subject to caller PreToolUse hooks.
    if (toolName === "finish" && policy.allowFinish) {
      const hookDeny = runSettingsPreToolUseHooks(policy, toolName, args, cwd, agyInput);
      return hookDeny ? { decision: "deny", reason: hookDeny } : { decision: "allow" };
    }
    if (policy.noTools) {
      if (
        (toolName === "read_file" || toolName === "view_file") &&
        Array.isArray(policy.attachmentReadRoots) &&
        policy.attachmentReadRoots.length > 0
      ) {
        const rawPath = extractPathArg(args);
        const paths = resolveCandidatePaths(rawPath, { cwd, home: policy.home });
        if (isWithinAllowedRoots(paths, policy.attachmentReadRoots)) {
          return { decision: "allow" };
        }
      }
      return { decision: "deny", reason: `Tools are disabled (--no-tools): ${toolName}` };
    }
    if (isMcpToolName(toolName)) {
      const mcpAllowed = isMcpToolAllowed(toolName, args, policy.allowedMcpServers);
      if (policy.strictMcp && !mcpAllowed) {
        return { decision: "deny", reason: `MCP tools are disabled: ${toolName}` };
      }
      if (policy.restricted && !mcpAllowed) {
        return {
          decision: "deny",
          reason: `Tool "${toolName}" is not permitted in this restricted session (allowed MCP servers: ${(policy.allowedMcpServers || []).join(", ") || "none"})`,
        };
      }
      const hookDeny = runSettingsPreToolUseHooks(policy, toolName, args, cwd, agyInput);
      return hookDeny ? { decision: "deny", reason: hookDeny } : { decision: "allow" };
    }
    if (policy.restricted && !policy.allowedAgyTools.includes(toolName)) {
      return {
        decision: "deny",
        reason: `Tool "${toolName}" is not permitted in this restricted session (allowed: ${policy.allowedAgyTools.join(", ") || "none"})`,
      };
    }

    if (READ_TOOLS.has(toolName)) {
      const rawPath = extractPathArg(args);
      const paths = resolveCandidatePaths(rawPath, { cwd, home: policy.home });
      const compiled = (policy.denyReadPatterns || []).flatMap((pat) =>
        compilePathPattern(pat, { cwd: policy.cwd, home: policy.home }),
      );
      if (matchesCompiledPatterns(paths, compiled)) {
        return { decision: "deny", reason: `Read denied by policy for path: ${rawPath}` };
      }
    }

    if (EDIT_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) {
      const rawPath = extractPathArg(args);
      const paths = resolveCandidatePaths(rawPath, { cwd, home: policy.home });
      if (policy.confineWrites && !isWithinAllowedRoots(paths, policy.allowedWriteRoots || [])) {
        return {
          decision: "deny",
          reason: `Write/edit outside allowed workspace directories denied for path: ${rawPath}`,
        };
      }
      const denyPatterns = EDIT_TOOLS.has(toolName) ? policy.denyEditPatterns : policy.denyWritePatterns;
      const compiled = (denyPatterns || []).flatMap((pat) =>
        compilePathPattern(pat, { cwd: policy.cwd, home: policy.home }),
      );
      if (matchesCompiledPatterns(paths, compiled)) {
        return { decision: "deny", reason: `${toolName} denied by policy for path: ${rawPath}` };
      }
    }

    const hookDeny = runSettingsPreToolUseHooks(policy, toolName, args, cwd, agyInput);
    if (hookDeny) {
      return { decision: "deny", reason: hookDeny };
    }

    return { decision: "allow" };
  } catch (err) {
    return { decision: "deny", reason: `Policy evaluation failed closed: ${err.message}` };
  }
}

if (import.meta.main) {
  const lifecycleIdx = process.argv.indexOf("--lifecycle");
  const lifecycleEvent = lifecycleIdx >= 0 ? process.argv[lifecycleIdx + 1] : null;
  try {
    const raw = process.stdin.isTTY ? "" : readFileSync(0, "utf8").trim();
    const policyIdx = process.argv.indexOf("--policy");
    const policyPath = policyIdx >= 0 ? process.argv[policyIdx + 1] : process.env.AGY_RUN_POLICY_FILE;
    if (lifecycleEvent) {
      if (!policyPath || !existsSync(policyPath)) {
        process.stdout.write(`${JSON.stringify(lifecycleEvent === "Stop" ? { decision: "allow" } : {})}\n`);
        process.exit(0);
      }
      const policy = JSON.parse(readFileSync(policyPath, "utf8"));
      let input = {};
      if (raw) {
        try {
          input = JSON.parse(raw);
        } catch {
          input = {};
        }
      }
      const out = runLifecycleHooks(policy, lifecycleEvent, input);
      process.stdout.write(`${JSON.stringify(out)}\n`);
      process.exit(0);
    }
    if (!policyPath) {
      process.stdout.write(`${JSON.stringify({ decision: "deny", reason: "Missing --policy path" })}\n`);
      process.exit(0);
    }
    const policy = JSON.parse(readFileSync(policyPath, "utf8"));
    if (!raw) {
      process.stdout.write(`${JSON.stringify({ decision: "deny", reason: "Empty PreToolUse hook payload" })}\n`);
      process.exit(0);
    }
    const input = JSON.parse(raw);
    const out = evaluateToolCall(policy, input);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    if (lifecycleEvent) {
      process.stdout.write(`${JSON.stringify(lifecycleEvent === "Stop" ? { decision: "allow" } : {})}\n`);
    } else {
      process.stdout.write(
        `${JSON.stringify({ decision: "deny", reason: `agy-run policy hook failed closed: ${err.message}` })}\n`,
      );
    }
  }
}
