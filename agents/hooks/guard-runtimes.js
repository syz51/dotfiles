// Claude Code / Antigravity / Codex PreToolUse hook for shell commands. Enforces the runtime
// rule in ~/.gemini/config/GEMINI.md: locally, Python runs through `uv run` and JavaScript
// through `bun`, `bunx` or Vite+ (`vp`), so a command that starts python (ipython, pypy),
// pip, pytest, node or another JavaScript package manager (npm, npx, pnpm, pnpx, yarn,
// corepack) is blocked. Over `ssh` (`remote === true`), bare or path-qualified `python` /
// `python3` interpreter invocations (e.g. `python`, `python3`, `/usr/bin/python3`,
// `python3.12`) are allowed so remote Linux system scripts work without local macOS `uv`,
// while `pip`, `pytest`/`py.test`, `ipython`, `pypy` (including `python3 -m pip`/`pytest`/
// `ipython`), JS runtimes/package managers, `codex`, disallowed Claude and OpenAI/Codex
// models, and local
// `ssh` options (`ProxyCommand`, `LocalCommand`, `KnownHostsCommand`) stay blocked. So does
// a launcher that starts a blocked tool: `bunx`, `bun x`, `vpx`, `vp exec` or `vp env exec`
// running it, `vp node` and `vpx <script file>`, which run Node.js, and `vp dlx` and
// Vite+'s package-management commands, which run the project's package manager (pnpm when no
// lockfile names one). The `codex` CLI is blocked the same way: no session may start Codex
// or its models. Commands that select any disallowed Claude model (`opus`, `haiku`, `sonnet`,
// `fable`, or `claude-*`) or OpenAI/Codex model (`gpt-*`, `gpt<N>`, `chatgpt-*`) via
// `--model`/`--fallback-model` (space or `=`) or `ANTHROPIC*_MODEL`/`CLAUDE*_MODEL`/
// `OPENAI*_MODEL`/`CODEX*_MODEL` environment assignments (including `export`/`declare`/
// `typeset`) are blocked too, so a stale brief cannot start Claude/Anthropic or OpenAI/Codex
// calls.
// BUN_OPTIONS=--bun (set in ~/.zshenv) makes bun run and bunx use bun for tools whose
// shebang names node. `uv run python`, `uv pip`, `bun run`, `vp check`, `vp test` and
// words that only mention a runtime (`grep python`, `command -v node`, `ls ~/.codex`)
// still run, and so does a bare version probe: argv of exactly `python3 --version` or `-V`
// (also pypy, a path such as /usr/bin/python3, and node with `-v`), here or over ssh,
// which runs no user code. A probe with any other word, through a launcher, or appended
// to by `xargs` is blocked. Opaque `xargs` invocations (and dynamic command names inside
// `xargs`/`find -exec`/`watch`, such as `xargs sh -c '$0 -c 1'`) are blocked when the
// command contains a whole-token mention of a banned runtime, launcher, Codex CLI, or
// disallowed Claude/OpenAI model, and bare launcher invocations whose target `xargs` supplies
// (`xargs bunx`, `xargs bun x`, `xargs vpx`, `xargs vp`, `xargs vp exec`, `xargs vp env`,
// `xargs vp env exec`) are blocked too.
// Exit 2 blocks the command and shows stderr to the harness; a crash is a non-blocking hook
// error, so the guard fails open. shell.js follows the shell syntax around a command
// (wrappers, `sh -c`, `find -exec`, `ssh`) but cannot see into script files, package scripts
// or expanded variables. A Python tool block over ssh names `uv pip` and `uv run` where uv
// is installed there.
// One exception: node, also through these launchers, may run in a checkout of a repository
// that node-repos.json lists, such as T3 Code, whose server needs Node.js. A checkout is a
// git repository whose origin or upstream remote is such a repository, decided from each
// command's directory as shell.js follows it through `cd` and wrappers, and as `bun --cwd`
// and `bunx --cwd` move it. A command whose directory is unknown gets no exception, and
// neither does one over ssh, whatever directory it names, and node may not start a banned package manager's script there.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { changeDirectory, expands, visitCommands } from "./shell.js";

