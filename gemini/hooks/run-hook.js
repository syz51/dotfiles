#!/usr/bin/env bun
/**
 * Antigravity lifecycle hook adapter for ~/.config/agents/hooks/*.js.
 *
 * Usage: bun run-hook.js <event> <hook-name[,hook-name,...]>
 *   event:     pre-tool-use | post-tool-use | session-start | stop
 *   hook-name: guard-git-push | guard-runtimes | guard-main-checkout | guard-docker |
 *              guard-launchctl | guard-check-runs | guard-pr-merge | guard-asks | guard-file-writes |
 *              guard-file-reads | board-launch | auto-merge | stale-base | open-items | deck-view | guard-wakeup
 *
 * Hot-path guards (guard-git-push, guard-runtimes, guard-main-checkout, guard-docker,
 * guard-launchctl, guard-check-runs, guard-pr-merge, guard-asks, guard-file-writes, guard-file-reads, auto-merge) and Stop hooks (guard-wakeup,
 * open-items, deck-view) execute in-process via lazily loaded exported functions so a single Bun
 * invocation handles combined PreToolUse or Stop guards instead of spawning nested Bun VMs.
 * Low-frequency hooks (stale-base) still delegate via spawnSync to share the exact same
 * hook scripts.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { detectSession } from "../../agents/bin/session-env.js";

const HOOKS_DIR = resolve(dirname(import.meta.path), "..", "..", "agents", "hooks");
const requireHook = createRequire(import.meta.url);
const loadedHookModules = new Map();

function loadHookModule(name) {
  let mod = loadedHookModules.get(name);
  if (!mod) {
    mod = requireHook(`../../agents/hooks/${name}.js`);
    loadedHookModules.set(name, mod);
  }
  return mod;
}

function runGitStrict(dir, args) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`git was stopped by ${result.signal}`);
  if (result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

function runGitLenient(dir, args) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  });
  if (result.error || result.signal || result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

const CREATE_BOOL_FLAGS = new Set([
  "--draft",
  "--dry-run",
  "--editor",
  "--fill",
  "--fill-first",
  "--fill-verbose",
  "--help",
  "--no-maintainer-edit",
  "--web",
]);

const CREATE_VALUE_FLAGS = new Set([
  "--assignee",
  "--attach",
  "--base",
  "--body",
  "--body-file",
  "--head",
  "--label",
  "--milestone",
  "--project",
  "--recover",
  "--repo",
  "--reviewer",
  "--template",
  "--title",
]);

const CREATE_SHORT_FLAGS = {
  a: "--assignee",
  B: "--base",
  b: "--body",
  d: "--draft",
  e: "--editor",
  F: "--body-file",
  f: "--fill",
  H: "--head",
  h: "--help",
  l: "--label",
  m: "--milestone",
  p: "--project",
  R: "--repo",
  r: "--reviewer",
  T: "--template",
  t: "--title",
  w: "--web",
};

const PFLAG_FALSE = new Set(["0", "f", "F", "false", "FALSE", "False"]);
const GLOB = /[*?[]/;
const TOO_DEEP = Symbol("tooDeep");
const ENV_OVERRIDE_RE = /^(GH_REPO|GH_HOST|GIT_DIR|GIT_WORK_TREE)=(.*)$/s;
const EXPORT_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly", "setenv"]);
const PREFIX_KEYWORDS = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "time",
  "command",
  "builtin",
  "nohup",
  "exec",
  "coproc",
  "noglob",
  "nocorrect",
]);
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

function isValidLiteralValue(val) {
  const { expands } = loadHookModule("shell");
  return typeof val === "string" && val.length > 0 && !val.startsWith("-") && !expands(val) && !GLOB.test(val);
}

function parseCreate(args, initialRepo) {
  const { expands } = loadHookModule("shell");
  const parsed = {
    repoSeen: initialRepo !== undefined,
    repo: initialRepo,
    headSeen: false,
    head: undefined,
    draft: false,
    dryRun: false,
    web: false,
    help: false,
    unknown: false,
  };
  const set = (name, value) => {
    if (name === "--repo") {
      parsed.repoSeen = true;
      parsed.repo = value;
    } else if (name === "--head") {
      parsed.headSeen = true;
      parsed.head = value;
    } else if (name === "--draft") {
      parsed.draft = value;
    } else if (name === "--dry-run") {
      parsed.dryRun = value;
    } else if (name === "--web") {
      parsed.web = value;
    } else if (name === "--help") {
      parsed.help = value;
    }
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (CREATE_VALUE_FLAGS.has(name)) {
        const value = equals === -1 ? args[++i] : arg.slice(equals + 1);
        set(name, value);
      } else if (CREATE_BOOL_FLAGS.has(name)) {
        set(name, equals === -1 || !PFLAG_FALSE.has(arg.slice(equals + 1)));
      } else {
        parsed.unknown = true;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const name = CREATE_SHORT_FLAGS[arg[k]];
        if (name === undefined) {
          parsed.unknown = true;
          break;
        }
        if (CREATE_VALUE_FLAGS.has(name)) {
          const rawRest = arg.slice(k + 1);
          if (rawRest.startsWith("=")) {
            set(name, rawRest.slice(1));
          } else if (rawRest !== "") {
            set(name, rawRest);
          } else {
            set(name, args[++i]);
          }
          break;
        }
        set(name, true);
      }
    } else if (expands(arg)) {
      // An unexpanded positional word (e.g. `$FLAGS`) may supply -R, --head, or --draft.
      parsed.unknown = true;
    }
  }
  return parsed;
}

function detectEnvOverrides(source, depth = 0) {
  const flags = { setsRepo: false, setsHost: false, setsGitDir: false };
  if (depth > 8 || !source) return flags;
  const { parseScript } = loadHookModule("shell");
  const record = (name) => {
    if (name === "GH_REPO") flags.setsRepo = true;
    else if (name === "GH_HOST") flags.setsHost = true;
    else if (name === "GIT_DIR" || name === "GIT_WORK_TREE") flags.setsGitDir = true;
  };
  const merge = (other) => {
    flags.setsRepo ||= other.setsRepo;
    flags.setsHost ||= other.setsHost;
    flags.setsGitDir ||= other.setsGitDir;
  };
  const { commands } = parseScript(source);
  for (const cmd of commands) {
    for (const sub of cmd.substitutions) merge(detectEnvOverrides(sub, depth + 1));
    const argv = cmd.argv;
    let i = 0;
    while (i < argv.length) {
      const word = argv[i];
      if (PREFIX_KEYWORDS.has(word)) {
        i += 1;
        continue;
      }
      const match = ENV_OVERRIDE_RE.exec(word);
      if (match) {
        record(match[1]);
        i += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        i += 1;
        continue;
      }
      const name = basename(word);
      if (EXPORT_BUILTINS.has(name)) {
        for (let k = i + 1; k < argv.length; k += 1) {
          const item = argv[k];
          if (item.startsWith("-")) continue;
          const eq = item.indexOf("=");
          record(eq === -1 ? item : item.slice(0, eq));
        }
        break;
      }
      if (name === "env") {
        i += 1;
        while (i < argv.length && argv[i].startsWith("-")) {
          const opt = argv[i];
          if (opt === "--") {
            i += 1;
            break;
          }
          if (opt === "-S" || opt === "--split-string") {
            const val = argv[i + 1];
            if (val) merge(detectEnvOverrides(val, depth + 1));
            i += 2;
          } else if (opt.startsWith("-S") && opt.length > 2) {
            merge(detectEnvOverrides(opt.slice(2), depth + 1));
            i += 1;
          } else if (opt.startsWith("--split-string=")) {
            merge(detectEnvOverrides(opt.slice("--split-string=".length), depth + 1));
            i += 1;
          } else if (["-u", "-P", "-C", "--unset", "--chdir"].includes(opt)) {
            i += 2;
          } else {
            i += 1;
          }
        }
        continue;
      }
      if (name === "sudo" || name === "doas") {
        i += 1;
        const valOpts =
          name === "sudo"
            ? new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--chdir"])
            : new Set(["-u", "-C"]);
        while (i < argv.length && argv[i].startsWith("-")) {
          const opt = argv[i];
          if (opt === "--") {
            i += 1;
            break;
          }
          i += valOpts.has(opt) ? 2 : 1;
        }
        continue;
      }
      if (SHELL_NAMES.has(name)) {
        for (const input of cmd.inputs) merge(detectEnvOverrides(input, depth + 1));
        for (let k = i + 1; k < argv.length; k += 1) {
          const opt = argv[k];
          if (opt === "-o" || opt === "+o" || opt === "-O" || opt === "+O" || opt === "--rcfile" || opt === "--init-file") {
            k += 1;
          } else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(opt)) {
            if (argv[k + 1]) merge(detectEnvOverrides(argv[k + 1], depth + 1));
            break;
          } else if (!/^[-+]/.test(opt)) {
            break;
          }
        }
        break;
      }
      if (name === "eval") {
        const evalWords = argv[i + 1] === "--" || argv[i + 1] === "-" ? argv.slice(i + 2) : argv.slice(i + 1);
        if (evalWords.length > 0) merge(detectEnvOverrides(evalWords.join(" "), depth + 1));
        break;
      }
      break;
    }
  }
  return flags;
}

function switchesBranch(words, dir) {
  const { ghSubcommands, gitGlobalOptions } = loadHookModule("shell");
  const name = basename(words[0]).toLowerCase();
  if (name === "git") {
    const { dir: gitDir, index } = gitGlobalOptions(words, dir);
    const sub = words[index];
    const rest = words.slice(index + 1);
    if (rest.includes("--help") || rest.includes("-h")) return { switched: false };
    if (sub === "switch") return { switched: true, targetDir: gitDir };
    if (sub === "checkout") {
      const firstNonOptIdx = rest.findIndex((w) => !w.startsWith("-"));
      if (rest[0] === "--" || rest.includes("-p") || rest.includes("--patch") || firstNonOptIdx === -1) {
        return { switched: false };
      }
      const dashDash = rest.indexOf("--");
      if (dashDash !== -1 && dashDash < firstNonOptIdx) return { switched: false };
      return { switched: true, targetDir: gitDir };
    }
    return { switched: false };
  }
  if (name === "gh") {
    const { path: [group, sub], next } = ghSubcommands(words, 2);
    if (group === "pr" && sub === "checkout") {
      const rest = words.slice(next);
      if (rest.includes("--help") || rest.includes("-h")) return { switched: false };
      return { switched: true, targetDir: dir };
    }
  }
  return { switched: false };
}

/**
 * Extracts resolvable `{ dir, repo, head }` targets for each `gh pr create` / `gh pr new`
 * invocation in `command` (starting from `cwd`). Skips invocations whose target repo or branch
 * cannot be resolved safely (unknown `cd`, remote `ssh`, `xargs`, draft/dry-run/web/help,
 * shell-expanded `-R`/`--head`, conflicting env overrides, or post-create branch switches).
 */
