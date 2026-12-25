// Security posture checks for this agent setup (Antigravity, Codex, and Claude Code).
// Everything here reads only; the one exception is --with-tests, which runs the hooks' own
// test suite. Each finding has a stable id (the baseline accepts findings by id), a severity,
// a title and a short fix.
//
// ~/.claude.json and ~/.gemini/config/mcp_config.json can hold tokens (MCP server env,
// headers, URLs), so nothing read from them reaches a finding except server names that pass
// a strict pattern and a transport type from a fixed list. Settings values that may carry
// secrets (permission rules, hook arguments, env) are summarized, never echoed, apart from
// the fixed patterns matched below.
import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";

export const SEVERITIES = ["info", "low", "medium", "high"];
export const rank = (severity) => SEVERITIES.indexOf(severity);

const finding = (id, severity, title, fix, detail) => ({ id, severity, title, fix, ...(detail ? { detail } : {}) });

const DEFAULT_HOOKS_TESTS = [
  join(import.meta.dir, "..", "..", "hooks"),
  join(import.meta.dir, "..", "..", "..", "gemini", "hooks"),
];

// Paths the audit reads, from the environment it runs in. CLAUDE_CONFIG_DIR moves both
// ~/.claude and ~/.claude.json (code.claude.com/docs/en/claude-directory); GEMINI_CONFIG_DIR
// overrides ~/.gemini/config; CODEX_HOME overrides ~/.codex.
export function auditPaths(env = process.env) {
  const home = env.HOME || homedir();
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const geminiConfigDir = env.GEMINI_CONFIG_DIR || join(home, ".gemini", "config");
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  return {
    home,
    configDir,
    claudeJson: env.CLAUDE_CONFIG_DIR ? join(configDir, ".claude.json") : join(home, ".claude.json"),
    geminiConfigDir,
    geminiHooks: join(geminiConfigDir, "hooks.json"),
    geminiMcpConfig: join(geminiConfigDir, "mcp_config.json"),
    codexHome,
    codexHooks: join(codexHome, "hooks.json"),
    hooksTests: [...DEFAULT_HOOKS_TESTS],
  };
}

// A JSON object config file as { file, data }, null when absent, or { file, error } when it
// does not parse (parser error messages can quote secrets, so they are never surfaced).
function readJsonObject(file) {
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return { file, error: "not a JSON object" };
    return { file, data };
  } catch {
    return { file, error: "invalid JSON" };
  }
}

// Scalars from settings.local.json win over settings.json; lists are combined, as Claude
// Code merges them across scopes.
function merged(sources, path) {
  const values = sources.map(({ data }) => path.reduce((value, key) => value?.[key], data)).filter((value) => value !== undefined);
  if (values.some(Array.isArray)) return values.flatMap((value) => (Array.isArray(value) ? value : []));
  if (values.length && values.every((value) => value && typeof value === "object")) return Object.assign({}, ...values);
  return values.at(-1);
}

const BROAD_ALLOW = new Set(["*", "Bash", "Bash(*)", "Bash(**)", "Bash(:*)", "Edit", "Edit(**)", "Edit(//**)", "Write", "Write(**)", "mcp__*", "WebFetch"]);