// Case-insensitive: the default macOS volume runs PYTHON3 as python3.
const PYTHON_INTERPRETER = /^python(?:\d+(?:\.\d+)*)?$/i;
const PYTHON_TOOL = /^(?:pip|pypy|ipython)(?:\d+(?:\.\d+)*)?$|^(?:pytest|py\.test)$/i;
const PYTHON = /^(?:python|pip|pypy|ipython)(?:\d+(?:\.\d+)*)?$|^(?:pytest|py\.test)$/i;
// A banned Python tool invoked via `python3 -m <module>` over ssh (e.g. `python3 -m pip`,
// `python3 -I -m pytest`, `python3 -mpip`). Stops at `-c`, `--`, `-`, or a script path.
const BLOCKED_PYTHON_MODULE = /^(pip|pytest|ipython)(?:\.|$)/i;
const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
function blockedPythonModule(words) {
  if (!words) return undefined;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === "--" || word === "-" || !word.startsWith("-")) return undefined;
    if (word.startsWith("--")) {
      if (PYTHON_VALUE_OPTIONS.has(word)) i++;
      continue;
    }
    for (let j = 1; j < word.length; j++) {
      const flag = word[j];
      if (flag === "c") return undefined;
      if (flag === "W" || flag === "X") {
        if (j === word.length - 1) i++;
        break;
      }
      if (flag === "m") {
        const mod = j < word.length - 1 ? word.slice(j + 1) : words[i + 1];
        const match = mod && BLOCKED_PYTHON_MODULE.exec(mod);
        return match ? match[1].toLowerCase() : undefined;
      }
    }
  }
  return undefined;
}
// node and every JavaScript package manager but bun. Vite+ is a launcher, handled below.
const JS_TOOL = /^(?:node|nodejs|npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)$/i;
const NODE = /^node(?:js)?$/i;
// A banned package manager's script that node would run, as in `node $(which pnpm) i` or
// `node node_modules/pnpm/bin/pnpm.cjs i`: its name as a whole word or path part.
const PACKAGE_MANAGER_SCRIPT = /(?:^|[/(`\s])(?:npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)(?=$|[/.)`\s])/i;
// A GitHub remote URL as owner and name: https, ssh (also with a port or through
// ssh.github.com), git, git+ssh or scp form, with or without .git.
const GITHUB_REMOTE = /^(?:(?:https?|ssh|git|git\+ssh):\/\/)?(?:[^@/\s]+@)?(?:ssh\.)?github\.com(?::\d+)?[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
// The Codex and Claude CLIs, by their names or, through bunx, their npm packages.
const CODEX = /^(?:@openai\/)?codex$/i;
const CLAUDE_CLI = /^(?:@anthropic-ai\/claude-code|claude|claude-api|claude-experiment)$/i;
// Disallowed Claude/Anthropic and OpenAI/Codex models: any claude-* model, Opus, Haiku,
// Sonnet, Fable (including 5.2), or gpt-* / gpt<N> / chatgpt-* model. Neither a Claude
// plan nor a Codex subscription is active, so errors direct callers to Antigravity
// (Gemini 4 Neon via agy-run). Bare `gpt` (e.g. GUID Partition Table tools) is excluded.
const DISALLOWED_CLAUDE_MODEL = /(?:^|[^a-z])(?:claude|opus|haiku|sonnet|fable)(?=$|[^a-z])/i;
const DISALLOWED_OPENAI_MODEL = /(?:^|[^a-z])(?:chat)?gpt(?:-[a-z0-9]+|[0-9][a-z0-9]*)(?=$|[^a-z0-9])/i;
const matchDisallowedModel = (value) => {
  if (DISALLOWED_CLAUDE_MODEL.test(value)) return "claude";
  if (DISALLOWED_OPENAI_MODEL.test(value)) return "openai";
  return undefined;
};
const MODEL_OPTIONS = new Set(["--model", "--fallback-model"]);
const MODEL_OPTION_PREFIXES = ["--model=", "--fallback-model="];
const MODEL_ENV = /^(?:ANTHROPIC|CLAUDE|OPENAI|CODEX)(?:_[A-Z0-9]+)*_MODEL$/;
const VAR_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly"]);
// Text, search and lookup commands whose arguments are patterns or literal output rather
// than a model selection for a CLI run (scripts piped from echo/printf into a shell are
// still parsed and checked by shell.js).
const NON_MODEL_TOOLS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "ugrep", "rg", "ag", "ack", "git", "which", "type", "man"]);
// A bare version probe: an interpreter and its version flag, nothing else.
const PROBE_INTERPRETER = /^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/i;
const versionProbe = (words) => words.length === 2 && (
  (PROBE_INTERPRETER.test(basename(words[0])) && (words[1] === "--version" || words[1] === "-V"))
  || (NODE.test(basename(words[0])) && ["--version", "-V", "-v"].includes(words[1])));