export function extractPrCreateTargets(command, cwd) {
  if (!command || !/gh/i.test(normalizeForPrefilter(command))) return [];
  const { ghSubcommands, visitCommands } = loadHookModule("shell");
  const envOverrides = detectEnvOverrides(command);
  if (envOverrides.setsHost) return [];

  const targets = [];
  const result = visitCommands(
    command,
    cwd,
    (words, dir, meta) => {
      if (meta.opaque) {
        for (const t of targets) {
          if (t.head === undefined) t.stale = true;
        }
        return undefined;
      }
      if (words.length === 0) return undefined;

      if (!meta.remote && targets.length > 0) {
        const sw = switchesBranch(words, dir);
        if (sw.switched) {
          for (const t of targets) {
            if (t.head === undefined && (sw.targetDir === undefined || t.dir === sw.targetDir)) {
              t.stale = true;
            }
          }
        }
      }

      if (basename(words[0]).toLowerCase() !== "gh") return undefined;
      const { path: [group, subcommand], next, repo: initialRepo, other } = ghSubcommands(words, 2);
      if (group !== "pr" || (subcommand !== "create" && subcommand !== "new")) return undefined;
      if (meta.remote || meta.appended || other !== undefined) return undefined;

      const parsed = parseCreate(words.slice(next), initialRepo);
      if (parsed.unknown || parsed.draft || parsed.dryRun || parsed.web || parsed.help) return undefined;
      if (parsed.repoSeen && !isValidLiteralValue(parsed.repo)) return undefined;
      if (parsed.headSeen && !isValidLiteralValue(parsed.head)) return undefined;

      const repo = parsed.repoSeen ? parsed.repo : undefined;
      const head = parsed.headSeen ? parsed.head : undefined;
      if (envOverrides.setsRepo && repo === undefined) return undefined;
      if (envOverrides.setsGitDir && (repo === undefined || head === undefined)) return undefined;
      if (dir === undefined && (repo === undefined || head === undefined)) return undefined;

      targets.push({ dir, repo, head, stale: false });
      return undefined;
    },
    TOO_DEEP,
  );
  if (result === TOO_DEEP) return [];

  const unique = [];
  const seen = new Set();
  for (const { dir, repo, head, stale } of targets) {
    if (stale) continue;
    const key = `${dir ?? ""}\0${repo ?? ""}\0${head ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ dir, repo, head });
  }
  return unique;
}

/**
 * Antigravity PostToolUse does not pass command stdout; resolve each created PR's URL via
 * `gh pr view` in the command's target directory/repo/head (skipping unknown targets).
 */
export function resolveCreatedPrStdout(command, cwd, ghRunner) {
  const targets = extractPrCreateTargets(command, cwd);
  if (targets.length === 0) return "";
  const run = ghRunner ?? loadHookModule("guard-pr-merge").runGh;
  const { pullRequestUrls } = loadHookModule("auto-merge");
  const urls = new Set();
  for (const target of targets) {
    const args = [
      "pr",
      "view",
      ...(target.head !== undefined ? [target.head] : []),
      ...(target.repo !== undefined ? ["--repo", target.repo] : []),
      "--json",
      "url",
      "-q",
      ".url",
    ];
    let res;
    try {
      res = run(target.dir ?? cwd, args, 5000);
    } catch {
      continue;
    }
    if (res && res.code === 0 && typeof res.stdout === "string") {
      for (const url of pullRequestUrls(res.stdout)) {
        urls.add(url);
      }
    }
  }
  return urls.size > 0 ? `${[...urls].join("\n")}\n` : "";
}

/**
 * Whether an Antigravity Stop hook payload represents an abnormal termination (error, user
 * cancellation, invocation/token limit, custom hook termination, etc.) rather than normal
 * `NO_TOOL_CALL` completion. Stop reminder hooks must allow abnormal stops through instead of
 * forcing continuation loops (e.g., on 429 RESOURCE_EXHAUSTED).
 */
export function isAbnormalStop(agyInput) {
  if (!agyInput || typeof agyInput !== "object") return false;
  if (typeof agyInput.error === "string" && agyInput.error.trim()) return true;
  const reason = typeof agyInput.terminationReason === "string" ? agyInput.terminationReason.trim() : "";
  if (reason && reason !== "NO_TOOL_CALL" && reason !== "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL") {
    return true;
  }
  return false;
}

const AGY_SYSTEM_ENVELOPE_RE =
  /^(?:The following is a <SYSTEM_MESSAGE>[^\n]*\r?\n(?:\r?\n)?)?<SYSTEM_MESSAGE>\r?\n/;
const AGY_MESSAGE_RE = /^\[Message\][^\n]*\bsender=/;
const AGY_STOP_BLOCK_RE = /^Stop hook blocked termination:/;

function scanTranscriptTail(transcriptPath, scanLines) {
  return loadHookModule("open-items").scanTranscriptTail(transcriptPath, scanLines);
}

function systemMessageBody(content) {
  if (typeof content !== "string") return "";
  return content.trimStart().replace(AGY_SYSTEM_ENVELOPE_RE, "").trimStart();
}

function isAgySystemMessage(rec) {
  return rec.type === "SYSTEM_MESSAGE" && rec.source !== "SYSTEM_SDK" && typeof rec.content === "string";
}

function isAgyMessageRecord(rec) {
  return isAgySystemMessage(rec) && AGY_MESSAGE_RE.test(systemMessageBody(rec.content));
}

function isAgyStopHookBlockRecord(rec) {
  return isAgySystemMessage(rec) && AGY_STOP_BLOCK_RE.test(systemMessageBody(rec.content));
}

function isPositiveExecutionNum(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim()) > 0;
  return false;
}

function isStopHookPayloadActive(agyInput) {
  if (!agyInput || typeof agyInput !== "object") return false;
  if (
    agyInput.continuationActive === true ||
    agyInput.continuation_active === true ||
    agyInput.stopHookActive === true ||
    agyInput.stop_hook_active === true
  ) {
    return true;
  }
  return isPositiveExecutionNum(agyInput.executionNum) || isPositiveExecutionNum(agyInput.execution_num);
}

function scanStopHookBlockLines(lines, isStartOfFile) {
  let seenAgyMessage = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object" || rec.isSidechain || rec.forkedFrom) continue;
    if (rec.type === "USER_INPUT") return { done: true, value: false };
    if (rec.type === "ERROR_MESSAGE" && rec.source === "SYSTEM_SDK") return { done: true, value: false };
    if (isAgyStopHookBlockRecord(rec)) return { done: true, value: true };
    if (isAgyMessageRecord(rec)) {
      seenAgyMessage = true;
      continue;
    }
    if (rec.type === "PLANNER_RESPONSE") {
      if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) continue;
      if (rec.status === "ERROR") continue;
      // A completed no-tool PLANNER_RESPONSE before a `[Message] ... sender=` wakeup ended the previous turn.
      if (seenAgyMessage) return { done: true, value: false };
    }
  }
  return { done: isStartOfFile, value: false };
}

/**
 * Whether the Antigravity transcript's current turn already contains a Stop-hook block
 * (`SYSTEM_MESSAGE` with `Stop hook blocked termination:` after the latest turn boundary).
 */
export function hasStopHookBlockInCurrentTurn(transcriptPath) {
  return scanTranscriptTail(transcriptPath, (lines, { isStartOfFile }) => scanStopHookBlockLines(lines, isStartOfFile)) === true;
}

/**
 * Whether an Antigravity Stop hook invocation is already a Stop-hook continuation.
 * Checks explicit payload fields (`continuationActive`, `stopHookActive`/`stop_hook_active`,
 * positive `executionNum`) and falls back to scanning the current turn in `transcriptPath` so
 * Antigravity ACP builds that omit or clear `continuationActive` still enforce once-only Stop hooks.
 */
export function isStopHookActive(agyInput, transcriptPath = agyInput?.transcriptPath) {
  if (isStopHookPayloadActive(agyInput)) return true;
  return hasStopHookBlockInCurrentTurn(transcriptPath);
}

function scanLastAssistantMessageLines(lines, isStartOfFile) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object" || rec.isSidechain || rec.forkedFrom) continue;
    // Stop at turn boundaries, errors, tool execution, or prior Stop blocks so a previous turn's
    // reply or an intermediate pre-tool message never bleeds into an empty/failed current turn.
    if (rec.type === "USER_INPUT" || rec.type === "GENERIC" || rec.type === "ERROR_MESSAGE") {
      return { done: true, value: "" };
    }
    if (isAgyMessageRecord(rec) || isAgyStopHookBlockRecord(rec)) {
      return { done: true, value: "" };
    }
    if (rec.type === "PLANNER_RESPONSE") {
      if (Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0) return { done: true, value: "" };
      const msg = typeof rec.content === "string" && rec.content.trim() ? rec.content : "";
      return { done: true, value: msg };
    }
  }
  return { done: isStartOfFile, value: "" };
}

export function extractLastAssistantMessage(transcriptPath) {
  return (
    scanTranscriptTail(transcriptPath, (lines, { isStartOfFile }) => scanLastAssistantMessageLines(lines, isStartOfFile))
    ?? ""
  );
}

/**
 * Reads both `stopHookBlock` and `lastAssistantMessage` from `transcriptPath` in a single
 * progressive tail-read so combined Stop hooks only open/read the transcript once.
 */
function readStopTranscriptState(transcriptPath, { needStopBlock, needLastMessage }) {
  if (!needStopBlock && !needLastMessage) return { stopHookBlock: false, lastAssistantMessage: "" };
  let stopResult = needStopBlock ? null : { done: true, value: false };
  let msgResult = needLastMessage ? null : { done: true, value: "" };
  const scanned = scanTranscriptTail(transcriptPath, (lines, { isStartOfFile }) => {
    if (!stopResult?.done) stopResult = scanStopHookBlockLines(lines, isStartOfFile);
    if (!msgResult?.done) msgResult = scanLastAssistantMessageLines(lines, isStartOfFile);
    const done = Boolean(stopResult?.done && msgResult?.done);
    return {
      done,
      value: {
        stopHookBlock: Boolean(stopResult?.value),
        lastAssistantMessage: msgResult?.value ?? "",
      },
    };
  });
  return scanned ?? { stopHookBlock: false, lastAssistantMessage: "" };
}

function extractCommandArg(agyInput) {
  const args = agyInput?.toolCall?.args ?? {};
  if (typeof args.CommandLine === "string") return { key: "CommandLine", command: args.CommandLine };
  if (typeof args.command === "string") return { key: "command", command: args.command };
  return { key: null, command: "" };
}

function extractCommand(agyInput) {
  return extractCommandArg(agyInput).command;
}

function normalizeForPrefilter(command) {
  // Collapse POSIX backslash-newline line continuations before stripping quotes and backslashes.
  return command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
}

const DIRECT_ASK_TOOLS = new Set(["mcp_board_ask_user", "mcp__board__ask_user", "ask_user"]);
const DIRECT_PR_MERGE_TOOLS = new Set(["mcp_t3-code_pull_request_merge", "mcp__t3-code__pull_request_merge"]);
const DIRECT_PR_CREATE_TOOLS = new Set(["mcp_t3-code_pull_request_create", "mcp__t3-code__pull_request_create"]);
const T3_PROXY_TOOLS = new Set(["mcp_t3-code_tool_call", "mcp__t3-code__tool_call"]);
const BOARD_LAUNCH_TOOLS = new Set(["delegate_task", "t3_thread_launch", "create_threads"]);
const DIRECT_BOARD_LAUNCH_TOOLS = new Map([
  ["mcp_t3-code_delegate_task", "delegate_task"],
  ["mcp_t3-code_t3_thread_launch", "t3_thread_launch"],
  ["mcp_t3-code_create_threads", "create_threads"],
  ["mcp__t3-code__delegate_task", "delegate_task"],
  ["mcp__t3-code__t3_thread_launch", "t3_thread_launch"],
  ["mcp__t3-code__create_threads", "create_threads"],
]);

const PRE_MCP_SERVERS = {
  "guard-pr-merge": "t3-code",
  "board-launch": "t3-code",
  "guard-asks": "board",
};
const POST_MCP_SERVERS = {
  "auto-merge": "t3-code",
};

function parseMcpEnvelopeObject(rawArgs) {
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
    return null;
  }
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  return null;
}

function unwrapMcpArgs(rawArgs) {
  if (rawArgs === undefined) return {};
  return parseMcpEnvelopeObject(rawArgs) ?? {};
}

/**
 * Extracts the trimmed non-empty MCP server name from a valid `call_mcp_tool` payload.
 * Returns `null` for non-`call_mcp_tool` calls, malformed envelopes, or missing/empty
 * `ServerName`/`serverName` so fail-closed guards are never bypassed on malformed inputs.
 */
export function extractCallMcpServerName(agyInput) {
  if (!agyInput || typeof agyInput !== "object" || Array.isArray(agyInput)) return null;
  if (agyInput.toolCall?.name !== "call_mcp_tool") return null;
  const envelope = parseMcpEnvelopeObject(agyInput.toolCall?.args);
  if (envelope === null) return null;
  const rawServer = envelope.ServerName !== undefined ? envelope.ServerName : envelope.serverName;
  if (typeof rawServer !== "string" || rawServer.trim() === "") return null;
  return rawServer.trim();
}

function canEarlyExitCallMcpTool(event, hookNames, agyInput) {
  const serverMap = event === "pre-tool-use" ? PRE_MCP_SERVERS : event === "post-tool-use" ? POST_MCP_SERVERS : null;
  if (!serverMap || hookNames.length === 0) return false;
  if (!hookNames.every((name) => Object.hasOwn(serverMap, name))) return false;
  const serverName = extractCallMcpServerName(agyInput);
  if (serverName === null) return false;
  return hookNames.every((name) => serverMap[name] !== serverName);
}

function isPotentialT3McpTarget(agyInput, targetTool, directTools, { failClosed = false } = {}) {
  const toolName = agyInput?.toolCall?.name ?? "";
  if (typeof toolName !== "string" || !toolName) return false;
  if (toolName === "call_mcp_tool") {
    const envelope = parseMcpEnvelopeObject(agyInput?.toolCall?.args);
    if (envelope === null) return failClosed;
    const rawServer = envelope.ServerName !== undefined ? envelope.ServerName : envelope.serverName;
    if (typeof rawServer !== "string" || rawServer.trim() === "") return failClosed;
    if (rawServer.trim() !== "t3-code") return false;
    const rawTool = envelope.ToolName !== undefined ? envelope.ToolName : envelope.toolName;
    if (typeof rawTool !== "string" || rawTool.trim() === "") return failClosed;
    const mcpToolName = rawTool.trim();
    return (
      mcpToolName === "tool_call" ||
      T3_PROXY_TOOLS.has(mcpToolName) ||
      mcpToolName === targetTool ||
      directTools.has(mcpToolName)
    );
  }
  return T3_PROXY_TOOLS.has(toolName) || directTools.has(toolName);
}

function extractMcpToolInput(agyInput, server, tool, directTools, { onMalformed = "skip" } = {}) {
  const toolName = agyInput?.toolCall?.name ?? "";
  const args = agyInput?.toolCall?.args;
  return loadHookModule("guard-pr-merge").resolveMcpToolInput(toolName, args, server, tool, directTools, { onMalformed });
}

/**
 * Extracts the board `ask_user` argument object from an Antigravity PreToolUse payload.
 * Returns the argument object when the tool call invokes board `ask_user` (either lazily via
 * `call_mcp_tool` with `ServerName === "board"` and `ToolName === "ask_user"`, or eagerly via
 * `mcp_board_ask_user`), or `null` when the tool call is not an MCP `ask_user` call.
 */
export function extractAskUserInput(agyInput) {
  const toolName = agyInput?.toolCall?.name ?? "";
  if (typeof toolName !== "string" || !toolName) return null;
  const rawArgs = agyInput?.toolCall?.args;
  if (toolName === "call_mcp_tool") {
    const envelope = parseMcpEnvelopeObject(rawArgs);
    if (envelope === null) return null;
    const rawServer = envelope.ServerName !== undefined ? envelope.ServerName : envelope.serverName;
    if (typeof rawServer !== "string" || rawServer.trim() !== "board") return null;
    const rawTool = envelope.ToolName !== undefined ? envelope.ToolName : envelope.toolName;
    if (typeof rawTool !== "string" || rawTool.trim() === "") return null;
    const mcpToolName = rawTool.trim();
    if (mcpToolName !== "ask_user" && !DIRECT_ASK_TOOLS.has(mcpToolName)) return null;
    const innerRaw = envelope.Arguments !== undefined ? envelope.Arguments : envelope.arguments;
    return unwrapMcpArgs(innerRaw);
  }
  if (DIRECT_ASK_TOOLS.has(toolName)) {
    return unwrapMcpArgs(rawArgs);
  }
  return null;
}

/**
 * Extracts the T3 `pull_request_merge` argument object from an Antigravity PreToolUse payload
 * (direct, deferred `mcp_t3-code_tool_call` / `mcp__t3-code__tool_call`, or nested inside
 * `call_mcp_tool`). Returns `null` when the tool call is not a `pull_request_merge` call, or
 * `false` when the envelope, proxy, or merge arguments are malformed so the fail-closed merge
 * guard refuses it.
 */
export function extractMcpPrMergeInput(agyInput) {
  if (!isPotentialT3McpTarget(agyInput, "pull_request_merge", DIRECT_PR_MERGE_TOOLS, { failClosed: true })) {
    return null;
  }
  return extractMcpToolInput(agyInput, "t3-code", "pull_request_merge", DIRECT_PR_MERGE_TOOLS, {
    onMalformed: "fail-closed",
  });
}

/**
 * Extracts the T3 `pull_request_create` argument object from an Antigravity PostToolUse payload
 * (direct, deferred `mcp_t3-code_tool_call` / `mcp__t3-code__tool_call`, or nested inside
 * `call_mcp_tool`), or `null` when the tool call is not a `pull_request_create` call or has
 * malformed arguments.
 */
export function extractMcpPrCreateInput(agyInput) {
  if (!isPotentialT3McpTarget(agyInput, "pull_request_create", DIRECT_PR_CREATE_TOOLS, { failClosed: false })) {
    return null;
  }
  return extractMcpToolInput(agyInput, "t3-code", "pull_request_create", DIRECT_PR_CREATE_TOOLS, {
    onMalformed: "skip",
  });
}

const MAX_T3_PROXY_DEPTH = 4;

function resolveCanonicalBoardLaunchTool(toolName) {
  if (typeof toolName !== "string") return null;
  const trimmed = toolName.trim();
  if (BOARD_LAUNCH_TOOLS.has(trimmed)) return trimmed;
  return DIRECT_BOARD_LAUNCH_TOOLS.get(trimmed) ?? null;
}

function unwrapBoardLaunchProxy(rawProxyArgs) {
  let current = rawProxyArgs;
  for (let depth = 0; depth < MAX_T3_PROXY_DEPTH; depth += 1) {
    const proxyObj = parseMcpEnvelopeObject(current);
    if (proxyObj === null) return null;
    const rawName = proxyObj.name;
    if (typeof rawName !== "string" || rawName.trim() === "") return null;
    const proxiedName = rawName.trim();
    const rawInnerArgs = proxyObj.arguments !== undefined ? proxyObj.arguments : proxyObj.Arguments;
    if (proxiedName === "tool_call" || T3_PROXY_TOOLS.has(proxiedName)) {
      current = rawInnerArgs;
      continue;
    }
    const canonicalTool = resolveCanonicalBoardLaunchTool(proxiedName);
    if (canonicalTool === null) return null;
    return { canonicalTool, unwrappedArgs: unwrapMcpArgs(rawInnerArgs) };
  }
  return null;
}

/**
 * Normalizes an Antigravity PreToolUse payload for a T3 thread launch tool (`delegate_task`,
 * `t3_thread_launch`, or `create_threads`), unwrapping lazy `call_mcp_tool` invocations and
 * deferred `mcp_t3-code_tool_call` / `mcp__t3-code__tool_call` proxies (direct or nested inside
 * `call_mcp_tool`) into the eager `mcp_t3-code_<tool>` shape expected by
 * `board hook pre-tool-use --runtime antigravity`. Returns `null` when the tool call is not a T3
 * launch tool.
 */
export function normalizeBoardLaunchInput(agyInput) {
  const toolName = agyInput?.toolCall?.name ?? "";
  const args = agyInput?.toolCall?.args;
  let canonicalTool = null;
  let unwrappedArgs = null;

  if (toolName === "call_mcp_tool") {
    const envelope = parseMcpEnvelopeObject(args);
    if (envelope === null) return null;
    const rawServer = envelope.ServerName !== undefined ? envelope.ServerName : envelope.serverName;
    if (typeof rawServer !== "string" || rawServer.trim() !== "t3-code") return null;
    const rawTool = envelope.ToolName !== undefined ? envelope.ToolName : envelope.toolName;
    if (typeof rawTool !== "string" || rawTool.trim() === "") return null;
    const mcpToolName = rawTool.trim();
    const rawInner = envelope.Arguments !== undefined ? envelope.Arguments : envelope.arguments;
    if (mcpToolName === "tool_call" || T3_PROXY_TOOLS.has(mcpToolName)) {
      const unwrapped = unwrapBoardLaunchProxy(rawInner);
      if (unwrapped === null) return null;
      canonicalTool = unwrapped.canonicalTool;
      unwrappedArgs = unwrapped.unwrappedArgs;
    } else {
      canonicalTool = resolveCanonicalBoardLaunchTool(mcpToolName);
      if (canonicalTool === null) return null;
      unwrappedArgs = unwrapMcpArgs(rawInner);
    }
  } else if (T3_PROXY_TOOLS.has(toolName)) {
    const unwrapped = unwrapBoardLaunchProxy(args);
    if (unwrapped === null) return null;
    canonicalTool = unwrapped.canonicalTool;
    unwrappedArgs = unwrapped.unwrappedArgs;
  } else if (DIRECT_BOARD_LAUNCH_TOOLS.has(toolName)) {
    canonicalTool = DIRECT_BOARD_LAUNCH_TOOLS.get(toolName);
    unwrappedArgs = unwrapMcpArgs(args);
  } else {
    return null;
  }

  return {
    ...(agyInput && typeof agyInput === "object" ? agyInput : {}),
    toolCall: {
      ...(agyInput?.toolCall && typeof agyInput.toolCall === "object" ? agyInput.toolCall : {}),
      name: `mcp_t3-code_${canonicalTool}`,
      args: unwrappedArgs,
    },
  };
}

function extractToolResponse(agyInput) {
  return agyInput?.toolResponse ?? agyInput?.toolResult ?? agyInput?.result ?? agyInput?.output;
}

export function translateInput(event, hookName, agyInput, { runners = {} } = {}) {
  const cwd = typeof agyInput?.cwd === "string" && agyInput.cwd ? agyInput.cwd : process.cwd();
  if (event === "pre-tool-use") {
    if (hookName === "guard-asks") {
      const toolName = agyInput?.toolCall?.name ?? "";
      const command = extractCommand(agyInput);
      if (toolName === "run_command" || toolName === "Bash" || (!toolName && command)) {
        return { cwd, tool_name: "Bash", tool_input: { command } };
      }
      const askInput = extractAskUserInput(agyInput);
      if (askInput === null) return null;
      return { cwd, tool_name: "mcp__board__ask_user", tool_input: askInput };
    }
    if (hookName === "guard-pr-merge") {
      const mcpMergeInput = extractMcpPrMergeInput(agyInput);
      if (mcpMergeInput !== null) {
        return { cwd, tool_name: "mcp__t3-code__pull_request_merge", tool_input: mcpMergeInput };
      }
      if (!isShellTool(agyInput)) return null;
    }
    if (hookName === "guard-check-runs") {
      const toolName = agyInput?.toolCall?.name ?? "";
      const { classifyCheckRunFileTool, extractCheckRunFilePathArg } = loadHookModule("guard-check-runs");
      const op = classifyCheckRunFileTool(toolName);
      if (op) {
        const filePath = extractCheckRunFilePathArg(agyInput?.toolCall?.args);
        return {
          cwd,
          tool_name: op === "write" ? "Write" : "Edit",
          tool_input: { file_path: filePath ?? "" },
        };
      }
      if (!isShellTool(agyInput)) return null;
      return { cwd, tool_name: "Bash", tool_input: { command: extractCommand(agyInput) } };
    }
    if (hookName === "guard-file-writes") {
      const toolName = agyInput?.toolCall?.name ?? "";
      const { classifyFileTool, extractFilePathArg } = loadHookModule("guard-file-writes");
      const op = classifyFileTool(toolName);
      if (!op) return null;
      const filePath = extractFilePathArg(agyInput?.toolCall?.args);
      return {
        cwd,
        tool_name: op === "write" ? "Write" : "Edit",
        tool_input: { file_path: filePath ?? "" },
      };
    }
    if (hookName === "guard-file-reads") {
      const toolName = agyInput?.toolCall?.name ?? "";
      const { isReadFileTool } = loadHookModule("guard-file-reads");
      if (!isReadFileTool(toolName)) return null;
      const { extractFilePathArg } = loadHookModule("guard-file-writes");
      const filePath = extractFilePathArg(agyInput?.toolCall?.args);
      return {
        cwd,
        tool_name: "Read",
        tool_input: { file_path: filePath ?? "" },
      };
    }
    return { cwd, tool_name: "Bash", tool_input: { command: extractCommand(agyInput) } };
  }
  if (event === "post-tool-use") {
    if (hookName === "auto-merge") {
      const mcpCreateInput = extractMcpPrCreateInput(agyInput);
      if (mcpCreateInput !== null) {
        return {
          cwd,
          tool_name: "mcp__t3-code__pull_request_create",
          tool_input: mcpCreateInput,
          tool_response: extractToolResponse(agyInput) ?? {},
        };
      }
      if (!isShellTool(agyInput)) return null;
    }
    const command = extractCommand(agyInput);
    const stdout =
      hookName === "auto-merge" && !agyInput?.error && command
        ? resolveCreatedPrStdout(command, cwd, runners.gh)
        : "";
    return {
      cwd,
      tool_name: "Bash",
      tool_input: { command },
      tool_response: { stdout, stderr: agyInput?.error || "" },
    };
  }
  if (event === "session-start") {
    return { cwd, source: "startup" };
  }
  if (event === "stop") {
    const transcriptPath = typeof agyInput?.transcriptPath === "string" ? agyInput.transcriptPath : "";
    const needsLastMessage = hookName === "open-items" || hookName === "guard-wakeup";
    const payloadActive = isStopHookPayloadActive(agyInput);
    const state = readStopTranscriptState(transcriptPath, {
      needStopBlock: !payloadActive,
      needLastMessage: needsLastMessage,
    });
    return {
      cwd,
      stop_hook_active: payloadActive || state.stopHookBlock,
      transcript_path: transcriptPath,
      last_assistant_message: needsLastMessage ? state.lastAssistantMessage : "",
    };
  }
  return { cwd };
}

export function translateOutput(event, exitCode, stdout, stderr) {
  if (event === "pre-tool-use") {
    if (exitCode === 2) {
      return { decision: "deny", reason: (stderr || stdout || "Blocked by hook").trim() };
    }
    return { decision: "allow" };
  }
  if (event === "post-tool-use") {
    return {};
  }
  if (event === "session-start") {
    if (stdout && stdout.trim()) {
      try {
        const parsed = JSON.parse(stdout);
        const ctx = parsed?.hookSpecificOutput?.additionalContext;
        if (typeof ctx === "string" && ctx.trim()) {
          return { injectSteps: [{ systemMessage: { systemMessage: ctx } }] };
        }
      } catch {
        // Non-JSON output ignored
      }
    }
    return {};
  }
  if (event === "stop") {
    if (exitCode === 2) {
      return { decision: "continue", reason: (stderr || stdout || "Continue before stopping").trim() };
    }
    return { decision: "allow" };
  }
  return {};
}

function runInProcessPreToolUse(hookName, command, cwd, runners = {}, agyInput = {}) {
  const unquoted = normalizeForPrefilter(command);
  if (hookName === "guard-git-push") {
    if ((/git/i.test(unquoted) && /push|alias\.|[$`{]/i.test(unquoted)) || (/[$`{]/.test(unquoted) && /push/i.test(unquoted)) || /[*?[]|xargs/i.test(unquoted)) {
      const { findViolation: findGitPushViolation } = loadHookModule("guard-git-push");
      const violation = findGitPushViolation(command, cwd, runners.gitStrict ?? runGitStrict);
      if (violation) return { decision: "deny", reason: `Blocked by the guard-git-push hook: ${violation}` };
    }
    return { decision: "allow" };
  }
  if (hookName === "guard-runtimes") {
    const { findRuntimeViolation } = loadHookModule("guard-runtimes");
    const violation = findRuntimeViolation(command, cwd);
    if (violation) return { decision: "deny", reason: `Blocked by the guard-runtimes hook: ${violation}` };
    return { decision: "allow" };
  }
  if (hookName === "guard-main-checkout") {
    if (/git|gh|xargs|[*?[]/i.test(unquoted)) {
      const { defaultTempRoots, findMainCheckoutViolation } = loadHookModule("guard-main-checkout");
      const effectiveEnv = runners.env ?? process.env;
      const session = detectSession(effectiveEnv, agyInput);
      const worktreeOptions = {
        onWarning: runners.onWarning ?? ((message) => process.stderr.write(`${message}\n`)),
      };
      if (runners.callerThreadId !== undefined) {
        worktreeOptions.callerThreadId = runners.callerThreadId;
      } else if (session.sessionIds.length > 0) {
        worktreeOptions.callerSessionIds = session.sessionIds;
      }
      if (runners.callerRunId !== undefined) {
        worktreeOptions.callerRunId = runners.callerRunId;
      } else if (session.runId) {
        worktreeOptions.callerRunId = session.runId;
      }
      if (runners.listProcessCwds !== undefined) worktreeOptions.listProcessCwds = runners.listProcessCwds;
      if (runners.listProcessParents !== undefined) worktreeOptions.listProcessParents = runners.listProcessParents;
      if (runners.listBoardActiveWorktrees !== undefined) worktreeOptions.listBoardActiveWorktrees = runners.listBoardActiveWorktrees;
      if (runners.boardDaemonDbPath !== undefined) worktreeOptions.boardDaemonDbPath = runners.boardDaemonDbPath;
      if (runners.listT3ActiveWorktrees !== undefined) worktreeOptions.listT3ActiveWorktrees = runners.listT3ActiveWorktrees;
      if (runners.t3StateDbPath !== undefined) worktreeOptions.t3StateDbPath = runners.t3StateDbPath;
      if (runners.callerPid !== undefined) worktreeOptions.callerPid = runners.callerPid;
      if (runners.callerPpid !== undefined) worktreeOptions.callerPpid = runners.callerPpid;
      if (runners.home !== undefined) worktreeOptions.home = runners.home;
      if (runners.env !== undefined) worktreeOptions.env = runners.env;
      const violation = findMainCheckoutViolation(
        command,
        cwd,
        runners.gitLenient ?? runGitLenient,
        runners.tempRoots ?? defaultTempRoots(),
        worktreeOptions,
      );
      if (violation) return { decision: "deny", reason: `Blocked by the guard-main-checkout hook: ${violation}` };
    }
    return { decision: "allow" };
  }
  if (hookName === "guard-docker") {
    if (/(?:docker|podman)/i.test(unquoted)) {
      const { findDockerViolation } = loadHookModule("guard-docker");
      const violation = findDockerViolation(command, cwd);
      if (violation) return { decision: "deny", reason: `Blocked by the guard-docker hook: ${violation}` };
    }
    return { decision: "allow" };
  }
  if (hookName === "guard-launchctl") {
    if (/launchctl/i.test(unquoted)) {
      const { findLaunchctlViolation } = loadHookModule("guard-launchctl");
      const violation = findLaunchctlViolation(command, cwd);
      if (violation) return { decision: "deny", reason: `Blocked by the guard-launchctl hook: ${violation}` };
    }
    return { decision: "allow" };
  }
  return null;
}

function isShellTool(agyInput) {
  const toolName = agyInput?.toolCall?.name ?? "";
  return toolName === "run_command" || toolName === "Bash" || !toolName;
}

function runInProcessGuardPrMerge(agyInput, command, cwd, runners = {}) {
  // Fail closed if the merge guard throws, matching agents/hooks/guard-pr-merge.js.
  let violation;
  try {
    const mergeOptions = runners.board !== undefined ? { runBoard: runners.board } : undefined;
    const mcpMergeInput = extractMcpPrMergeInput(agyInput);
    if (mcpMergeInput !== null) {
      const { findMcpMergeViolation, runGh } = loadHookModule("guard-pr-merge");
      violation = findMcpMergeViolation(mcpMergeInput, cwd, runners.gh ?? runGh, mergeOptions);
    } else if (command && isShellTool(agyInput)) {
      const unquoted = normalizeForPrefilter(command);
      if (/merge|gh|xargs|[$`*?[{]/i.test(unquoted)) {
        const { findMergeViolation, runGh } = loadHookModule("guard-pr-merge");
        violation = findMergeViolation(command, cwd, runners.gh ?? runGh, mergeOptions);
      }
    }
  } catch (error) {
    violation = `the guard failed (${error.message}), so it cannot check this command.`;
  }
  if (violation) return { decision: "deny", reason: `Blocked by the guard-pr-merge hook: ${violation}` };
  return { decision: "allow" };
}