function settingsFindings(sources) {
  const findings = [];
  const get = (...path) => merged(sources, path);
  const mode = get("permissions", "defaultMode");
  const sandboxOn = get("sandbox", "enabled") === true;
  const bypass = mode === "bypassPermissions";

  if (bypass)
    findings.push(finding("permissions.default-bypass", sandboxOn ? "medium" : "high",
      `permissions.defaultMode is bypassPermissions${sandboxOn ? "" : " with the sandbox off"}: every tool call runs without a prompt`,
      "Use auto or acceptEdits for interactive sessions, or keep bypass and enable the sandbox with allowUnsandboxedCommands: false"));
  else findings.push(finding("permissions.default-mode", "info", `permissions.defaultMode is ${JSON.stringify(mode ?? "unset")}`, "None needed"));

  if (get("skipDangerousModePermissionPrompt") === true)
    findings.push(finding("permissions.skip-dangerous-prompt", "low",
      "skipDangerousModePermissionPrompt is true: bypassPermissions starts without its confirmation dialog",
      "Remove the key so entering bypassPermissions asks once per session"));

  if (bypass && get("permissions", "blockWritesOutsideWorkingDirectories") !== true)
    findings.push(finding("permissions.writes-outside-workdir", "low",
      "Write, Edit and NotebookEdit can write anywhere in bypassPermissions (the sandbox never covers file tools)",
      "Set permissions.blockWritesOutsideWorkingDirectories: true; add other folders with --add-dir or additionalDirectories"));

  const allow = get("permissions", "allow") ?? [];
  const broad = allow.filter((rule) => BROAD_ALLOW.has(rule));
  if (broad.length)
    findings.push(finding("permissions.broad-allow", "medium", `permissions.allow has tool-wide rules: ${broad.join(", ")}`,
      "Replace tool-wide allow rules with command- or path-scoped ones"));
  findings.push(finding("permissions.rules", "info",
    `${allow.length} allow and ${(get("permissions", "deny") ?? []).length} deny rules`, "None needed"));

  if (!sandboxOn) {
    findings.push(finding("sandbox.disabled", "medium", "sandbox.enabled is not true: Bash runs with full filesystem and network access",
      "Opt in to the sandbox for interactive sessions, or keep it off and rely on the unattended profile for claude -p runs"));
  } else {
    if (get("sandbox", "filesystem", "disabled") === true)
      findings.push(finding("sandbox.filesystem-disabled", "high", "sandbox.filesystem.disabled is true: sandboxed commands can write anywhere", "Remove sandbox.filesystem.disabled"));
    if (get("sandbox", "failIfUnavailable") !== true)
      findings.push(finding("sandbox.fail-open", "low", "sandbox.failIfUnavailable is not true: commands run unsandboxed when the sandbox cannot start", "Set sandbox.failIfUnavailable: true"));
    if (get("sandbox", "allowUnsandboxedCommands") !== false)
      findings.push(finding("sandbox.unsandboxed-retry", bypass ? "high" : "medium",
        `sandbox.allowUnsandboxedCommands is not false: Claude can retry commands outside the sandbox${bypass ? " without a prompt (bypassPermissions)" : ""}`,
        "Set sandbox.allowUnsandboxedCommands: false (strict sandbox mode)"));
    const excluded = get("sandbox", "excludedCommands") ?? [];
    if (excluded.length)
      findings.push(finding("sandbox.excluded-commands", "low", `${excluded.length} sandbox.excludedCommands entries run with full access`, "Prefer filesystem.allowWrite or allowedDomains over excluding a command"));
    const domains = get("sandbox", "network", "allowedDomains") ?? [];
    if (domains.includes("*"))
      findings.push(finding("sandbox.network-any", "medium", "sandbox.network.allowedDomains contains \"*\"", "List the hosts commands need instead of \"*\""));
    if (bypass && get("sandbox", "network", "strictAllowlist") !== true)
      findings.push(finding("sandbox.network-open-in-bypass", "medium",
        "In bypassPermissions, hosts outside allowedDomains are allowed unless sandbox.network.strictAllowlist is true",
        "Set sandbox.network.strictAllowlist: true"));
    for (const [path, severity] of [
      [["network", "allowAllUnixSockets"], "medium"], [["enableWeakerNetworkIsolation"], "medium"],
      [["enableWeakerNestedSandbox"], "medium"], [["allowAppleEvents"], "medium"],
      [["allowNestedUserNamespaces"], "medium"], [["network", "allowLocalBinding"], "low"],
    ])
      if (get("sandbox", ...path) === true)
        findings.push(finding(`sandbox.${path.join(".")}`, severity, `sandbox.${path.join(".")} is true and weakens the sandbox`, `Remove sandbox.${path.join(".")}`));
  }

  if (get("disableClaudeAiConnectors") === true)
    findings.push(finding("mcp.claude-ai-connectors-off", "info", "disableClaudeAiConnectors is true: claude.ai connectors are not loaded", "None needed"));
  else
    findings.push(finding("mcp.claude-ai-connectors-on", "info", "claude.ai connectors load into every session, such as Gmail",
      "None needed; turn off connectors you do not use in /mcp or deniedMcpServers"));

  const plugins = Object.entries(get("enabledPlugins") ?? {}).filter(([, on]) => on === true).map(([name]) => name);
  if (plugins.length)
    for (const name of plugins)
      findings.push(finding(`plugin:${name}`, "low", `Plugin ${name} is enabled; its hooks and MCP servers run outside the sandbox`, "Disable plugins you do not use"));
  else findings.push(finding("plugins.none", "info", "No plugins enabled", "None needed"));
  return findings;
}