// A cheap prefilter: commands that never name a runtime, launcher, or disallowed model,
// even split by line continuations, quotes, or backslashes ("no"de, n\ode, py\<LF>thon3),
// are not parsed. `bunx` is included and `bun` with `xargs` passes so bare `xargs bunx` /
// `xargs bun x` invocations are inspected even when the target package is piped from stdin.
const MENTION = /python|pip|pypy|py\.?test|node|np[mx]|pnp|yarn|corepack|bunx|vp|vite-plus|codex|claude|opus|haiku|sonnet|fable|gpt(?:-[a-z0-9]|[0-9])|openai/i;
// Whole-token mention of a banned runtime, launcher, Codex CLI, or Claude CLI for gating
// opaque `xargs` commands without false positives on unrelated substrings (`svps`,
// `viewport`, `pipeline`, `node_modules`).
const OPAQUE_RUNTIME_TOKEN =
  /(?<![a-z0-9_-])(?:(?:python|pip|pypy|ipython)(?:\d+(?:\.\d+)*)?|pytest|py\.test|node|nodejs|npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|bunx|vpx|vp|vite-plus|codex|claude|claude-api|claude-experiment|@anthropic-ai\/claude-code|bun(?:\s+--?[a-z0-9_=-]+)*\s+x)(?![a-z0-9_-])/i;