function runInProcessGuardAsks(agyInput, command, cwd, runners = {}) {
  const toolName = agyInput?.toolCall?.name ?? "";
  if (toolName === "run_command" || toolName === "Bash" || (!toolName && command)) {
    if (!command) return { decision: "allow" };
    const { findBoardAskViolation } = loadHookModule("guard-asks");
    const violation = findBoardAskViolation(command, cwd, runners.askPolicy);
    if (violation) return { decision: "deny", reason: `Blocked by the guard-asks hook: ${violation}` };
    return { decision: "allow" };
  }
  const askInput = extractAskUserInput(agyInput);
  if (askInput === null) return { decision: "allow" };
  const { askViolation, loadAskPolicy } = loadHookModule("guard-asks");
  const policy = runners.askPolicy ?? loadAskPolicy();
  const violation = askViolation(askInput, policy);
  if (violation) return { decision: "deny", reason: `Blocked by the guard-asks hook: ${violation}` };
  return { decision: "allow" };
}

function runInProcessGuardCheckRuns(agyInput, command, cwd, runners = {}) {
  const toolName = agyInput?.toolCall?.name ?? "";
  const {
    classifyCheckRunFileTool,
    extractCheckRunFilePathArg,
    findCheckRunCommandViolation,
    findCheckRunFileViolation,
    mightTouchCheckRuns,
  } = loadHookModule("guard-check-runs");
  const options = {};
  if (runners.home !== undefined) options.home = runners.home;
  if (runners.env !== undefined) options.env = runners.env;
  if (runners.tempRoots !== undefined) options.tempRoots = runners.tempRoots;
  if (runners.projectDir !== undefined) options.projectDir = runners.projectDir;
  if (runners.git !== undefined) options.git = runners.git;

  if (classifyCheckRunFileTool(toolName)) {
    const filePath = extractCheckRunFilePathArg(agyInput?.toolCall?.args);
    if (!filePath) return { decision: "allow" };
    const violation = findCheckRunFileViolation({ toolName, filePath, cwd }, options);
    if (violation) return { decision: "deny", reason: `Blocked by the guard-check-runs hook: ${violation}` };
    return { decision: "allow" };
  }

  if (command && isShellTool(agyInput) && mightTouchCheckRuns(command, cwd)) {
    const violation = findCheckRunCommandViolation(command, cwd, options);
    if (violation) return { decision: "deny", reason: `Blocked by the guard-check-runs hook: ${violation}` };
  }
  return { decision: "allow" };
}

