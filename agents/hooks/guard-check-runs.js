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
import { expands, gitAlias, gitGlobalOptions, GLOB, globMatches, parseScript, visitCommands } from "./shell.js";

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
const RESEARCH_LAB_DIR_RE = CASE_INSENSITIVE
  ? /(?:^|\/)\.research\/lab(?:\/|$)/i
  : /(?:^|\/)\.research\/lab(?:\/|$)/;
const JSONL_RE = CASE_INSENSITIVE ? /\.jsonl$/i : /\.jsonl$/;

const PREFILTER_RE =
  /(?:^|[\s;|&<>/(!{`$=])(?:rm|rmdir|unlink|shred|truncate|mv|git|sed|perl|find|cp|install|ln|tee|dd|xargs)(?:[\s;|&<>]|$)|\.research(?:\/|$)/i;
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
const TOO_DEEP = Symbol("tooDeep");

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
  if (typeof cwd === "string" && RESEARCH_LAB_DIR_RE.test(cwd)) return true;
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

/**
 * Quote-aware scanner extracting output redirection targets (`>`, `>>`, `>|`, `&>`, `&>>`, `<>`,
 * `<fd>>...`) along with the best-effort working directory after simple `cd <dir>` commands.
 * Ignores redirects inside single/double quotes, heredocs, comments, fd duplications (`>&2`),
 * and process substitutions (`>(...)`).
 */
function extractOutputRedirects(source, initialCwd, ctx, depth = 0) {
  if (depth > MAX_REDIRECT_DEPTH || typeof source !== "string" || !source) return [];
  const results = [];
  let dir = initialCwd;
  let cmdWords = [];
  let i = 0;

  const readWord = (startIdx) => {
    let idx = startIdx;
    while (idx < source.length && (source[idx] === " " || source[idx] === "\t")) idx += 1;
    let out = "";
    let started = false;
    while (idx < source.length) {
      const ch = source[idx];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "<" || ch === ">" || ch === "(" || ch === ")") {
        break;
      }
      started = true;
      if (ch === "'") {
        const close = source.indexOf("'", idx + 1);
        if (close === -1) {
          out += source.slice(idx + 1);
          idx = source.length;
        } else {
          out += source.slice(idx + 1, close);
          idx = close + 1;
        }
      } else if (ch === '"') {
        idx += 1;
        while (idx < source.length && source[idx] !== '"') {
          if (source[idx] === "\\" && idx + 1 < source.length) {
            const nextCh = source[idx + 1];
            if (nextCh === "\n") {
              idx += 2;
              continue;
            }
            if ('"$`\\'.includes(nextCh)) {
              out += nextCh;
              idx += 2;
              continue;
            }
          }
          out += source[idx++];
        }
        if (source[idx] === '"') idx += 1;
      } else if (ch === "\\" && idx + 1 < source.length) {
        if (source[idx + 1] === "\n") {
          idx += 2;
        } else {
          out += source[idx + 1];
          idx += 2;
        }
      } else {
        out += ch;
        idx += 1;
      }
    }
    return { word: started ? out : "", nextIdx: idx };
  };

  const applySimpleCd = () => {
    if (cmdWords.length >= 2 && cmdWords[0] === "cd") {
      const target = cmdWords.find((w, idx) => idx > 0 && w !== "--" && !w.startsWith("-"));
      if (target && !expands(target) && !GLOB.test(target) && target !== "-") {
        const expanded = expandEnvPrefix(target, ctx);
        dir = dir ? (isAbsolute(expanded) ? resolve(expanded) : resolve(dir, expanded)) : (isAbsolute(expanded) ? resolve(expanded) : undefined);
      } else if (target) {
        dir = undefined;
      }
    }
    cmdWords = [];
  };

  let pendingHeredocs = [];
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\n") {
      applySimpleCd();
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
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")") {
      applySimpleCd();
      i += 1;
      continue;
    }
    if (ch === "&") {
      if (source[i + 1] === ">") {
        i += 2;
        if (source[i] === ">") i += 1;
        if (source[i] === "&" || source[i] === "(") continue;
        const { word, nextIdx } = readWord(i);
        i = nextIdx;
        if (word) results.push({ target: word, dir });
        continue;
      }
      applySimpleCd();
      i += source[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (ch === "<") {
      if (source[i + 1] === "<" && source[i + 2] !== "<") {
        i += 2;
        if (source[i] === "-") i += 1;
        const { word, nextIdx } = readWord(i);
        i = nextIdx;
        if (word) pendingHeredocs.push(word);
        continue;
      }
      if (source[i + 1] === ">") {
        i += 2;
        const { word, nextIdx } = readWord(i);
        i = nextIdx;
        if (word) results.push({ target: word, dir });
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === ">") {
      if (source[i + 1] === "(") {
        // Process substitution `>(...)` — handled recursively via parseScript below.
        i += 2;
        continue;
      }
      i += 1;
      if (source[i] === ">" || source[i] === "|") i += 1;
      if (source[i] === "&") {
        // Descriptor duplication `>&2` / `>&-`.
        i += 1;
        while (i < source.length && /[\d-]/.test(source[i])) i += 1;
        continue;
      }
      const { word, nextIdx } = readWord(i);
      i = nextIdx;
      if (word) results.push({ target: word, dir });
      continue;
    }
    // Check for fd-prefixed redirect like `1>`, `2>>`, `3>|`, `3<>`.
    if (/\d/.test(ch)) {
      let j = i;
      while (j < source.length && /\d/.test(source[j])) j += 1;
      if (source[j] === ">" || (source[j] === "<" && source[j + 1] === ">")) {
        i = j;
        continue;
      }
    }
    const { word, nextIdx } = readWord(i);
    if (nextIdx === i) {
      i += 1;
      continue;
    }
    i = nextIdx;
    if (word) cmdWords.push(word);
  }
  applySimpleCd();

  // Also scan nested substitutions, process substitutions, `sh -c`, and `eval` scripts.
  try {
    const { commands } = parseScript(source);
    let subDir = initialCwd;
    for (const cmd of commands) {
      for (const sub of [...cmd.substitutions, ...cmd.processSubs]) {
        results.push(...extractOutputRedirects(sub, subDir, ctx, depth + 1));
      }
      const argv = cmd.argv;
      let idx = 0;
      while (idx < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[idx])) idx += 1;
      const name = argv[idx] ? basename(argv[idx]).toLowerCase() : "";
      if (name === "cd" && argv[idx + 1] && !argv[idx + 1].startsWith("-") && !expands(argv[idx + 1])) {
        const expanded = expandEnvPrefix(argv[idx + 1], ctx);
        subDir = subDir
          ? (isAbsolute(expanded) ? resolve(expanded) : resolve(subDir, expanded))
          : (isAbsolute(expanded) ? resolve(expanded) : undefined);
      } else if (SHELL_NAMES.has(name)) {
        for (const inp of cmd.inputs) {
          results.push(...extractOutputRedirects(inp, subDir, ctx, depth + 1));
        }
        for (let k = idx + 1; k < argv.length; k += 1) {
          const opt = argv[k];
          if (opt === "-o" || opt === "+o" || opt === "-O" || opt === "+O" || opt === "--rcfile" || opt === "--init-file") {
            k += 1;
          } else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(opt)) {
            if (argv[k + 1]) results.push(...extractOutputRedirects(argv[k + 1], subDir, ctx, depth + 1));
            break;
          } else if (!/^[-+]/.test(opt)) {
            break;
          }
        }
      } else if (name === "eval") {
        const evalWords = argv[idx + 1] === "--" || argv[idx + 1] === "-" ? argv.slice(idx + 2) : argv.slice(idx + 1);
        if (evalWords.length > 0) {
          results.push(...extractOutputRedirects(evalWords.join(" "), subDir, ctx, depth + 1));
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

function commandTextMentionsCheckRuns(command, dir, ctx) {
  const norm = normalizePrefilter(command);
  if (/\.research\/lab\/checks/i.test(norm)) {
    // Extract tokens mentioning `.research/lab/checks` and verify at least one is not scratch.
    const matches = norm.match(/[^\s;|&<>()'`"]*\.research\/lab\/checks[^\s;|&<>()'`"]*/gi) ?? [];
    if (matches.length === 0) return true;
    for (const token of matches) {
      const { entryPath, realPath } = resolveTargetPaths(token, dir || "/", ctx);
      if (!isExemptScratchTarget(entryPath, realPath, ctx)) return true;
    }
    return false;
  }
  if (dir) {
    const { entryPath, realPath } = resolveTargetPaths(".", dir, ctx);
    if (!isExemptScratchTarget(entryPath, realPath, ctx)) {
      if (isCheckRunsPath(entryPath) || isCheckRunsPath(realPath)) return true;
      if (RESEARCH_LAB_DIR_RE.test(realPath) && /(?:^|[\s'"=/])checks(?:\/|[\s'"]|$)/i.test(norm)) {
        return true;
      }
    }
  }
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
const FIND_EXEC_EXTRA_WRAPPER_VALUE_OPTS = {
  sudo: new Set([
    "--user",
    "--group",
    "--host",
    "--prompt",
    "--close-from",
    "--chroot",
    "--command-timeout",
    "--other-user",
    "--role",
    "--type",
  ]),
  nice: new Set(["--adjustment"]),
  env: new Set(["-a", "--argv0"]),
  stdbuf: new Set(["--input", "--output", "--error"]),
  time: new Set(["--format", "--output"]),
};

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

function hasDanglingWrapperValueOption(meta) {
  const last = meta.wrappers?.at(-1);
  if (!last || !last.rawArgs || last.rawArgs.length === 0) return null;
  const lastRaw = last.rawArgs.at(-1);
  const extraOpts = FIND_EXEC_EXTRA_WRAPPER_VALUE_OPTS[last.name];
  if (!extraOpts) return null;
  if (extraOpts.has(lastRaw)) return last.name;
  if (last.name === "env" && /^-[A-Za-z]*a$/.test(lastRaw)) return last.name;
  return null;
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
    const { rest, options } = skipLeadingOptions(args, {
      valueLong: new Set(["--coreutils-prog"]),
    });
    const prog = options.find(([f]) => f === "--coreutils-prog")?.[1];
    if (prog) return { argv: [prog, ...rest] };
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
  if (targetDir === undefined && !isAbsolute(expanded)) return true;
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

      // Handle wrapper value options that shell.js does not consume (e.g. `sudo --user root`,
      // `nice --adjustment 10`, `env -a arg0`).
      const danglingWrapper = hasDanglingWrapperValueOption(meta);
      if (danglingWrapper) {
        const remaining = words.slice(1);
        if (remaining.length === 0) return undefined;
        return isDestructiveFindExec([danglingWrapper, ...remaining], cmdDir, ctx, depth + 1)
          ? true
          : undefined;
      }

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
  for (const { target, dir } of redirects) {
    const hit = checkOperandForRuns(target, dir, ctx, { verbLabel: "redirect into" });
    if (hit) return hit;
  }

  // 2. Visit every executed command (through wrappers, cd/pushd/popd, sh -c, eval, find -exec, xargs).
  const result = visitCommands(
    command,
    resolvedCwd,
    (words, dir, meta) => {
      if (meta.remote) return undefined;
      if (words.length === 0) return undefined;

      const candidateDirs = meta.dirs && meta.dirs.length > 0 ? meta.dirs : [dir];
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
            if (commandTextMentionsCheckRuns(command, d, ctx)) {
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