const normalizePrefilter = (command) => command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
const normalizeOpaqueText = (command) =>
  command
    .replace(/\\\r?\n/g, "")
    .replace(/\\(?:[nrt0]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})/g, " ")
    .replace(/["'\\]/g, "");
const disallowedModelMentionProvider = (command) =>
  matchDisallowedModel(normalizeOpaqueText(command)) ?? matchDisallowedModel(normalizePrefilter(command)) ?? null;
const hasOpaqueRuntimeMention = (command) => {
  const opaqueText = normalizeOpaqueText(command);
  const plainText = normalizePrefilter(command);
  return (
    OPAQUE_RUNTIME_TOKEN.test(opaqueText)
    || OPAQUE_RUNTIME_TOKEN.test(plainText)
    || matchDisallowedModel(opaqueText) !== undefined
    || matchDisallowedModel(plainText) !== undefined
  );
};
// Options of bun and `bun x` that take the next word as their value.
const BUN_VALUE_OPTIONS = new Set(["--cwd", "--env-file", "--registry", "--ca", "--cafile", "--minimum-release-age",
  "-c", "--config", "-r", "--preload", "--import", "--require", "--port", "--conditions", "-e", "--eval", "-p", "--print"]);
const BUNX_VALUE_OPTIONS = new Set(["--cwd", "--env-file", "--registry", "--ca", "--cafile", "--minimum-release-age"]);
// Vite+ (https://viteplus.dev/guide/): its commands that hand work to the project's
// package manager, with common aliases, and the vpx options that take a value.
const VITE_PLUS = /^(?:vp|vite-plus)$/i;
const VP_PACKAGE_MANAGER = new Set(["install", "i", "add", "remove", "rm", "uninstall", "un", "update", "up", "dedupe",
  "outdated", "list", "ls", "why", "info", "link", "unlink", "rebuild", "pm", "dlx"]);
const VPX_VALUE_OPTIONS = new Set(["--tsconfig", "--include", "--exclude", "--kill-signal", "--kill-timeout"]);
// vpx runs a file with these extensions on Node.js instead of a package binary.
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;

const withoutVersion = (tool) => tool.replace(/(?<=.)@.*$/, "");
const skipOptions = (words) => {
  const start = words.findIndex((word) => !word.startsWith("-"));
  return start < 0 ? [] : words.slice(start);
};

/**
 * The package words[i..] names after the options of bunx or vpx, the `-p`/`--package`
 * packages, and the `--cwd` directories it moves to.
 */
function packageRun(via, words, i, valueOptions, cwds = []) {
  const packages = [];
  let shell = false;
  for (; i < words.length; i++) {
    const word = words[i];
    if (word === "-p" || word === "--package") packages.push(words[++i]);
    else if (word === "--cwd" && valueOptions.has(word)) cwds.push(words[++i]);
    else if (word.startsWith("--cwd=") && valueOptions.has("--cwd")) cwds.push(word.slice("--cwd=".length));
    else if (word.startsWith("--package=")) packages.push(word.slice("--package=".length));
    else if (via === "vpx" && (word === "-c" || word === "--shell-mode")) shell = true;
    else if (valueOptions.has(word)) i++;
    else if (!word.startsWith("-")) break;
  }
  const rest = words.slice(i);
  const run = { via, packages: packages.filter(Boolean).map(withoutVersion), isPackage: true, cwds: cwds.filter((cwd) => cwd !== undefined) };
  if (shell) return { ...run, script: rest.join(" ") };
  if (via === "vpx" && rest[0] && SCRIPT_FILE.test(rest[0])) return { ...run, words: ["node", ...rest], isPackage: false };
  return { ...run, words: rest.length ? [withoutVersion(rest[0]), ...rest.slice(1)] : [] };
}

/**
 * What the launcher `words` hands on, or undefined when `words` is no launcher: the
 * program it runs as `words` (a package name when isPackage), extra `packages`, a shell
 * `script`, or the Vite+ command that runs the project's `packageManager`, and the `cwds`
 * it moves to first.
 */
function handOff(words) {
  const name = basename(words[0]).toLowerCase();
  if (name === "bunx") return packageRun("bunx", words, 1, BUNX_VALUE_OPTIONS);
  if (name === "vpx") return packageRun("vpx", words, 1, VPX_VALUE_OPTIONS);
  let i = 1;
  if (name === "bun") {
    const cwds = [];
    while (i < words.length && words[i].startsWith("-")) {
      if (words[i] === "--cwd") cwds.push(words[i + 1]);
      else if (words[i].startsWith("--cwd=")) cwds.push(words[i].slice("--cwd=".length));
      i += BUN_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
    }
    return words[i]?.toLowerCase() === "x" ? packageRun("bunx", words, i + 1, BUNX_VALUE_OPTIONS, cwds) : undefined;
  }
  if (!VITE_PLUS.test(name)) return undefined;
  while (i < words.length && words[i].startsWith("-")) i++;
  const command = words[i]?.toLowerCase();
  const none = { packages: [], isPackage: false, cwds: [] };
  if (command === "exec") return { ...none, via: "vp exec", words: skipOptions(words.slice(i + 1)) };
  if (command === "env" && words[i + 1]?.toLowerCase() === "exec") return { ...none, via: "vp env exec", words: skipOptions(words.slice(i + 2)) };
  if (command === "node") return { ...none, via: "vp", words: words.slice(i) };
  if (VP_PACKAGE_MANAGER.has(command)) {
    const target = command === "dlx" ? packageRun("vp dlx", words, i + 1, new Set()) : { ...none, words: [] };
    return { ...target, packageManager: `vp ${command}` };
  }
  return undefined;
}

// Both return the tool `words`, run in `dir`, must not start, as { tool, via, remote }, or
// undefined; via names the launcher that starts it, remote says a launcher's shell script runs it over ssh, and `pattern(tool, dir, words, context)` says
// whether a tool is banned there (words is undefined for a `-p` package). The scoring's package-runner detector reuses blockedRuntime for
// the uv and bun rule, so the Codex check stays separate, and only blockedRuntime counts a Vite+ command that runs the project's package manager.
function find(words, dir, pattern, packageManagers, remote = false) {
  let via;
  let isPackage = false;
  for (let depth = 0; words.length > 0 && depth < 8; depth++) {
    const name = isPackage ? words[0] : basename(words[0]);
    const match = pattern(name, dir, words, { remote, isPackage });
    if (match) return { tool: typeof match === "string" ? match : name, via };
    const next = handOff(words);
    if (!next) return undefined;
    if (packageManagers && next.packageManager) return { tool: next.packageManager, via };
    via = next.via;
    for (const cwd of next.cwds) dir = changeDirectory(dir, cwd);
    const tool = next.packages.find((pkg) => pattern(pkg, dir, undefined, { remote, isPackage: true }));
    if (tool) return { tool, via };
    if (next.script !== undefined) {
      const inner = visitCommands(next.script, dir, (command, where, { remote: innerRemote }) => {
        const found = find(command, where, pattern, packageManagers, remote || innerRemote);
        return found && { ...found, remote: found.remote || innerRemote };
      });
      return inner && { tool: inner.tool, via: inner.via ?? via, remote: inner.remote };
    }
    ({ words, isPackage } = next);
  }
  return undefined;
}

// git without the GIT_* variables of the hook's environment, which would override `-C`.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
let nodeRepos;
const checkouts = new Map();
/**
 * Whether node may run in `dir`: in a git checkout whose origin or upstream remote is a
 * repository node-repos.json lists. A directory the command has yet to create counts as
 * its nearest existing parent.
 */
export function nodeCheckout(dir) {
  if (dir === undefined) return false;
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  if (!checkouts.has(dir)) {
    nodeRepos ??= new Set(JSON.parse(readFileSync(join(import.meta.dir, "node-repos.json"), "utf8")).repos.map((repo) => repo.toLowerCase()));
    // `git remote -v` prints each remote's URLs after url.<base>.insteadOf rewriting.
    const result = spawnSync("git", ["-C", dir, "remote", "-v"], { encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
    checkouts.set(dir, result.status === 0 && result.stdout.split("\n").some((line) => {
      const [remote, url = ""] = line.split(/\s+/);
      const match = (remote === "origin" || remote === "upstream") && GITHUB_REMOTE.exec(url);
      return Boolean(match) && nodeRepos.has(`github.com/${match[1]}/${match[2]}`.toLowerCase());
    }));
  }
  return checkouts.get(dir);
}

/**
 * The banned runtime `words` starts in the directory `dir` (here or on another host when
 * `remote`). node is not banned locally where `allowsNode(dir)`, unless it runs a banned
 * package manager's script. Bare or path-qualified python/python3 interpreter invocations
 * are allowed when `remote` is true unless they invoke a banned Python tool via `-m`.
 */
export const blockedRuntime = (words, dir, allowsNode = nodeCheckout, { remote = false } = {}) => find(
  words,
  dir,
  (tool, where, run, { remote: isRemote, isPackage }) => {
    if (PYTHON_TOOL.test(tool)) return true;
    if (PYTHON_INTERPRETER.test(tool)) {
      if (isRemote && !isPackage) return blockedPythonModule(run) ?? false;
      return true;
    }
    if (JS_TOOL.test(tool)) {
      return !(NODE.test(tool) && !isRemote && !run?.slice(1).some((word) => PACKAGE_MANAGER_SCRIPT.test(word)) && allowsNode(where));
    }
    return false;
  },
  true,
  remote,
);
export const codexLaunch = (words) => find(words, undefined, (tool) => CODEX.test(tool), false);
export const claudeLaunch = (words) => find(words, undefined, (tool) => CLAUDE_CLI.test(tool), false);

function disallowedModelAssignment(assignments) {
  for (const entry of assignments) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const name = entry.slice(0, eq);
    const value = entry.slice(eq + 1);
    const provider = MODEL_ENV.test(name) ? matchDisallowedModel(value) : undefined;
    if (provider) {
      return { model: value, envVar: name, assignment: entry, provider };
    }
  }
  return undefined;
}

function isTestRunner(words) {
  const name = basename(words[0]).toLowerCase();
  if (name === "bun") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) i += BUN_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
    return words[i]?.toLowerCase() === "test";
  }
  if (VITE_PLUS.test(name)) {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) i += 1;
    return words[i]?.toLowerCase() === "test";
  }
  return false;
}