function runInProcessGuardFileWrites(agyInput, cwd, runners = {}) {
  const toolName = agyInput?.toolCall?.name ?? "";
  const { classifyFileTool, extractFilePathArg, findFileWriteViolation } = loadHookModule("guard-file-writes");
  const operation = classifyFileTool(toolName);
  if (!operation) return { decision: "allow" };
  const filePath = extractFilePathArg(agyInput?.toolCall?.args);
  if (!filePath) return { decision: "allow" };
  const options = {};
  if (runners.home !== undefined) options.home = runners.home;
  if (runners.env !== undefined) options.env = runners.env;
  if (runners.t3WorktreesRoot !== undefined) options.t3WorktreesRoot = runners.t3WorktreesRoot;
  if (runners.boardWorktreesRoot !== undefined) options.boardWorktreesRoot = runners.boardWorktreesRoot;
  if (runners.tempRoots !== undefined) options.tempRoots = runners.tempRoots;
  if (runners.git !== undefined) options.git = runners.git;
  if (runners.hasGitEntry !== undefined) options.hasGitEntry = runners.hasGitEntry;
  if (runners.nearestExistingDir !== undefined) options.nearestExistingDir = runners.nearestExistingDir;
  if (runners.grantFile !== undefined) options.grantFile = runners.grantFile;
  if (runners.now !== undefined) options.now = runners.now;
  const violation = findFileWriteViolation({ toolName, operation, filePath, cwd }, options);
  if (violation) return { decision: "deny", reason: `Blocked by the guard-file-writes hook: ${violation}` };
  return { decision: "allow" };
}

