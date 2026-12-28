#!/usr/bin/env bun
// Shared PreToolUse guard protecting stored research-factory check runs (`.research/lab/checks/`).
//
// Enforces immutability of `.research/lab/checks/*.jsonl` across both file-write/edit tools
// (`Write|Edit|MultiEdit|NotebookEdit`, `write_file|write_to_file|edit_file|replace_file_content|
// multi_replace_file_content|sed_file`) and shell commands (`Bash`, `run_command`) in Antigravity
// (in-process via `gemini/hooks/run-hook.js`) and Codex (`codex/hooks.json`).
//
// Refuses:
//   - File writes/edits targeting `.research/lab/checks/*` (outside scratch/$TMPDIR).
//   - Shell commands that delete, move, overwrite, or modify `.research/lab/checks/*` or any
//     directory holding stored check runs (`.research/lab/checks`, `.research/lab`, `.research`,
//     or a project root holding `.research/lab/checks/*.jsonl`):
//       rm, rmdir, unlink, shred, truncate, mv, sed -i, perl -i, find -delete / -exec rm,
//       cp/install/ln into .research/lab/checks, tee, dd of=, output redirections (`>`, `>>`,
//       `>|`, `&>`, `&>>`, `<>`), and git rm / mv / checkout / restore (except --staged alone) /
//       clean (except -n/--dry-run, when untracked runs would be removed).
//
// Narrow exemptions:
//   1. Scratch / $TMPDIR cleanups (research-factory-680): paths whose lexical entry AND
//      symlink-resolved real path both lie under `$TMPDIR`, `/tmp`, `/private/tmp`, Claude's
//      `/tmp/claude-<uid>`, or an Antigravity/T3 conversation `scratch/` folder — and outside
//      `$CLAUDE_PROJECT_DIR` when set — are allowed. A symlink under `$TMPDIR` pointing into a
//      project holding runs resolves outside `$TMPDIR` and is still refused.
//   2. Matching-origin untracked runs (research-factory-773): `rm` and `unlink` (only; never
//      Edit/Write/mv/git rm/redirects/xargs) are allowed when every targeted check-run operand
//      is an untracked regular `.jsonl` file inside a git repo (not in index, not in HEAD, not a
//      symlink, not a directory) whose `git hash-object` blob SHA matches the regular-file blob
//      at the same repo-relative path on `origin/HEAD` (falling back to `origin/main` or
//      `origin/master`).
//
// Exit 2 blocks the tool call and prints the reason to stderr (Claude Code / Codex). Antigravity
// calls `findCheckRunFileViolation` and `findCheckRunCommandViolation` in-process from
// `gemini/hooks/run-hook.js`. Fails open on crashes.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { classifyFileTool, extractFilePathArg, resolveRealPath } from "./guard-file-writes.js";
import { isConversationScratchPath } from "./guard-main-checkout.js";
import {
  ansiCQuote,
  arithmetic,
  doubleQuote,
  expands,
  formatPrintf,
  gitAlias,
  gitGlobalOptions,
  GLOB,
  globMatches,
  parameterExpansion,
  parseScript,
  shellScripts,
  substitution,
  visitCommands,
} from "./shell.js";

const CASE_INSENSITIVE = process.platform === "darwin";
const EXTRA_FILE_TOOLS = new Set(["MultiEdit", "NotebookEdit"]);
const CHECK_RUNS_PATH_RE = CASE_INSENSITIVE
  ? /(?:^|\/)\.research\/lab\/checks(?:\/|$)/i
  : /(?:^|\/)\.research\/lab\/checks(?:\/|$)/;
const CHECK_RUNS_DIR_RE = CASE_INSENSITIVE
  ? /(?:^|\/)\.research\/lab\/checks$/i
  : /(?:^|\/)\.research\/lab\/checks$/;
const CHECK_RUNS_CHILD_RE = CASE_INSENSITIVE
  ? /(?:^|\/)\.research\/lab\/checks\/.+/i
  : /(?:^|\/)\.research\/lab\/checks\/.+/;
const RESEARCH_DIR_RE = CASE_INSENSITIVE
  ? /(?:^|\/)\.research(?:\/|$)/i
  : /(?:^|\/)\.research(?:\/|$)/;
const RESEARCH_LAB_DIR_RE = CASE_INSENSITIVE
  ? /(?:^|\/)\.research\/lab(?:\/|$)/i
  : /(?:^|\/)\.research\/lab(?:\/|$)/;
const JSONL_RE = CASE_INSENSITIVE ? /\.jsonl$/i : /\.jsonl$/;

const PREFILTER_RE =
  /(?:^|[\s;|&<>/(!{`$=])(?:rm|rmdir|unlink|shred|truncate|mv|git|sed|perl|find|cp|install|ln|tee|dd|xargs)(?:[\s;|&<>]|$)|\.research(?:[\/\s;|&<>()]|$)/i;
const FIND_EXEC_DESTRUCTIVE = new Set(["rm", "unlink", "shred", "mv", "truncate"]);
const XARGS_DESTRUCTIVE_VERBS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "truncate",
  "mv",
  "sed",
  "perl",
  "cp",
  "install",
  "ln",
  "tee",
  "dd",
  "git rm",
  "git mv",
  "git checkout",
  "git restore",
]);
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const MAX_GLOB_MATCHES = 500;
const MAX_REDIRECT_DEPTH = 8;
const MAX_PIPE_VARIANTS = 8;
const TOO_DEEP = Symbol("tooDeep");
const REDIRECT_STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "-"]);
const REDIRECT_STDIN_FORWARDERS = new Set([
  "cat",
  "gcat",
  "tee",
  "gtee",
  "head",
  "ghead",
  "tail",
  "gtail",
  "grep",
  "ggrep",
  "egrep",
  "fgrep",
  "sed",
  "gsed",
  "tr",
  "gtr",
  "awk",
  "gawk",
  "cut",
  "gcut",
  "sort",
  "gsort",
  "uniq",
  "guniq",
]);
const REDIRECT_SHELL_LONG_VALUE_OPTIONS = new Set(["--rcfile", "--init-file"]);
const REDIRECT_FISH_VALUE_OPTIONS = new Set([
  "-c",
  "-C",
  "-d",
  "-o",
  "-p",
  "-f",
  "--command",
  "--init-command",
  "--debug",
  "--debug-output",
  "--profile",
  "--profile-startup",
  "--features",
]);

const DENY_GUIDANCE =
  "Stored check runs in .research/lab/checks/ are immutable evidence and must never be deleted or edited " +
  "(research-factory skill). A rerun supersedes an earlier run without removing it: commit every run of the " +
  "session, superseded ones included. Only a person may remove one outside the agent.";

function formatDeny(detail) {
  return `this would delete or edit a stored check run (${detail}). ${DENY_GUIDANCE}`;
}

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function normalizeForComparison(p) {
  const clean = stripTrailingSlashes(p);
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

function isWithinDir(target, root) {
  const normTarget = normalizeForComparison(target);
  const normRoot = normalizeForComparison(root);
  if (normRoot === "/") return true;
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function normalizePrefilter(command) {
  return command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
}

/** Fast check for whether a shell command could possibly touch `.research/lab/checks/`. */
export function mightTouchCheckRuns(command, cwd = "") {
  if (typeof command !== "string" || !command) return false;
  if (typeof cwd === "string" && RESEARCH_DIR_RE.test(cwd)) return true;
  return PREFILTER_RE.test(normalizePrefilter(command));
}

/** Classifies a Claude Code or Antigravity file write/edit tool name. */
export function classifyCheckRunFileTool(toolName) {
  const base = classifyFileTool(toolName);
  if (base) return base;
  if (typeof toolName === "string" && EXTRA_FILE_TOOLS.has(toolName)) return "edit";
  return null;
}

/** Extracts the file/notebook target path from a tool input object. */
export function extractCheckRunFilePathArg(args) {
  const direct = extractFilePathArg(args);
  if (direct) return direct;
  if (args && typeof args === "object" && typeof args.notebook_path === "string" && args.notebook_path.trim()) {
    return args.notebook_path;
  }
  return null;
}

function resolveHomeAndEnv(home, env) {
  const effectiveEnv = env !== undefined ? env : (home !== undefined ? {} : process.env);
  const effectiveHome =
    typeof home === "string" && home.trim()
      ? home.trim()
      : (typeof effectiveEnv?.HOME === "string" && effectiveEnv.HOME.trim() ? effectiveEnv.HOME.trim() : homedir());
  return { home: effectiveHome, env: effectiveEnv };
}

/**
 * Default temp/scratch roots exempt under research-factory-680:
 * `$TMPDIR` (when set), `os.tmpdir()`, `/tmp`, `/private/tmp`, and `/tmp/claude-<uid>`.
 */
export function defaultCheckRunTempRoots(env = process.env) {
  const candidates = [];
  if (typeof env?.TMPDIR === "string" && env.TMPDIR.trim()) {
    candidates.push(env.TMPDIR.trim());
  }
  candidates.push(tmpdir(), "/tmp", "/private/tmp", join("/tmp", `claude-${userInfo().uid}`));
  const resolved = [];
  const seen = new Set();
  for (const root of candidates) {
    let real;
    try {
      if (existsSync(root)) real = stripTrailingSlashes(realpathSync(root));
      else real = stripTrailingSlashes(resolve(root));
    } catch {
      continue;
    }
    const norm = normalizeForComparison(real);
    if (!seen.has(norm)) {
      seen.add(norm);
      resolved.push(real);
    }
  }
  return resolved;
}

/** Default git runner returning `{ status, stdout }` or null on spawn/timeout error. */
export function runGit(dir, args) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  });
  if (result.error || result.signal) return null;
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

function expandEnvPrefix(rawPath, { home, env }) {
  if (typeof rawPath !== "string") return "";
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return join(home, rawPath.slice(2));
  const envTmp = typeof env?.TMPDIR === "string" && env.TMPDIR.trim()
    ? stripTrailingSlashes(env.TMPDIR.trim())
    : stripTrailingSlashes(tmpdir());
  const envHome = stripTrailingSlashes(home);
  const tmpMatch = /^(?:\$TMPDIR|\$\{TMPDIR(?:%\/)?\})(?:\/(.*))?$/.exec(rawPath);
  if (tmpMatch) {
    return tmpMatch[1] ? `${envTmp}/${tmpMatch[1]}` : envTmp;
  }
  const homeMatch = /^(?:\$HOME|\$\{HOME(?:%\/)?\})(?:\/(.*))?$/.exec(rawPath);
  if (homeMatch) {
    return homeMatch[1] ? `${envHome}/${homeMatch[1]}` : envHome;
  }
  return rawPath;
}

/**
 * Resolves `rawPath` from `baseDir`, resolving parent directory symlinks (so `/var` -> `/private/var`
 * and `/tmp` -> `/private/tmp` normalize consistently) while preserving the final path component
 * without following a leaf symlink.
 */
function resolveEntryPath(rawPath, baseDir, { home, env }) {
  const expanded = expandEnvPrefix(rawPath, { home, env });
  const base = baseDir ? resolveRealPath(baseDir, "/", home) : "/";
  const lex = stripTrailingSlashes(isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded));
  if (lex === "/") return "/";
  const parentReal = stripTrailingSlashes(resolveRealPath(dirname(lex), "/", home));
  const leaf = basename(lex);
  return parentReal === "/" ? `/${leaf}` : `${parentReal}/${leaf}`;
}

function resolveTargetPaths(rawPath, baseDir, ctx) {
  const expanded = expandEnvPrefix(rawPath, ctx);
  const entryPath = resolveEntryPath(rawPath, baseDir, ctx);
  const realPath = stripTrailingSlashes(resolveRealPath(expanded, baseDir || "/", ctx.home));
  return { expanded, entryPath, realPath };
}

function isInScratchRoot(p, ctx) {
  if (ctx.projectDir && isWithinDir(p, ctx.projectDir)) return false;
  if (ctx.tempRoots.some((root) => isWithinDir(p, root))) return true;
  return isConversationScratchPath(p, { home: ctx.home, env: ctx.env });
}

/**
 * Whether a target is safely inside a scratch/$TMPDIR root (research-factory-680):
 * BOTH the entry path (not following a leaf symlink) AND the fully resolved real path must lie
 * inside scratch/$TMPDIR (and outside `$CLAUDE_PROJECT_DIR` when set).
 * - A symlink under `$TMPDIR` pointing into a project resolves outside `$TMPDIR` -> NOT exempt.
 * - A symlink inside a project pointing into `/tmp` has its entry outside `$TMPDIR` -> NOT exempt.
 */
function isExemptScratchTarget(entryPath, realPath, ctx) {
  return isInScratchRoot(entryPath, ctx) && isInScratchRoot(realPath, ctx);
}

function isCheckRunsPath(p) {
  return CHECK_RUNS_PATH_RE.test(stripTrailingSlashes(p));
}

function isCheckRunsDir(p) {
  return CHECK_RUNS_DIR_RE.test(stripTrailingSlashes(p));
}

function isInsideCheckRunsDir(p) {
  return CHECK_RUNS_CHILD_RE.test(stripTrailingSlashes(p));
}

/**
 * Returns `{ run, baseDir }` when `realPath` is a stored run or a directory holding stored runs
 * (`.research/lab/checks`, `.research/lab`, `.research`, or a project root containing
 * `.research/lab/checks/*.jsonl`), or `null` otherwise.
 */
function findStoredRunsUnder(realPath) {
  const clean = stripTrailingSlashes(realPath);
  if (isInsideCheckRunsDir(clean)) {
    return { runs: [clean], baseDir: dirname(clean) };
  }
  let st;
  try {
    st = statSync(clean);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;

  const candidates = [
    clean,
    join(clean, ".research", "lab", "checks"),
    join(clean, "lab", "checks"),
    join(clean, "checks"),
  ];
  for (const dir of candidates) {
    if (!isCheckRunsDir(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    const runs = entries.filter((name) => JSONL_RE.test(name)).map((name) => join(dir, name));
    if (runs.length > 0) {
      return { runs, baseDir: clean };
    }
  }
  return null;
}

/**
 * Expands a path pattern containing shell glob metacharacters (`*`, `?`, `[...]`) against the
 * local filesystem (honoring POSIX dotfile rules: a glob segment starting with `*`, `?`, or `[`
 * does not match entries starting with `.`). Returns `[]` if no existing paths match.
 */
function expandPathGlob(rawPattern, baseDir, ctx) {
  const expanded = expandEnvPrefix(rawPattern, ctx);
  if (!GLOB.test(expanded)) return [rawPattern];
  const base = baseDir ? resolveRealPath(baseDir, "/", ctx.home) : "/";
  const absPattern = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
  const segs = absPattern.split("/").filter(Boolean);
  let frontier = ["/"];

  for (const seg of segs) {
    const next = [];
    if (!GLOB.test(seg)) {
      for (const dir of frontier) {
        const cand = dir === "/" ? `/${seg}` : `${dir}/${seg}`;
        try {
          lstatSync(cand);
          next.push(cand);
        } catch {
          // Does not exist.
        }
        if (next.length >= MAX_GLOB_MATCHES) break;
      }
    } else {
      const matchDot = seg.startsWith(".");
      for (const dir of frontier) {
        let entries;
        try {
          entries = readdirSync(dir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!matchDot && entry.startsWith(".")) continue;
          if (!globMatches(seg, entry)) continue;
          next.push(dir === "/" ? `/${entry}` : `${dir}/${entry}`);
          if (next.length >= MAX_GLOB_MATCHES) break;
        }
        if (next.length >= MAX_GLOB_MATCHES) break;
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }

  return frontier;
}

/**
 * Narrow exemption for `rm` / `unlink` (research-factory-773):
 * returns true ONLY when `rawPath` resolves (without following a leaf symlink) to an existing
 * untracked regular `.jsonl` file directly inside `<repo>/.research/lab/checks/` (not tracked in
 * git index, not in `HEAD`, not a symlink, not a directory) whose `git hash-object` blob hash
 * exactly equals the regular-file blob hash at the same repo-relative path on `origin/HEAD`
 * (falling back to `origin/main` or `origin/master`).
 */
export function isMatchingOriginUntrackedRun(rawPath, baseDir, ctx) {
  if (!baseDir && !isAbsolute(expandEnvPrefix(rawPath, ctx))) return false;
  const entryPath = resolveEntryPath(rawPath, baseDir, ctx);
  let st;
  try {
    st = lstatSync(entryPath);
  } catch {
    return false;
  }
  // Reject symlinks, directories, FIFOs, etc. — must be a regular file.
  if (!st.isFile() || st.isSymbolicLink()) return false;

  const fileName = basename(entryPath);
  const parentDir = dirname(entryPath);
  if (!fileName.endsWith(".jsonl") || !isCheckRunsDir(parentDir)) return false;

  const topRes = ctx.git(parentDir, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
  if (!topRes || topRes.status !== 0) return false;
  const top = stripTrailingSlashes(resolveRealPath(topRes.stdout.trim(), "/", ctx.home));
  if (!top || !isWithinDir(entryPath, top)) return false;

  const relPath = relative(top, entryPath).split(sep).join("/");
  if (!relPath || relPath.startsWith("..")) return false;

  // Must not be tracked in the index.
  const indexRes = ctx.git(top, ["ls-files", "--error-unmatch", "--", relPath]);
  if (!indexRes || indexRes.status === 0) return false;

  // Must not exist in HEAD (e.g. a tracked file staged for deletion).
  const headRes = ctx.git(top, ["cat-file", "-e", `HEAD:${relPath}`]);
  if (!headRes || headRes.status === 0) return false;

  // Compute local blob hash.
  const hashRes = ctx.git(top, ["hash-object", "--", entryPath]);
  if (!hashRes || hashRes.status !== 0) return false;
  const localHash = hashRes.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(localHash)) return false;

  // Resolve origin ref: origin/HEAD, falling back to origin/main then origin/master.
  let originRef = null;
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const verifyRes = ctx.git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (verifyRes && verifyRes.status === 0) {
      originRef = ref;
      break;
    }
  }
  if (!originRef) return false;

  // Look up blob entry on originRef and confirm it is a regular file blob with matching hash.
  const treeRes = ctx.git(top, ["ls-tree", originRef, "--", relPath]);
  if (!treeRes || treeRes.status !== 0) return false;
  const line = treeRes.stdout.trim().split("\n")[0] ?? "";
  const match = /^(\d{6})\s+(\w+)\s+([0-9a-f]{40,64})\t/.exec(line);
  if (!match) return false;
  const [, mode, type, originHash] = match;
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) return false;

  return localHash.toLowerCase() === originHash.toLowerCase();
}

function buildContext({ home, env, tempRoots, projectDir, git = runGit } = {}) {
  const { home: effectiveHome, env: effectiveEnv } = resolveHomeAndEnv(home, env);
  const effectiveTempRoots = (tempRoots ?? defaultCheckRunTempRoots(effectiveEnv)).map((root) => {
    try {
      return stripTrailingSlashes(existsSync(root) ? realpathSync(root) : resolveRealPath(root, "/", effectiveHome));
    } catch {
      return stripTrailingSlashes(resolve(root));
    }
  });
  const rawProjectDir =
    projectDir !== undefined
      ? projectDir
      : (typeof effectiveEnv?.CLAUDE_PROJECT_DIR === "string" && effectiveEnv.CLAUDE_PROJECT_DIR.trim()
          ? effectiveEnv.CLAUDE_PROJECT_DIR.trim()
          : null);
  const resolvedProjectDir = rawProjectDir
    ? stripTrailingSlashes(resolveRealPath(rawProjectDir, "/", effectiveHome))
    : null;
  return {
    home: effectiveHome,
    env: effectiveEnv,
    tempRoots: effectiveTempRoots,
    projectDir: resolvedProjectDir,
    git,
  };
}

/**
 * Evaluates a file write/edit tool call against `.research/lab/checks/` protection.
 * Returns a human-readable deny reason string, or `undefined` when allowed.
 */
export function findCheckRunFileViolation(
  { toolName, filePath, cwd = process.cwd() } = {},
  options = {},
) {
  if (toolName !== undefined && !classifyCheckRunFileTool(toolName)) return undefined;
  if (typeof filePath !== "string" || !filePath.trim()) return undefined;

  const ctx = buildContext(options);
  const resolvedCwd = cwd ? resolveRealPath(cwd, "/", ctx.home) : resolveRealPath(process.cwd(), "/", ctx.home);
  const { entryPath, realPath } = resolveTargetPaths(filePath.trim(), resolvedCwd, ctx);

  if (!isCheckRunsPath(entryPath) && !isCheckRunsPath(realPath)) return undefined;
  if (isExemptScratchTarget(entryPath, realPath, ctx)) return undefined;

  return formatDeny(`${toolName || "file edit"} ${filePath}`);
}

const REDIRECT_SHELL_KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "do", "while", "until"]);
const MAX_REDIRECT_CANDIDATE_DIRS = 16;

function candidatesOfDirState(dir, dirs) {
  return dirs !== undefined ? dirs : [dir];
}

function simplifyDirCandidates(list) {
  const unique = [...new Set(list)];
  if (unique.length === 0) return { dir: undefined, dirs: undefined };
  if (unique.length === 1) return { dir: unique[0], dirs: undefined };
  if (unique.length > MAX_REDIRECT_CANDIDATE_DIRS) return { dir: undefined, dirs: undefined };
  return { dir: undefined, dirs: unique };
}

function parseDirCommandArgs(name, words) {
  const knownFlags = name === "cd" ? /^-[LPe@qs]+$/ : name === "pushd" ? /^-[LPqs]+$/ : /^-q$/;
  const args = [];
  let afterDash = false;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (!afterDash && word === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && word.startsWith("-") && word !== "-" && !/^-\d+$/.test(word)) {
      if (knownFlags.test(word)) continue;
      return { unknown: true, args: [] };
    }
    args.push({ word, afterDash });
  }
  return { unknown: false, args };
}

function unwrapCommandTokens(tokens) {
  let idx = 0;
  let setsCdpath = false;
  while (idx < tokens.length) {
    const { word, quoted } = tokens[idx];
    if (!quoted && REDIRECT_SHELL_KEYWORDS.has(word)) {
      idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      if (/^CDPATH=.+/.test(word)) setsCdpath = true;
      idx += 1;
      continue;
    }
    const lower = basename(word).toLowerCase();
    if (lower === "builtin") {
      idx += 1;
      if (tokens[idx]?.word === "--") idx += 1;
      continue;
    }
    if (lower === "time") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].word === "-p") idx += 1;
      continue;
    }
    if (lower === "command") {
      let j = idx + 1;
      let lookupOnly = false;
      while (j < tokens.length && tokens[j].word.startsWith("-") && tokens[j].word !== "--") {
        if (/[vV]/.test(tokens[j].word)) {
          lookupOnly = true;
          break;
        }
        j += 1;
      }
      if (lookupOnly) break;
      if (tokens[j]?.word === "--") j += 1;
      idx = j;
      continue;
    }
    break;
  }
  return { idx, setsCdpath };
}

const REDIRECT_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\n]*\])?\+?=/;
const MAX_REDIRECT_WRAPPER_STEPS = 32;
const REDIRECT_WRAPPERS = {
  arch: { valueExact: new Set(["-e", "-arch"]) },
  builtin: {},
  caffeinate: { valueShort: new Set(["t", "w"]) },
  doas: { valueShort: new Set(["u", "C"]) },
  env: {
    valueShort: new Set(["a", "u", "P", "S", "C"]),
    valueLong: new Set(["--argv0", "--unset", "--split-string", "--chdir"]),
    allowSingleDash: true,
  },
  exec: { valueShort: new Set(["a"]) },
  nice: { valueShort: new Set(["n"]), valueLong: new Set(["--adjustment"]) },
  "no-session-env": {},
  nocorrect: {},
  noglob: {},
  nohup: {},
  sshpass: { valueShort: new Set(["p", "f", "d", "P"]) },
  stdbuf: {
    valueShort: new Set(["i", "o", "e"]),
    valueLong: new Set(["--input", "--output", "--error"]),
  },
  sudo: {
    valueShort: new Set(["u", "g", "h", "p", "r", "t", "C", "D", "R", "T", "U"]),
    valueLong: new Set([
      "--user",
      "--group",
      "--host",
      "--prompt",
      "--role",
      "--type",
      "--close-from",
      "--chdir",
      "--chroot",
      "--command-timeout",
      "--other-user",
    ]),
  },
  time: {
    valueShort: new Set(["f", "o"]),
    valueLong: new Set(["--format", "--output"]),
  },
  timeout: {
    valueShort: new Set(["s", "k"]),
    valueLong: new Set(["--signal", "--kill-after"]),
  },
  xargs: {
    valueShort: new Set(["a", "d", "E", "I", "J", "L", "n", "P", "R", "S", "s"]),
    valueLong: new Set(["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars"]),
  },
  xcrun: { valueLong: new Set(["--sdk", "--toolchain"]) },
};