function disallowedModelFlag(words) {
  const name = basename(words[0]).toLowerCase();
  if (NON_MODEL_TOOLS.has(name) || isTestRunner(words)) return undefined;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === "--") break;
    if (MODEL_OPTIONS.has(word)) {
      const value = words[i + 1];
      const provider = value !== undefined ? matchDisallowedModel(value) : undefined;
      if (provider) return { model: value, flag: word, provider };
      i += 1;
    } else {
      const prefix = MODEL_OPTION_PREFIXES.find((p) => word.startsWith(p));
      if (prefix) {
        const value = word.slice(prefix.length);
        const provider = matchDisallowedModel(value);
        if (provider) return { model: value, flag: prefix.slice(0, -1), provider };
      }
    }
  }
  return undefined;
}

/**
 * The disallowed Claude or OpenAI/Codex model selection `words` or `assignments` makes
 * (opus, haiku, sonnet, fable including 5.2, claude-*, or gpt-* / gpt<N> / chatgpt-*),
 * following launchers (`bunx`, `vpx`, `vp exec`, `vp env exec`, `vp dlx`).
 */
export function disallowedModel(words, assignments = []) {
  const assigned = disallowedModelAssignment(assignments);
  if (assigned) return assigned;
  let via;
  for (let depth = 0; words.length > 0 && depth < 8; depth += 1) {
    const name = basename(words[0]).toLowerCase();
    if (VAR_BUILTINS.has(name)) {
      const builtinAssigned = disallowedModelAssignment(words.slice(1));
      if (builtinAssigned) return { ...builtinAssigned, via };
    }
    const flagged = disallowedModelFlag(words);
    if (flagged) return { ...flagged, via };
    const next = handOff(words);
    if (!next) return undefined;
    via = next.via;
    if (next.script !== undefined) {
      const inner = visitCommands(
        next.script,
        undefined,
        (command, _where, { assignments: innerAssignments = [] }) => disallowedModel(command, innerAssignments),
        undefined,
        (innerAssignments) => disallowedModelAssignment(innerAssignments),
      );
      return inner && { ...inner, via: inner.via ?? via };
    }
    words = next.words;
  }
  return undefined;
}

function formatModelViolation(denied, words) {
  const subject = words && words.length > 0 ? `\`${words.join(" ")}\`` : `\`${denied.assignment}\``;
  const how = denied.envVar
    ? `sets ${denied.envVar}=${denied.model}`
    : `passes ${denied.flag} ${denied.model}${denied.via ? ` through ${denied.via}` : ""}`;
  if (denied.provider === "openai") {
    return `${subject} ${how}, which is a disallowed OpenAI/Codex model. The user has no Codex subscription `
      + "— do not select gpt-* or other OpenAI models. Use Antigravity (`gemini-4-neon` via `~/.local/bin/agy-run`), "
      + "and correct the brief if it named this model.";
  }
  return `${subject} ${how}, which is a disallowed Claude model. The user has no Claude plan `
    + "— do not select Sonnet, Fable, or other Claude models. Use Antigravity (`gemini-4-neon` via `~/.local/bin/agy-run`), "
    + "and correct the brief if it named this model.";
}