function runInProcessGuardFileReads(agyInput, cwd, runners = {}) {
  const toolName = agyInput?.toolCall?.name ?? "";
  const { isReadFileTool, findFileReadViolation } = loadHookModule("guard-file-reads");
  if (!isReadFileTool(toolName)) return { decision: "allow" };
  const { extractFilePathArg } = loadHookModule("guard-file-writes");
  const filePath = extractFilePathArg(agyInput?.toolCall?.args);
  if (!filePath) return { decision: "allow" };
  const options = {};
  if (runners.home !== undefined) options.home = runners.home;
  if (runners.env !== undefined) options.env = runners.env;
  if (runners.deniedDirs !== undefined) options.deniedDirs = runners.deniedDirs;
  const check = runners.findFileReadViolation ?? findFileReadViolation;
  const violation = check({ toolName, filePath, cwd }, options);
  if (violation) return { decision: "deny", reason: `Blocked by the guard-file-reads hook: ${violation}` };
  return { decision: "allow" };
}

function runBoardLaunchHook(agyInput, hooksDir, runners = {}) {
  const normalized = normalizeBoardLaunchInput(agyInput);
  if (normalized === null) return { decision: "allow" };
  if (typeof runners.boardHook === "function") {
    const res = runners.boardHook(normalized);
    if (res && typeof res === "object" && !Array.isArray(res) && typeof res.decision === "string") {
      return res;
    }
    return { decision: "allow" };
  }
  const scriptPath = join(hooksDir, "board-hook.sh");
  if (!existsSync(scriptPath)) return { decision: "allow" };
  const run = spawnSync("/bin/sh", [scriptPath, "pre-tool-use", "antigravity"], {
    input: JSON.stringify(normalized),
    encoding: "utf8",
    timeout: 9_000,
    env: process.env,
  });
  if (run.error || run.signal || run.status !== 0 || !run.stdout?.trim()) {
    return { decision: "allow" };
  }
  try {
    const parsed = JSON.parse(run.stdout.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.decision === "string") {
      return parsed;
    }
  } catch {
    // Fail open on invalid JSON, matching board-hook.sh semantics.
  }
  return { decision: "allow" };
}