function splitEnvString(value) {
  const words = [];
  let word;
  let quote;
  const ESCAPES = { n: "\n", t: "\t", r: "\r", f: "\f", v: "\v", _: " " };
  for (let k = 0; k < value.length; k += 1) {
    const char = value[k];
    if (quote === undefined && /\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (quote === undefined && char === "#" && word === undefined) {
      break;
    } else if (char === quote) {
      quote = undefined;
    } else if (quote === undefined && (char === "'" || char === '"')) {
      quote = char;
      word ??= "";
    } else if (char === "\\" && k + 1 < value.length && (quote !== "'" || "\\'".includes(value[k + 1]))) {
      const next = value[++k];
      if (next === "c" && quote === undefined) break;
      if (next === "_" && quote === undefined) {
        if (word !== undefined) words.push(word);
        word = undefined;
      } else {
        word = (word ?? "") + (ESCAPES[next] ?? next);
      }
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

function skipWrapperOptions(
  argv,
  start,
  { valueExact = new Set(), valueShort = new Set(), valueLong = new Set(), allowSingleDash = false } = {},
) {
  const options = [];
  let i = start;
  while (i < argv.length && argv[i].startsWith("-")) {
    const word = argv[i];
    if (word === "-") {
      if (!allowSingleDash) break;
      i += 1;
      options.push(["-", undefined, i]);
      continue;
    }
    i += 1;
    if (word === "--") break;
    const equals = word.indexOf("=");
    if (word.startsWith("--") && equals !== -1) {
      options.push([word.slice(0, equals), word.slice(equals + 1), i]);
    } else if (valueExact.has(word) || (word.startsWith("--") && valueLong.has(word))) {
      const val = i < argv.length ? argv[i++] : undefined;
      options.push([word, val, i]);
    } else if (word.startsWith("--")) {
      options.push([word, undefined, i]);
    } else {
      for (let k = 1; k < word.length; k += 1) {
        const ch = word[k];
        const option = `-${ch}`;
        if (!valueShort.has(ch)) {
          options.push([option, undefined, i]);
          continue;
        }
        const val = k + 1 < word.length ? word.slice(k + 1) : (i < argv.length ? argv[i++] : undefined);
        options.push([option, val, i]);
        break;
      }
    }
  }
  return { next: i, options };
}

function findSubstitutionsInText(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
    } else if (text[i] === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      const inner = [];
      const arithEnd = arithmetic(text, i + 1, inner);
      if (arithEnd !== undefined) {
        if (inner.length > 0) found.push({ start: i, end: arithEnd, body: inner.join("\n") });
        i = arithEnd;
      } else {
        const { body, end } = substitution(text, i);
        found.push({ start: i, end, body });
        i = end;
      }
    } else if ((text[i] === "$" && text[i + 1] === "(") || text[i] === "`") {
      const { body, end } = substitution(text, i);
      found.push({ start: i, end, body });
      i = end;
    } else {
      i += 1;
    }
  }
  return found;
}

const PRINT_SIMPLE_ESCAPES = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
};

const SILENT_NO_STDIN_BUILTINS = new Set(["true", "false", ":"]);

function decodeEchoEscapeAt(str, i) {
  const next = str[i + 1];
  if (next === "c") {
    return { text: "", next: i + 2, stopped: true };
  }
  if (Object.hasOwn(PRINT_SIMPLE_ESCAPES, next)) {
    return { text: PRINT_SIMPLE_ESCAPES[next], next: i + 2, stopped: false };
  }
  if (next === "x") {
    const hex = /^[0-9a-fA-F]{1,2}/.exec(str.slice(i + 2));
    if (hex) {
      const code = parseInt(hex[0], 16);
      return {
        text: code === 0 ? "" : String.fromCharCode(code),
        next: i + 2 + hex[0].length,
        stopped: false,
      };
    }
  }
  if (next === "u" || next === "U") {
    const pattern = next === "u" ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/;
    const hex = pattern.exec(str.slice(i + 2));
    if (hex) {
      const cp = parseInt(hex[0], 16);
      if (cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return {
          text: cp === 0 ? "" : String.fromCodePoint(cp),
          next: i + 2 + hex[0].length,
          stopped: false,
        };
      }
    }
  }
  if (next === "0") {
    const oct = /^[0-7]{0,3}/.exec(str.slice(i + 2));
    const code = parseInt(oct[0] || "0", 8) & 0xff;
    return {
      text: code === 0 ? "" : String.fromCharCode(code),
      next: i + 2 + oct[0].length,
      stopped: false,
    };
  }
  return { text: "\\", next: i + 1, stopped: false };
}

function decodeEchoEscapes(str) {
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str[i] !== "\\" || i + 1 >= str.length) {
      out += str[i];
      i += 1;
      continue;
    }
    const decoded = decodeEchoEscapeAt(str, i);
    if (decoded.stopped) {
      return { text: out, stopped: true };
    }
    out += decoded.text;
    i = decoded.next;
  }
  return { text: out, stopped: false };
}

function dedupeCapped(items, limit = MAX_PIPE_VARIANTS) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function shortestPipeVariant(items) {
  let shortest = items[0];
  for (const item of items) {
    if (shortest === undefined || item.length < shortest.length) shortest = item;
  }
  return shortest;
}

function mergePipeVariants(primary, secondary) {
  const out = [];
  const seen = new Set();
  const push = (val) => {
    if (val === undefined || seen.has(val) || out.length >= MAX_PIPE_VARIANTS) return;
    seen.add(val);
    out.push(val);
  };
  push(primary[0]);
  push(shortestPipeVariant(secondary));
  push(secondary[0]);
  const maxLen = Math.max(primary.length, secondary.length);
  for (let k = 1; k < maxLen && out.length < MAX_PIPE_VARIANTS; k += 1) {
    push(primary[k]);
    push(secondary[k]);
  }
  return out;
}

function combinePipeOutputs(prefixes, suffixes) {
  if (suffixes.length === 0) return prefixes;
  const combined = [];
  const seen = new Set();
  const push = (val) => {
    if (seen.has(val) || combined.length >= MAX_PIPE_VARIANTS) return;
    seen.add(val);
    combined.push(val);
  };
  if (prefixes.length > 0 && suffixes.length > 0) {
    push(prefixes[0] + suffixes[0]);
    const minPre = shortestPipeVariant(prefixes);
    const minSuf = shortestPipeVariant(suffixes);
    if (minPre !== undefined && minSuf !== undefined) push(minPre + minSuf);
  }
  for (const pre of prefixes) {
    for (const suf of suffixes) {
      push(pre + suf);
      if (combined.length >= MAX_PIPE_VARIANTS) return combined;
    }
  }
  return combined;
}

function createPipeOutputTracker({ captureRoot = false } = {}) {
  const makeFrame = (kind, closeWord, inheritedStdin, subshellDepth, capturesStdout) => ({
    kind,
    closeWord,
    subshellDepth,
    capturesStdout,
    inheritedStdin,
    pipeline: [],
    outputs: [""],
    andOr: null,
    branches: [],
    condOutputs: [""],
    hasElse: false,
    hasWildcard: false,
    inArm: false,
    uncondFallthrough: null,
    fallthroughs: [],
  });

  const stack = [makeFrame("root", null, [], 0, captureRoot)];
  let subshellDepth = 0;

  const currentStdin = (frame = stack.at(-1)) => {
    let flowing = frame.inheritedStdin;
    for (const stage of frame.pipeline) {
      if (stage.ignoresStdin) {
        flowing = stage.scripts;
      } else if (stage.scripts.length > 0) {
        flowing = dedupeCapped([...flowing, ...stage.scripts]);
      }
    }
    return flowing;
  };

  const computePipelineStdout = (pipeline, seed = []) => {
    let out = seed;
    for (const stage of pipeline) {
      if (stage.ignoresStdin) {
        out = stage.scripts;
      } else if (stage.scripts.length > 0) {
        out = dedupeCapped([...out, ...stage.scripts]);
      }
    }
    return out;
  };

  const flushAndOr = (frame = stack.at(-1)) => {
    if (!frame?.andOr) return;
    frame.outputs = mergePipeVariants(frame.andOr.succ, frame.andOr.fail);
    frame.andOr = null;
  };

  const finishPipeline = (op) => {
    if (op === "|" || op === "|&") return;
    const frame = stack.at(-1);
    const isAndOr = op === "&&" || op === "||";
    if (frame.capturesStdout) {
      let nextOutputs = frame.outputs;
      if (frame.pipeline.length > 0) {
        const seed = frame.pipeline[0].forwardsStdin ? frame.inheritedStdin : [];
        const rawOut = computePipelineStdout(frame.pipeline, seed);
        if (rawOut.some((s) => s.length > 0)) {
          nextOutputs = combinePipeOutputs(frame.outputs, rawOut);
        }
      }
      if (frame.andOr === null) {
        if (isAndOr) {
          frame.andOr = { succ: nextOutputs, fail: nextOutputs, pendingOp: op };
          frame.outputs = nextOutputs;
        } else {
          frame.outputs = nextOutputs;
        }
      } else {
        if (frame.pipeline.length > 0) {
          if (frame.andOr.pendingOp === "&&") {
            frame.andOr.succ = nextOutputs;
            frame.andOr.fail = mergePipeVariants(frame.andOr.fail, nextOutputs);
          } else {
            frame.andOr.succ = mergePipeVariants(frame.andOr.succ, nextOutputs);
            frame.andOr.fail = nextOutputs;
          }
        }
        if (isAndOr) {
          frame.andOr.pendingOp = op;
          frame.outputs = op === "&&" ? frame.andOr.succ : frame.andOr.fail;
        } else {
          flushAndOr(frame);
        }
      }
    }
    frame.pipeline = [];
  };

  const pushBlock = (kind, closeWord) => {
    const parent = stack.at(-1);
    const inherited = currentStdin(parent);
    stack.push(makeFrame(kind, closeWord, inherited, subshellDepth, true));
  };

  const popBlock = (extraInputs = []) => {
    if (stack.length <= 1) return;
    const closed = stack.pop();
    flushAndOr(closed);
    let finalOutputs = closed.outputs;
    if (closed.kind === "if") {
      const branches = dedupeCapped([...closed.branches, ...closed.outputs]);
      finalOutputs = closed.hasElse ? branches : mergePipeVariants(branches, closed.condOutputs);
    } else if (closed.kind === "case") {
      const all = [...closed.branches];
      if (closed.inArm) all.push(...closed.outputs);
      if (closed.uncondFallthrough) all.push(...closed.uncondFallthrough);
      finalOutputs = !closed.hasWildcard || all.length === 0 ? mergePipeVariants(all, [""]) : dedupeCapped(all);
    } else if (closed.kind === "loop") {
      finalOutputs = mergePipeVariants(closed.outputs, [""]);
    }
    const hasOutput = finalOutputs.some((s) => s.length > 0);
    const blockScripts = dedupeCapped([
      ...(hasOutput ? finalOutputs : []),
      ...extraInputs.filter((s) => s.length > 0),
    ]);
    const parent = stack.at(-1);
    parent.pipeline.push({
      scripts: blockScripts,
      ignoresStdin: blockScripts.some((s) => s.length > 0),
      readsInputs: false,
    });
  };

  const onCaseEvent = (ev) => {
    const top = stack.at(-1);
    if (top?.kind !== "case") return;
    if (ev.kind === "armStart") {
      if (ev.wildcard) top.hasWildcard = true;
      const entry = ["", ...top.fallthroughs];
      if (top.uncondFallthrough) {
        entry.push(...top.uncondFallthrough);
        top.uncondFallthrough = null;
      }
      top.outputs = dedupeCapped(entry);
      top.andOr = null;
      top.inArm = true;
      top.pipeline = [];
    } else if (ev.kind === "armEnd") {
      flushAndOr(top);
      if (ev.op === ";;") {
        top.branches.push(...top.outputs);
      } else if (ev.op === ";&") {
        top.uncondFallthrough = [...top.outputs];
      } else {
        top.branches.push(...top.outputs);
        top.fallthroughs.push(...top.outputs);
      }
      top.outputs = [""];
      top.andOr = null;
      top.inArm = false;
      top.pipeline = [];
    }
  };

  const openSubshell = () => {
    subshellDepth += 1;
    pushBlock("(", ")");
  };

  const closeSubshell = () => {
    while (stack.length > 1 && stack.at(-1).subshellDepth === subshellDepth && stack.at(-1).kind !== "(") {
      popBlock();
    }
    if (stack.length > 1 && stack.at(-1).kind === "(") {
      popBlock();
    }
    subshellDepth = Math.max(0, subshellDepth - 1);
  };

  const onKeyword = (word, extraInputs = []) => {
    if (word === "{") {
      pushBlock("{", "}");
    } else if (word === "if") {
      pushBlock("if", "fi");
    } else if (word === "then") {
      const top = stack.at(-1);
      if (top?.kind === "if") {
        flushAndOr(top);
        top.condOutputs = [...top.outputs];
        top.pipeline = [];
      }
    } else if (word === "elif") {
      const top = stack.at(-1);
      if (top?.kind === "if") {
        flushAndOr(top);
        top.branches.push(...top.outputs);
        top.outputs = [...top.condOutputs];
        top.pipeline = [];
      }
    } else if (word === "else") {
      const top = stack.at(-1);
      if (top?.kind === "if") {
        flushAndOr(top);
        top.branches.push(...top.outputs);
        top.outputs = [...top.condOutputs];
        top.hasElse = true;
        top.pipeline = [];
      }
    } else if (word === "do") {
      const top = stack.at(-1);
      if (top?.kind === "loop") {
        flushAndOr(top);
        top.pipeline = [];
      }
    } else if (word === "for" || word === "while" || word === "until" || word === "select") {
      pushBlock("loop", "done");
    } else if (word === "case") {
      pushBlock("case", "esac");
    } else if (word === "}" || word === "fi" || word === "done" || word === "esac") {
      if (
        stack.length > 1 &&
        stack.at(-1).closeWord === word &&
        stack.at(-1).subshellDepth === subshellDepth
      ) {
        popBlock(extraInputs);
        return true;
      }
    }
    return false;
  };

  const pushStage = (stage) => {
    stack.at(-1).pipeline.push(stage);
  };

  const finalizeRootOutputs = () => {
    while (stack.length > 1) popBlock();
    const root = stack[0];
    if (root.pipeline.length > 0) finishPipeline(undefined);
    flushAndOr(root);
    return root.outputs;
  };

  return {
    currentStdin,
    finishPipeline,
    onCaseEvent,
    openSubshell,
    closeSubshell,
    onKeyword,
    pushStage,
    finalizeRootOutputs,
  };
}

function isTrailingSubshellInputCmd(commands, cmdIdx, closeOp, closeIndex, totalCloses) {
  return (
    closeOp === ")" &&
    closeIndex === totalCloses - 1 &&
    cmdIdx + 1 < commands.length &&
    commands[cmdIdx + 1].argv.length === 0 &&
    commands[cmdIdx + 1].inputs.length > 0 &&
    commands[cmdIdx + 1].opens === 0
  );
}

function extractInputRedirectProcessSubs(source, cmd, ctx, depth) {
  if (!cmd.processSubs?.length || !cmd.processSubSpans?.length) return [];
  const variants = [];
  for (let idx = 0; idx < cmd.processSubs.length; idx += 1) {
    const span = cmd.processSubSpans[idx];
    if (!span || span.start < 2) continue;
    const openPos = span.start - 2;
    if (source[openPos] !== "<" || source[openPos + 1] !== "(") continue;
    let q = openPos - 1;
    while (q >= 0 && (source[q] === " " || source[q] === "\t")) q -= 1;
    if (q >= 0 && source[q] === "<" && source[q - 1] !== "<") {
      variants.push(...extractScriptPrintedVariants(cmd.processSubs[idx], ctx, depth + 1));
    }
  }
  return dedupeCapped(variants);
}

function recordPipeStage(pipeTracker, unwrapped, printedVariants, cmdInputs, tokens) {
  if (printedVariants !== null) {
    pipeTracker.pushStage({
      scripts: printedVariants,
      ignoresStdin: true,
      readsInputs: false,
    });
  } else if (unwrapped.readsInputs) {
    pipeTracker.pushStage({
      scripts: [],
      ignoresStdin: true,
      readsInputs: true,
    });
  } else if (cmdInputs.length > 0 || tokens.length > 0) {
    const cmdName = unwrapped.words.length > 0 ? basename(unwrapped.words[0]).toLowerCase() : "";
    if (!unwrapped.inXargs && SILENT_NO_STDIN_BUILTINS.has(cmdName)) {
      pipeTracker.pushStage({
        scripts: [],
        ignoresStdin: true,
        readsInputs: false,
      });
    } else {
      pipeTracker.pushStage({
        scripts: cmdInputs,
        ignoresStdin: false,
        readsInputs: false,
        forwardsStdin: !unwrapped.inXargs && REDIRECT_STDIN_FORWARDERS.has(cmdName),
      });
    }
  }
}

function renderPrintVariants(name, rawArgs) {
  if (name === "echo") {
    let idx = 0;
    let noNewline = false;
    let interpretEscapes;
    while (idx < rawArgs.length && /^-[neE]+$/.test(rawArgs[idx])) {
      for (const flag of rawArgs[idx].slice(1)) {
        if (flag === "n") noNewline = true;
        else if (flag === "e") interpretEscapes = true;
        else if (flag === "E") interpretEscapes = false;
      }
      idx += 1;
    }
    const raw = rawArgs.slice(idx).join(" ") + (noNewline ? "" : "\n");
    if (interpretEscapes === true) {
      return [decodeEchoEscapes(raw).text];
    }
    if (interpretEscapes === false) {
      return [raw];
    }
    const decoded = decodeEchoEscapes(raw).text;
    return decoded !== raw ? [raw, decoded] : [raw];
  }
  // printf
  const formatted = formatPrintf(rawArgs);
  return formatted ? [formatted] : [];
}