function dynamicLauncher(words, { appended = false, repeating = false, xargsReplaceOnly = false } = {}) {
  if (!appended && !repeating) return undefined;
  let current = words;
  for (let depth = 0; current.length > 0 && depth < 8; depth += 1) {
    const name = basename(current[0]).toLowerCase();
    if (VITE_PLUS.test(name)) {
      let i = 1;
      while (i < current.length && current[i].startsWith("-")) i += 1;
      const sub = current[i]?.toLowerCase();
      if (sub === undefined) return appended ? name : undefined;
      if (expands(sub)) return name;
      if (sub === "env") {
        let j = i + 1;
        while (j < current.length && current[j].startsWith("-")) j += 1;
        const envSub = current[j]?.toLowerCase();
        if (envSub === undefined) return appended ? `${name} env` : undefined;
        if (expands(envSub)) return `${name} env`;
      }
    }
    const next = handOff(current);
    if (!next) return undefined;
    if (next.packages.some(expands)) return next.via;
    if (next.script !== undefined) {
      if (appended && (!xargsReplaceOnly || next.script.trim() === "" || next.script.includes("${xargs}"))) {
        return `${next.via} -c`;
      }
      return undefined;
    }
    if (next.words.length === 0) return appended ? next.via : undefined;
    if (expands(next.words[0])) return next.via;
    current = next.words;
  }
  return undefined;
}

function dynamicModelFlag(words, { appended = false, repeating = false } = {}) {
  if (!appended && !repeating) return undefined;
  const name = basename(words[0]).toLowerCase();
  if (NON_MODEL_TOOLS.has(name) || isTestRunner(words)) return undefined;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === "--") break;
    if (MODEL_OPTIONS.has(word)) {
      const value = words[i + 1];
      if ((value === undefined && appended) || (value !== undefined && expands(value))) return word;
      i += 1;
    } else {
      const prefix = MODEL_OPTION_PREFIXES.find((p) => word.startsWith(p));
      if (prefix && expands(word.slice(prefix.length))) return prefix.slice(0, -1);
    }
  }
  return undefined;
}

/**
 * Why the command `words`, run in the directory `dir`, here or on another host when `remote`,
 * must not run, or undefined when it may.
 */