const IN_PROCESS_PRE = new Set([
  "guard-git-push",
  "guard-runtimes",
  "guard-main-checkout",
  "guard-docker",
  "guard-launchctl",
  "guard-check-runs",
  "guard-pr-merge",
  "guard-asks",
  "guard-file-writes",
  "guard-file-reads",
]);
const FAIL_CLOSED_PRE_HOOKS = new Set(["guard-pr-merge", "guard-file-reads"]);
const IN_PROCESS_STOP = new Set(["guard-wakeup", "open-items", "deck-view"]);

function failClosedDeny(hookName, err) {
  const message = err instanceof Error ? err.message : String(err);
  const target = hookName === "guard-file-reads" ? "this file read" : "this command";
  return {
    decision: "deny",
    reason: `Blocked by the ${hookName} hook: the guard failed (${message}), so it cannot check ${target}.`,
  };
}

function runInProcessStopHook(hookName, claudeInput) {
  if (hookName === "guard-wakeup") {
    if (typeof claudeInput.last_assistant_message !== "string" || !claudeInput.last_assistant_message.trim()) {
      return { decision: "allow" };
    }
    const { checkStopWakeup } = loadHookModule("guard-wakeup");
    const result = checkStopWakeup(claudeInput);
    return result?.block ? { decision: "continue", reason: result.reason } : { decision: "allow" };
  }
  if (hookName === "open-items") {
    if (typeof claudeInput.last_assistant_message !== "string" || !claudeInput.last_assistant_message.trim()) {
      return { decision: "allow" };
    }
    const { checkOpenItems } = loadHookModule("open-items");
    const result = checkOpenItems(claudeInput);
    return result?.block ? { decision: "continue", reason: result.reason } : { decision: "allow" };
  }
  if (hookName === "deck-view") {
    const { checkDeckView } = loadHookModule("deck-view");
    const result = checkDeckView(claudeInput);
    return result?.block ? { decision: "continue", reason: result.reason } : { decision: "allow" };
  }
  return null;
}