function extractScriptPrintedVariants(script, ctx, depth, { stripTrailingNewlines = false } = {}) {
  if (depth > MAX_REDIRECT_DEPTH || typeof script !== "string" || !script) return [];
  const pipeTracker = createPipeOutputTracker({ captureRoot: true });
  try {
    const { commands } = parseScript(script);
    for (let cmdIdx = 0; cmdIdx < commands.length; cmdIdx += 1) {
      const cmd = commands[cmdIdx];
      if (cmd.caseEvents) {
        for (const ev of cmd.caseEvents) pipeTracker.onCaseEvent(ev);
      }
      for (let k = 0; k < cmd.opens; k += 1) pipeTracker.openSubshell();
      const tokens = cmd.argv.map((word, k) => ({ word, quoted: Boolean(cmd.quoted?.[k]) }));
      const inputProcSubs = extractInputRedirectProcessSubs(script, cmd, ctx, depth);
      const cmdInputs =
        inputProcSubs.length > 0 ? [...new Set([...cmd.inputs, ...inputProcSubs])] : cmd.inputs;
      let closedCompound = false;
      for (const tok of tokens) {
        if (!tok.quoted && TRACKED_COMPOUND_KEYWORDS.has(tok.word)) {
          if (pipeTracker.onKeyword(tok.word, cmdInputs)) closedCompound = true;
          if (!REDIRECT_SHELL_KEYWORDS.has(tok.word)) break;
        } else if (tok.quoted || !REDIRECT_SHELL_KEYWORDS.has(tok.word)) {
          break;
        }
      }
      if (!closedCompound) {
        const unwrapped = unwrapRedirectCommand(tokens, [undefined], undefined, ctx, depth + 1);
        const printedVariants = unwrapped.inXargs
          ? null
          : extractPrintedVariants(unwrapped.words, ctx, depth + 1);
        recordPipeStage(pipeTracker, unwrapped, printedVariants, cmdInputs, tokens);
      }
      const selfOp = cmd.closes > 0 ? cmd.closeOps?.[0] : cmd.next;
      pipeTracker.finishPipeline(selfOp);
      for (let k = 0; k < cmd.closes; k += 1) {
        pipeTracker.closeSubshell();
        const closeOp = k + 1 < cmd.closes ? cmd.closeOps?.[k + 1] : cmd.next;
        if (!isTrailingSubshellInputCmd(commands, cmdIdx, closeOp, k, cmd.closes)) {
          pipeTracker.finishPipeline(closeOp);
        }
      }
    }
  } catch {
    return [];
  }
  const nonEmpty = pipeTracker.finalizeRootOutputs().filter((s) => s.length > 0);
  if (!stripTrailingNewlines) return nonEmpty;
  return dedupeCapped(nonEmpty.map((s) => s.replace(/\n+$/, "")));
}

function extractPrintedVariants(words, ctx, depth = 0) {
  if (!words || words.length === 0 || depth > MAX_REDIRECT_DEPTH) return null;
  const rawName = basename(words[0]).toLowerCase();
  const name =
    rawName === "gecho" ? "echo" : rawName === "gprintf" ? "printf" : rawName;
  if (name !== "echo" && name !== "printf") return null;

  const rawArgs = words.slice(1);
  const variants = renderPrintVariants(name, rawArgs);

  const hasSubst = rawArgs.some((w) => findSubstitutionsInText(w).length > 0);
  if (hasSubst) {
    let expandedArgLists = [[]];
    for (const word of rawArgs) {
      const subs = findSubstitutionsInText(word);
      if (subs.length === 0) {
        expandedArgLists = expandedArgLists.map((list) => [...list, word]);
        continue;
      }
      let wordVariants = [""];
      let last = 0;
      for (const { start, end, body } of subs) {
        const prefix = word.slice(last, start);
        if (prefix) wordVariants = wordVariants.map((v) => v + prefix);
        const innerVariants = extractScriptPrintedVariants(body, ctx, depth + 1, {
          stripTrailingNewlines: true,
        });
        wordVariants = combinePipeOutputs(wordVariants, innerVariants.length > 0 ? innerVariants : [""]);
        last = end;
      }
      const suffix = word.slice(last);
      if (suffix) wordVariants = wordVariants.map((v) => v + suffix);
      const nextLists = [];
      for (const list of expandedArgLists) {
        for (const wv of wordVariants) {
          nextLists.push([...list, wv]);
          if (nextLists.length >= MAX_PIPE_VARIANTS) break;
        }
        if (nextLists.length >= MAX_PIPE_VARIANTS) break;
      }
      expandedArgLists = nextLists;
    }
    for (const expandedArgs of expandedArgLists) {
      variants.push(...renderPrintVariants(name, expandedArgs));
    }
  }

  return dedupeCapped(variants);
}

function parseRedirectShellInvocation(words) {
  const name = basename(words[0]).toLowerCase();
  if (!FIND_EXEC_SHELLS.has(name)) return null;

  if (name === "fish") {
    const scripts = [];
    let hasCommand = false;
    let i = 1;
    while (i < words.length) {
      const word = words[i];
      if (word === "--") {
        i += 1;
        break;
      }
      if (word === "-" || !word.startsWith("-")) break;
      i += 1;
      if (word.startsWith("--")) {
        const eq = word.indexOf("=");
        const opt = eq === -1 ? word : word.slice(0, eq);
        if (!REDIRECT_FISH_VALUE_OPTIONS.has(opt)) continue;
        const val = eq === -1 ? words[i++] : word.slice(eq + 1);
        if (opt === "--command") {
          hasCommand = true;
          if (val !== undefined) scripts.push(val);
        } else if (opt === "--init-command" && val !== undefined) {
          scripts.push(val);
        }
      } else {
        for (let k = 1; k < word.length; k += 1) {
          const opt = `-${word[k]}`;
          if (!REDIRECT_FISH_VALUE_OPTIONS.has(opt)) continue;
          const val = k + 1 < word.length ? word.slice(k + 1) : words[i++];
          if (opt === "-c") {
            hasCommand = true;
            if (val !== undefined) scripts.push(val);
          } else if (opt === "-C" && val !== undefined) {
            scripts.push(val);
          }
          break;
        }
      }
    }
    const operand = i < words.length ? words[i] : undefined;
    return {
      scripts,
      readsStdin: !hasCommand && (operand === undefined || REDIRECT_STDIN_PATHS.has(operand)),
      scriptOperand: !hasCommand ? operand : undefined,
    };
  }

  const getoptO = name === "zsh" || name === "ksh";
  let hasC = false;
  let hasS = false;
  let i = 1;
  while (i < words.length) {
    const word = words[i];
    if (word === "--" || word === "-") {
      i += 1;
      break;
    }
    if (!word.startsWith("-") && !word.startsWith("+")) break;
    i += 1;
    if (word.startsWith("--")) {
      if (REDIRECT_SHELL_LONG_VALUE_OPTIONS.has(word)) i += 1;
      continue;
    }
    if (word.length === 1) continue;
    for (let k = 1; k < word.length; k += 1) {
      const ch = word[k];
      if (getoptO && ch === "o") {
        if (k + 1 === word.length) i += 1;
        break;
      }
      if (!getoptO && (ch === "o" || ch === "O")) {
        i += 1;
      } else if (ch === "c") {
        hasC = true;
      } else if (ch === "s") {
        hasS = true;
      }
    }
  }
  const operand = i < words.length ? words[i] : undefined;
  return {
    scripts: hasC && operand !== undefined ? [operand] : [],
    readsStdin:
      !hasC &&
      (hasS || operand === undefined || operand === "/dev/stdin" || operand === "/dev/fd/0"),
    scriptOperand: !hasC && !hasS ? operand : undefined,
  };
}

/**
 * Unwraps leading shell keywords, assignments, and command wrappers (including chdir-capable
 * wrappers like `env -C/--chdir`, `env -S/--split-string`, `sudo -D/--chdir`, `chroot`, as well
 * as `nice`, `timeout`, `nohup`, `doas`, `stdbuf`, `watch`, `xargs`, `flock`, `su`, `runuser`,
 * `busybox`, `coreutils`, GNU `g*` wrappers, etc.) to extract any nested inline-shell, `eval`,
 * wrapper-embedded, or stdin-fed redirect scripts along with their effective working directories.
 */
function unwrapRedirectCommand(tokens, initialDirs, initialLastKnown, ctx, depth = 0) {
  let argv = tokens.map((t) => t.word);
  let quoted = tokens.map((t) => t.quoted);
  let dirs = [...initialDirs];
  let lastKnownDir = initialLastKnown;
  let envBaseDirs = null;
  let replace;
  let inXargs = false;
  let inExternalWrapper = false;
  let allowAssignments = true;
  let readsInputs = false;
  const scripts = [];

  const fill = (word) => (replace !== undefined ? word.replaceAll(replace, "${xargs}") : word);

  const updateDirs = (nextDirs) => {
    dirs = nextDirs;
    const known = dirs.find((d) => d !== undefined);
    if (known !== undefined) lastKnownDir = known;
  };

  const moveDirs = (baseDirs, rawTarget) => {
    if (rawTarget === undefined) return [undefined];
    const filled = fill(rawTarget);
    if (filled === "") return [...baseDirs];
    const expanded = expandEnvPrefix(filled, ctx);
    if (expands(expanded) || GLOB.test(expanded) || expanded.startsWith("~")) {
      return [undefined];
    }
    if (isAbsolute(expanded)) return [resolve(expanded)];
    const moved = baseDirs.map((base) => (base !== undefined ? resolve(base, expanded) : undefined));
    const unique = [...new Set(moved)];
    if (unique.length === 0 || unique.length > MAX_REDIRECT_CANDIDATE_DIRS) return [undefined];
    return unique;
  };

  let i = 0;
  let steps = 0;
  while (i < argv.length && steps < MAX_REDIRECT_WRAPPER_STEPS) {
    steps += 1;
    const word = argv[i];
    if (!inExternalWrapper && !quoted[i] && REDIRECT_SHELL_KEYWORDS.has(word)) {
      i += 1;
      continue;
    }
    if (allowAssignments && (!quoted[i] || inExternalWrapper) && REDIRECT_ASSIGNMENT_RE.test(word)) {
      i += 1;
      continue;
    }
    const lower = basename(word).toLowerCase();
    if (!inExternalWrapper && !quoted[i] && lower === "coproc") {
      i += argv[i + 2] === "{" ? 2 : 1;
      continue;
    }
    if (lower === "ssh") {
      return { scripts, dirs, lastKnownDir, readsInputs: false, words: [], inXargs };
    }
    if (lower === "command") {
      let j = i + 1;
      let lookupOnly = false;
      while (j < argv.length && argv[j].startsWith("-") && argv[j] !== "--") {
        if (/[vV]/.test(argv[j])) {
          lookupOnly = true;
          break;
        }
        j += 1;
      }
      if (lookupOnly) return { scripts, dirs, lastKnownDir, readsInputs: false, words: [], inXargs };
      if (argv[j] === "--") j += 1;
      i = j;
      continue;
    }
    if (lower === "watch") {
      const { next, options } = skipWrapperOptions(argv, i + 1, {
        valueShort: new Set(["n", "q"]),
        valueLong: new Set(["--interval", "--equexit"]),
      });
      const isExec = options.some(([opt]) => opt === "-x" || opt === "--exec");
      const rest = argv.slice(next);
      if (rest.length === 0) break;
      if (isExec) {
        argv = rest;
        quoted = argv.map(() => false);
        i = 0;
        inExternalWrapper = true;
        allowAssignments = false;
        continue;
      }
      scripts.push({ script: fill(rest.join(" ")), dirs: [...dirs], lastKnownDir });
      return { scripts, dirs, lastKnownDir, readsInputs: false, words: [], inXargs };
    }
    if (FIND_EXEC_GNU_WRAPPERS.has(lower)) {
      argv = [lower.slice(1), ...argv.slice(i + 1)];
      quoted = [false, ...quoted.slice(i + 1)];
      i = 0;
      inExternalWrapper = true;
      continue;
    }
    if (Object.hasOwn(REDIRECT_WRAPPERS, lower)) {
      const { next, options } = skipWrapperOptions(argv, i + 1, REDIRECT_WRAPPERS[lower]);
      if (lower === "env") {
        const base = envBaseDirs ?? dirs;
        const split = options.find(([opt]) => opt === "-S" || opt === "--split-string");
        for (const entry of options) {
          const [opt, val] = entry;
          if (opt === "-C" || opt === "--chdir") {
            updateDirs(moveDirs(base, val));
          }
          if (entry === split) break;
        }
        if (split !== undefined) {
          const [, val = "", end] = split;
          argv = [argv[i], ...splitEnvString(fill(val)), ...argv.slice(end)];
          quoted = argv.map(() => false);
          envBaseDirs = base;
          i = 0;
          inExternalWrapper = true;
          allowAssignments = true;
          continue;
        }
        envBaseDirs = null;
        i = next;
        inExternalWrapper = true;
        allowAssignments = true;
        continue;
      }
      if (lower === "sudo") {
        const base = dirs;
        for (const [opt, val] of options) {
          if (opt === "-D" || opt === "--chdir") {
            updateDirs(moveDirs(base, val));
          }
        }
        i = next;
        inExternalWrapper = true;
        allowAssignments = true;
        if (
          !inXargs &&
          i >= argv.length &&
          options.some(([opt]) => opt === "-s" || opt === "--shell" || opt === "-i" || opt === "--login")
        ) {
          readsInputs = true;
        }
        continue;
      }
      if (lower === "timeout") {
        i = next + 1;
        inExternalWrapper = true;
        allowAssignments = false;
        continue;
      }
      if (lower === "xargs") {
        inXargs = true;
        for (const [opt, val] of options) {
          if (opt === "-I" || opt === "-J" || opt === "--replace") replace = val || "{}";
          else if (opt === "-i") replace = "{}";
        }
        i = next;
        inExternalWrapper = true;
        allowAssignments = false;
        continue;
      }
      i = next;
      if (lower !== "builtin" && lower !== "time" && lower !== "nocorrect" && lower !== "noglob") {
        inExternalWrapper = true;
      }
      allowAssignments = !inExternalWrapper || lower === "no-session-env" || lower === "time";
      continue;
    }
    if (lower === "chroot") {
      const { rest } = skipLeadingOptions(argv.slice(i + 1), {
        valueLong: new Set(["--userspec", "--groups"]),
      });
      if (rest.length < 2) break;
      updateDirs(moveDirs(dirs, rest[0]));
      argv = rest.slice(1);
      quoted = argv.map(() => false);
      i = 0;
      inExternalWrapper = true;
      allowAssignments = false;
      continue;
    }
    const extra = unwrapExtraFindExecWrapper(lower, argv.slice(i + 1));
    if (extra) {
      if (extra.script !== undefined) {
        scripts.push({ script: fill(extra.script), dirs: [...dirs], lastKnownDir });
        return { scripts, dirs, lastKnownDir, readsInputs: false, words: [], inXargs };
      }
      if (extra.argv && extra.argv.length > 0) {
        argv = extra.argv;
        quoted = argv.map(() => false);
        i = 0;
        inExternalWrapper = true;
        allowAssignments = false;
        continue;
      }
    }
    break;
  }

  let words = [];
  if (i < argv.length) {
    const innerArgv = argv.slice(i).map(fill);
    words = innerArgv;
    const name = basename(innerArgv[0]).toLowerCase();
    if (FIND_EXEC_SHELLS.has(name)) {
      const parsed = parseRedirectShellInvocation(innerArgv);
      if (parsed) {
        if (!inXargs && parsed.readsStdin) readsInputs = true;
        for (const script of parsed.scripts) {
          if (!script) continue;
          scripts.push({ script, dirs: [...dirs], lastKnownDir });
        }
        if (parsed.scriptOperand && /^[<=]\(.*\)$/s.test(parsed.scriptOperand)) {
          for (const script of extractScriptPrintedVariants(parsed.scriptOperand.slice(2, -1), ctx, depth + 1)) {
            scripts.push({ script, dirs: [...dirs], lastKnownDir });
          }
        }
      }
    } else if (innerArgv[0] === "source" || innerArgv[0] === ".") {
      const target = innerArgv[1] === "--" ? innerArgv[2] : innerArgv[1];
      if (!inXargs && target !== undefined && REDIRECT_STDIN_PATHS.has(target)) {
        readsInputs = true;
      } else if (target !== undefined && /^[<=]\(.*\)$/s.test(target)) {
        for (const script of extractScriptPrintedVariants(target.slice(2, -1), ctx, depth + 1)) {
          scripts.push({ script, dirs: [...dirs], lastKnownDir });
        }
      }
    } else if (name === "su" || name === "runuser") {
      if (!inXargs) readsInputs = true;
    } else if (name === "eval") {
      const evalWords =
        innerArgv[1] === "--" || innerArgv[1] === "-" ? innerArgv.slice(2) : innerArgv.slice(1);
      if (evalWords.length > 0) {
        scripts.push({ script: evalWords.join(" "), dirs: [...dirs], lastKnownDir });
      }
    }
  }

  return { scripts, dirs, lastKnownDir, readsInputs, words, inXargs };
}