export function runtimeViolation(
  words,
  dir,
  {
    remote = false,
    assignments = [],
    appended = false,
    opaque = false,
    repeating = false,
    xargsReplaceOnly = false,
    runtimeMention,
    modelMention,
  } = {},
) {
  if (opaque) {
    const hasMention = runtimeMention ?? hasOpaqueRuntimeMention(words.join(" "));
    if (!hasMention) return undefined;
    return `\`${words.join(" ")}\`: xargs runs the words it reads as a command or script the guard cannot see, `
      + "so it cannot verify whether it starts a banned runtime, package manager, Codex/Claude CLI, or disallowed Claude/OpenAI model. "
      + 'Write the command out literally, pass each item as an argument (`xargs -I{} sh -c \'… "$1" …\' _ {}`), or loop with `while read`.';
  }
  if (words.length === 0) return undefined;
  if (!appended && versionProbe(words)) return undefined;
  // node-repos.json names local checkouts, so a command on another host, even one that
  // `bun --cwd` moves to a path that exists here, gets no exception.
  const blocked = (remote ? blockedRuntime(words, undefined, () => false, { remote: true }) : blockedRuntime(words, dir)) ?? codexLaunch(words) ?? claudeLaunch(words);
  if (!blocked) {
    const denied = disallowedModel(words, assignments);
    if (denied) return formatModelViolation(denied, words);
    const launcher = dynamicLauncher(words, { appended, repeating, xargsReplaceOnly });
    if (launcher) {
      return `\`${words.join(" ")}\`: xargs supplies the target for \`${launcher}\` dynamically, `
        + "so the guard cannot verify whether it starts a banned runtime, package manager, Codex/Claude CLI, or Vite+ package-management command. "
        + "Write the launcher target command explicitly.";
    }
    if (repeating && expands(words[0])) {
      const hasMention = runtimeMention ?? hasOpaqueRuntimeMention(words.join(" "));
      if (hasMention) {
        return `\`${words.join(" ")}\`: the shell fills in the command name \`${words[0]}\` inside a repeating wrapper (such as \`xargs\`), `
          + "so the guard cannot verify whether it starts a banned runtime, package manager, Codex/Claude CLI, or disallowed Claude/OpenAI model. "
          + "Write the command name literally instead of expanding it from input.";
      }
    }
    const mentionedModel = modelMention === undefined
      ? disallowedModelMentionProvider(words.join(" "))
      : modelMention;
    if ((appended || repeating) && mentionedModel) {
      const flag = dynamicModelFlag(words, { appended, repeating });
      if (flag) {
        const label = mentionedModel === "openai" ? "OpenAI/Codex" : "Claude";
        return `\`${words.join(" ")}\`: xargs supplies the value of \`${flag}\` dynamically in a command mentioning a disallowed ${label} model. `
          + "Use Antigravity (`gemini-4-neon` via `~/.local/bin/agy-run`) instead.";
      }
    }
    return undefined;
  }
  const { tool, via } = blocked;
  const command = `\`${words.join(" ")}\``;
  if (PYTHON.test(tool) && (remote || blocked.remote)) {
    return `${command} runs ${tool}${via ? ` through ${via}` : ""} on the remote host over ssh. `
      + "Python packaging and test tools run through uv there too: use `uv pip …`, "
      + "`uv run --no-project --with pytest pytest …`, or `uv run --no-project python …` where uv is on that host "
      + "(bare `python`/`python3` is allowed over ssh for remote system scripts).";
  }
  if (PYTHON.test(tool)) {
    return `${command} runs ${tool}${via ? ` through ${via}` : " directly"}. Run Python through uv instead: \`uv run --no-project python …\`, `
      + "`uv run --no-project python -I …` for reading downloaded or untrusted files, `uv run --with pytest pytest …` or `uv pip …` "
      + "(in a read-only sandbox where uv's cache is read-only, add `--no-cache --no-sync` or `--no-cache --no-project` to `uv run`, or `--no-cache` to `uv pip`). "
      + "Use the Edit tool for file edits.";
  }
  if (VITE_PLUS.test(tool.split(" ")[0])) {
    return `${command} runs the project's package manager through \`${tool}\`, which is pnpm when no lockfile names one. `
      + "Use bun instead (`bun install`, `bun add <package>`, `bun pm …`, `bunx <tool>`); `vp check`, `vp test` and `vp run` may run.";
  }
  const runs = `${command} runs ${tool}${via ? ` through ${via}` : ""}.`;
  if (CODEX.test(tool)) {
    return `${runs} The user has no Codex subscription, so never start the Codex CLI or a gpt-* model. Do the work `
      + "in Antigravity (Gemini 4 Neon) instead.";
  }
  if (CLAUDE_CLI.test(tool)) {
    return `${runs} The user has no Claude plan, so never start the Claude CLI or call Anthropic models. Do the work `
      + "in Antigravity (Gemini 4 Neon via `~/.local/bin/agy-run`) instead.";
  }
  if (JS_TOOL.test(tool) && (remote || blocked.remote)) {
    return `${command} runs ${tool}${via ? ` through ${via}` : ""} on the remote host over ssh. JavaScript runs through bun there too: `
      + "`bun <file>`, `bunx <tool>`, `bun install` or `bun run <script>` where bun is on that host. "
      + "The node-repos.json exception covers only checkouts on this machine.";
  }
  if (NODE.test(tool)) {
    return `${runs} Run JavaScript with \`bun <file>\` or \`bunx <tool>\` instead. node runs only in a checkout of a repository `
      + "that ~/.config/agents/hooks/node-repos.json lists, such as T3 Code, and never to start npm, npx, pnpm, yarn or corepack.";
  }
  return `${runs} Use \`bun\` or \`bunx\` instead (\`bun install\`, \`bun run <script>\`, \`bunx <tool>\`), even where a `
    + "project's lockfile selects another package manager.";
}

const BARE_PYTHON_WORD = /^python3?$/;
const SAFE_PYTHON_BOOL_FLAGS = new Set(["B", "b", "E", "I", "O", "P", "q", "s", "S", "u", "v"]);
const SAFE_PYTHON_VALUE_FLAGS = new Set(["W", "X"]);
const SAFE_REWRITE_WRAPPERS = new Set([
  "caffeinate",
  "nice",
  "no-session-env",
  "nocorrect",
  "noglob",
  "nohup",
  "stdbuf",
  "time",
  "timeout",
]);
const UNSAFE_REWRITE_ENV = /^(?:PATH|HOME|TMPDIR|USER|UV_.*|XDG_.*)$/;
const UNSAFE_REWRITE_ASSIGNMENT = /^(?:PATH|HOME)=/;
const UV_PYTHON_REPLACEMENT = "uv run --no-project python";
const REWRITE_TOO_DEEP = Symbol("rewriteTooDeep");