function runSubprocessHook(event, hookName, agyInput, hooksDir, bunBin, runners = {}) {
  const scriptPath = join(hooksDir, `${hookName}.js`);
  const failClosed = event === "pre-tool-use" && FAIL_CLOSED_PRE_HOOKS.has(hookName);
  if (!existsSync(scriptPath)) {
    if (failClosed) {
      throw new Error(`hook script not found: ${scriptPath}`);
    }
    return event === "pre-tool-use" || event === "stop" ? { decision: "allow" } : {};
  }
  const claudeInput = translateInput(event, hookName, agyInput, { runners });
  if (claudeInput === null) {
    return event === "pre-tool-use" || event === "stop" ? { decision: "allow" } : {};
  }
  if (
    event === "post-tool-use" &&
    hookName === "auto-merge" &&
    claudeInput.tool_name === "Bash" &&
    !claudeInput.tool_response?.stdout
  ) {
    return {};
  }
  if (
    event === "stop" &&
    (hookName === "open-items" || hookName === "guard-wakeup") &&
    (typeof claudeInput.last_assistant_message !== "string" || !claudeInput.last_assistant_message.trim())
  ) {
    return { decision: "allow" };
  }
  const run = spawnSync(bunBin, [scriptPath], {
    input: JSON.stringify(claudeInput),
    encoding: "utf8",
    timeout: 45_000,
    env: process.env,
  });
  if (failClosed) {
    if (run.error) throw run.error;
    if (run.signal) throw new Error(`${hookName} was stopped by ${run.signal}`);
    if (run.status !== 0 && run.status !== 2) {
      const detail = (run.stderr || run.stdout || "").trim();
      throw new Error(`${hookName} exited with code ${run.status}${detail ? `: ${detail}` : ""}`);
    }
  }
  return translateOutput(event, run.status ?? 0, run.stdout ?? "", run.stderr ?? "");
}

function evaluatePreToolUseHooks(hookNames, effectiveInput, command, cwd, { useInProcess, hooksDir, bunBin, runners }) {
  for (const hookName of hookNames) {
    // Isolate each guard so a crash in an earlier fail-open guard never skips later guards
    // (especially fail-closed guard-pr-merge and guard-file-reads).
    try {
      if (hookName === "board-launch") {
        const res = runBoardLaunchHook(effectiveInput, hooksDir, runners);
        if (res && res.decision === "deny") return res;
        continue;
      }
      if (useInProcess && IN_PROCESS_PRE.has(hookName)) {
        if (hookName === "guard-asks") {
          const res = runInProcessGuardAsks(effectiveInput, command, cwd, runners);
          if (res && res.decision === "deny") return res;
          continue;
        }
        if (hookName === "guard-pr-merge") {
          const res = runInProcessGuardPrMerge(effectiveInput, command, cwd, runners);
          if (res && res.decision === "deny") return res;
          continue;
        }
        if (hookName === "guard-check-runs") {
          const res = runInProcessGuardCheckRuns(effectiveInput, command, cwd, runners);
          if (res && res.decision === "deny") return res;
          continue;
        }
        if (hookName === "guard-file-writes") {
          const res = runInProcessGuardFileWrites(effectiveInput, cwd, runners);
          if (res && res.decision === "deny") return res;
          continue;
        }
        if (hookName === "guard-file-reads") {
          const res = runInProcessGuardFileReads(effectiveInput, cwd, runners);
          if (res && res.decision === "deny") return res;
          continue;
        }
        if (!command) continue;
        const res = runInProcessPreToolUse(hookName, command, cwd, runners, effectiveInput);
        if (res && res.decision === "deny") return res;
        continue;
      }
      const res = runSubprocessHook("pre-tool-use", hookName, effectiveInput, hooksDir, bunBin);
      if (res.decision === "deny") return res;
    } catch (err) {
      if (FAIL_CLOSED_PRE_HOOKS.has(hookName)) {
        return failClosedDeny(hookName, err);
      }
      process.stderr.write(`run-hook guard error (${hookName}): ${err.message}\n`);
    }
  }
  return { decision: "allow" };
}