function createRedirectDirTracker(initialCwd, ctx) {
  let dir = initialCwd;
  let dirs;
  let prevDir;
  let prevDirs;
  let dirStack = [];
  let lastKnownDir = initialCwd;
  const ifStack = [];
  const groupStack = [];
  const subshellStack = [];
  let inPipeline = false;
  let listStartSnap = null;
  let pendingCompound = null;
  let andOr = null;
  let pendingNegated = false;
  let lastListSucc = null;
  let lastListFail = null;

  const cloneEntry = (entry) => ({ dir: entry.dir, dirs: entry.dirs ? [...entry.dirs] : undefined });

  const snapshot = () => ({
    dir,
    dirs: dirs ? [...dirs] : undefined,
    prevDir,
    prevDirs: prevDirs ? [...prevDirs] : undefined,
    dirStack: dirStack.map(cloneEntry),
    lastKnownDir,
  });

  const recordLastKnown = () => {
    const known = candidatesOfDirState(dir, dirs).find((d) => d !== undefined);
    if (known !== undefined) lastKnownDir = known;
  };

  const stacksEqual = (a, b) => {
    if (a.length !== b.length) return false;
    for (let k = 0; k < a.length; k += 1) {
      const ca = candidatesOfDirState(a[k].dir, a[k].dirs);
      const cb = candidatesOfDirState(b[k].dir, b[k].dirs);
      if (ca.length !== cb.length) return false;
      for (let m = 0; m < ca.length; m += 1) {
        if (ca[m] !== cb[m]) return false;
      }
    }
    return true;
  };

  const mergeSnaps = (snaps) => {
    const valid = snaps.filter(Boolean);
    if (valid.length === 0) return null;
    if (valid.length === 1) {
      const s = valid[0];
      return {
        dir: s.dir,
        dirs: s.dirs ? [...s.dirs] : undefined,
        prevDir: s.prevDir,
        prevDirs: s.prevDirs ? [...s.prevDirs] : undefined,
        dirStack: s.dirStack.map(cloneEntry),
        lastKnownDir: s.lastKnownDir,
      };
    }
    const { dir: mergedDir, dirs: mergedDirs } = simplifyDirCandidates(
      valid.flatMap((s) => candidatesOfDirState(s.dir, s.dirs)),
    );
    const { dir: mergedPrevDir, dirs: mergedPrevDirs } = simplifyDirCandidates(
      valid.flatMap((s) => candidatesOfDirState(s.prevDir, s.prevDirs)),
    );
    let mergedStack;
    if (valid.every((s) => stacksEqual(s.dirStack, valid[0].dirStack))) {
      mergedStack = valid[0].dirStack.map(cloneEntry);
    } else if (valid.some((s) => s.dirStack.length > 0)) {
      mergedStack = [
        simplifyDirCandidates([
          ...valid.flatMap((s) => s.dirStack.flatMap((entry) => candidatesOfDirState(entry.dir, entry.dirs))),
          undefined,
        ]),
      ];
    } else {
      mergedStack = [];
    }
    const known = valid.find((s) => s.lastKnownDir !== undefined)?.lastKnownDir;
    return {
      dir: mergedDir,
      dirs: mergedDirs,
      prevDir: mergedPrevDir,
      prevDirs: mergedPrevDirs,
      dirStack: mergedStack,
      lastKnownDir: known,
    };
  };

  const restoreMerged = (snaps) => {
    const merged = mergeSnaps(snaps);
    if (!merged) return;
    dir = merged.dir;
    dirs = merged.dirs ? [...merged.dirs] : undefined;
    prevDir = merged.prevDir;
    prevDirs = merged.prevDirs ? [...merged.prevDirs] : undefined;
    dirStack = merged.dirStack.map(cloneEntry);
    if (merged.lastKnownDir !== undefined) lastKnownDir = merged.lastKnownDir;
  };

  const flushAndOr = () => {
    if (!andOr) return;
    lastListSucc = andOr.succ;
    lastListFail = andOr.anyFail;
    restoreMerged([andOr.succ, andOr.condFail]);
    andOr = null;
  };

  const applyListOutcome = (pSucc, pCondFail, pAnyFail, terminator, negated) => {
    const outSucc = negated ? pAnyFail : pSucc;
    const outAnyFail = negated ? pSucc : pAnyFail;
    const outCondFail = negated ? pSucc : pCondFail;
    const isAndOr = terminator === "&&" || terminator === "||";

    if (andOr === null) {
      if (isAndOr) {
        andOr = { succ: outSucc, condFail: outCondFail, anyFail: outAnyFail, pendingOp: terminator };
        restoreMerged([terminator === "&&" ? andOr.succ : andOr.anyFail]);
      } else {
        lastListSucc = outSucc;
        lastListFail = outAnyFail;
        if (negated) restoreMerged([outSucc, outCondFail]);
      }
      return;
    }

    if (andOr.pendingOp === "&&") {
      andOr.succ = outSucc;
      andOr.condFail = mergeSnaps([andOr.condFail, outCondFail]);
      andOr.anyFail = mergeSnaps([andOr.anyFail, outAnyFail]);
    } else if (andOr.pendingOp === "||") {
      andOr.succ = mergeSnaps([andOr.succ, outSucc]);
      andOr.condFail = outCondFail ?? outAnyFail;
      andOr.anyFail = outAnyFail;
    } else {
      andOr = { succ: outSucc, condFail: outCondFail, anyFail: outAnyFail, pendingOp: null };
    }

    if (isAndOr) {
      andOr.pendingOp = terminator;
      restoreMerged([terminator === "&&" ? andOr.succ : andOr.anyFail]);
    } else {
      flushAndOr();
    }
  };

  const moveDir = (baseDir, baseDirs, rawTarget) => {
    if (rawTarget === undefined || rawTarget === "~") {
      return { dir: ctx.home, dirs: undefined };
    }
    if (rawTarget === "") {
      return { dir: baseDir, dirs: baseDirs ? [...baseDirs] : undefined };
    }
    const expanded = expandEnvPrefix(rawTarget, ctx);
    if (expanded === "-" || expands(expanded) || GLOB.test(expanded) || expanded.startsWith("~")) {
      return { dir: undefined, dirs: undefined };
    }
    if (isAbsolute(expanded)) {
      return { dir: resolve(expanded), dirs: undefined };
    }
    return simplifyDirCandidates(
      candidatesOfDirState(baseDir, baseDirs).map((base) => (base !== undefined ? resolve(base, expanded) : undefined)),
    );
  };

  const onKeyword = (word) => {
    if (word === "!") {
      pendingNegated = !pendingNegated;
      return;
    }
    if (word === "if") {
      ifStack.push({
        before: snapshot(),
        condAfter: null,
        condFail: null,
        branches: [],
        branchFails: [],
        hasElse: false,
        inPipeline,
        outerListStartSnap: listStartSnap,
        outerAndOr: andOr,
        outerNegated: pendingNegated,
      });
      inPipeline = false;
      listStartSnap = null;
      andOr = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "then") {
      flushAndOr();
      const top = ifStack.at(-1);
      if (top) {
        if (lastListSucc) restoreMerged([lastListSucc]);
        top.condAfter = snapshot();
        top.condFail = lastListFail ?? top.condAfter;
      }
      inPipeline = false;
      listStartSnap = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "elif") {
      flushAndOr();
      const top = ifStack.at(-1);
      if (top) {
        top.branches.push(snapshot());
        if (lastListFail) top.branchFails.push(lastListFail);
        restoreMerged([top.before, top.condFail ?? top.condAfter]);
        top.condAfter = null;
        top.condFail = null;
      }
      inPipeline = false;
      listStartSnap = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "else") {
      flushAndOr();
      const top = ifStack.at(-1);
      if (top) {
        top.branches.push(snapshot());
        if (lastListFail) top.branchFails.push(lastListFail);
        top.hasElse = true;
        restoreMerged([top.before, top.condFail ?? top.condAfter]);
      }
      inPipeline = false;
      listStartSnap = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "fi") {
      flushAndOr();
      const top = ifStack.pop();
      if (top) {
        const all = [...top.branches, snapshot()];
        if (!top.hasElse) {
          all.push(top.before);
          if (top.condFail) all.push(top.condFail);
          else if (top.condAfter) all.push(top.condAfter);
        }
        const failSnap = mergeSnaps([top.before, ...top.branchFails, lastListFail]);
        restoreMerged(all);
        pendingCompound = { before: top.before, failSnap, inPipeline: top.inPipeline, negated: top.outerNegated };
        listStartSnap = top.outerListStartSnap;
        andOr = top.outerAndOr;
        pendingNegated = false;
      }
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "{") {
      groupStack.push({
        closeWord: "}",
        kind: "brace",
        before: snapshot(),
        inPipeline,
        outerListStartSnap: listStartSnap,
        outerAndOr: andOr,
        outerNegated: pendingNegated,
      });
      inPipeline = false;
      listStartSnap = null;
      andOr = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "for" || word === "while" || word === "until" || word === "select") {
      groupStack.push({
        closeWord: "done",
        kind: "loop",
        loopKind: word,
        before: snapshot(),
        condExit: null,
        inPipeline,
        outerListStartSnap: listStartSnap,
        outerAndOr: andOr,
        outerNegated: pendingNegated,
      });
      inPipeline = false;
      listStartSnap = null;
      andOr = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "do") {
      flushAndOr();
      const top = groupStack.at(-1);
      if (top?.kind === "loop") {
        if (top.loopKind === "while") {
          top.condExit = lastListFail ?? snapshot();
          if (lastListSucc) restoreMerged([lastListSucc]);
        } else if (top.loopKind === "until") {
          top.condExit = lastListSucc ?? snapshot();
          if (lastListFail) restoreMerged([lastListFail]);
        } else {
          top.condExit = snapshot();
        }
      }
      inPipeline = false;
      listStartSnap = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "case") {
      groupStack.push({
        closeWord: "esac",
        kind: "case",
        before: snapshot(),
        exits: [],
        failExits: [],
        fallthroughs: [],
        uncondFallthrough: null,
        uncondFallthroughFail: null,
        inArm: false,
        hasWildcard: false,
        inPipeline,
        outerListStartSnap: listStartSnap,
        outerAndOr: andOr,
        outerNegated: pendingNegated,
      });
      inPipeline = false;
      listStartSnap = null;
      andOr = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    } else if (word === "}" || word === "done" || word === "esac") {
      flushAndOr();
      if (groupStack.at(-1)?.closeWord === word) {
        const top = groupStack.pop();
        let failSnap;
        if (top.kind === "case") {
          if (top.inArm) {
            const armSnap = snapshot();
            top.exits.push(armSnap);
            top.failExits.push(lastListFail ? mergeSnaps([armSnap, lastListFail]) : armSnap);
          }
          if (top.uncondFallthrough) {
            top.exits.push(top.uncondFallthrough);
            top.failExits.push(top.uncondFallthroughFail ?? top.uncondFallthrough);
          }
          if (!top.hasWildcard || top.exits.length === 0) top.exits.push(top.before);
          restoreMerged(top.exits);
          failSnap = mergeSnaps([top.before, ...top.failExits]);
        } else if (top.kind === "loop") {
          const afterBody = snapshot();
          restoreMerged([top.before, top.condExit, afterBody]);
          failSnap = mergeSnaps([top.before, top.condExit, lastListFail, afterBody]);
        } else {
          failSnap = mergeSnaps([top.before, lastListFail]);
        }
        pendingCompound = { before: top.before, failSnap, inPipeline: top.inPipeline, negated: top.outerNegated };
        listStartSnap = top.outerListStartSnap;
        andOr = top.outerAndOr;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      }
    }
  };

  const onCaseArmStart = (isWildcard) => {
    const top = groupStack.at(-1);
    if (!top || top.kind !== "case") return;
    if (isWildcard) top.hasWildcard = true;
    const entrySnaps = [top.before, ...top.fallthroughs];
    if (top.uncondFallthrough) {
      entrySnaps.push(top.uncondFallthrough);
      top.uncondFallthrough = null;
      top.uncondFallthroughFail = null;
    }
    restoreMerged(entrySnaps);
    top.inArm = true;
    inPipeline = false;
    listStartSnap = null;
    andOr = null;
    pendingNegated = false;
    lastListSucc = null;
    lastListFail = null;
  };

  const onCaseArmEnd = (op) => {
    flushAndOr();
    const top = groupStack.at(-1);
    if (!top || top.kind !== "case") return;
    const armSnap = snapshot();
    const armFailSnap = lastListFail ? mergeSnaps([armSnap, lastListFail]) : armSnap;
    if (op === ";;") {
      top.exits.push(armSnap);
      top.failExits.push(armFailSnap);
    } else if (op === ";&") {
      top.uncondFallthrough = armSnap;
      top.uncondFallthroughFail = armFailSnap;
    } else {
      top.exits.push(armSnap);
      top.failExits.push(armFailSnap);
      top.fallthroughs.push(armSnap);
    }
    top.inArm = false;
    restoreMerged([top.before]);
    inPipeline = false;
    listStartSnap = null;
    andOr = null;
    pendingNegated = false;
    lastListSucc = null;
    lastListFail = null;
  };

  const applyCommand = (tokens) => {
    if (!tokens || tokens.length === 0) return { isDirCmd: false, hasUnknown: false };
    const { idx, setsCdpath } = unwrapCommandTokens(tokens);
    if (idx >= tokens.length) return { isDirCmd: false, hasUnknown: false };
    const words = tokens.slice(idx).map((t) => t.word);
    const name = basename(words[0]).toLowerCase();

    if (name === "eval") {
      const evalText = words.slice(1).join(" ");
      if (/\b(?:cd|pushd|popd)\b/.test(evalText)) {
        recordLastKnown();
        ({ dir, dirs } = simplifyDirCandidates([...candidatesOfDirState(dir, dirs), undefined]));
        prevDir = undefined;
        prevDirs = undefined;
        if (dirStack.length > 0) dirStack = [];
      }
      return { isDirCmd: false, hasUnknown: false };
    }

    if (name !== "cd" && name !== "pushd" && name !== "popd") return { isDirCmd: false, hasUnknown: false };

    recordLastKnown();
    const currentEntry = { dir, dirs: dirs ? [...dirs] : undefined };
    const prevEntry = { dir: prevDir, dirs: prevDirs ? [...prevDirs] : undefined };
    const parsed = parseDirCommandArgs(name, words);

    if (name === "cd") {
      if (dirStack.length > 0) dirStack = [];
      if (parsed.unknown || parsed.args.length > 1) {
        dir = undefined;
        dirs = undefined;
      } else if (parsed.args.length === 0) {
        ({ dir, dirs } = moveDir(currentEntry.dir, currentEntry.dirs, undefined));
      } else {
        const { word, afterDash } = parsed.args[0];
        if (!afterDash && (word === "-" || word === "~-")) {
          dir = prevEntry.dir;
          dirs = prevEntry.dirs ? [...prevEntry.dirs] : undefined;
        } else if (/^[+-]\d+$/.test(word)) {
          dir = undefined;
          dirs = undefined;
        } else if (
          setsCdpath &&
          word &&
          !word.startsWith("/") &&
          !word.startsWith("./") &&
          !word.startsWith("../") &&
          !word.startsWith("~") &&
          word !== "." &&
          word !== ".."
        ) {
          dir = undefined;
          dirs = undefined;
        } else {
          ({ dir, dirs } = moveDir(currentEntry.dir, currentEntry.dirs, word));
        }
      }
    } else if (name === "pushd") {
      if (parsed.unknown || parsed.args.length > 1) {
        dirStack = [];
        dir = undefined;
        dirs = undefined;
      } else if (parsed.args.length === 0) {
        if (dirStack.length > 0) {
          const top = dirStack.pop();
          dirStack.push(currentEntry);
          dir = top.dir;
          dirs = top.dirs ? [...top.dirs] : undefined;
        } else {
          dir = undefined;
          dirs = undefined;
        }
      } else {
        const { word, afterDash } = parsed.args[0];
        if (/^[+-]\d+$/.test(word)) {
          dirStack = [];
          dir = undefined;
          dirs = undefined;
        } else {
          if (!afterDash && (word === "-" || word === "~-")) {
            dir = prevEntry.dir;
            dirs = prevEntry.dirs ? [...prevEntry.dirs] : undefined;
          } else {
            ({ dir, dirs } = moveDir(currentEntry.dir, currentEntry.dirs, word));
          }
          const hasUnknown = dir === undefined && (dirs === undefined || dirs.includes(undefined));
          if (hasUnknown) {
            dirStack = [
              simplifyDirCandidates([
                ...dirStack.flatMap((entry) => candidatesOfDirState(entry.dir, entry.dirs)),
                ...candidatesOfDirState(currentEntry.dir, currentEntry.dirs),
                undefined,
              ]),
            ];
          } else {
            dirStack.push(currentEntry);
          }
        }
      }
    } else {
      // popd
      if (parsed.unknown || parsed.args.length > 0) {
        dirStack = [];
        dir = undefined;
        dirs = undefined;
      } else if (dirStack.length > 0) {
        const top = dirStack.pop();
        dir = top.dir;
        dirs = top.dirs ? [...top.dirs] : undefined;
      } else {
        dir = undefined;
        dirs = undefined;
      }
    }

    const hasUnknown = dir === undefined && (dirs === undefined || dirs.includes(undefined));
    if (hasUnknown) {
      ({ dir: prevDir, dirs: prevDirs } = simplifyDirCandidates([
        ...candidatesOfDirState(currentEntry.dir, currentEntry.dirs),
        ...candidatesOfDirState(prevEntry.dir, prevEntry.dirs),
      ]));
    } else {
      prevDir = currentEntry.dir;
      prevDirs = currentEntry.dirs ? [...currentEntry.dirs] : undefined;
    }
    recordLastKnown();
    return { isDirCmd: true, hasUnknown };
  };

  const finishCommand = (tokens, terminator) => {
    const isPipe = terminator === "|" || terminator === "|&";
    const isBg = terminator === "&";
    const isAndOr = terminator === "&&" || terminator === "||";
    const isSubshellOp = isPipe || isBg;
    const isOpenParenOnly =
      terminator === "(" &&
      tokens &&
      tokens.length > 0 &&
      tokens.every((t) => !t.quoted && REDIRECT_SHELL_KEYWORDS.has(t.word));
    if (isOpenParenOnly) return;

    const negated = pendingCompound ? Boolean(pendingCompound.negated) : pendingNegated;
    pendingNegated = false;

    if (isAndOr && listStartSnap === null && (pendingCompound || (tokens && tokens.length > 0))) {
      listStartSnap = pendingCompound ? pendingCompound.before : snapshot();
    }

    let cmdOutcome = null;
    if (!isSubshellOp && tokens && tokens.length > 0 && !pendingCompound) {
      const before = snapshot();
      if (inPipeline) {
        // The last stage of a pipeline runs in the current shell in zsh and in a subshell in bash;
        // merge both outcomes so neither shell can hide a protected target.
        const applied = applyCommand(tokens);
        const after = snapshot();
        restoreMerged([before, after]);
        const mergedAfter = snapshot();
        cmdOutcome = applied.isDirCmd
          ? { pSucc: mergedAfter, pCondFail: applied.hasUnknown ? before : mergedAfter, pAnyFail: before }
          : { pSucc: mergedAfter, pCondFail: mergedAfter, pAnyFail: mergedAfter };
      } else {
        const applied = applyCommand(tokens);
        const after = snapshot();
        cmdOutcome = applied.isDirCmd
          ? { pSucc: after, pCondFail: applied.hasUnknown ? before : null, pAnyFail: before }
          : { pSucc: after, pCondFail: after, pAnyFail: after };
      }
    }

    if (pendingCompound) {
      if (isSubshellOp) {
        restoreMerged([pendingCompound.before]);
      } else if (pendingCompound.inPipeline) {
        restoreMerged([pendingCompound.before, snapshot()]);
      }
      if (!isSubshellOp) {
        const after = snapshot();
        const pAnyFail = mergeSnaps([pendingCompound.before, pendingCompound.failSnap, after]);
        cmdOutcome = { pSucc: after, pCondFail: after, pAnyFail };
      }
      pendingCompound = null;
    }

    if (isPipe) {
      inPipeline = true;
    } else if (isBg) {
      if (listStartSnap !== null) {
        // Bash/POSIX background the entire &&/|| list (preserving listStartSnap), while zsh runs
        // earlier list stages in the current shell and backgrounds only the final command; merge
        // both outcomes so neither shell can hide a protected target.
        restoreMerged([listStartSnap, snapshot(), andOr?.succ, andOr?.condFail]);
        listStartSnap = null;
      }
      andOr = null;
      inPipeline = false;
    } else if (cmdOutcome) {
      applyListOutcome(cmdOutcome.pSucc, cmdOutcome.pCondFail, cmdOutcome.pAnyFail, terminator, negated);
      if (!isAndOr) listStartSnap = null;
      inPipeline = false;
    } else if (isAndOr) {
      const snap = snapshot();
      applyListOutcome(snap, snap, snap, terminator, negated);
      inPipeline = false;
    } else {
      flushAndOr();
      listStartSnap = null;
      inPipeline = false;
    }
  };

  const pushSubshell = () => {
    subshellStack.push({
      snap: snapshot(),
      ifDepth: ifStack.length,
      groupDepth: groupStack.length,
      inPipeline,
      listStartSnap,
      pendingCompound,
      andOr,
      outerNegated: pendingNegated,
    });
    inPipeline = false;
    listStartSnap = null;
    pendingCompound = null;
    andOr = null;
    pendingNegated = false;
  };

  const popSubshell = (isSubst = false) => {
    const frame = subshellStack.pop();
    if (!frame) return;
    restoreMerged([frame.snap]);
    ifStack.length = Math.min(ifStack.length, frame.ifDepth);
    groupStack.length = Math.min(groupStack.length, frame.groupDepth);
    inPipeline = frame.inPipeline;
    listStartSnap = frame.listStartSnap;
    andOr = frame.andOr;
    pendingNegated = false;
    pendingCompound = isSubst
      ? frame.pendingCompound
      : { before: frame.snap, inPipeline: frame.inPipeline, negated: frame.outerNegated };
  };

  return {
    onKeyword,
    onCaseArmStart,
    onCaseArmEnd,
    finishCommand,
    pushSubshell,
    popSubshell,
    currentDirs: () =>
      pendingCompound
        ? candidatesOfDirState(pendingCompound.before.dir, pendingCompound.before.dirs)
        : candidatesOfDirState(dir, dirs),
    getLastKnownDir: () => lastKnownDir,
  };
}

const TRACKED_COMPOUND_KEYWORDS = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "{",
  "}",
  "for",
  "while",
  "until",
  "select",
  "do",
  "done",
  "case",
  "esac",
]);

/**
 * Quote-aware scanner extracting output redirection targets (`>`, `>>`, `>|`, `&>`, `&>>`, `<>`,
 * `<fd>>...`) along with the best-effort working directory after `cd`, `pushd`, and `popd`
 * commands (including after compound-command keywords such as `if`, `then`, `else`, `elif`,
 * `do`, `while`, `until`, `{`, and `!`).
 * Ignores redirects inside single/double quotes, heredocs, comments, fd duplications (`>&2`),
 * and process substitutions (`>(...)`).
 */