function expandVars(text, vars) {
  let unresolved = false;
  const expanded = text.replace(/\$\{([^}]+)\}|\$(\w+)/g, (match, braced, bare) => {
    if (braced !== undefined) {
      if (/^\w+$/.test(braced) && braced in vars) return vars[braced];
      unresolved = true;
      return match;
    }
    if (bare in vars) return vars[bare];
    unresolved = true;
    return match;
  });
  return { text: expanded, unresolved };
}

function readWord(command, start, vars) {
  let i = start;
  let text = "";
  let raw = "";
  let unresolved = false;
  let quoted = false;
  let hasContent = false;
  while (i < command.length) {
    const char = command[i];
    if (/[\s;&|<>()]/.test(char)) break;
    if (char === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;
      text += command.slice(i + 1, stop);
      raw += command.slice(i, end < 0 ? command.length : end + 1);
      quoted = true;
      hasContent = true;
      i = end < 0 ? command.length : end + 1;
    } else if (char === '"') {
      let j = i + 1;
      let part = "";
      while (j < command.length && command[j] !== '"') {
        if (command[j] === "\\" && j + 1 < command.length) j++;
        part += command[j++];
      }
      const res = expandVars(part, vars);
      text += res.text;
      raw += command.slice(i, j < command.length ? j + 1 : j);
      unresolved ||= res.unresolved;
      quoted = true;
      hasContent = true;
      i = j < command.length ? j + 1 : j;
    } else {
      let j = i;
      let escaped = false;
      while (j < command.length && !/[\s;&|<>()'"]/.test(command[j])) {
        if (command[j] === "\\") {
          escaped = true;
          j += j + 1 < command.length ? 2 : 1;
        } else {
          j++;
        }
      }
      const chunkRaw = command.slice(i, j);
      let chunk = chunkRaw.replace(/\\(.)/g, "$1");
      if (!hasContent && !escaped && chunk.startsWith("~/")) chunk = vars.HOME + chunk.slice(1);
      const res = expandVars(chunk, vars);
      text += res.text;
      raw += chunkRaw;
      unresolved ||= res.unresolved;
      if (escaped) quoted = true;
      hasContent = true;
      i = j;
    }
  }
  return { word: hasContent ? { text, raw, unresolved, quoted } : null, next: i };
}

// Splits a hook command into words: quotes and backslash escapes as in sh, expanding known
// variables and a leading ~. Stops at the first control operator, so only the first command
// of a pipeline or list is returned. A word that still holds a variable is returned with
// unresolved set.
export function commandWords(command, vars) {
  const words = [];
  for (let i = 0; i < command.length;) {
    const char = command[i];
    if (/\s/.test(char)) {
      i++;
    } else if (/[;&|<>()]/.test(char)) {
      break;
    } else {
      const { word, next } = readWord(command, i, vars);
      if (word) words.push({ text: word.text, raw: word.raw, unresolved: word.unresolved });
      i = next > i ? next : i + 1;
    }
  }
  return words;
}

// Splits a compound shell hook command into simple command segments, skipping redirections
// and comments so wrapped invocations (e.g. `if [ -n ... ]; then bun script.js; fi`) are
// inspected alongside plain commands.
export function commandSegments(command, vars) {
  const segments = [];
  let current = [];
  const flush = () => {
    if (current.length) segments.push(current);
    current = [];
  };
  const skipTarget = (pos) => {
    let i = pos;
    while (i < command.length && (command[i] === " " || command[i] === "\t")) i++;
    if (i >= command.length || /[;\n&|<>()]/.test(command[i])) return i;
    return readWord(command, i, vars).next;
  };
  for (let i = 0; i < command.length;) {
    const char = command[i];
    if (char === " " || char === "\t" || char === "\r") {
      i++;
    } else if (char === "\n") {
      flush();
      i++;
    } else if (char === "#") {
      const nl = command.indexOf("\n", i);
      i = nl < 0 ? command.length : nl;
    } else if (command.startsWith("&>", i) || command.startsWith(">>", i) || command.startsWith("<<", i)
      || command.startsWith(">&", i) || command.startsWith("<&", i) || command.startsWith("<>", i)
      || command.startsWith(">|", i)) {
      i = skipTarget(i + 2);
    } else if (char === ">" || char === "<") {
      i = skipTarget(i + 1);
    } else if (/[;&|()]/.test(char)) {
      flush();
      i += (command.startsWith("&&", i) || command.startsWith("||", i) || command.startsWith(";;", i)) ? 2 : 1;
    } else {
      const fd = command.slice(i).match(/^(\d+)(?=[<>])/);
      if (fd) {
        i += fd[1].length;
        continue;
      }
      const { word, next } = readWord(command, i, vars);
      if (word) current.push(word);
      i = next > i ? next : i + 1;
    }
  }
  flush();
  return segments;
}

const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "fi", "do", "done", "while", "until", "case", "esac", "{", "}", "!"]);
const SHELL_HEADER_KEYWORDS = new Set(["for", "select", "case"]);
const SHELL_BUILTINS = new Set([
  "[", "[[", ":", ".", "source", "true", "false", "echo", "printf", "test", "exit", "return",
  "cd", "export", "unset", "set", "shift", "read", "trap", "umask", "wait", "break", "continue",
  "local", "readonly", "eval", "type", "builtin", "hash", "ulimit", "pwd", "kill", "jobs", "fg", "bg", "disown", "getopts",
]);
const SOURCE_BUILTINS = new Set([".", "source"]);
const WRAPPER_COMMANDS = new Set(["exec", "command", "nohup", "time"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function unwrapSegment(segment) {
  let i = 0;
  while (i < segment.length && !segment[i].quoted && SHELL_KEYWORDS.has(segment[i].text)) {
    if (SHELL_HEADER_KEYWORDS.has(segment[i].text)) return null;
    i++;
  }
  if (i < segment.length && !segment[i].quoted && SHELL_HEADER_KEYWORDS.has(segment[i].text)) return null;
  while (i < segment.length) {
    const word = segment[i];
    if (!word.quoted && /^[A-Za-z_]\w*=/.test(word.text)) {
      i++;
      continue;
    }
    if (!word.quoted && WRAPPER_COMMANDS.has(word.text)) {
      const wrapper = word.text;
      i++;
      if (wrapper === "command") {
        while (i < segment.length && !segment[i].quoted && /^-[pVv]+$/.test(segment[i].text)) {
          if (/[vV]/.test(segment[i].text)) return null;
          i++;
        }
      } else if (wrapper === "exec") {
        while (i < segment.length && !segment[i].quoted && /^-[cl]$/.test(segment[i].text)) i++;
        if (i < segment.length && !segment[i].quoted && segment[i].text === "-a") i += 2;
      }
      continue;
    }
    if (!word.quoted && word.text === "env") {
      i++;
      while (i < segment.length) {
        const arg = segment[i];
        if (!arg.quoted && (arg.text === "-i" || arg.text === "-")) {
          i++;
        } else if (!arg.quoted && arg.text === "-u") {
          i += 2;
        } else if (!arg.quoted && /^[A-Za-z_]\w*=/.test(arg.text)) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return i < segment.length ? segment.slice(i) : null;
}

const executable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const onPath = (name, path) => (path ?? "").split(delimiter).some((dir) => dir && executable(join(dir, name)));

function inspectSegment(segment, { event, where, severity, env, vars, byId, depth = 0 }) {
  const words = unwrapSegment(segment);
  if (!words?.length) return;
  const [program, ...rest] = words;
  const addFinding = (item) => {
    const existing = byId.get(item.id);
    if (!existing || rank(item.severity) > rank(existing.severity)) byId.set(item.id, item);
  };
  if (!program.quoted && SHELL_BUILTINS.has(program.text)) {
    if (!SOURCE_BUILTINS.has(program.text)) return;
    for (const word of rest) {
      if (word.unresolved || !word.text.startsWith("/")) continue;
      if (!existsSync(word.text))
        addFinding(finding(`hook.missing-script:${event}:${word.raw}`, severity,
          `${where}: script ${word.raw} does not exist${severity === "high" ? "; the hook fails open" : ""}`,
          "Restore the script or remove the hook"));
    }
    return;
  }
  if (program.unresolved)
    addFinding(finding(`hook.unchecked:${event}:${program.raw}`, "info", `${where}: executable ${program.raw} depends on a variable the audit cannot resolve`, "None needed"));
  else if (program.text.includes("/") ? !executable(program.text) : !onPath(program.text, env.PATH))
    addFinding(finding(`hook.missing-executable:${event}:${program.raw}`, severity,
      `${where}: executable ${program.raw} is missing or not executable${severity === "high" ? "; the hook fails open" : ""}`,
      "Install the program or fix the hook's path"));

  let shellScriptIdx = -1;
  if (!program.unresolved && SHELL_INTERPRETERS.has(basename(program.text)) && depth < 2) {
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i].text === "-o" || rest[i].text === "+o") {
        i++;
        continue;
      }
      if (/^-[a-zA-Z]*c$/.test(rest[i].text)) {
        shellScriptIdx = i + 1;
        for (const inner of commandSegments(rest[shellScriptIdx].text, vars))
          inspectSegment(inner, { event, where, severity, env, vars, byId, depth: depth + 1 });
        break;
      }
      if (!rest[i].text.startsWith("-")) break;
    }
  }

  for (let i = 0; i < rest.length; i++) {
    if (i === shellScriptIdx) continue;
    const word = rest[i];
    // Only arguments that are absolute paths after expansion are checked as scripts.
    if (word.unresolved || !word.text.startsWith("/")) continue;
    if (!existsSync(word.text))
      addFinding(finding(`hook.missing-script:${event}:${word.raw}`, severity,
        `${where}: script ${word.raw} does not exist${severity === "high" ? "; the hook fails open" : ""}`,
        "Restore the script or remove the hook"));
  }
}

function collectFlatHooks(eventsObj, label, entries) {
  if (!eventsObj || typeof eventsObj !== "object" || Array.isArray(eventsObj)) return;
  for (const [event, groups] of Object.entries(eventsObj)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (group?.type === "command" && typeof group.command === "string")
        entries.push({ event, command: group.command, where: `${event} hook in ${label}` });
      for (const hook of group?.hooks ?? [])
        if (hook?.type === "command" && typeof hook.command === "string")
          entries.push({ event, command: hook.command, where: `${event} hook in ${label}` });
    }
  }
}

function hookFindings({ claudeSources, geminiHooks, geminiHooksPath, codexHooks, codexHooksPath, env, vars }) {
  const findings = [];
  const entries = [];
  for (const { file, data } of claudeSources) collectFlatHooks(data.hooks, basename(file), entries);

  if (geminiHooks?.error) {
    findings.push(finding("hooks.unreadable:antigravity", "medium",
      `gemini/hooks.json is ${geminiHooks.error}; Antigravity hooks could not be checked`,
      `Fix ${geminiHooksPath}`));
  } else if (geminiHooks) {
    for (const [groupName, events] of Object.entries(geminiHooks.data)) {
      if (!events || typeof events !== "object" || Array.isArray(events) || events.enabled === false) continue;
      collectFlatHooks(events, `gemini/hooks.json (${groupName})`, entries);
    }
  }

  if (codexHooks?.error) {
    findings.push(finding("hooks.unreadable:codex", "medium",
      `codex/hooks.json is ${codexHooks.error}; Codex hooks could not be checked`,
      `Fix ${codexHooksPath}`));
  } else if (codexHooks) {
    collectFlatHooks(codexHooks.data.hooks, "codex/hooks.json", entries);
  }

  const byId = new Map();
  for (const { event, command, where } of entries) {
    // A failing PreToolUse hook is a non-blocking error, so a missing guard fails open.
    const severity = event === "PreToolUse" ? "high" : "medium";
    for (const segment of commandSegments(command, vars))
      inspectSegment(segment, { event, where, severity, env, vars, byId });
  }
  findings.push(...byId.values());
  findings.push(finding("hooks.count", "info", `${entries.length} command hooks configured`, "None needed"));
  return findings;
}

// Hook tests: bun test over the hook test folders that ship with this audit.
// Accepts a single directory path or an array of directory paths.
export async function hookTestFinding(dirs) {
  const folders = (Array.isArray(dirs) ? dirs : dirs ? [dirs] : []).filter(Boolean);
  if (!folders.length)
    return finding("hooks.tests-missing", "medium", "No hook test folders configured", "Restore agents/hooks and gemini/hooks");

  const missing = folders.filter((dir) => !existsSync(dir));
  const present = folders.filter((dir) => existsSync(dir));
  const missingLabel = () => (missing.length === 1
    ? `Hook tests folder ${missing[0]} does not exist`
    : `Hook tests folders do not exist: ${missing.join(", ")}`);
  if (!present.length)
    return finding("hooks.tests-missing", "medium", missingLabel(), "Restore agents/hooks and gemini/hooks");

  const count = (output, label) => {
    const matches = [...output.matchAll(new RegExp(`(?:^|\\n)\\s*(\\d+) ${label}\\b`, "g"))];
    return Number(matches.at(-1)?.[1] ?? 0);
  };
  let totalPass = 0;
  let totalFail = 0;
  const failures = [];
  for (const dir of present) {
    const result = await runProcess([process.execPath, "test", dir], { cwd: dir, env: childEnv(process.env), timeout: 300_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    const pass = count(output, "pass");
    const fail = count(output, "fail");
    totalPass += pass;
    totalFail += fail;
    if (result.code !== 0 || pass === 0) failures.push({ dir, code: result.code });
  }

  if (failures.length) {
    const exitNote = failures.length === 1 ? `exit ${failures[0].code}` : `exits ${failures.map(({ code }) => code).join(", ")}`;
    const missingNote = missing.length ? `; missing: ${missing.join(", ")}` : "";
    const fixCmd = failures.map(({ dir }) => `bun test ${dir}`).join(" && ");
    const fix = missing.length
      ? `Run ${fixCmd} and fix the failures; restore missing hook test folders`
      : `Run ${fixCmd} and fix the failures`;
    return finding("hooks.tests-failed", "high",
      `Hook tests fail (${exitNote}, ${totalPass} pass, ${totalFail} fail${missingNote}): guards may not block what they should`,
      fix);
  }
  if (missing.length)
    return finding("hooks.tests-missing", "medium", `${missingLabel()} (${totalPass} pass, ${totalFail} fail in remaining suites)`,
      "Restore agents/hooks and gemini/hooks");
  return finding("hooks.tests", "info", `Hook tests pass (${totalPass} pass, ${totalFail} fail)`, "None needed");
}

const SERVER_NAME = /^[\w.@-]{1,64}$/;
const SERVER_TYPES = new Set(["stdio", "sse", "http", "ws", "sdk"]);
const serverType = (server) => {
  if (server?.type === undefined) {
    if (typeof server?.command === "string") return "stdio";
    const endpoint = server?.serverUrl ?? server?.httpUrl ?? server?.url;
    if (typeof endpoint === "string") return /^wss?:\/\//i.test(endpoint) ? "ws" : "http";
    return "unknown";
  }
  if (server.type === "streamable-http" || server.type === "streamableHttp") return "http";
  return SERVER_TYPES.has(server.type) ? server.type : "unknown";
};

// MCP servers from ~/.claude.json and ~/.gemini/config/mcp_config.json, by name and
// transport type only. Never echoes env, headers, tokens, args, or URLs.
function mcpFindings({ claudeJson, geminiMcpConfig }) {
  const findings = [];
  const servers = new Map();
  let presentCount = 0;
  let readableCount = 0;
  const add = (entries, scope) => {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    for (const [name, server] of Object.entries(entries)) {
      if (server && typeof server === "object" && server.disabled === true) continue;
      const safe = SERVER_NAME.test(name) ? name : "<unprintable name>";
      const type = serverType(server);
      const key = `${safe}|${type}`;
      const entry = servers.get(key) ?? { name: safe, type, user: false, projects: 0, antigravity: false };
      if (scope === "user") entry.user = true;
      else if (scope === "antigravity") entry.antigravity = true;
      else entry.projects++;
      servers.set(key, entry);
    }
  };

  if (claudeJson && existsSync(claudeJson)) {
    presentCount++;
    const parsed = readJsonObject(claudeJson);
    if (parsed?.error) {
      // The parser's message can quote the file, so it is not reported.
      findings.push(finding("mcp.config-unreadable", "medium", ".claude.json does not parse; MCP servers could not be checked", "Run claude doctor"));
    } else if (parsed) {
      readableCount++;
      add(parsed.data.mcpServers, "user");
      const projects = parsed.data.projects;
      if (projects && typeof projects === "object" && !Array.isArray(projects))
        for (const project of Object.values(projects)) add(project?.mcpServers, "project");
    }
  }

  if (geminiMcpConfig && existsSync(geminiMcpConfig)) {
    presentCount++;
    const parsed = readJsonObject(geminiMcpConfig);
    if (parsed?.error) {
      // The parser's message can quote the file, so it is not reported.
      findings.push(finding("mcp.config-unreadable:antigravity", "medium", "gemini/mcp_config.json does not parse; MCP servers could not be checked", "Fix ~/.gemini/config/mcp_config.json"));
    } else if (parsed) {
      readableCount++;
      add(parsed.data.mcpServers, "antigravity");
    }
  }

  if (!presentCount)
    return [finding("mcp.config-missing", "info", "No MCP config found (.claude.json or gemini/mcp_config.json); no user MCP servers", "None needed")];
  if (!servers.size) {
    if (readableCount) findings.push(finding("mcp.none", "info", "No MCP servers configured", "None needed"));
    return findings;
  }
  for (const { name, type, user, projects, antigravity } of servers.values()) {
    const scope = [
      user && "user",
      projects && `${projects} project${projects > 1 ? "s" : ""}`,
      antigravity && "antigravity",
    ].filter(Boolean).join(", ");
    findings.push(finding(`mcp:${name}:${type}`, type === "stdio" ? "low" : "info",
      `MCP server ${name} (${type}; ${scope})${type === "stdio" ? " runs with your full access outside the sandbox" : ""}`,
      "Remove servers you do not use; keep tokens in env references, not inline"));
  }
  return findings;
}

// The YAML front matter keys this audit needs: scalars and comma-separated or dash lists.
export function frontMatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const fields = {};
  let list = null;
  for (const line of match[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && list) {
      fields[list].push(item[1].trim().replace(/^["']|["']$/g, ""));
      continue;
    }
    const pair = line.match(/^([\w-]+):\s*(.*)$/);
    if (!pair) continue;
    const value = pair[2].trim().replace(/^["']|["']$/g, "");
    if (value === "") {
      fields[pair[1]] = [];
      list = pair[1];
    } else {
      fields[pair[1]] = value;
      list = null;
    }
  }
  return fields;
}

const toolList = (value) => (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []).map((tool) => tool.trim()).filter(Boolean);

function agentFindings(configDir) {
  const dir = join(configDir, "agents");
  if (!existsSync(dir)) return [finding("agents.none", "info", "No agents folder", "None needed")];
  const findings = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".md")).sort()) {
    const text = readFileSync(join(dir, file), "utf8");
    const fields = frontMatter(text);
    const name = SERVER_NAME.test(fields?.name ?? "") ? fields.name : file.replace(/\.md$/, "");
    if (!fields) {
      findings.push(finding(`agent:${name}:front-matter`, "low", `Agent file ${file} has no front matter`, "Add name, description and tool limits"));
      continue;
    }
    const tools = toolList(fields.tools);
    const denied = toolList(fields.disallowedTools);
    const has = (tool) => (!tools.length || tools.includes(tool)) && !denied.includes(tool);
    findings.push(finding(`agent:${name}`, "info",
      `Agent ${name}: model ${fields.model ?? "inherit"}, tools ${tools.length ? tools.join(", ") : "all"}, disallowedTools ${denied.length ? denied.join(", ") : "none"}`,
      "None needed"));
    if (fields.permissionMode === "bypassPermissions")
      findings.push(finding(`agent:${name}:bypass`, "medium", `Agent ${name} sets permissionMode: bypassPermissions`, "Remove permissionMode or use a narrower mode"));
    const body = text.slice(text.indexOf("---", 3) + 3);
    if (/read-only|read only|do not edit/i.test(`${fields.description ?? ""}\n${body}`) && has("Bash"))
      findings.push(finding(`agent:${name}:read-only-by-instruction`, "low",
        `Agent ${name} is described as read-only but can run Bash, so it can still write files`,
        "Accept it (Bash is needed to investigate) or add Bash to disallowedTools"));
  }
  return findings;
}

// All findings for the setup the paths describe, ordered most severe first.
export async function audit({ paths, env = process.env, withTests = false }) {
  const findings = [];
  const geminiConfigDir = paths.geminiConfigDir ?? join(paths.home, ".gemini", "config");
  const codexHome = paths.codexHome ?? join(paths.home, ".codex");
  const geminiHooksPath = paths.geminiHooks ?? join(geminiConfigDir, "hooks.json");
  const geminiMcpPath = paths.geminiMcpConfig ?? join(geminiConfigDir, "mcp_config.json");
  const codexHooksPath = paths.codexHooks ?? join(codexHome, "hooks.json");

  const claudeSources = [];
  let claudeSettingsSeen = false;
  for (const name of ["settings.json", "settings.local.json"]) {
    const source = readJsonObject(join(paths.configDir, name));
    if (!source) continue;
    claudeSettingsSeen = true;
    if (source.error) findings.push(finding(`settings.unreadable:${name}`, "medium", `${name} is ${source.error}; Claude Code skips it`, "Fix the file; claude doctor shows the error"));
    else claudeSources.push(source);
  }

  const geminiHooks = readJsonObject(geminiHooksPath);
  const codexHooks = readJsonObject(codexHooksPath);
  const hasAnyConfig = claudeSettingsSeen || Boolean(geminiHooks) || Boolean(codexHooks) || (paths.claudeJson && existsSync(paths.claudeJson)) || existsSync(geminiMcpPath);

  if (claudeSources.length) {
    findings.push(...settingsFindings(claudeSources));
  } else if (claudeSettingsSeen) {
    findings.push(finding("settings.missing", "info", `No readable settings in ${paths.configDir}`, "None needed"));
  } else if (!hasAnyConfig) {
    findings.push(finding("settings.missing", "info", `No readable settings or hook configs in ${paths.configDir}, ${geminiConfigDir}, or ${codexHome}`, "None needed"));
  }

  findings.push(...hookFindings({
    claudeSources,
    geminiHooks,
    geminiHooksPath,
    codexHooks,
    codexHooksPath,
    env,
    vars: { HOME: paths.home, CLAUDE_CONFIG_DIR: paths.configDir, GEMINI_CONFIG_DIR: geminiConfigDir, CODEX_HOME: codexHome },
  }));
  if (withTests) findings.push(await hookTestFinding(paths.hooksTests ?? DEFAULT_HOOKS_TESTS));
  findings.push(...mcpFindings({ claudeJson: paths.claudeJson, geminiMcpConfig: geminiMcpPath }));
  if (claudeSources.length || existsSync(join(paths.configDir, "agents")))
    findings.push(...agentFindings(paths.configDir));
  return findings.sort((a, b) => rank(b.severity) - rank(a.severity) || a.id.localeCompare(b.id));
}