export function runAdaptedHook(
  event,
  hookSpec,
  agyInput,
  { hooksDir = HOOKS_DIR, bunBin = process.execPath, runners = {} } = {},
) {
  if (detectSession(runners.env ?? process.env).headless && (event === "session-start" || event === "stop")) {
    return event === "stop" ? { decision: "allow" } : {};
  }
  if (event === "post-tool-use" && agyInput?.error) {
    return {};
  }

  const hookNames = String(hookSpec)
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

  if (hookNames.length === 0) {
    return event === "pre-tool-use" || event === "stop" ? { decision: "allow" } : {};
  }

  const useInProcess = hooksDir === HOOKS_DIR;
  if (useInProcess && canEarlyExitCallMcpTool(event, hookNames, agyInput)) {
    return event === "pre-tool-use" ? { decision: "allow" } : {};
  }
  const cwd = typeof agyInput?.cwd === "string" && agyInput.cwd ? agyInput.cwd : process.cwd();

  if (event === "pre-tool-use") {
    const { key: commandKey, command } = extractCommandArg(agyInput);
    const ctx = { useInProcess, hooksDir, bunBin, runners };
    if (useInProcess && hookNames.includes("guard-runtimes") && command && commandKey && isShellTool(agyInput)) {
      let rewritten = null;
      try {
        const { findRuntimeViolation, rewriteLocalBarePython } = loadHookModule("guard-runtimes");
        if (findRuntimeViolation(command, cwd)) {
          rewritten = rewriteLocalBarePython(command, cwd);
        }
      } catch (err) {
        process.stderr.write(`run-hook guard error (guard-runtimes): ${err.message}\n`);
      }
      if (rewritten && rewritten !== command) {
        const rewrittenInput = {
          ...agyInput,
          toolCall: {
            ...agyInput.toolCall,
            args: {
              ...(agyInput.toolCall?.args ?? {}),
              [commandKey]: rewritten,
            },
          },
        };
        const res = evaluatePreToolUseHooks(hookNames, rewrittenInput, rewritten, cwd, ctx);
        if (res.decision === "deny") return res;
        return { decision: "allow", overwrite: { [commandKey]: rewritten } };
      }
    }
    return evaluatePreToolUseHooks(hookNames, agyInput, command, cwd, ctx);
  }

  if (event === "post-tool-use") {
    for (const hookName of hookNames) {
      if (hookName === "auto-merge" && useInProcess) {
        const mcpCreateInput = extractMcpPrCreateInput(agyInput);
        if (mcpCreateInput !== null) {
          try {
            const { reportMcpCreate: autoMergeMcpReport } = loadHookModule("auto-merge");
            const ghRunner = runners.gh ?? loadHookModule("guard-pr-merge").runGh;
            const text = autoMergeMcpReport(
              mcpCreateInput,
              extractToolResponse(agyInput),
              cwd,
              (args, timeout) => ghRunner(cwd, args, timeout),
            );
            if (text) process.stderr.write(`${text}\n`);
          } catch (err) {
            process.stderr.write(`auto-merge hook failed (${err.message})\n`);
          }
          continue;
        }
        const command = isShellTool(agyInput) ? extractCommand(agyInput) : "";
        if (!command || !/gh/i.test(normalizeForPrefilter(command))) {
          continue;
        }
        const stdout = resolveCreatedPrStdout(command, cwd, runners.gh);
        if (!stdout || !stdout.includes("/pull/")) continue;
        const ghRunner = runners.gh ?? loadHookModule("guard-pr-merge").runGh;
        try {
          const { report: autoMergeReport } = loadHookModule("auto-merge");
          const text = autoMergeReport(command, cwd, stdout, (args, timeout) =>
            ghRunner(cwd, args, timeout),
          );
          if (text) process.stderr.write(`${text}\n`);
        } catch (err) {
          process.stderr.write(`auto-merge hook failed (${err.message})\n`);
        }
        continue;
      }
      runSubprocessHook(event, hookName, agyInput, hooksDir, bunBin, runners);
    }
    return {};
  }

  if (event === "session-start") {
    const injectSteps = [];
    for (const hookName of hookNames) {
      const res = runSubprocessHook(event, hookName, agyInput, hooksDir, bunBin);
      if (Array.isArray(res.injectSteps)) injectSteps.push(...res.injectSteps);
    }
    return injectSteps.length > 0 ? { injectSteps } : {};
  }

  if (event === "stop") {
    if (isAbnormalStop(agyInput)) {
      return { decision: "allow" };
    }
    const hasInProcessStop = useInProcess && hookNames.some((name) => IN_PROCESS_STOP.has(name));
    let sharedStopInput = null;
    if (hasInProcessStop) {
      const transcriptPath = typeof agyInput?.transcriptPath === "string" ? agyInput.transcriptPath : "";
      const payloadActive = isStopHookPayloadActive(agyInput);
      const needsLastMessage = hookNames.includes("open-items") || hookNames.includes("guard-wakeup");
      const state = payloadActive
        ? { stopHookBlock: false, lastAssistantMessage: "" }
        : readStopTranscriptState(transcriptPath, { needStopBlock: true, needLastMessage: needsLastMessage });
      const stopHookActive = payloadActive || state.stopHookBlock;
      if (stopHookActive && hookNames.every((name) => IN_PROCESS_STOP.has(name))) {
        return { decision: "allow" };
      }
      sharedStopInput = {
        cwd,
        stop_hook_active: stopHookActive,
        transcript_path: transcriptPath,
        last_assistant_message: state.lastAssistantMessage,
      };
    }
    for (const hookName of hookNames) {
      try {
        if (useInProcess && IN_PROCESS_STOP.has(hookName)) {
          const res = runInProcessStopHook(hookName, sharedStopInput);
          if (res && res.decision === "continue") return res;
          continue;
        }
        const res = runSubprocessHook(event, hookName, agyInput, hooksDir, bunBin);
        if (res.decision === "continue") return res;
      } catch (err) {
        process.stderr.write(`run-hook stop error (${hookName}): ${err.message}\n`);
      }
    }
    return { decision: "allow" };
  }

  return {};
}

if (import.meta.main) {
  const [event, hookSpec] = process.argv.slice(2);
  const failClosedHooks =
    event === "pre-tool-use"
      ? String(hookSpec ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter((name) => FAIL_CLOSED_PRE_HOOKS.has(name))
      : [];
  const failClosedHook = failClosedHooks[0] ?? null;
  let agyInput = {};
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (!raw) {
      if (failClosedHook) throw new Error("stdin hook payload is empty");
    } else {
      const parsed = JSON.parse(raw);
      if (failClosedHook && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) {
        throw new Error("stdin hook payload is not a JSON object");
      }
      agyInput = parsed;
    }
    const out = runAdaptedHook(event, hookSpec, agyInput);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    if (failClosedHook) {
      process.stdout.write(`${JSON.stringify(failClosedDeny(failClosedHook, err))}\n`);
    } else {
      // Fail open on adapter crash, matching Claude Code guard semantics
      const fallback = event === "pre-tool-use" || event === "stop" ? { decision: "allow" } : {};
      process.stderr.write(`run-hook adapter error (${hookSpec}): ${err.message}\n`);
      process.stdout.write(`${JSON.stringify(fallback)}\n`);
    }
  }
}