function extractOutputRedirects(source, initialCwd, ctx, depth = 0) {
  if (depth > MAX_REDIRECT_DEPTH || typeof source !== "string" || !source) return [];
  const results = [];
  const tracker = createRedirectDirTracker(initialCwd, ctx);
  const nesting = [];
  let cmdTokens = [];
  let atKeywordPos = true;
  let lastTokenEnd = -1;
  let skipNextSubstToken = false;
  let i = 0;

  const pushRedirect = (target) => {
    if (!target) return;
    const lastKnownDir = tracker.getLastKnownDir();
    for (const d of tracker.currentDirs()) {
      results.push({ target, dir: d, lastKnownDir });
    }
  };

  const readWord = (startIdx) => {
    let idx = startIdx;
    while (idx < source.length && (source[idx] === " " || source[idx] === "\t")) idx += 1;
    let out = "";
    let started = false;
    let quoted = false;
    while (idx < source.length) {
      const ch = source[idx];
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\n" ||
        ch === ";" ||
        ch === "|" ||
        ch === "&" ||
        ch === "<" ||
        ch === ">" ||
        ch === "(" ||
        ch === ")"
      ) {
        break;
      }
      if (ch === "$" && source[idx + 1] === "(") {
        if (source[idx + 2] === "(") {
          const arithEnd = arithmetic(source, idx + 1);
          if (arithEnd !== undefined) {
            started = true;
            out += source.slice(idx, arithEnd);
            idx = arithEnd;
            continue;
          }
        }
        break;
      }
      started = true;
      if (ch === "$" && source[idx + 1] === "'") {
        quoted = true;
        const { text, end } = ansiCQuote(source, idx);
        out += text;
        idx = end;
      } else if (ch === "$" && source[idx + 1] === "{") {
        const { end } = parameterExpansion(source, idx, false);
        out += source.slice(idx, end);
        idx = end;
      } else if (ch === "`") {
        const { end } = substitution(source, idx);
        out += source.slice(idx, end);
        idx = end;
      } else if (ch === "'") {
        quoted = true;
        const close = source.indexOf("'", idx + 1);
        if (close === -1) {
          out += source.slice(idx + 1);
          idx = source.length;
        } else {
          out += source.slice(idx + 1, close);
          idx = close + 1;
        }
      } else if (ch === '"') {
        quoted = true;
        const { text, end } = doubleQuote(source, idx);
        out += text;
        idx = end;
      } else if (ch === "\\" && idx + 1 < source.length) {
        if (source[idx + 1] === "\n") {
          idx += 2;
        } else {
          quoted = true;
          out += source[idx + 1];
          idx += 2;
        }
      } else {
        out += ch;
        idx += 1;
      }
    }
    return { word: started ? out : "", started, quoted, nextIdx: idx };
  };

  const finishCommand = (terminator) => {
    tracker.finishCommand(cmdTokens, terminator);
    cmdTokens = [];
    atKeywordPos = true;
    lastTokenEnd = -1;
    skipNextSubstToken = false;
  };

  const pushSubstFrame = (mergeAfter = false) => {
    nesting.push({
      kind: "subst",
      savedCmdTokens: cmdTokens,
      savedAtKeywordPos: atKeywordPos,
      mergeAfter,
    });
    tracker.pushSubshell();
    cmdTokens = [];
    atKeywordPos = true;
    lastTokenEnd = -1;
  };

  const noteCaseNonReadWord = (tokenStart) => {
    const caseTop = nesting.at(-1)?.kind === "case" ? nesting.at(-1) : null;
    if (!caseTop) return;
    if (caseTop.stage === "word") {
      caseTop.stage = "in";
    } else if (caseTop.inPattern) {
      if (lastTokenEnd !== tokenStart) caseTop.altWords += 1;
      caseTop.altIsWildcard = false;
    }
  };

  let pendingHeredocs = [];
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\n") {
      finishCommand("\n");
      i += 1;
      for (const delim of pendingHeredocs) {
        while (i < source.length) {
          const nl = source.indexOf("\n", i);
          const lineEnd = nl === -1 ? source.length : nl;
          const line = source.slice(i, lineEnd).replace(/^\t+/, "");
          i = nl === -1 ? source.length : nl + 1;
          if (line === delim) break;
        }
      }
      pendingHeredocs = [];
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === ";") {
      if (
        nesting.at(-1)?.kind === "case" &&
        !nesting.at(-1).inPattern &&
        (source[i + 1] === ";" || source[i + 1] === "&" || source[i + 1] === "|")
      ) {
        const op = source[i + 1] === ";" && source[i + 2] === "&" ? ";;&" : source.slice(i, i + 2);
        finishCommand(";");
        tracker.onCaseArmEnd(op);
        const top = nesting.at(-1);
        top.inPattern = true;
        top.altWords = 0;
        top.altIsWildcard = false;
        top.patternHasWildcard = false;
        top.sawPipe = false;
        top.sawParen = false;
        i += op.length;
        continue;
      }
      finishCommand(";");
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (nesting.at(-1)?.kind === "case" && nesting.at(-1).inPattern) {
        const top = nesting.at(-1);
        if (top.altIsWildcard) top.patternHasWildcard = true;
        top.altWords = 0;
        top.altIsWildcard = false;
        top.sawPipe = true;
        cmdTokens = [];
        lastTokenEnd = -1;
        i += 1;
        continue;
      }
      if (source[i + 1] === "|") {
        finishCommand("||");
        i += 2;
      } else if (source[i + 1] === "&") {
        finishCommand("|&");
        i += 2;
      } else {
        finishCommand("|");
        i += 1;
      }
      continue;
    }
    if (ch === "$" && source[i + 1] === "(" && !(source[i + 2] === "(" && arithmetic(source, i + 1) !== undefined)) {
      const skipToken = skipNextSubstToken;
      skipNextSubstToken = false;
      if (!skipToken) {
        noteCaseNonReadWord(i);
        if (lastTokenEnd === i && cmdTokens.length > 0) {
          cmdTokens[cmdTokens.length - 1].word += "$(...)";
        } else {
          if (atKeywordPos) atKeywordPos = false;
          cmdTokens.push({ word: "$(...)", quoted: false });
        }
      }
      pushSubstFrame(!skipToken);
      i += 2;
      continue;
    }
    if (ch === "=" && source[i + 1] === "(" && lastTokenEnd !== i) {
      const skipToken = skipNextSubstToken;
      skipNextSubstToken = false;
      if (!skipToken) noteCaseNonReadWord(i);
      pushSubstFrame(false);
      i += 2;
      continue;
    }
    if (ch === "(") {
      if (nesting.at(-1)?.kind === "case" && nesting.at(-1).inPattern) {
        nesting.at(-1).sawParen = true;
        i += 1;
        continue;
      }
      if (cmdTokens.length > 0) finishCommand("(");
      nesting.push("(");
      tracker.pushSubshell();
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (nesting.at(-1)?.kind === "case" && nesting.at(-1).inPattern) {
        const top = nesting.at(-1);
        if (top.altIsWildcard) top.patternHasWildcard = true;
        const isWildcard = top.patternHasWildcard;
        top.inPattern = false;
        top.altWords = 0;
        top.altIsWildcard = false;
        top.patternHasWildcard = false;
        top.sawPipe = false;
        top.sawParen = false;
        cmdTokens = [];
        atKeywordPos = true;
        lastTokenEnd = -1;
        tracker.onCaseArmStart(isWildcard);
      } else if (nesting.at(-1)?.kind === "subst") {
        finishCommand(")");
        const frame = nesting.pop();
        tracker.popSubshell(true);
        cmdTokens = frame.savedCmdTokens;
        atKeywordPos = frame.savedAtKeywordPos;
        lastTokenEnd = frame.mergeAfter ? i + 1 : -1;
      } else if (nesting.at(-1) === "(") {
        finishCommand(")");
        nesting.pop();
        tracker.popSubshell(false);
      } else {
        finishCommand(")");
      }
      i += 1;
      continue;
    }
    if (ch === "&") {
      if (source[i + 1] === ">") {
        i += 2;
        if (source[i] === ">" && source[i + 1] !== "(") i += 1;
        if (source[i] === "&") {
          i += 1;
          while (i < source.length && /[\d-]/.test(source[i])) i += 1;
          continue;
        }
        while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
        if ((source[i] === ">" || source[i] === "<" || source[i] === "=") && source[i + 1] === "(") {
          skipNextSubstToken = true;
          continue;
        }
        const { word, nextIdx } = readWord(i);
        i = nextIdx;
        if (source[i] === "$" && source[i + 1] === "(") {
          skipNextSubstToken = true;
          pushRedirect(word || "$");
        } else {
          pushRedirect(word);
        }
        continue;
      }
      if (source[i + 1] === "&") {
        finishCommand("&&");
        i += 2;
      } else {
        finishCommand("&");
        i += 1;
      }
      continue;
    }
    if (ch === "<") {
      if (source[i + 1] === "(") {
        // Process substitution `<(...)` runs in a subshell without ending the enclosing command.
        const skipToken = skipNextSubstToken;
        skipNextSubstToken = false;
        if (!skipToken) noteCaseNonReadWord(i);
        pushSubstFrame(false);
        i += 2;
        continue;
      }
      if (source[i + 1] === "<" && source[i + 2] === "<") {
        // Here-string `<<< word`: consume operand without adding it to cmdTokens.
        i += 3;
        while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
        if ((source[i] === "<" || source[i] === ">" || source[i] === "=") && source[i + 1] === "(") {
          skipNextSubstToken = true;
          continue;
        }
        const { nextIdx } = readWord(i);
        i = nextIdx;
        if (source[i] === "$" && source[i + 1] === "(") skipNextSubstToken = true;
        continue;
      }
      if (source[i + 1] === "<") {
        i += 2;
        if (source[i] === "-") i += 1;
        const { word, nextIdx } = readWord(i);
        i = nextIdx;
        if (word) pendingHeredocs.push(word);
        continue;
      }
      if (source[i + 1] === ">") {
        i += 2;
        while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
        if ((source[i] === "<" || source[i] === ">" || source[i] === "=") && source[i + 1] === "(") {
          skipNextSubstToken = true;
          continue;
        }
        const { word, nextIdx } = readWord(i);
        i = nextIdx;
        if (source[i] === "$" && source[i + 1] === "(") {
          skipNextSubstToken = true;
          pushRedirect(word || "$");
        } else {
          pushRedirect(word);
        }
        continue;
      }
      if (source[i + 1] === "&") {
        i += 2;
        while (i < source.length && /[\d-]/.test(source[i])) i += 1;
        continue;
      }
      // Input redirect `< file` or `< <(cmd)`: consume filename without adding it to cmdTokens.
      i += 1;
      while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
      if ((source[i] === "<" || source[i] === ">" || source[i] === "=") && source[i + 1] === "(") {
        skipNextSubstToken = true;
        continue;
      }
      const { nextIdx } = readWord(i);
      i = nextIdx;
      if (source[i] === "$" && source[i + 1] === "(") skipNextSubstToken = true;
      continue;
    }
    if (ch === ">") {
      if (source[i + 1] === "(") {
        // Process substitution `>(...)` runs in a subshell without ending the enclosing command.
        const skipToken = skipNextSubstToken;
        skipNextSubstToken = false;
        if (!skipToken) noteCaseNonReadWord(i);
        pushSubstFrame(false);
        i += 2;
        continue;
      }
      i += 1;
      if ((source[i] === ">" && source[i + 1] !== "(") || source[i] === "|") i += 1;
      if (source[i] === "&") {
        // Descriptor duplication `>&2` / `>&-`.
        i += 1;
        while (i < source.length && /[\d-]/.test(source[i])) i += 1;
        continue;
      }
      while (i < source.length && (source[i] === " " || source[i] === "\t")) i += 1;
      if ((source[i] === ">" || source[i] === "<" || source[i] === "=") && source[i + 1] === "(") {
        skipNextSubstToken = true;
        continue;
      }
      const { word, nextIdx } = readWord(i);
      i = nextIdx;
      if (source[i] === "$" && source[i + 1] === "(") {
        skipNextSubstToken = true;
        pushRedirect(word || "$");
      } else {
        pushRedirect(word);
      }
      continue;
    }
    // Check for fd-prefixed redirect like `1>`, `2>>`, `3>|`, `3<>`, `0<`.
    if (/\d/.test(ch)) {
      let j = i;
      while (j < source.length && /\d/.test(source[j])) j += 1;
      if ((source[j] === ">" || source[j] === "<") && source[j + 1] !== "(") {
        i = j;
        continue;
      }
    }
    skipNextSubstToken = false;
    const wordStart = i;
    const { word, started, quoted, nextIdx } = readWord(i);
    if (nextIdx === i) {
      i += 1;
      continue;
    }
    i = nextIdx;
    if (started) {
      const caseTop = nesting.at(-1)?.kind === "case" ? nesting.at(-1) : null;
      if (lastTokenEnd === wordStart && cmdTokens.length > 0) {
        cmdTokens[cmdTokens.length - 1].word += word;
        if (quoted) cmdTokens[cmdTokens.length - 1].quoted = true;
        if (caseTop?.inPattern) caseTop.altIsWildcard = false;
        lastTokenEnd = i;
      } else {
        if (caseTop?.stage === "word") {
          caseTop.stage = "in";
        } else if (!quoted && word === "in" && caseTop?.stage === "in") {
          caseTop.stage = "pattern";
          caseTop.inPattern = true;
          caseTop.altWords = 0;
          caseTop.altIsWildcard = false;
          caseTop.patternHasWildcard = false;
          caseTop.sawPipe = false;
          caseTop.sawParen = false;
        } else if (caseTop?.inPattern) {
          const isClosingEsac =
            !quoted && word === "esac" && caseTop.altWords === 0 && !caseTop.sawPipe && !caseTop.sawParen;
          if (isClosingEsac) {
            nesting.pop();
            tracker.onKeyword("esac");
            atKeywordPos = false;
          } else {
            caseTop.altWords += 1;
            caseTop.altIsWildcard = caseTop.altWords === 1 && !quoted && word === "*";
          }
        } else if (atKeywordPos) {
          if (!quoted && word === "case") {
            nesting.push({
              kind: "case",
              stage: "word",
              inPattern: false,
              altWords: 0,
              altIsWildcard: false,
              patternHasWildcard: false,
              sawPipe: false,
              sawParen: false,
            });
            tracker.onKeyword("case");
            atKeywordPos = false;
          } else if (!quoted && word === "esac") {
            if (nesting.at(-1)?.kind === "case") nesting.pop();
            tracker.onKeyword("esac");
            atKeywordPos = false;
          } else if (!quoted && TRACKED_COMPOUND_KEYWORDS.has(word)) {
            tracker.onKeyword(word);
            if (!REDIRECT_SHELL_KEYWORDS.has(word)) atKeywordPos = false;
          } else if (quoted || !REDIRECT_SHELL_KEYWORDS.has(word)) {
            atKeywordPos = false;
          }
        }
        cmdTokens.push({ word, quoted });
        lastTokenEnd = i;
      }
    }
  }
  finishCommand(undefined);

  // Also scan nested substitutions, process substitutions, `sh -c`, `eval`, heredocs/here-strings,
  // and `echo`/`printf` scripts piped into stdin-reading shells.
  try {
    const { commands } = parseScript(source);
    const subTracker = createRedirectDirTracker(initialCwd, ctx);
    const pipeTracker = createPipeOutputTracker({ captureRoot: false });

    const appendNested = (nestedScript, subDir, fallbackLastKnown) => {
      for (const entry of extractOutputRedirects(nestedScript, subDir, ctx, depth + 1)) {
        results.push(
          entry.lastKnownDir === undefined && fallbackLastKnown !== undefined
            ? { ...entry, lastKnownDir: fallbackLastKnown }
            : entry,
        );
      }
    };

    for (let cmdIdx = 0; cmdIdx < commands.length; cmdIdx += 1) {
      const cmd = commands[cmdIdx];
      if (cmd.caseEvents) {
        for (const ev of cmd.caseEvents) {
          if (ev.kind === "armStart") {
            subTracker.onCaseArmStart(ev.wildcard);
          } else if (ev.kind === "armEnd") {
            subTracker.onCaseArmEnd(ev.op);
          }
          pipeTracker.onCaseEvent(ev);
        }
      }
      for (let k = 0; k < cmd.opens; k += 1) {
        subTracker.pushSubshell();
        pipeTracker.openSubshell();
      }
      const tokens = cmd.argv.map((word, k) => ({ word, quoted: Boolean(cmd.quoted?.[k]) }));
      const inputProcSubs = extractInputRedirectProcessSubs(source, cmd, ctx, depth);
      const cmdInputs =
        inputProcSubs.length > 0 ? [...new Set([...cmd.inputs, ...inputProcSubs])] : cmd.inputs;
      let closedCompound = false;
      for (const tok of tokens) {
        if (!tok.quoted && TRACKED_COMPOUND_KEYWORDS.has(tok.word)) {
          subTracker.onKeyword(tok.word);
          if (pipeTracker.onKeyword(tok.word, cmdInputs)) closedCompound = true;
          if (!REDIRECT_SHELL_KEYWORDS.has(tok.word)) break;
        } else if (tok.quoted || !REDIRECT_SHELL_KEYWORDS.has(tok.word)) {
          break;
        }
      }
      const subDirs = subTracker.currentDirs();
      const parentLastKnown = subTracker.getLastKnownDir();
      for (const sub of [...cmd.substitutions, ...cmd.processSubs]) {
        for (const subDir of subDirs) {
          appendNested(sub, subDir, parentLastKnown);
        }
      }
      if (!closedCompound) {
        const unwrapped = unwrapRedirectCommand(tokens, subDirs, parentLastKnown, ctx, depth);
        const stageStdin = pipeTracker.currentStdin();
        if (unwrapped.readsInputs) {
          const stdinScripts = [...new Set([...cmdInputs, ...stageStdin])];
          for (const inp of stdinScripts) {
            if (!inp) continue;
            for (const subDir of unwrapped.dirs) {
              appendNested(inp, subDir, unwrapped.lastKnownDir);
            }
          }
        }
        for (const nested of unwrapped.scripts) {
          for (const subDir of nested.dirs) {
            appendNested(nested.script, subDir, nested.lastKnownDir);
          }
        }
        const printedVariants = unwrapped.inXargs
          ? null
          : extractPrintedVariants(unwrapped.words, ctx, depth);
        recordPipeStage(pipeTracker, unwrapped, printedVariants, cmdInputs, tokens);
      }
      const selfOp = cmd.closes > 0 ? cmd.closeOps?.[0] : cmd.next;
      subTracker.finishCommand(tokens, selfOp);
      pipeTracker.finishPipeline(selfOp);
      for (let k = 0; k < cmd.closes; k += 1) {
        subTracker.popSubshell(false);
        pipeTracker.closeSubshell();
        const closeOp = k + 1 < cmd.closes ? cmd.closeOps?.[k + 1] : cmd.next;
        if (!isTrailingSubshellInputCmd(commands, cmdIdx, closeOp, k, cmd.closes)) {
          subTracker.finishCommand([], closeOp);
          pipeTracker.finishPipeline(closeOp);
        }
      }
    }
  } catch {
    // Best-effort nested redirect scan.
  }

  return results;
}

function collectOperands(args, { valueShort = new Set(), valueLong = new Set() } = {}) {
  const operands = [];
  let afterDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDash) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (eq === -1 && valueLong.has(flag)) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      let consumed = false;
      for (let k = 1; k < arg.length; k += 1) {
        if (valueShort.has(arg[k])) {
          if (k === arg.length - 1) i += 1;
          consumed = true;
          break;
        }
      }
      if (consumed) continue;
      continue;
    }
    operands.push(arg);
  }
  return operands;
}

function hasSedInPlaceFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--in-place" || arg.startsWith("--in-place=")) return true;
    if (arg === "--expression" || arg === "--file") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "e" || ch === "f") {
          if (k === arg.length - 1) i += 1;
          break;
        }
        if (ch === "i" || ch === "I") return true;
      }
    }
  }
  return false;
}

function isBsdSedBackupSuffix(value) {
  if (value === "") return true;
  if (value === "." || value === "..") return false;
  return value.startsWith(".") && !value.includes("/");
}

export function extractSedFileOperands(args) {
  let hasExplicitScript = false;
  let bsdSuffixOperandIndex = -1;
  const operands = [];
  let afterDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDash) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (flag === "--expression" || flag === "--file") {
        hasExplicitScript = true;
        if (eq === -1) i += 1;
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "e" || ch === "f") {
          hasExplicitScript = true;
          if (k === arg.length - 1) i += 1;
          break;
        }
        if (ch === "i" || ch === "I") {
          // On BSD/macOS sed, a bare `-i`/`-I` (or combined short flag ending in `i`/`I`,
          // like `-Ei`) takes the immediately following arg as its backup extension.
          // Characters after `i`/`I` in the same token (e.g. `-i.bak`, `-i.e`) belong to
          // the attached suffix, not subsequent short flags.
          if (
            k === arg.length - 1 &&
            bsdSuffixOperandIndex === -1 &&
            i + 1 < args.length &&
            isBsdSedBackupSuffix(args[i + 1])
          ) {
            bsdSuffixOperandIndex = operands.length;
          }
          break;
        }
      }
      continue;
    }
    operands.push(arg);
  }

  // With an explicit `-e`/`-f`/`--expression`/`--file` script, GNU vs BSD `-i` parsing can be
  // ambiguous (e.g. `sed -e '1d' -i .foo other.txt` treats `.foo` as a file operand on GNU sed),
  // so inspect every non-empty operand.
  if (hasExplicitScript) {
    return operands.filter(Boolean);
  }

  let start = 0;
  // On BSD/macOS sed without `-e`/`-f`, bare `-i` takes a backup extension (`""` or `.ext`
  // with no `/`) immediately after `-i` before the inline script and files:
  // e.g. `sed -i '' 's/a/b/' file` or `sed -i .bak 's/a/b/' file`.
  if (bsdSuffixOperandIndex === 0 && operands.length >= 3) {
    start += 1;
  }
  if (operands.length - start >= 2) {
    start += 1; // skip the inline sed expression
  }
  return operands.slice(start).filter(Boolean);
}

function hasPerlInPlaceFlag(args) {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if ("eEIMmdVx".includes(ch)) break;
        if (ch === "i") return true;
      }
    }
  }
  return false;
}

function parseCopyDestinations(args) {
  const dests = [];
  const operands = [];
  let afterDash = false;
  const valueShort = new Set(["S", "m", "o", "g", "B", "D"]);
  const valueLong = new Set(["--suffix", "--mode", "--owner", "--group", "--backup", "--context", "--preserve"]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDash) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg === "-t" || arg === "--target-directory") {
      if (args[i + 1]) dests.push(args[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith("--target-directory=")) {
      dests.push(arg.slice("--target-directory=".length));
      continue;
    }
    if (arg.startsWith("-t") && arg.length > 2) {
      dests.push(arg.slice(2));
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (eq === -1 && valueLong.has(flag)) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        if (valueShort.has(arg[k])) {
          if (k === arg.length - 1) i += 1;
          break;
        }
      }
      continue;
    }
    operands.push(arg);
  }
  if (dests.length > 0) return dests;
  if (operands.length >= 2) return [operands[operands.length - 1]];
  // Single operand `ln -s /src` links into `.`.
  if (operands.length === 1) return ["."];
  return [];
}

function commandMentionsNonScratchPath(command, dir, ctx, pathRe, tokenRe) {
  const norm = normalizePrefilter(command);
  if (!pathRe.test(norm)) return false;
  const matches = norm.match(tokenRe) ?? [];
  if (matches.length === 0) return true;
  for (const rawToken of matches) {
    const token = rawToken.replace(/^[A-Za-z_][A-Za-z0-9_]*\+?=/, "");
    const { entryPath, realPath } = resolveTargetPaths(token, dir || "/", ctx);
    if (!isExemptScratchTarget(entryPath, realPath, ctx)) return true;
  }
  return false;
}