function isSafeRewriteWrapper(wrapper) {
  if (SAFE_REWRITE_WRAPPERS.has(wrapper.name)) return true;
  if (wrapper.name === "command") {
    return !wrapper.options.some(([opt]) => opt === "-p");
  }
  if (wrapper.name === "env") {
    if (wrapper.rawArgs.some((arg) => arg === "-" || expands(arg))) return false;
    return wrapper.options.every(([opt, value]) => {
      if (opt === "-C" || opt === "--chdir") return true;
      if (opt === "-u" || opt === "--unset") {
        return typeof value === "string" && value.length > 0 && !UNSAFE_REWRITE_ENV.test(value);
      }
      return false;
    });
  }
  return false;
}

function isRewritablePythonArgs(words) {
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === "-") return true;
    if (word === "--" || !word.startsWith("-") || word.length < 2) return false;
    if (word.startsWith("--")) return false;
    for (let j = 1; j < word.length; j += 1) {
      const ch = word[j];
      if (ch === "c") {
        return j < word.length - 1 || i + 1 < words.length;
      }
      if (SAFE_PYTHON_VALUE_FLAGS.has(ch)) {
        if (j === word.length - 1) {
          if (i + 1 >= words.length) return false;
          i += 1;
        }
        break;
      }
      if (!SAFE_PYTHON_BOOL_FLAGS.has(ch)) return false;
    }
  }
  return false;
}

/**
 * Rewrites local bare unquoted `python` / `python3` invocations with `-c` or `-` (stdin/heredoc,
 * allowing safe interpreter flags such as `-I`, `-u`, `-q`, `-s`, `-B`, `-E`) to
 * `uv run --no-project python` using parser-verified direct command-word source spans.
 * Covers standalone commands, pipelines, multi-statement scripts, and direct-syntax `$(…)` /
 * `<(…)` substitutions. Leaves non-target and unsafe forms untouched (returning `null` when no
 * rewritable invocation is found or parsing exceeds max depth) so the caller refuses them.
 * Used only by Antigravity PreToolUse (`gemini/hooks/run-hook.js`); standalone CLI stays refuse-only.
 */
export function rewriteLocalBarePython(command, cwd) {
  if (typeof command !== "string" || !/python/.test(command)) return null;
  const spans = [];
  const res = visitCommands(
    command,
    cwd,
    (words, _dir, meta) => {
      if (meta.remote || meta.opaque || meta.appended) return undefined;
      if (meta.commandQuoted || !meta.commandSpan) return undefined;
      if ((meta.assignments ?? []).some((entry) => UNSAFE_REWRITE_ASSIGNMENT.test(entry))) return undefined;
      if (!(meta.wrappers ?? []).every(isSafeRewriteWrapper)) return undefined;
      const { start, end } = meta.commandSpan;
      if (start < 0 || end > command.length || start >= end) return undefined;
      const raw = command.slice(start, end);
      if (!BARE_PYTHON_WORD.test(raw) || raw !== words[0]) return undefined;
      if (!isRewritablePythonArgs(words)) return undefined;
      spans.push({ start, end });
      return undefined;
    },
    REWRITE_TOO_DEEP,
  );
  if (res === REWRITE_TOO_DEEP || spans.length === 0) return null;

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const unique = [];
  for (const span of spans) {
    const prev = unique.at(-1);
    if (prev && prev.start === span.start && prev.end === span.end) continue;
    if (prev && prev.end > span.start) return null;
    unique.push(span);
  }

  let rewritten = command;
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    const { start, end } = unique[i];
    rewritten = `${rewritten.slice(0, start)}${UV_PYTHON_REPLACEMENT}${rewritten.slice(end)}`;
  }
  return rewritten === command ? null : rewritten;
}

export function findRuntimeViolation(command, cwd) {
  const unquoted = normalizePrefilter(command);
  if (!MENTION.test(unquoted) && !(/\bbun\b/i.test(unquoted) && /xargs/i.test(unquoted))) return undefined;
  const runtimeMention = hasOpaqueRuntimeMention(command);
  const modelMention = disallowedModelMentionProvider(command);
  return visitCommands(
    command,
    cwd,
    (words, dir, meta) => runtimeViolation(words, dir, { ...meta, runtimeMention, modelMention }),
    undefined,
    (assignments, _dir, { words }) => {
      const denied = disallowedModelAssignment(assignments);
      return denied ? formatModelViolation(denied, words) : undefined;
    },
  );
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const command = input?.tool_input?.command;
  if (typeof command === "string") {
    const violation = findRuntimeViolation(command, typeof input.cwd === "string" ? input.cwd : process.cwd());
    if (violation) {
      process.stderr.write(`Blocked by the guard-runtimes hook: ${violation}\n`);
      process.exit(2);
    }
  }
}