const MENTIONS_CHECKS_RE = /(?:^|[\s;|&<>()'"=/])checks(?:[\/\s;|&<>()'"]|$)/i;
const MENTIONS_LAB_RE = /(?:^|[\s;|&<>()'"=/])lab(?:[\/\s;|&<>()'"]|$)/i;
const MENTIONS_LAB_CHECKS_RE = /(?:^|[\s;|&<>()'"=/])lab\/checks(?:[\/\s;|&<>()'"]|$)/i;

function dirCouldLeadToCheckRuns(dir, norm, cleanTarget, ctx) {
  if (!dir) return false;
  const { entryPath, realPath } = resolveTargetPaths(".", dir, ctx);
  if (isExemptScratchTarget(entryPath, realPath, ctx)) return false;
  if (isCheckRunsPath(entryPath) || isCheckRunsPath(realPath)) return true;
  const mentionsChecks =
    (cleanTarget !== undefined && /^checks(?:\/|$)/i.test(cleanTarget)) || MENTIONS_CHECKS_RE.test(norm);
  if ((RESEARCH_LAB_DIR_RE.test(entryPath) || RESEARCH_LAB_DIR_RE.test(realPath)) && mentionsChecks) {
    return true;
  }
  const mentionsLabChecks =
    (cleanTarget !== undefined && /^lab\/checks(?:\/|$)/i.test(cleanTarget)) ||
    MENTIONS_LAB_CHECKS_RE.test(norm) ||
    (MENTIONS_LAB_RE.test(norm) && mentionsChecks);
  if ((RESEARCH_DIR_RE.test(entryPath) || RESEARCH_DIR_RE.test(realPath)) && mentionsLabChecks) {
    return true;
  }
  return false;
}

const RESEARCH_LAB_PATH_RE = /\.research\/lab(?:[\/\s;|&<>()'`"]|$)/i;
const RESEARCH_LAB_TOKEN_RE = /[^\s;|&<>()'`"]*\.research\/lab[^\s;|&<>()'`"]*/gi;
const RESEARCH_ROOT_PATH_RE = /\.research(?:[\/\s;|&<>()'`"]|$)/i;
const RESEARCH_ROOT_TOKEN_RE = /[^\s;|&<>()'`"]*\.research[^\s;|&<>()'`"]*/gi;

function commandTextMentionsCheckRuns(command, dir, ctx, cleanTarget = undefined) {
  if (
    commandMentionsNonScratchPath(
      command,
      dir,
      ctx,
      /\.research\/lab\/checks/i,
      /[^\s;|&<>()'`"]*\.research\/lab\/checks[^\s;|&<>()'`"]*/gi,
    )
  ) {
    return true;
  }
  const norm = normalizePrefilter(command);
  if (dirCouldLeadToCheckRuns(dir, norm, cleanTarget, ctx)) return true;
  const mentionsChecks =
    (cleanTarget !== undefined && /^checks(?:\/|$)/i.test(cleanTarget)) || MENTIONS_CHECKS_RE.test(norm);
  if (mentionsChecks && commandMentionsNonScratchPath(command, dir, ctx, RESEARCH_LAB_PATH_RE, RESEARCH_LAB_TOKEN_RE)) {
    return true;
  }
  const mentionsLabChecks =
    (cleanTarget !== undefined && /^lab\/checks(?:\/|$)/i.test(cleanTarget)) ||
    MENTIONS_LAB_CHECKS_RE.test(norm) ||
    (MENTIONS_LAB_RE.test(norm) && mentionsChecks);
  if (
    mentionsLabChecks &&
    commandMentionsNonScratchPath(command, dir, ctx, RESEARCH_ROOT_PATH_RE, RESEARCH_ROOT_TOKEN_RE)
  ) {
    return true;
  }
  return false;
}

function relativeRedirectWithUnknownDirCouldHitRuns(command, target, resolvedCwd, lastKnownDir, ctx) {
  const cleanTarget = target.replace(/^(?:\.\/)+/, "");
  if (commandTextMentionsCheckRuns(command, resolvedCwd, ctx, cleanTarget)) return true;
  if (lastKnownDir && commandTextMentionsCheckRuns(command, lastKnownDir, ctx, cleanTarget)) return true;
  return false;
}

function checkOperandForRuns(
  rawOperand,
  dir,
  ctx,
  { allowMatchingOrigin = false, checkHoldsRuns = false, expandGlobs = false, verbLabel = "command" } = {},
) {
  if (typeof rawOperand !== "string" || !rawOperand) return undefined;
  const baseDir = dir ?? "/";
  const expandedList = expandGlobs && GLOB.test(expandEnvPrefix(rawOperand, ctx))
    ? expandPathGlob(rawOperand, baseDir, ctx)
    : [rawOperand];

  // If a glob matched nothing on disk, still check the raw pattern lexically so e.g.
  // `rm .research/lab/checks/nonexistent*.jsonl` is refused outside scratch.
  const targets = expandedList.length > 0 ? expandedList : [rawOperand];

  for (const target of targets) {
    // Unknown `dir` with a relative path: check literal text for `.research/lab/checks`.
    if (dir === undefined && !isAbsolute(expandEnvPrefix(target, ctx))) {
      if (isCheckRunsPath(target)) {
        return formatDeny(`${verbLabel} ${rawOperand}`);
      }
      continue;
    }

    const { entryPath, realPath } = resolveTargetPaths(target, baseDir, ctx);
    if (isExemptScratchTarget(entryPath, realPath, ctx)) continue;

    const hitsPath = isCheckRunsPath(entryPath) || isCheckRunsPath(realPath);
    if (hitsPath) {
      if (allowMatchingOrigin && isMatchingOriginUntrackedRun(target, baseDir, ctx)) {
        continue;
      }
      return formatDeny(`${verbLabel} ${rawOperand}`);
    }

    if (checkHoldsRuns) {
      const held = findStoredRunsUnder(realPath);
      if (held) {
        return formatDeny(`${verbLabel} ${rawOperand}`);
      }
    }
  }
  return undefined;
}

const FIND_ONE_ARG_PRIMARIES = new Set([
  "-maxdepth",
  "-mindepth",
  "-xtype",
  "-lname",
  "-ilname",
  "-regextype",
  "-mtime",
  "-atime",
  "-ctime",
  "-Btime",
  "-mmin",
  "-amin",
  "-cmin",
  "-Bmin",
  "-newer",
  "-anewer",
  "-cnewer",
  "-Bnewer",
  "-mnewer",
  "-samefile",
  "-size",
  "-perm",
  "-links",
  "-inum",
  "-uid",
  "-gid",
  "-user",
  "-group",
  "-fstype",
  "-context",
  "-flags",
  "-xattrname",
  "-files0-from",
  "-printf",
  "-fls",
  "-fprint",
  "-fprint0",
  "-used",
]);
const FIND_F_PRIMARIES = new Set([
  "-false",
  "-files0-from",
  "-flags",
  "-fls",
  "-follow",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fstype",
]);
const FIND_MAX_PARSE_DEPTH = 64;
const FIND_EXEC_MAX_DEPTH = 8;
const FIND_EXEC_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "mksh",
  "pdksh",
  "posh",
  "csh",
  "tcsh",
  "fish",
]);
const FIND_EXEC_SHELL_JS_WRAPPERS = new Set([
  "arch",
  "builtin",
  "caffeinate",
  "command",
  "coproc",
  "doas",
  "env",
  "exec",
  "nice",
  "no-session-env",
  "nocorrect",
  "noglob",
  "nohup",
  "sshpass",
  "stdbuf",
  "sudo",
  "time",
  "timeout",
  "watch",
  "xargs",
  "xcrun",
]);
const FIND_EXEC_GNU_WRAPPERS = new Set(["genv", "gtimeout", "gnice", "gnohup", "gstdbuf", "gxargs", "gtime"]);
const FIND_EXEC_GNU_VERBS = new Set([
  "grm",
  "gunlink",
  "gshred",
  "gmv",
  "gtruncate",
  "gsed",
  "gcp",
  "ginstall",
  "gln",
  "gtee",
  "gdd",
  "gfind",
]);

function singleQuoteWords(words) {
  return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}

function skipLeadingOptions(args, { valueShort = new Set(), valueLong = new Set() } = {}) {
  const options = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--") {
      i += 1;
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (eq !== -1) {
        options.push([flag, arg.slice(eq + 1)]);
      } else if (valueLong.has(flag)) {
        options.push([flag, args[i + 1]]);
        i += 1;
      } else {
        options.push([flag, undefined]);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (valueShort.has(ch)) {
          const val = k + 1 < arg.length ? arg.slice(k + 1) : args[++i];
          options.push([`-${ch}`, val]);
          break;
        }
        options.push([`-${ch}`, undefined]);
      }
      i += 1;
      continue;
    }
    break;
  }
  return { rest: args.slice(i), options };
}

function unwrapExtraFindExecWrapper(verb, args) {
  if (FIND_EXEC_GNU_WRAPPERS.has(verb)) {
    return { argv: [verb.slice(1), ...args] };
  }
  if (verb === "setsid" || verb === "busybox") {
    const { rest } = skipLeadingOptions(args);
    return rest.length > 0 ? { argv: rest } : null;
  }
  if (verb === "ionice") {
    const { rest } = skipLeadingOptions(args, {
      valueShort: new Set(["c", "n", "p", "P", "u"]),
      valueLong: new Set(["--class", "--classdata", "--pid", "--pgid", "--uid"]),
    });
    return rest.length > 0 ? { argv: rest } : null;
  }
  if (verb === "chrt") {
    const { rest, options } = skipLeadingOptions(args, {
      valueShort: new Set(["p", "T", "P", "D"]),
      valueLong: new Set(["--pid", "--sched-runtime", "--sched-period", "--sched-deadline"]),
    });
    if (!options.some(([f]) => f === "-p" || f === "--pid") && rest.length >= 2) {
      return { argv: rest.slice(1) };
    }
    return null;
  }
  if (verb === "taskset") {
    const { rest, options } = skipLeadingOptions(args, {
      valueShort: new Set(["p"]),
      valueLong: new Set(["--pid"]),
    });
    if (!options.some(([f]) => f === "-p" || f === "--pid") && rest.length >= 2) {
      return { argv: rest.slice(1) };
    }
    return null;
  }
  if (verb === "coreutils") {
    const first = args[0];
    if (!first) return null;
    if (first.startsWith("--coreutils-prog=")) {
      const prog = first.slice("--coreutils-prog=".length);
      return prog ? { argv: [prog, ...args.slice(1)] } : null;
    }
    if (first === "--coreutils-prog" && args[1]) {
      return { argv: [args[1], ...args.slice(2)] };
    }
    if (first.startsWith("--coreutils-prog-shebang=")) {
      const prog = first.slice("--coreutils-prog-shebang=".length);
      return prog ? { argv: [prog, ...args.slice(1)] } : null;
    }
    const { rest } = skipLeadingOptions(args);
    return rest.length > 0 ? { argv: rest } : null;
  }
  if (verb === "chroot") {
    const { rest } = skipLeadingOptions(args, {
      valueLong: new Set(["--userspec", "--groups"]),
    });
    return rest.length >= 2 ? { argv: rest.slice(1) } : null;
  }
  if (verb === "flock") {
    const { rest, options } = skipLeadingOptions(args, {
      valueShort: new Set(["w", "E", "c"]),
      valueLong: new Set(["--timeout", "--wait", "--conflict-exit-code", "--command"]),
    });
    const optScript = options.find(([f]) => f === "-c" || f === "--command")?.[1];
    if (optScript !== undefined) return { script: optScript };
    if (rest.length >= 2) {
      if ((rest[1] === "-c" || rest[1] === "--command") && rest[2] !== undefined) {
        return { script: rest[2] };
      }
      if (rest[1].startsWith("--command=")) {
        return { script: rest[1].slice("--command=".length) };
      }
      return { argv: rest.slice(1) };
    }
    return null;
  }
  if (verb === "su" || verb === "runuser") {
    const suOptSpec = {
      valueShort: new Set(["c", "s", "g", "G", "u", "w"]),
      valueLong: new Set([
        "--command",
        "--session-command",
        "--shell",
        "--group",
        "--supp-group",
        "--user",
        "--whitelist-environment",
      ]),
    };
    const { rest, options } = skipLeadingOptions(args, suOptSpec);
    const findScript = (opts) =>
      opts.find(([f]) => f === "-c" || f === "--command" || f === "--session-command")?.[1];
    const optScript = findScript(options);
    if (optScript !== undefined) return { script: optScript };
    if (verb === "runuser" && options.some(([f]) => f === "-u" || f === "--user") && rest.length > 0) {
      return { argv: rest };
    }
    // `su [opts] [-] [user] -c <script>` puts `-` and/or username before `-c`.
    let idx = 0;
    if (rest[idx] === "-") idx += 1;
    if (idx < rest.length && !rest[idx].startsWith("-")) idx += 1;
    if (idx > 0 && idx < rest.length) {
      const afterUser = skipLeadingOptions(rest.slice(idx), suOptSpec);
      const afterScript = findScript(afterUser.options);
      if (afterScript !== undefined) return { script: afterScript };
    }
    return null;
  }
  return null;
}

function extractFindExecShellScripts(words) {
  const shellName = basename(words[0]);
  const shell = shellName.toLowerCase();
  const shellJsRecognized = SHELL_NAMES.has(shellName);
  const scripts = [];

  if (shell === "fish") {
    let sawShortC = false;
    for (let i = 1; i < words.length; i += 1) {
      const w = words[i];
      if (w === "--") break;
      const long = /^--(?:command|init-command)(?:=(.*))?$/s.exec(w);
      if (long) {
        const val = long[1] ?? words[++i];
        if (val !== undefined) scripts.push({ script: val, missedByShellJs: !shellJsRecognized || sawShortC });
      } else if (w === "-C") {
        const val = words[++i];
        if (val !== undefined) scripts.push({ script: val, missedByShellJs: !shellJsRecognized || sawShortC });
      } else if (w === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(w)) {
        const val = words[++i];
        if (val !== undefined) scripts.push({ script: val, missedByShellJs: !shellJsRecognized || sawShortC });
        sawShortC = true;
      } else if (!w.startsWith("-")) {
        break;
      }
    }
    return scripts;
  }

  let hasC = false;
  let cIndex = -1;
  let sawCombinedO = false;
  let i = 1;
  while (i < words.length) {
    const w = words[i];
    if (w === "--" || w === "-") {
      i += 1;
      break;
    }
    if (w === "-o" || w === "+o" || w === "-O" || w === "+O" || w === "--rcfile" || w === "--init-file") {
      i += 2;
      continue;
    }
    if (w.startsWith("--")) {
      i += 1;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(w)) {
      if (w.includes("c")) {
        hasC = true;
        if (cIndex === -1) cIndex = i;
      }
      if (w.includes("o") || w.includes("O")) {
        sawCombinedO = true;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (/^\+[A-Za-z]+$/.test(w)) {
      if (w.includes("o") || w.includes("O")) {
        sawCombinedO = true;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    break;
  }

  if (hasC && i < words.length) {
    const missedByShellJs = !shellJsRecognized || i !== cIndex + 1 || sawCombinedO;
    scripts.push({ script: words[i], missedByShellJs });
  }
  return scripts;
}

function isDynamicOrProtectedFindExecTarget(target, targetDir, ctx, { treatExplicitPathAsDynamic = false } = {}) {
  if (typeof target !== "string" || !target) return false;
  if (target.includes("{}")) return true;
  const expanded = expandEnvPrefix(target, ctx);
  if (expands(expanded)) return true;
  if (treatExplicitPathAsDynamic && isExplicitPathOperand(target)) return true;
  if ((targetDir === undefined || targetDir.includes("{}")) && !isAbsolute(expanded)) return true;
  return Boolean(checkOperandForRuns(target, targetDir, ctx, { verbLabel: "find -exec" }));
}

function hasDestructiveFindExecRedirect(script, dir, ctx) {
  if (typeof script !== "string" || !script) return false;
  const redirects = extractOutputRedirects(script, dir, ctx);
  return redirects.some(({ target, dir: redirDir }) =>
    isDynamicOrProtectedFindExecTarget(target, redirDir, ctx),
  );
}

function inspectFindExecScript(script, dir, ctx, depth = 0, { checkTopLevelRedirects = true } = {}) {
  if (depth > FIND_EXEC_MAX_DEPTH) return true;
  if (typeof script !== "string" || !script) return false;
  if (checkTopLevelRedirects && hasDestructiveFindExecRedirect(script, dir, ctx)) {
    return true;
  }

  const hit = visitCommands(
    script,
    dir,
    (words, cmdDir, meta) => {
      if (meta.remote) return undefined;
      if (meta.opaque) return true;
      if (words.length === 0) return undefined;

      const rawBase = basename(words[0]);
      const lowerBase = rawBase.toLowerCase();
      const args = words.slice(1);

      // On case-insensitive filesystems (macOS), normalize uppercase wrapper names (`ENV`, `SUDO`, ...).
      if (CASE_INSENSITIVE && rawBase !== lowerBase && FIND_EXEC_SHELL_JS_WRAPPERS.has(lowerBase)) {
        return isDestructiveFindExec([lowerBase, ...args], cmdDir, ctx, depth + 1) ? true : undefined;
      }

      const unwrapped = unwrapExtraFindExecWrapper(lowerBase, args);
      if (unwrapped) {
        if (unwrapped.script !== undefined) {
          return inspectFindExecScript(unwrapped.script, cmdDir, ctx, depth + 1) ? true : undefined;
        }
        if (unwrapped.argv && unwrapped.argv.length > 0) {
          return isDestructiveFindExec(unwrapped.argv, cmdDir, ctx, depth + 1) ? true : undefined;
        }
        return undefined;
      }

      if (FIND_EXEC_SHELLS.has(lowerBase)) {
        for (const { script: innerScript, missedByShellJs } of extractFindExecShellScripts(words)) {
          if (hasDestructiveFindExecRedirect(innerScript, cmdDir, ctx)) return true;
          if (
            missedByShellJs &&
            inspectFindExecScript(innerScript, cmdDir, ctx, depth + 1, { checkTopLevelRedirects: false })
          ) {
            return true;
          }
        }
        return undefined;
      }

      if (lowerBase === "eval") {
        const evalWords = args[0] === "--" || args[0] === "-" ? args.slice(1) : args;
        if (evalWords.length > 0 && hasDestructiveFindExecRedirect(evalWords.join(" "), cmdDir, ctx)) {
          return true;
        }
        return undefined;
      }

      const verb = FIND_EXEC_GNU_VERBS.has(lowerBase) ? lowerBase.slice(1) : lowerBase;

      if (FIND_EXEC_DESTRUCTIVE.has(verb)) return true;
      if (verb === "sed") return hasSedInPlaceFlag(args) ? true : undefined;
      if (verb === "perl") return hasPerlInPlaceFlag(args) ? true : undefined;

      if (verb === "git") {
        const parsed = gitGlobalOptions(words, cmdDir);
        let sub = words[parsed.index];
        if (!sub) return undefined;
        let subArgs = words.slice(parsed.index + 1);
        const alias = gitAlias(parsed.settings, sub);
        if (alias?.unknown) return true;
        if (alias?.words) {
          sub = alias.words[0];
          subArgs = [...alias.words.slice(1), ...subArgs];
        }
        const subLower = sub.toLowerCase();
        if (subLower === "rm" || subLower === "mv") return true;
        if (subLower === "restore") return !isGitRestoreStagedOnly(subArgs) ? true : undefined;
        if (subLower === "clean") return !parseGitCleanArgs(subArgs).dryRun ? true : undefined;
        if (subLower === "checkout") {
          if (meta.appended || meta.xargsReplaceOnly) return true;
          if (subArgs.includes("--")) return true;
          const operands = collectOperands(subArgs, {
            valueShort: new Set(["b", "B", "U"]),
            valueLong: new Set(["--conflict", "--orphan", "--pathspec-from-file"]),
          });
          const creatingBranch = hasGitCheckoutBranchCreateFlag(subArgs);
          if (
            operands.some((op) =>
              isDynamicOrProtectedFindExecTarget(op, parsed.dir, ctx, {
                treatExplicitPathAsDynamic: !creatingBranch,
              }),
            )
          ) {
            return true;
          }
        }
        return undefined;
      }

      if (verb === "cp" || verb === "install" || verb === "ln") {
        if (meta.appended || meta.xargsReplaceOnly) return true;
        const dests = parseCopyDestinations(args);
        if (dests.some((dest) => isDynamicOrProtectedFindExecTarget(dest, cmdDir, ctx))) {
          return true;
        }
        return undefined;
      }

      if (verb === "tee") {
        if (meta.appended || meta.xargsReplaceOnly) return true;
        const operands = collectOperands(args, { valueLong: new Set(["--output-error"]) });
        if (operands.some((op) => isDynamicOrProtectedFindExecTarget(op, cmdDir, ctx))) {
          return true;
        }
        return undefined;
      }

      if (verb === "dd") {
        if (meta.appended || meta.xargsReplaceOnly) return true;
        for (const arg of args) {
          if (arg.startsWith("of=")) {
            const target = arg.slice(3);
            if (isDynamicOrProtectedFindExecTarget(target, cmdDir, ctx)) return true;
          }
        }
        return undefined;
      }

      if (verb === "find") {
        const { exprStart } = splitFindArgs(args);
        const nested = tokenizeFindExpr(args.slice(exprStart), cmdDir, ctx, depth + 1);
        if (nested.hasDestructiveExec) return true;
        if (nested.hasDeleteAction) {
          const isPureNestedTypeDDelete =
            nested.hasTypeD &&
            !nested.hasDeleteBeforeTypeD &&
            !nested.hasDisjunction &&
            !nested.hasNegation &&
            !nested.hasAmbiguousExecTerminator;
          if (!isPureNestedTypeDDelete) return true;
        }
        return undefined;
      }

      return undefined;
    },
    TOO_DEEP,
  );

  return hit === TOO_DEEP || Boolean(hit);
}

function isDestructiveFindExec(execArgv, dir, ctx, depth = 0) {
  if (depth > FIND_EXEC_MAX_DEPTH) return true;
  if (!execArgv || execArgv.length === 0) return false;
  return inspectFindExecScript(singleQuoteWords(execArgv), dir, ctx, depth, {
    checkTopLevelRedirects: false,
  });
}

function isDynamicOrProtectedXargsTarget(
  target,
  targetDir,
  ctx,
  { checkHoldsRuns = false, treatExplicitPathAsDynamic = false } = {},
) {
  if (typeof target !== "string" || !target) return false;
  const expanded = expandEnvPrefix(target, ctx);
  if (expands(expanded)) return true;
  if (treatExplicitPathAsDynamic && isExplicitPathOperand(target)) return true;
  if (targetDir === undefined && !isAbsolute(expanded)) return true;
  return Boolean(
    checkOperandForRuns(target, targetDir, ctx, {
      allowMatchingOrigin: false,
      checkHoldsRuns,
      expandGlobs: true,
      verbLabel: "xargs inline shell",
    }),
  );
}

function hasDestructiveXargsRedirect(script, dir, ctx) {
  if (typeof script !== "string" || !script) return false;
  const redirects = extractOutputRedirects(script, dir, ctx);
  return redirects.some(({ target, dir: redirDir }) =>
    isDynamicOrProtectedXargsTarget(target, redirDir, ctx),
  );
}

function inspectXargsArgv(execArgv, dir, ctx, depth = 0) {
  if (depth > FIND_EXEC_MAX_DEPTH) return true;
  if (!execArgv || execArgv.length === 0) return false;
  return inspectXargsShellScript(singleQuoteWords(execArgv), dir, ctx, depth, {
    checkTopLevelRedirects: false,
  });
}

function inspectXargsShellScript(script, dir, ctx, depth = 0, { checkTopLevelRedirects = true } = {}) {
  if (depth > FIND_EXEC_MAX_DEPTH) return true;
  if (typeof script !== "string" || !script) return false;
  if (checkTopLevelRedirects && hasDestructiveXargsRedirect(script, dir, ctx)) {
    return true;
  }

  const hit = visitCommands(
    script,
    dir,
    (words, cmdDir, meta) => {
      if (meta.remote) return undefined;
      if (meta.opaque) return true;
      if (words.length === 0) return undefined;

      const cmdDirs = meta.dirs && meta.dirs.length > 0 ? meta.dirs : [cmdDir];
      if (expands(expandEnvPrefix(words[0], ctx))) return true;

      const rawBase = basename(words[0]);
      const lowerBase = rawBase.toLowerCase();
      const args = words.slice(1);

      // On case-insensitive filesystems (macOS), normalize uppercase wrapper names (`ENV`, `SUDO`, ...).
      if (CASE_INSENSITIVE && rawBase !== lowerBase && FIND_EXEC_SHELL_JS_WRAPPERS.has(lowerBase)) {
        for (const d of cmdDirs) {
          if (inspectXargsArgv([lowerBase, ...args], d, ctx, depth + 1)) return true;
        }
        return undefined;
      }

      const unwrapped = unwrapExtraFindExecWrapper(lowerBase, args);
      if (unwrapped) {
        if (unwrapped.script !== undefined) {
          if (expands(expandEnvPrefix(unwrapped.script, ctx))) return true;
          for (const d of cmdDirs) {
            if (inspectXargsShellScript(unwrapped.script, d, ctx, depth + 1)) return true;
          }
          return undefined;
        }
        if (unwrapped.argv && unwrapped.argv.length > 0) {
          for (const d of cmdDirs) {
            if (inspectXargsArgv(unwrapped.argv, d, ctx, depth + 1)) return true;
          }
        }
        return undefined;
      }

      if (FIND_EXEC_SHELLS.has(lowerBase)) {
        const parsed = parseRedirectShellInvocation(words);
        if (parsed) {
          if (parsed.scripts.length > 0) {
            const handledByShellJs = SHELL_NAMES.has(rawBase) ? new Set(shellScripts(words)) : null;
            for (const innerScript of parsed.scripts) {
              if (expands(expandEnvPrefix(innerScript, ctx))) return true;
              for (const d of cmdDirs) {
                if (hasDestructiveXargsRedirect(innerScript, d, ctx)) return true;
                if (
                  !handledByShellJs?.has(innerScript) &&
                  inspectXargsShellScript(innerScript, d, ctx, depth + 1, { checkTopLevelRedirects: false })
                ) {
                  return true;
                }
              }
            }
          } else if (
            parsed.readsStdin ||
            (parsed.scriptOperand &&
              /^[<=]\(/.test(parsed.scriptOperand) &&
              expands(expandEnvPrefix(parsed.scriptOperand, ctx)))
          ) {
            return true;
          }
        }
        return undefined;
      }

      if (lowerBase === "source" || lowerBase === ".") {
        const target = args[0] === "--" ? args[1] : args[0];
        if (target && /^[<=]\(/.test(target) && expands(expandEnvPrefix(target, ctx))) {
          return true;
        }
        return undefined;
      }

      if (lowerBase === "eval") {
        const evalWords = args[0] === "--" || args[0] === "-" ? args.slice(1) : args;
        if (evalWords.some((w) => expands(expandEnvPrefix(w, ctx)))) return true;
        if (evalWords.length > 0) {
          const evalScript = evalWords.join(" ");
          for (const d of cmdDirs) {
            if (hasDestructiveXargsRedirect(evalScript, d, ctx)) return true;
          }
        }
        return undefined;
      }

      const verb = FIND_EXEC_GNU_VERBS.has(lowerBase)
        ? lowerBase.slice(1)
        : lowerBase === "grmdir"
          ? "rmdir"
          : lowerBase;

      if (meta.appended || meta.xargsReplaceOnly) {
        if (verb === "git") {
          const parsed = gitGlobalOptions(words, cmdDir);
          let sub = words[parsed.index];
          let subArgs = words.slice(parsed.index + 1);
          if (sub) {
            const alias = gitAlias(parsed.settings, sub);
            if (alias?.unknown) return true;
            if (alias?.words) {
              sub = alias.words[0];
              subArgs = [...alias.words.slice(1), ...subArgs];
            }
          }
          const subLower = sub?.toLowerCase();
          if (subLower === "rm" || subLower === "mv" || subLower === "checkout") return true;
          if (subLower === "restore" && !isGitRestoreStagedOnly(subArgs)) return true;
          if (subLower === "clean" && !parseGitCleanArgs(subArgs).dryRun) return true;
        } else if (XARGS_DESTRUCTIVE_VERBS.has(verb)) {
          const isInPlaceOrAlways =
            verb === "sed"
              ? hasSedInPlaceFlag(args)
              : verb === "perl"
                ? hasPerlInPlaceFlag(args)
                : true;
          if (isInPlaceOrAlways) return true;
        }
      }

      for (const d of cmdDirs) {
        if (verb === "rm" || verb === "unlink" || verb === "rmdir") {
          const operands = collectOperands(args);
          if (
            operands.some((op) =>
              isDynamicOrProtectedXargsTarget(op, d, ctx, { checkHoldsRuns: verb !== "unlink" }),
            )
          ) {
            return true;
          }
          continue;
        }

        if (verb === "shred" || verb === "truncate") {
          const valueShort = verb === "shred" ? new Set(["n", "s"]) : new Set(["s", "r"]);
          const valueLong =
            verb === "shred"
              ? new Set(["--iterations", "--size", "--random-source"])
              : new Set(["--size", "--reference"]);
          const operands = collectOperands(args, { valueShort, valueLong });
          if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, d, ctx))) {
            return true;
          }
          continue;
        }

        if (verb === "mv") {
          const operands = collectOperands(args, {
            valueShort: new Set(["t", "S"]),
            valueLong: new Set(["--target-directory", "--suffix", "--backup"]),
          });
          for (let i = 0; i < args.length; i += 1) {
            if (args[i] === "--") break;
            if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
              operands.push(args[i + 1]);
            } else if (args[i].startsWith("--target-directory=")) {
              operands.push(args[i].slice("--target-directory=".length));
            } else if (args[i].startsWith("-t") && args[i].length > 2) {
              operands.push(args[i].slice(2));
            }
          }
          if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, d, ctx, { checkHoldsRuns: true }))) {
            return true;
          }
          continue;
        }

        if (verb === "sed") {
          if (!hasSedInPlaceFlag(args)) continue;
          const operands = extractSedFileOperands(args);
          if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, d, ctx))) {
            return true;
          }
          continue;
        }

        if (verb === "perl") {
          if (!hasPerlInPlaceFlag(args)) continue;
          const operands = collectOperands(args, {
            valueShort: new Set(["e", "E", "I", "M", "m"]),
            valueLong: new Set(),
          });
          if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, d, ctx))) {
            return true;
          }
          continue;
        }

        if (verb === "cp" || verb === "install" || verb === "ln") {
          const dests = parseCopyDestinations(args);
          if (dests.some((dest) => isDynamicOrProtectedXargsTarget(dest, d, ctx))) {
            return true;
          }
          continue;
        }

        if (verb === "tee") {
          const operands = collectOperands(args, { valueLong: new Set(["--output-error"]) });
          if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, d, ctx))) {
            return true;
          }
          continue;
        }

        if (verb === "dd") {
          for (const arg of args) {
            if (arg.startsWith("of=")) {
              if (isDynamicOrProtectedXargsTarget(arg.slice(3), d, ctx)) return true;
            } else if (!arg.includes("=") && expands(expandEnvPrefix(arg, ctx))) {
              return true;
            }
          }
          continue;
        }

        if (verb === "git") {
          const parsed = gitGlobalOptions(words, d);
          let sub = words[parsed.index];
          if (!sub) continue;
          let subArgs = words.slice(parsed.index + 1);
          const alias = gitAlias(parsed.settings, sub);
          if (alias?.unknown) return true;
          if (alias?.words) {
            sub = alias.words[0];
            subArgs = [...alias.words.slice(1), ...subArgs];
          }
          const subLower = sub.toLowerCase();
          if (subLower === "rm" || subLower === "mv") {
            const operands = collectOperands(subArgs);
            if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, parsed.dir, ctx, { checkHoldsRuns: true }))) {
              return true;
            }
            continue;
          }
          if (subLower === "restore") {
            if (isGitRestoreStagedOnly(subArgs)) continue;
            const operands = collectOperands(subArgs, {
              valueShort: GIT_RESTORE_VALUE_SHORT,
              valueLong: GIT_RESTORE_VALUE_LONG,
            });
            if (operands.some((op) => isDynamicOrProtectedXargsTarget(op, parsed.dir, ctx, { checkHoldsRuns: true }))) {
              return true;
            }
            continue;
          }
          if (subLower === "checkout") {
            const dashDashIdx = subArgs.indexOf("--");
            const operands = collectOperands(subArgs, {
              valueShort: new Set(["b", "B", "U"]),
              valueLong: new Set(["--conflict", "--orphan", "--pathspec-from-file"]),
            });
            const pathspecs = dashDashIdx !== -1 ? subArgs.slice(dashDashIdx + 1) : operands;
            const creatingBranch = dashDashIdx === -1 && hasGitCheckoutBranchCreateFlag(subArgs);
            if (
              (dashDashIdx !== -1 || !creatingBranch) &&
              pathspecs.some((op) =>
                isDynamicOrProtectedXargsTarget(op, parsed.dir, ctx, {
                  checkHoldsRuns: true,
                  treatExplicitPathAsDynamic: !creatingBranch,
                }),
              )
            ) {
              return true;
            }
            if (parsed.dir) {
              const { entryPath, realPath } = resolveTargetPaths(".", parsed.dir, ctx);
              if (
                (isCheckRunsPath(entryPath) || isCheckRunsPath(realPath)) &&
                !isExemptScratchTarget(entryPath, realPath, ctx)
              ) {
                return true;
              }
            }
            continue;
          }
          if (subLower === "clean") {
            const { dryRun, pathspecs } = parseGitCleanArgs(subArgs);
            if (dryRun) continue;
            if (parsed.dir === undefined) return true;
            if (
              pathspecs.some((op) =>
                isDynamicOrProtectedXargsTarget(op, parsed.dir, ctx, { checkHoldsRuns: true }),
              )
            ) {
              return true;
            }
            if (checkGitClean(subArgs, parsed.dir, ctx)) return true;
            continue;
          }
          continue;
        }

        if (verb === "find") {
          const { starts, exprStart } = splitFindArgs(args);
          const nested = tokenizeFindExpr(args.slice(exprStart), d, ctx, depth + 1);
          const hasDestructiveFind =
            nested.hasDestructiveExec ||
            (nested.hasDeleteAction &&
              !(
                nested.hasTypeD &&
                !nested.hasDeleteBeforeTypeD &&
                !nested.hasDisjunction &&
                !nested.hasNegation &&
                !nested.hasAmbiguousExecTerminator
              ));
          if (hasDestructiveFind) {
            const effectiveStarts = starts.length > 0 ? starts : ["."];
            if (
              effectiveStarts.some((s) =>
                isDynamicOrProtectedXargsTarget(s, d, ctx, { checkHoldsRuns: true }),
              )
            ) {
              return true;
            }
            if (checkFindCommand(args, d, ctx)) return true;
          }
          continue;
        }
      }

      return undefined;
    },
    TOO_DEEP,
  );

  return hit === TOO_DEEP || Boolean(hit);
}

function splitFindArgs(args) {
  const flagStarts = [];
  const positionalStarts = [];
  let exprStart = args.length;
  let afterGlobalOpts = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!afterGlobalOpts && positionalStarts.length === 0) {
      if (arg === "--") {
        afterGlobalOpts = true;
        continue;
      }
      if (/^-[HLPEXdsx]*f$/.test(arg) && args[i + 1] !== undefined) {
        flagStarts.push(args[i + 1]);
        i += 1;
        continue;
      }
      const attachedF =
        !FIND_F_PRIMARIES.has(arg) && !arg.startsWith("-files0-from=")
          ? /^-[HLPEXdsx]*f(.+)$/.exec(arg)
          : null;
      if (attachedF) {
        flagStarts.push(attachedF[1]);
        continue;
      }
      if (arg === "-D" && args[i + 1] !== undefined) {
        i += 1;
        continue;
      }
      if (/^-D.+$/.test(arg)) {
        continue;
      }
      if (/^-(?:[HLPEXdsx]+|O\d+)$/.test(arg)) {
        continue;
      }
    }
    if ((arg.length > 1 && arg.startsWith("-")) || arg === "(" || arg === "!") {
      exprStart = i;
      break;
    }
    positionalStarts.push(arg);
  }
  return { starts: [...flagStarts, ...positionalStarts], exprStart };
}

function tokenizeFindExpr(exprArgs, dir, ctx, depth = 0) {
  const tokens = [];
  let hasDeleteAction = false;
  let hasDestructiveExec = false;
  let hasTypeD = false;
  let hasDeleteBeforeTypeD = false;
  let hasDisjunction = false;
  let hasNegation = false;
  let hasAmbiguousExecTerminator = false;

  for (let i = 0; i < exprArgs.length; i += 1) {
    const arg = exprArgs[i];
    if (arg === "(") {
      tokens.push({ type: "lparen" });
    } else if (arg === ")") {
      tokens.push({ type: "rparen" });
    } else if (arg === "!" || arg === "-not") {
      hasNegation = true;
      tokens.push({ type: "not" });
    } else if (arg === "-a" || arg === "-and") {
      tokens.push({ type: "and" });
    } else if (arg === "-o" || arg === "-or") {
      hasDisjunction = true;
      tokens.push({ type: "or" });
    } else if (arg === ",") {
      hasDisjunction = true;
      tokens.push({ type: "comma" });
    } else if (arg === "-delete") {
      if (!hasTypeD) hasDeleteBeforeTypeD = true;
      hasDeleteAction = true;
      tokens.push({ type: "delete" });
    } else if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
      const allowsPlusTerminator = arg === "-exec" || arg === "-execdir";
      const execDir = arg.endsWith("dir") ? undefined : dir;
      const execStart = i;
      let end = i + 1;
      while (end < exprArgs.length) {
        const cur = exprArgs[end];
        if (cur === ";") break;
        if (cur === "+" && end > execStart + 1 && exprArgs[end - 1] === "{}") {
          // BSD find accepts `{} +` on `-ok`/`-okdir` while POSIX/GNU find keeps scanning
          // until `;`; stop here so following destructive actions are still seen, and mark
          // the expression ambiguous so filters/bypass cannot be trusted if any follow.
          if (!allowsPlusTerminator) hasAmbiguousExecTerminator = true;
          break;
        }
        end += 1;
      }
      const execArgv = exprArgs.slice(execStart + 1, end);
      const destructive = isDestructiveFindExec(execArgv, execDir, ctx, depth + 1);
      if (destructive) hasDestructiveExec = true;
      tokens.push({ type: destructive ? "destructiveExec" : "unknown" });
      i = end;
    } else if (arg === "-type") {
      if (exprArgs[i + 1] === "d") {
        hasTypeD = true;
        tokens.push({ type: "typeD" });
      } else {
        tokens.push({ type: "unknown" });
      }
      i += 1;
    } else if (arg === "-name" || arg === "-iname") {
      const pattern = exprArgs[i + 1];
      tokens.push(pattern !== undefined ? { type: "name", pattern } : { type: "unknown" });
      i += 1;
    } else if (arg === "-path" || arg === "-ipath" || arg === "-wholename" || arg === "-iwholename") {
      const pattern = exprArgs[i + 1];
      tokens.push(pattern !== undefined ? { type: "path", pattern } : { type: "unknown" });
      i += 1;
    } else if (arg === "-regex" || arg === "-iregex") {
      tokens.push({ type: "unknown" });
      i += 1;
    } else if (arg === "-fprintf") {
      tokens.push({ type: "unknown" });
      i += 2;
    } else if (FIND_ONE_ARG_PRIMARIES.has(arg) || /^-newer[aBcm][aBcmt]$/.test(arg)) {
      tokens.push({ type: "unknown" });
      i += 1;
    } else {
      tokens.push({ type: "unknown" });
    }
  }

  return {
    tokens,
    hasDeleteAction,
    hasDestructiveExec,
    hasTypeD,
    hasDeleteBeforeTypeD,
    hasDisjunction,
    hasNegation,
    hasAmbiguousExecTerminator,
  };
}

function parseFindExpr(tokens) {
  let pos = 0;

  function parseComma(depth) {
    let left = parseOr(depth);
    if (!left) return null;
    while (pos < tokens.length && tokens[pos].type === "comma") {
      pos += 1;
      const right = parseOr(depth);
      if (!right) return null;
      left = { type: "comma", left, right };
    }
    return left;
  }

  function parseOr(depth) {
    let left = parseAnd(depth);
    if (!left) return null;
    while (pos < tokens.length && tokens[pos].type === "or") {
      pos += 1;
      const right = parseAnd(depth);
      if (!right) return null;
      left = { type: "or", left, right };
    }
    return left;
  }

  function parseAnd(depth) {
    let left = parseNot(depth);
    if (!left) return null;
    while (pos < tokens.length) {
      const next = tokens[pos].type;
      if (next === "rparen" || next === "or" || next === "comma") break;
      if (next === "and") pos += 1;
      const right = parseNot(depth);
      if (!right) return null;
      left = { type: "and", left, right };
    }
    return left;
  }

  function parseNot(depth) {
    if (depth > FIND_MAX_PARSE_DEPTH || pos >= tokens.length) return null;
    if (tokens[pos].type === "not") {
      pos += 1;
      const operand = parseNot(depth + 1);
      if (!operand) return null;
      return { type: "not", operand };
    }
    if (tokens[pos].type === "lparen") {
      pos += 1;
      const inner = parseComma(depth + 1);
      if (!inner || pos >= tokens.length || tokens[pos].type !== "rparen") return null;
      pos += 1;
      return inner;
    }
    const tok = tokens[pos];
    if (tok.type === "rparen" || tok.type === "and" || tok.type === "or" || tok.type === "comma") {
      return null;
    }
    pos += 1;
    return tok;
  }

  if (tokens.length === 0) return null;
  const ast = parseComma(0);
  if (!ast || pos !== tokens.length) return null;
  return ast;
}

/**
 * Whether a `find` `fnmatch(3)` pattern (`-name`/`-iname`/`-path`/`-ipath`/`-wholename`/
 * `-iwholename`) can match `text`, ignoring case and honoring POSIX/BSD/GNU backslash
 * escapes both outside and inside `[...]`. Unparseable patterns conservatively match.
 */
function findGlobMatches(pattern, text) {
  const escapeCharClass = (ch) => ch.replace(/[\\\]\-^]/g, "\\$&");
  const escapeLiteral = (ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === "\\") {
      if (i + 1 < pattern.length) {
        source += escapeLiteral(pattern[i + 1]);
        i += 1;
      } else {
        source += "\\\\";
      }
    } else if (c === "*") {
      source += ".*";
    } else if (c === "?") {
      source += ".";
    } else if (c === "[") {
      let j = i + 1;
      let negated = false;
      if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) {
        negated = true;
        j += 1;
      }
      const items = [];
      let hasPosixClass = false;
      let close = -1;
      while (j < pattern.length) {
        if (pattern[j] === "]" && items.length > 0) {
          close = j;
          break;
        }
        if (
          pattern[j] === "[" &&
          j + 1 < pattern.length &&
          (pattern[j + 1] === ":" || pattern[j + 1] === "=" || pattern[j + 1] === ".")
        ) {
          const marker = pattern[j + 1];
          const endClass = pattern.indexOf(`${marker}]`, j + 2);
          if (endClass !== -1) {
            hasPosixClass = true;
            items.push({ posix: true });
            j = endClass + 2;
            continue;
          }
        }
        if (pattern[j] === "\\" && j + 1 < pattern.length) {
          items.push({ char: pattern[j + 1], escaped: true });
          j += 2;
          continue;
        }
        items.push({ char: pattern[j], escaped: false });
        j += 1;
      }
      if (close !== -1) {
        if (hasPosixClass) {
          source += ".";
        } else {
          let cls = negated ? "^" : "";
          for (let k = 0; k < items.length; k += 1) {
            const cur = items[k];
            const next = items[k + 1];
            const end = items[k + 2];
            if (next && !next.escaped && next.char === "-" && end) {
              cls += `${escapeCharClass(cur.char)}-${escapeCharClass(end.char)}`;
              k += 2;
            } else {
              cls += escapeCharClass(cur.char);
            }
          }
          source += `[${cls}]`;
        }
        i = close;
      } else {
        source += "\\[";
      }
    } else {
      source += escapeLiteral(c);
    }
  }
  try {
    return new RegExp(`^${source}$`, "is").test(text);
  } catch {
    return true;
  }
}

function findPatternMatches(pattern, text) {
  return expands(pattern) || findGlobMatches(pattern, text) || globMatches(pattern, text);
}

/**
 * Conservatively evaluates a parsed `find` expression against a candidate entry
 * (`{ base, shown, full, isDir }`), tracking whether the expression may evaluate
 * to true/false and whether any destructive action may execute on the entry.
 */
function evalFindExpr(node, entry) {
  switch (node.type) {
    case "typeD":
      return entry.isDir
        ? { mayTrue: true, mayFalse: false, mayDestroy: false }
        : { mayTrue: false, mayFalse: true, mayDestroy: false };
    case "name":
      // Keep `mayFalse: true` even on case-insensitive match so negated `-name` stays conservative.
      return { mayTrue: findPatternMatches(node.pattern, entry.base), mayFalse: true, mayDestroy: false };
    case "path": {
      const matched =
        (entry.rawShown !== undefined && findPatternMatches(node.pattern, entry.rawShown)) ||
        findPatternMatches(node.pattern, entry.shown) ||
        findPatternMatches(node.pattern, entry.full);
      return { mayTrue: matched, mayFalse: true, mayDestroy: false };
    }
    case "delete":
      // `-delete` removes files and empty directories; it cannot remove a non-empty
      // ancestor directory holding stored runs.
      return { mayTrue: true, mayFalse: true, mayDestroy: !entry.isDir };
    case "destructiveExec":
      return { mayTrue: true, mayFalse: true, mayDestroy: true };
    case "unknown":
      return { mayTrue: true, mayFalse: true, mayDestroy: false };
    case "not": {
      const inner = evalFindExpr(node.operand, entry);
      return { mayTrue: inner.mayFalse, mayFalse: inner.mayTrue, mayDestroy: inner.mayDestroy };
    }
    case "and": {
      const left = evalFindExpr(node.left, entry);
      if (!left.mayTrue) {
        return { mayTrue: false, mayFalse: true, mayDestroy: left.mayDestroy };
      }
      const right = evalFindExpr(node.right, entry);
      return {
        mayTrue: right.mayTrue,
        mayFalse: left.mayFalse || right.mayFalse,
        mayDestroy: left.mayDestroy || right.mayDestroy,
      };
    }
    case "or": {
      const left = evalFindExpr(node.left, entry);
      if (!left.mayFalse) {
        return { mayTrue: true, mayFalse: false, mayDestroy: left.mayDestroy };
      }
      const right = evalFindExpr(node.right, entry);
      return {
        mayTrue: left.mayTrue || right.mayTrue,
        mayFalse: right.mayFalse,
        mayDestroy: left.mayDestroy || right.mayDestroy,
      };
    }
    case "comma": {
      const left = evalFindExpr(node.left, entry);
      const right = evalFindExpr(node.right, entry);
      return {
        mayTrue: right.mayTrue,
        mayFalse: right.mayFalse,
        mayDestroy: left.mayDestroy || right.mayDestroy,
      };
    }
    default:
      return { mayTrue: true, mayFalse: true, mayDestroy: true };
  }
}

function formatFindRawPath(start, rel) {
  if (!rel) return start;
  return start.endsWith("/") ? `${start}${rel}` : `${start}/${rel}`;
}

function checkFindCommand(args, dir, ctx) {
  const { starts, exprStart } = splitFindArgs(args);

  const {
    tokens,
    hasDeleteAction,
    hasDestructiveExec,
    hasTypeD,
    hasDeleteBeforeTypeD,
    hasDisjunction,
    hasNegation,
    hasAmbiguousExecTerminator,
  } = tokenizeFindExpr(args.slice(exprStart), dir, ctx);

  if (!hasDeleteAction && !hasDestructiveExec) return undefined;

  // Only allow `-type d` to skip `checkFindCommand` when `-delete` is the sole destructive
  // action, `-type d` precedes `-delete`, and no disjunction (`-o`/`-or`/`,`) or negation
  // (`!`/`-not`) is present.
  const isPureTypeDDelete =
    hasDeleteAction &&
    !hasDestructiveExec &&
    hasTypeD &&
    !hasDeleteBeforeTypeD &&
    !hasDisjunction &&
    !hasNegation &&
    !hasAmbiguousExecTerminator;
  if (isPureTypeDDelete) return undefined;

  const ast = hasAmbiguousExecTerminator ? null : parseFindExpr(tokens);
  const effectiveStarts = starts.length > 0 ? starts : ["."];

  for (const s of effectiveStarts) {
    if (dir === undefined && !isAbsolute(expandEnvPrefix(s, ctx))) {
      if (isCheckRunsPath(s)) return formatDeny(`find from ${s}`);
      continue;
    }
    const baseDir = dir ?? "/";
    const { entryPath, realPath } = resolveTargetPaths(s, baseDir, ctx);
    if (isExemptScratchTarget(entryPath, realPath, ctx)) continue;

    const held = findStoredRunsUnder(realPath);
    const hitsPath = isCheckRunsPath(entryPath) || isCheckRunsPath(realPath);
    if (!held && !hitsPath) continue;

    if (!ast) {
      return formatDeny(`find from ${s}, which holds stored runs`);
    }

    const runs = held?.runs ?? [join(realPath, "run.jsonl")];
    const baseForShown = held?.baseDir ?? realPath;
    const cleanStart = stripTrailingSlashes(s) || "/";
    const startPrefix = cleanStart === "/" ? "" : cleanStart;
    const checkedAncestors = new Set();

    for (const run of runs) {
      const isDirectFile = run === realPath;
      const rel = isDirectFile ? "" : relative(baseForShown, run).split(sep).join("/");
      const rawShown = formatFindRawPath(s, rel);
      const shown = rel ? `${startPrefix}/${rel}` : cleanStart;
      const fileEntry = { base: basename(run), rawShown, shown, full: run, isDir: false };
      if (evalFindExpr(ast, fileEntry).mayDestroy) {
        return formatDeny(`find from ${s}, which holds stored runs`);
      }

      if (hasDestructiveExec && !isDirectFile) {
        const relParts = rel ? rel.split("/") : [];
        // Check the start directory itself and each ancestor directory down to the run's parent.
        for (let depth = 0; depth < relParts.length; depth += 1) {
          const ancRel = relParts.slice(0, depth).join("/");
          const ancFull = ancRel ? join(baseForShown, ancRel) : baseForShown;
          if (checkedAncestors.has(ancFull)) continue;
          checkedAncestors.add(ancFull);
          const ancRawShown = formatFindRawPath(s, ancRel);
          const ancShown = ancRel ? `${startPrefix}/${ancRel}` : cleanStart;
          const ancBase = ancRel ? basename(ancRel) : basename(cleanStart) || cleanStart;
          if (
            evalFindExpr(ast, {
              base: ancBase,
              rawShown: ancRawShown,
              shown: ancShown,
              full: ancFull,
              isDir: true,
            }).mayDestroy
          ) {
            return formatDeny(`find from ${s}, which holds stored runs`);
          }
        }
      }
    }
  }
  return undefined;
}

const GIT_RESTORE_VALUE_SHORT = new Set(["s", "U"]);
const GIT_RESTORE_VALUE_LONG = new Set([
  "--source",
  "--conflict",
  "--unified",
  "--inter-hunk-context",
  "--pathspec-from-file",
]);

export function isGitRestoreStagedOnly(args) {
  let staged = false;
  let worktree = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--staged") {
      staged = true;
      continue;
    }
    if (arg === "--no-staged") {
      staged = false;
      continue;
    }
    if (arg === "--worktree") {
      worktree = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (eq === -1 && GIT_RESTORE_VALUE_LONG.has(flag)) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "S") {
          staged = true;
        } else if (ch === "W") {
          worktree = true;
        } else if (GIT_RESTORE_VALUE_SHORT.has(ch)) {
          if (k === arg.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return staged && !worktree;
}

function hasGitCheckoutBranchCreateFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--orphan" || arg.startsWith("--orphan=")) return true;
    if (arg === "--conflict" || arg === "--pathspec-from-file") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "b" || ch === "B") return true;
        if (ch === "U") {
          if (k === arg.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return false;
}

function isExplicitPathOperand(op) {
  return (
    op === "." ||
    op === ".." ||
    op.startsWith("./") ||
    op.startsWith("../") ||
    op.startsWith("/")
  );
}

export function parseGitCleanArgs(args) {
  let dryRun = false;
  let includeIgnored = false;
  const pathspecs = [];
  let afterDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDash) {
      pathspecs.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.length >= 6 && "--no-dry-run".startsWith(arg)) {
      dryRun = false;
      continue;
    }
    if (arg.length >= 3 && "--exclude".startsWith(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "n") {
          dryRun = true;
        } else if (ch === "x" || ch === "X") {
          includeIgnored = true;
        } else if (ch === "e") {
          if (k === arg.length - 1) i += 1;
          break;
        }
      }
      continue;
    }
    pathspecs.push(arg);
  }

  return { dryRun, includeIgnored, pathspecs };
}

function checkGitClean(args, dir, ctx) {
  const { dryRun, includeIgnored, pathspecs } = parseGitCleanArgs(args);

  if (dryRun) return undefined;

  for (const spec of pathspecs) {
    const hit = checkOperandForRuns(spec, dir, ctx, { checkHoldsRuns: true, verbLabel: "git clean" });
    if (hit) return hit;
  }

  if (!dir) return undefined;
  const topRes = ctx.git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
  if (!topRes || topRes.status !== 0) return undefined;
  const top = stripTrailingSlashes(resolveRealPath(topRes.stdout.trim(), "/", ctx.home));
  if (!top) return undefined;
  if (isExemptScratchTarget(top, top, ctx)) return undefined;

  const lsArgs = ["ls-files", "--others"];
  if (!includeIgnored) lsArgs.push("--exclude-standard");
  lsArgs.push("--", ":(top)*.research/lab/checks/*.jsonl");
  const lsRes = ctx.git(top, lsArgs);
  if (!lsRes || lsRes.status !== 0) return undefined;

  const untrackedRuns = lsRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (untrackedRuns.length === 0) return undefined;

  if (pathspecs.length === 0) {
    return formatDeny(`git clean, with untracked run ${untrackedRuns[0]}`);
  }

  // When pathspecs are given, only deny if at least one pathspec covers an untracked run.
  for (const spec of pathspecs) {
    const { realPath: specReal } = resolveTargetPaths(spec, dir, ctx);
    for (const runRel of untrackedRuns) {
      const runAbs = join(top, runRel);
      if (isWithinDir(runAbs, specReal) || isWithinDir(specReal, runAbs)) {
        return formatDeny(`git clean ${spec}, with untracked run ${runRel}`);
      }
    }
  }
  return undefined;
}

/**
 * Evaluates a shell command string against `.research/lab/checks/` protection.
 * Returns a human-readable deny reason string, or `undefined` when allowed.
 */
export function findCheckRunCommandViolation(command, cwd = process.cwd(), options = {}) {
  if (typeof command !== "string" || !command.trim()) return undefined;
  if (!mightTouchCheckRuns(command, cwd)) return undefined;

  const ctx = buildContext(options);
  const resolvedCwd = cwd ? resolveRealPath(cwd, "/", ctx.home) : resolveRealPath(process.cwd(), "/", ctx.home);

  // 1. Check output redirections (`>`, `>>`, `>|`, `&>`, `&>>`, `<>`) in top-level and nested scripts.
  const redirects = extractOutputRedirects(command, resolvedCwd, ctx);
  for (const { target, dir, lastKnownDir } of redirects) {
    const hit = checkOperandForRuns(target, dir, ctx, { verbLabel: "redirect into" });
    if (hit) return hit;
    if (
      dir === undefined &&
      !isAbsolute(expandEnvPrefix(target, ctx)) &&
      relativeRedirectWithUnknownDirCouldHitRuns(command, target, resolvedCwd, lastKnownDir, ctx)
    ) {
      return formatDeny(`redirect into ${target}`);
    }
  }

  // 2. Visit every executed command (through wrappers, cd/pushd/popd, sh -c, eval, find -exec, xargs).
  const result = visitCommands(
    command,
    resolvedCwd,
    (words, dir, meta) => {
      if (meta.remote) return undefined;
      if (words.length === 0) return undefined;

      const candidateDirs = meta.dirs && meta.dirs.length > 0 ? meta.dirs : [dir];
      const mentionsCheckRuns = (d) =>
        commandTextMentionsCheckRuns(command, d, ctx) ||
        (d === undefined && commandTextMentionsCheckRuns(command, resolvedCwd, ctx));

      if (meta.opaque) {
        for (const d of candidateDirs) {
          if (mentionsCheckRuns(d)) {
            return formatDeny(`opaque ${words.join(" ")}`);
          }
        }
        return undefined;
      }

      let verb = basename(words[0]).toLowerCase();
      let args = words.slice(1);
      let effectiveDirs = candidateDirs;

      if (verb === "git") {
        // Resolve `git -C <dir>` per candidate dir.
        const parsedPerDir = candidateDirs.map((d) => gitGlobalOptions(words, d));
        const subIndex = parsedPerDir[0].index;
        const sub = words[subIndex];
        if (!sub) return undefined;
        verb = `git ${sub.toLowerCase()}`;
        args = words.slice(subIndex + 1);
        effectiveDirs = [...new Set(parsedPerDir.map((p) => p.dir))];
      }

      // Inspect inline shell scripts invoked under xargs for positional/dynamic mutations,
      // output redirects, and eval/nested-shell execution when the command mentions check runs.
      if (meta.appended || meta.xargsReplaceOnly) {
        const unwrappedXargs = unwrapRedirectCommand(
          words.map((word) => ({ word, quoted: true })),
          candidateDirs,
          resolvedCwd,
          ctx,
        );
        if (unwrappedXargs.scripts.length > 0) {
          const shellLabel = basename(unwrappedXargs.words[0] || words[0]).toLowerCase();
          for (const { script, dirs: scriptDirs } of unwrappedXargs.scripts) {
            for (const d of scriptDirs) {
              if (mentionsCheckRuns(d) && inspectXargsShellScript(script, d, ctx)) {
                return formatDeny(`xargs ${shellLabel} -c`);
              }
            }
          }
        }
      }

      // Check xargs-supplied dynamic operands against check-runs mentions in the pipeline.
      if ((meta.appended || meta.xargsReplaceOnly) && XARGS_DESTRUCTIVE_VERBS.has(verb)) {
        const isInPlaceOrAlways =
          verb === "sed"
            ? hasSedInPlaceFlag(args)
            : verb === "perl"
              ? hasPerlInPlaceFlag(args)
              : verb === "git restore"
                ? !isGitRestoreStagedOnly(args)
                : true;
        if (isInPlaceOrAlways) {
          for (const d of effectiveDirs) {
            if (mentionsCheckRuns(d)) {
              return formatDeny(`xargs ${verb}`);
            }
          }
        }
      }

      for (const d of effectiveDirs) {
        if (verb === "rm" || verb === "unlink") {
          const operands = collectOperands(args);
          const allowOrigin = !meta.appended && !meta.xargsReplaceOnly;
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              allowMatchingOrigin: allowOrigin,
              checkHoldsRuns: verb === "rm",
              expandGlobs: true,
              verbLabel: verb,
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "rmdir" || verb === "git rm") {
          const operands = collectOperands(args);
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              allowMatchingOrigin: false,
              checkHoldsRuns: true,
              expandGlobs: true,
              verbLabel: verb,
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "shred" || verb === "truncate") {
          const valueShort = verb === "shred" ? new Set(["n", "s"]) : new Set(["s", "r"]);
          const valueLong =
            verb === "shred"
              ? new Set(["--iterations", "--size", "--random-source"])
              : new Set(["--size", "--reference"]);
          const operands = collectOperands(args, { valueShort, valueLong });
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              expandGlobs: true,
              verbLabel: verb,
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "mv" || verb === "git mv") {
          const valueShort = verb === "mv" ? new Set(["t", "S"]) : new Set();
          const valueLong = verb === "mv" ? new Set(["--target-directory", "--suffix", "--backup"]) : new Set();
          const operands = collectOperands(args, { valueShort, valueLong });
          // Also inspect explicit `-t <dir>` / `--target-directory=<dir>` destination.
          if (verb === "mv") {
            for (let i = 0; i < args.length; i += 1) {
              if (args[i] === "--") break;
              if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
                operands.push(args[i + 1]);
              } else if (args[i].startsWith("--target-directory=")) {
                operands.push(args[i].slice("--target-directory=".length));
              }
            }
          }
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              checkHoldsRuns: true,
              expandGlobs: true,
              verbLabel: verb,
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "git restore") {
          if (isGitRestoreStagedOnly(args)) continue;
          const operands = collectOperands(args, {
            valueShort: GIT_RESTORE_VALUE_SHORT,
            valueLong: GIT_RESTORE_VALUE_LONG,
          });
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              checkHoldsRuns: true,
              expandGlobs: true,
              verbLabel: "git restore",
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "git checkout") {
          const operands = collectOperands(args, {
            valueShort: new Set(["b", "B", "U"]),
            valueLong: new Set(["--conflict", "--orphan", "--pathspec-from-file"]),
          });
          const dashDashIdx = args.indexOf("--");
          const pathspecs = dashDashIdx !== -1 ? args.slice(dashDashIdx + 1) : operands;
          const creatingBranch = dashDashIdx === -1 && hasGitCheckoutBranchCreateFlag(args);
          for (const op of pathspecs) {
            const hit = checkOperandForRuns(op, d, ctx, {
              checkHoldsRuns: dashDashIdx !== -1 || !creatingBranch || isExplicitPathOperand(op),
              expandGlobs: true,
              verbLabel: "git checkout",
            });
            if (hit) return hit;
          }
          // If running from inside `.research/lab/checks` with any checkout target (e.g. `git checkout -- .`), refuse.
          if (d) {
            const { entryPath, realPath } = resolveTargetPaths(".", d, ctx);
            if ((isCheckRunsPath(entryPath) || isCheckRunsPath(realPath)) && !isExemptScratchTarget(entryPath, realPath, ctx)) {
              return formatDeny("git checkout inside .research/lab/checks");
            }
          }
          continue;
        }

        if (verb === "git clean") {
          const hit = checkGitClean(args, d, ctx);
          if (hit) return hit;
          continue;
        }

        if (verb === "sed") {
          if (!hasSedInPlaceFlag(args)) continue;
          const operands = extractSedFileOperands(args);
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              expandGlobs: true,
              verbLabel: "sed -i",
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "perl") {
          if (!hasPerlInPlaceFlag(args)) continue;
          const operands = collectOperands(args, {
            valueShort: new Set(["e", "E", "I", "M", "m"]),
            valueLong: new Set(),
          });
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              expandGlobs: true,
              verbLabel: "perl -i",
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "cp" || verb === "install" || verb === "ln") {
          const dests = parseCopyDestinations(args);
          for (const dest of dests) {
            const hit = checkOperandForRuns(dest, d, ctx, {
              verbLabel: `${verb} into`,
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "tee") {
          const operands = collectOperands(args, {
            valueLong: new Set(["--output-error"]),
          });
          for (const op of operands) {
            const hit = checkOperandForRuns(op, d, ctx, {
              verbLabel: "tee",
            });
            if (hit) return hit;
          }
          continue;
        }

        if (verb === "dd") {
          for (const arg of args) {
            if (arg.startsWith("of=")) {
              const target = arg.slice(3);
              if (target) {
                const hit = checkOperandForRuns(target, d, ctx, {
                  verbLabel: "dd",
                });
                if (hit) return hit;
              }
            }
          }
          continue;
        }

        if (verb === "find") {
          const hit = checkFindCommand(args, d, ctx);
          if (hit) return hit;
          continue;
        }
      }

      return undefined;
    },
    TOO_DEEP,
  );

  return result === TOO_DEEP ? undefined : result;
}

if (import.meta.main) {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  const input = JSON.parse(raw);
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const toolName = input?.tool_name ?? "";
  let violation;
  if (typeof input?.tool_input?.command === "string") {
    violation = findCheckRunCommandViolation(input.tool_input.command, cwd);
  } else {
    const filePath = extractCheckRunFilePathArg(input?.tool_input);
    if (filePath) {
      violation = findCheckRunFileViolation({ toolName, filePath, cwd });
    }
  }
  if (violation) {
    process.stderr.write(`Blocked by the guard-check-runs hook: ${violation}\n`);
    process.exit(2);
  }
}
