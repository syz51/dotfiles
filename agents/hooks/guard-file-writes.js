#!/usr/bin/env bun
// Shared PreToolUse file-write/edit guard for Claude Code (`Write|Edit`) and Antigravity
// (`write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|sed_file`).
//
// Enforces three offline guardrails using realpathSync-backed target resolution (resolving
// symlinks in POSIX traversal order and falling back to the nearest existing ancestor for
// not-yet-created files):
//
//   Part A — Sibling / phantom worktree paths:
//     Denies writes/edits under active `cockpit-paths.toml` / `cockpit-paths.local.toml`
//     worktree roots (including `~/.t3/worktrees` / `$T3CODE_HOME/worktrees`,
//     `$BOARD_HOME/worktrees` / `~/.local/share/agent-board/worktrees`, and any enabled
//     cockpit `worktree_roots` such as Orca `~/.orca/worktrees` or `~/orca/workspaces`),
//     or `<repo>/.claude/worktrees/<dir>/...` when `<dir>` is not an existing git worktree
//     (no `<dir>/.git`) or when the session `cwd` is inside a different sibling worktree
//     under the same worktrees root.
//
//   Part C — Unignored secret-like filenames across repo checkouts (including linked worktrees):
//     On write/create tools (`Write`, `write_file`, `write_to_file`), denies creating unignored
//     secret-like filenames (`token`, `*.pem`, `*.key`, `.env*` excluding `.env.example`) inside
//     any git repo checkout (main checkout or linked worktree, direct or via symlink). Skips
//     gitignored paths (`git check-ignore -q`), temp/scratch roots, and explicit test fixtures.
//
//   Part B — Shared main checkouts & symlinks into main checkouts:
//     Denies writes/edits whose resolved target lies inside a repository's shared main checkout
//     (`--git-dir` equals `--git-common-dir`, not a linked worktree, not gitignored via
//     `git check-ignore -q`, not temp/scratch, and not permitted by per-repo
//     `git config claude.mainCheckout=allow`). Supports a narrow per-file single-use override
//     (`bun <script> allow-once <path>`, 120s TTL) for explicit user-requested edits without
//     loosening `git config claude.mainCheckout`.
//
// Exit 2 blocks the tool call and prints the reason to stderr (Claude Code). Antigravity calls
// `findFileWriteViolation` in-process from `gemini/hooks/run-hook.js`. Fails open on crashes.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { activeWorktreeRoots, defaultFallbackRegistry, expandCockpitPath, loadCockpitPaths } from "../lib/cockpit-paths.js";
import { isConversationScratchPath } from "./guard-main-checkout.js";

export const WRITE_TOOLS = new Set(["Write", "write_file", "write_to_file"]);
export const EDIT_TOOLS = new Set([
  "Edit",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
]);
export const ALLOW_ONCE_TTL_MS = 120_000;

const OVERRIDE_KEY = "claude.maincheckout";
const MAX_SYMLINK_HOPS = 40;
const CASE_INSENSITIVE = process.platform === "darwin";
const PATH_ARG_KEYS = ["file_path", "Path", "path", "TargetFile", "AbsolutePath", "target_file"];
const FIXTURE_DIR_RE = /^(?:__fixtures__|fixtures?|testdata|test[-_]data|test[-_]fixtures?)$/i;
const OVERRIDE_SCRIPT_DISPLAY = '"$HOME/.config/agents/hooks/guard-file-writes.js"';
const GIT_ENV_OVERRIDE_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"];

/** Classifies a Claude Code or Antigravity file tool name as "write", "edit", or null. */
export function classifyFileTool(toolName) {
  if (typeof toolName !== "string") return null;
  if (WRITE_TOOLS.has(toolName)) return "write";
  if (EDIT_TOOLS.has(toolName)) return "edit";
  return null;
}

/** Extracts the target path argument from Claude Code or Antigravity tool input objects. */
export function extractFilePathArg(args) {
  if (!args || typeof args !== "object") return null;
  for (const key of PATH_ARG_KEYS) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key];
  }
  return null;
}

export function expandHome(target, home = homedir()) {
  if (target === "~") return home;
  if (target.startsWith("~/")) return join(home, target.slice(2));
  return target;
}

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function normalizeForComparison(p) {
  const clean = stripTrailingSlashes(p);
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

function samePath(a, b) {
  return normalizeForComparison(a) === normalizeForComparison(b);
}

function isWithinDir(target, root) {
  const normTarget = normalizeForComparison(target);
  const normRoot = normalizeForComparison(root);
  if (normRoot === "/") return true;
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

/**
 * Resolves symlinks and canonical filesystem casing in POSIX traversal order (resolving each
 * symlink before collapsing any subsequent `..` segment) even when leaf components do not exist
 * yet or when an intermediate/leaf entry is a dangling symlink. Uses `realpathSync` on the
 * nearest existing ancestor when traversing into not-yet-created paths.
 */
export function resolveRealPath(rawPath, baseDir = "/", home = homedir()) {
  const expanded = expandHome(rawPath, home);
  let cur = "/";
  let segments;
  if (isAbsolute(expanded)) {
    segments = expanded.split("/");
  } else {
    const resolvedBase = baseDir === "/" ? "/" : resolveRealPath(resolve(baseDir), "/", home);
    cur = resolvedBase;
    segments = expanded.split("/");
  }

  let hops = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }

    const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
    let st;
    try {
      st = lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        let base = cur;
        try {
          base = realpathSync(cur);
        } catch (baseErr) {
          if (baseErr?.code !== "ENOENT" && baseErr?.code !== "ENOTDIR") throw baseErr;
        }
        const missing = [seg];
        let resumed = false;
        for (let j = i + 1; j < segments.length; j++) {
          const tailSeg = segments[j];
          if (!tailSeg || tailSeg === ".") continue;
          if (tailSeg === "..") {
            if (missing.length > 0) {
              missing.pop();
            } else {
              base = dirname(base);
            }
            if (missing.length === 0 && j + 1 < segments.length) {
              cur = base;
              i = j;
              resumed = true;
              break;
            }
          } else {
            missing.push(tailSeg);
          }
        }
        if (resumed) continue;
        let tailCur = base;
        for (const m of missing) {
          tailCur = tailCur === "/" ? `/${m}` : `${tailCur}/${m}`;
        }
        return tailCur;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Too many symlink levels while resolving ${rawPath}`);
      }
      const target = readlinkSync(next);
      const targetSegs = target.split("/");
      segments = [...targetSegs, ...segments.slice(i + 1)];
      if (isAbsolute(target)) {
        cur = "/";
      }
      i = -1;
      continue;
    }

    cur = next;
  }

  try {
    return realpathSync(cur);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return cur;
    throw err;
  }
}

/** The system temporary directory and Claude Code's per-user scratch folder under /tmp. */
export function defaultTempRoots() {
  const roots = [tmpdir(), join("/tmp", `claude-${userInfo().uid}`)];
  return [...new Set(roots.filter((root) => existsSync(root)).map((root) => realpathSync(root)))];
}

/** Whether `realPath` lies inside a temporary root or an anchored agent conversation scratch folder. */
export function isScratchPath(realPath, tempRoots = defaultTempRoots(), scratchOptions = {}) {
  if (tempRoots.some((root) => isWithinDir(realPath, root))) return true;
  return isConversationScratchPath(realPath, scratchOptions);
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

function defaultGrantFile(home = homedir()) {
  if (process.env.GUARD_FILE_WRITES_GRANT_FILE) {
    return process.env.GUARD_FILE_WRITES_GRANT_FILE;
  }
  if (home && existsSync(home)) {
    return join(home, ".cache", "guard-file-writes-allow.json");
  }
  return join(tmpdir(), `guard-file-writes-allow-${userInfo().uid}.json`);
}

function readGrants(grantFile, now) {
  if (!grantFile || !existsSync(grantFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(grantFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.grants)) return [];
    return parsed.grants.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.path === "string" &&
        entry.path.length > 1 &&
        typeof entry.expiresAt === "number" &&
        entry.expiresAt > now,
    );
  } catch {
    return [];
  }
}

function writeGrants(grantFile, grants) {
  mkdirSync(dirname(grantFile), { recursive: true, mode: 0o700 });
  writeFileSync(grantFile, `${JSON.stringify({ grants }, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(grantFile, 0o600);
  } catch {
    // Best-effort permissions tightening.
  }
}

/**
 * Records a narrow, single-use, short-TTL Part B override for one exact resolved target path.
 * Never modifies git config or grants access to other files, phantom worktrees, or secrets.
 */
export function grantAllowOnce(
  rawPath,
  { cwd = process.cwd(), home = homedir(), grantFile = defaultGrantFile(home), now = Date.now(), ttlMs = ALLOW_ONCE_TTL_MS } = {},
) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("Path argument is required for allow-once");
  }
  const realPath = stripTrailingSlashes(resolveRealPath(rawPath.trim(), cwd, home));
  if (!realPath || realPath === "/") {
    throw new Error(`Refusing allow-once grant for root or empty path: ${rawPath}`);
  }
  const expiresAt = now + ttlMs;
  const grants = readGrants(grantFile, now).filter((entry) => !samePath(entry.path, realPath));
  grants.push({ path: realPath, expiresAt });
  writeGrants(grantFile, grants);
  return { path: realPath, expiresAt };
}

/** Consumes a matching unexpired single-use Part B override for `realPath`, if present. */
export function consumeAllowOnce(realPath, { home = homedir(), grantFile = defaultGrantFile(home), now = Date.now() } = {}) {
  const grants = readGrants(grantFile, now);
  if (grants.length === 0) return false;
  const idx = grants.findIndex((entry) => samePath(entry.path, realPath));
  if (idx === -1) return false;
  grants.splice(idx, 1);
  try {
    writeGrants(grantFile, grants);
  } catch {
    // Even if pruning fails, honor the matched grant once rather than crashing.
  }
  return true;
}

/** Default daemon-managed agent-board worktrees root (`$BOARD_HOME/worktrees` or `~/.local/share/agent-board/worktrees`). */
export function defaultBoardWorktreesRoot({ home = homedir(), env = process.env } = {}) {
  const boardHome =
    typeof env?.BOARD_HOME === "string" && env.BOARD_HOME.trim()
      ? env.BOARD_HOME.trim()
      : join(home, ".local", "share", "agent-board");
  return join(boardHome, "worktrees");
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
 * Resolves the active Part A worktree roots from `cockpit-paths.toml` / `cockpit-paths.local.toml`
 * (`[core]` + enabled `[[cockpits]]` `worktree_roots`), honoring `T3CODE_HOME` and `BOARD_HOME`
 * while preserving explicit `t3WorktreesRoot` and `boardWorktreesRoot` overrides.
 */
export function resolveWorktreeRoots({
  home,
  env,
  t3WorktreesRoot,
  boardWorktreesRoot,
} = {}) {
  const { home: effectiveHome, env: effectiveEnv } = resolveHomeAndEnv(home, env);
  const resolvedHome = stripTrailingSlashes(resolveRealPath(effectiveHome, "/", effectiveHome));
  const defaultBoardRoot = stripTrailingSlashes(
    resolveRealPath(defaultBoardWorktreesRoot({ home: effectiveHome, env: effectiveEnv }), process.cwd(), effectiveHome),
  );
  const defaultT3Root = stripTrailingSlashes(
    resolveRealPath(expandCockpitPath("~/.t3/worktrees", { home: effectiveHome, env: effectiveEnv }), process.cwd(), effectiveHome),
  );

  let registry;
  try {
    registry = loadCockpitPaths({ home: effectiveHome, env: effectiveEnv, fallback: true });
  } catch {
    registry = defaultFallbackRegistry();
  }

  let resolvedT3Root =
    t3WorktreesRoot !== undefined
      ? (t3WorktreesRoot ? stripTrailingSlashes(resolveRealPath(t3WorktreesRoot, "/", effectiveHome)) : null)
      : null;
  let resolvedBoardRoot =
    boardWorktreesRoot !== undefined
      ? (boardWorktreesRoot ? stripTrailingSlashes(resolveRealPath(boardWorktreesRoot, "/", effectiveHome)) : null)
      : null;
  const extraWorktreeRoots = [];
  const seenExtra = new Set();

  for (const { raw, path: expandedPath } of activeWorktreeRoots(registry, { home: effectiveHome, env: effectiveEnv })) {
    const resolved = stripTrailingSlashes(resolveRealPath(expandedPath, process.cwd(), effectiveHome));
    if (!resolved || resolved === "/" || isWithinDir(resolvedHome, resolved)) continue;

    if (raw === "~/.local/share/agent-board/worktrees" || samePath(resolved, defaultBoardRoot)) {
      if (boardWorktreesRoot === undefined && !resolvedBoardRoot) {
        resolvedBoardRoot = resolved;
      }
      continue;
    }

    if (raw === "~/.t3/worktrees" || samePath(resolved, defaultT3Root)) {
      if (t3WorktreesRoot === undefined && !resolvedT3Root) {
        resolvedT3Root = resolved;
      }
      continue;
    }

    const norm = normalizeForComparison(resolved);
    if (!seenExtra.has(norm)) {
      seenExtra.add(norm);
      extraWorktreeRoots.push(resolved);
    }
  }

  return {
    t3WorktreesRoot: resolvedT3Root,
    boardWorktreesRoot: resolvedBoardRoot,
    extraWorktreeRoots,
  };
}

/**
 * Parses every configured cockpit/board worktree root (`<root>/<repo>/<dir>/...`, such as
 * `~/.t3/worktrees`, `$T3CODE_HOME/worktrees`, `~/.orca/worktrees`, `$BOARD_HOME/worktrees`),
 * or Claude Code (`<repo>/.claude/worktrees/<dir>/...`) worktree reference enclosing `realPath`.
 */
export function parseWorktreePaths(realPath, t3WorktreesRoot, boardWorktreesRoot, extraWorktreeRoots = []) {
  const matches = [];
  const cleanTarget = stripTrailingSlashes(realPath);

  const rootEntries = [];
  if (t3WorktreesRoot) rootEntries.push(["t3", t3WorktreesRoot]);
  if (boardWorktreesRoot) rootEntries.push(["board", boardWorktreesRoot]);
  for (const extra of extraWorktreeRoots ?? []) {
    if (typeof extra === "string" && extra) {
      rootEntries.push(["cockpit", extra]);
    } else if (extra && typeof extra === "object") {
      const rootPath = extra.path ?? extra.root;
      if (typeof rootPath === "string" && rootPath) {
        rootEntries.push([typeof extra.kind === "string" && extra.kind ? extra.kind : "cockpit", rootPath]);
      }
    }
  }

  const seenRoots = new Set();
  for (const [kind, root] of rootEntries) {
    const cleanRoot = stripTrailingSlashes(root);
    if (!cleanRoot || cleanRoot === "/") continue;
    const normRoot = normalizeForComparison(cleanRoot);
    if (seenRoots.has(normRoot)) continue;
    seenRoots.add(normRoot);

    if (isWithinDir(cleanTarget, cleanRoot) && !samePath(cleanTarget, cleanRoot)) {
      const suffix = cleanTarget.slice(cleanRoot.length + 1);
      const parts = suffix.split("/").filter(Boolean);
      if (parts.length >= 2) {
        const [repo, dir, ...rest] = parts;
        if (kind === "board" && repo.startsWith(".")) continue;
        const worktreeDir = `${cleanRoot}/${repo}/${dir}`;
        if (!matches.some((m) => samePath(m.worktreeDir, worktreeDir))) {
          matches.push({
            kind,
            containerRoot: `${cleanRoot}/${repo}`,
            worktreeDir,
            worktreeName: dir,
            relPath: rest.join("/"),
          });
        }
      }
    }
  }

  const eqSeg = (a, b) => (CASE_INSENSITIVE ? a.toLowerCase() === b.toLowerCase() : a === b);
  const segs = cleanTarget.split("/");
  for (let i = 1; i < segs.length - 2; i++) {
    if (eqSeg(segs[i], ".claude") && eqSeg(segs[i + 1], "worktrees") && segs[i + 2]) {
      const containerRoot = segs.slice(0, i + 2).join("/") || "/";
      const dir = segs[i + 2];
      const worktreeDir = `${containerRoot}/${dir}`;
      const relPath = segs.slice(i + 3).join("/");
      matches.push({
        kind: "claude",
        containerRoot,
        worktreeDir,
        worktreeName: dir,
        relPath,
      });
    }
  }

  return matches;
}

function defaultHasGitEntry(dir) {
  try {
    const st = statSync(join(dir, ".git"));
    return st.isFile() || st.isDirectory();
  } catch {
    return false;
  }
}

function checkWorktreeSiblingViolation(
  rawPath,
  realPath,
  cwdReal,
  { t3WorktreesRoot, boardWorktreesRoot, extraWorktreeRoots, hasGitEntry },
) {
  const targetMatches = parseWorktreePaths(realPath, t3WorktreesRoot, boardWorktreesRoot, extraWorktreeRoots);
  if (targetMatches.length === 0) return undefined;

  const cwdMatches = cwdReal
    ? parseWorktreePaths(cwdReal, t3WorktreesRoot, boardWorktreesRoot, extraWorktreeRoots)
    : [];
  const primaryCwdWorktree = cwdMatches.length > 0 ? cwdMatches[cwdMatches.length - 1] : undefined;

  for (const target of targetMatches) {
    const sameContainerCwd = cwdMatches.find((m) => samePath(m.containerRoot, target.containerRoot));
    const activeWorktreeRoot = sameContainerCwd?.worktreeDir ?? primaryCwdWorktree?.worktreeDir;
    const correctedPath =
      activeWorktreeRoot && target.relPath ? join(activeWorktreeRoot, target.relPath) : undefined;
    const resolvedNote = !samePath(rawPath, realPath) ? ` (resolves to "${realPath}")` : "";

    if (!hasGitEntry(target.worktreeDir)) {
      let msg =
        `target path "${rawPath}"${resolvedNote} points to "${target.worktreeDir}", which is not an existing git worktree ` +
        `(no "${join(target.worktreeDir, ".git")}" entry; writing here would create a phantom sibling directory).`;
      if (activeWorktreeRoot) {
        msg += ` Your session's active worktree root is "${activeWorktreeRoot}".`;
        if (correctedPath) msg += ` Write to "${correctedPath}" instead.`;
      } else {
        msg += " Check the exact worktree directory name from your session cwd before writing.";
      }
      return msg;
    }

    if (sameContainerCwd && !samePath(sameContainerCwd.worktreeDir, target.worktreeDir)) {
      let msg =
        `target path "${rawPath}"${resolvedNote} points to sibling worktree "${target.worktreeDir}", ` +
        `which differs from your session's active worktree root "${sameContainerCwd.worktreeDir}".`;
      if (correctedPath) {
        msg += ` Write to "${correctedPath}" instead (or work from a session started in "${target.worktreeDir}").`;
      } else {
        msg += ` Stay inside "${sameContainerCwd.worktreeDir}" or work from a session started in "${target.worktreeDir}".`;
      }
      return msg;
    }
  }

  return undefined;
}

/** Whether a filename matches the secret-like patterns (`token`, `*.pem`, `*.key`, `.env*` excluding `.env.example`). */
export function isSecretFilename(name) {
  if (typeof name !== "string" || !name) return false;
  const lower = name.toLowerCase();
  if (lower === "token") return true;
  if (lower.endsWith(".pem") || lower.endsWith(".key")) return true;
  if (lower.startsWith(".env") && lower !== ".env.example") return true;
  return false;
}

/** Whether a repo-relative path lives inside an explicit test fixture directory. */
export function isFixtureRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath) return false;
  const dir = dirname(relPath);
  if (!dir || dir === ".") return false;
  return dir.split("/").some((seg) => FIXTURE_DIR_RE.test(seg));
}

function findNearestExistingDir(realPath) {
  let cur = stripTrailingSlashes(realPath);
  while (true) {
    try {
      if (statSync(cur).isDirectory()) return cur;
    } catch {
      // Walk up until an existing directory is found.
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function isGitFile(dir) {
  try {
    return lstatSync(join(dir, ".git")).isFile();
  } catch {
    return false;
  }
}

function resolveMainCheckoutFlag(top, isMainCheckout, { git, home }) {
  if (!isMainCheckout || !isGitFile(top)) return isMainCheckout;
  let curTop = top;
  for (let depth = 0; depth < 8; depth++) {
    const superRes = git(curTop, ["rev-parse", "--path-format=absolute", "--show-superproject-working-tree"]);
    const superTopRaw = superRes && superRes.status === 0 ? superRes.stdout.trim() : "";
    if (!superTopRaw) return true;
    const superTop = resolveRealPath(superTopRaw, "/", home);
    if (samePath(superTop, curTop)) return true;
    const revRes = git(superTop, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
    if (!revRes || revRes.status !== 0) return true;
    const lines = revRes.stdout.trim().split("\n").filter(Boolean);
    if (lines.length !== 3) return true;
    const superGitDir = resolveRealPath(lines[0], "/", home);
    const superCommonDir = resolveRealPath(lines[1], "/", home);
    if (!samePath(superGitDir, superCommonDir)) return false;
    curTop = resolveRealPath(lines[2], "/", home);
    if (!isGitFile(curTop)) return true;
  }
  return true;
}

function readSingleLineGitMetaFile(filePath) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > 4096) return null;
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const trimmed = raw.replace(/\r?\n$/, "");
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Conservative pure-JS fast-path for standard linked git worktrees so common linked-worktree
 * edits and non-secret writes avoid spawning `git rev-parse`. Returns `null` whenever anything
 * is missing, unusual, or uncertain so `findGitCheckout` falls back to `git rev-parse`.
 * Never classifies a shared main checkout, separate-git-dir main checkout, or submodule as a
 * linked worktree.
 */
function findLinkedWorktreeFast(realPath, dir, { home }) {
  if (/(?:^|\/)\.git(?:\/|$)/i.test(realPath)) return null;
  for (const key of GIT_ENV_OVERRIDE_VARS) {
    if (process.env[key]) return null;
  }

  let startDev;
  try {
    startDev = statSync(dir).dev;
  } catch {
    return null;
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let cur = stripTrailingSlashes(dir);
  while (true) {
    let curStat;
    try {
      curStat = statSync(cur);
    } catch {
      return null;
    }
    if (curStat.dev !== startDev) return null;

    const dotGit = join(cur, ".git");
    let dotGitStat;
    try {
      dotGitStat = lstatSync(dotGit);
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return null;
      const parent = dirname(cur);
      if (parent === cur) return null;
      cur = parent;
      continue;
    }

    // Stop at the nearest `.git` entry. Directories (main checkouts), symlinks, or foreign-owned
    // entries always fall back to `git rev-parse`.
    if (!dotGitStat.isFile()) return null;
    if (uid !== null && (curStat.uid !== uid || dotGitStat.uid !== uid)) return null;

    const gitFileLine = readSingleLineGitMetaFile(dotGit);
    if (!gitFileLine || !gitFileLine.startsWith("gitdir: ")) return null;
    const rawTarget = gitFileLine.slice("gitdir: ".length).replace(/^[ \t]+/, "");
    if (!rawTarget) return null;

    let top;
    let gitDir;
    let commonDir;
    let backRef;
    try {
      top = stripTrailingSlashes(resolveRealPath(cur, "/", home));
      if (!isWithinDir(realPath, top)) return null;
      const canonicalDotGit = join(top, ".git");

      const rawGitDir = isAbsolute(rawTarget) ? rawTarget : resolve(top, rawTarget);
      gitDir = stripTrailingSlashes(resolveRealPath(rawGitDir, "/", home));
      const gitDirStat = statSync(gitDir);
      if (!gitDirStat.isDirectory()) return null;
      if (uid !== null && gitDirStat.uid !== uid) return null;
      if (!statSync(join(gitDir, "HEAD")).isFile()) return null;
      try {
        lstatSync(join(gitDir, "config.worktree"));
        return null;
      } catch (err) {
        if (err?.code !== "ENOENT") return null;
      }

      const commonRaw = readSingleLineGitMetaFile(join(gitDir, "commondir"));
      if (!commonRaw) return null;
      const rawCommonDir = isAbsolute(commonRaw) ? commonRaw : resolve(gitDir, commonRaw);
      commonDir = stripTrailingSlashes(resolveRealPath(rawCommonDir, "/", home));
      if (samePath(gitDir, commonDir)) return null;

      // Require standard `<commonDir>/worktrees/<name>` layout so submodules and separate-git-dir
      // main checkouts always fall back to `git rev-parse`.
      const worktreesParent = dirname(gitDir);
      if (basename(worktreesParent) !== "worktrees") return null;
      if (!samePath(dirname(worktreesParent), commonDir)) return null;

      const commonDirStat = statSync(commonDir);
      if (!commonDirStat.isDirectory()) return null;
      if (uid !== null && commonDirStat.uid !== uid) return null;
      if (!statSync(join(commonDir, "HEAD")).isFile()) return null;
      if (!statSync(join(commonDir, "objects")).isDirectory()) return null;

      const backRaw = readSingleLineGitMetaFile(join(gitDir, "gitdir"));
      if (!backRaw) return null;
      const rawBackRef = isAbsolute(backRaw) ? backRaw : resolve(gitDir, backRaw);
      backRef = stripTrailingSlashes(resolveRealPath(rawBackRef, "/", home));
      if (!samePath(backRef, canonicalDotGit)) return null;
    } catch {
      return null;
    }

    return {
      top,
      gitDir,
      commonDir,
      isMainCheckout: false,
      insideGitDir: false,
    };
  }
}

function findGitCheckout(realPath, { git, nearestExistingDir, home }) {
  const dir = nearestExistingDir(realPath);
  if (!dir) return null;

  const fastCheckout = findLinkedWorktreeFast(realPath, dir, { home });
  if (fastCheckout) return fastCheckout;

  const res = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
  if (res && res.status === 0) {
    const lines = res.stdout.trim().split("\n").filter(Boolean);
    if (lines.length === 3) {
      const gitDir = resolveRealPath(lines[0], "/", home);
      const commonDir = resolveRealPath(lines[1], "/", home);
      const top = resolveRealPath(lines[2], "/", home);
      if (isWithinDir(realPath, top)) {
        return {
          top,
          gitDir,
          commonDir,
          isMainCheckout: resolveMainCheckoutFlag(top, samePath(gitDir, commonDir), { git, home }),
          insideGitDir: false,
        };
      }
    }
  }

  // Handle direct edits inside a checkout's `.git/` directory (e.g., `.git/config`), where
  // `rev-parse --show-toplevel` exits non-zero.
  if (/(?:^|\/)\.git(?:\/|$)/.test(realPath)) {
    const gitDirRes = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--is-inside-git-dir"]);
    if (gitDirRes && gitDirRes.status === 0) {
      const lines = gitDirRes.stdout.trim().split("\n").filter(Boolean);
      if (lines.length === 3 && lines[2] === "true") {
        const gitDir = resolveRealPath(lines[0], "/", home);
        const commonDir = resolveRealPath(lines[1], "/", home);
        return {
          top: dirname(gitDir),
          gitDir,
          commonDir,
          isMainCheckout: samePath(gitDir, commonDir),
          insideGitDir: true,
        };
      }
    }
  }

  return null;
}

function isGitIgnored(top, relPath, git) {
  if (!relPath || relPath === "." || relPath.startsWith("..")) return false;
  const res = git(top, ["check-ignore", "-q", "--", relPath]);
  return Boolean(res && res.status === 0);
}

/**
 * Evaluates a file write/edit tool call against Parts A, C, and B.
 * Returns a human-readable deny reason string, or `undefined` when the tool call may proceed.
 */
export function findFileWriteViolation(
  { toolName, operation, filePath, cwd = process.cwd() } = {},
  {
    home,
    env,
    t3WorktreesRoot,
    boardWorktreesRoot,
    tempRoots,
    git = runGit,
    hasGitEntry = defaultHasGitEntry,
    nearestExistingDir = findNearestExistingDir,
    grantFile,
    now = Date.now(),
  } = {},
) {
  const op = operation ?? classifyFileTool(toolName);
  if (op !== "write" && op !== "edit") return undefined;
  if (typeof filePath !== "string" || !filePath.trim()) return undefined;

  const { home: effectiveHome, env: effectiveEnv } = resolveHomeAndEnv(home, env);
  const effectiveGrantFile = grantFile ?? defaultGrantFile(effectiveHome);
  const resolvedCwd = cwd ? resolveRealPath(cwd, "/", effectiveHome) : resolveRealPath(process.cwd(), "/", effectiveHome);
  const realPath = stripTrailingSlashes(resolveRealPath(filePath, resolvedCwd, effectiveHome));
  const worktreeRoots = resolveWorktreeRoots({
    home: effectiveHome,
    env: effectiveEnv,
    t3WorktreesRoot,
    boardWorktreesRoot,
  });

  // Part A: Sibling / phantom worktree paths (applies to both writes and edits).
  const worktreeViolation = checkWorktreeSiblingViolation(filePath, realPath, resolvedCwd, {
    ...worktreeRoots,
    hasGitEntry,
  });
  if (worktreeViolation) return worktreeViolation;

  const effectiveTempRoots = tempRoots ?? defaultTempRoots();
  const scratchOptions = { home: effectiveHome, env: effectiveEnv };
  if (isScratchPath(realPath, effectiveTempRoots, scratchOptions)) return undefined;

  const checkout = findGitCheckout(realPath, { git, nearestExistingDir, home: effectiveHome });
  if (!checkout) return undefined;
  if (isScratchPath(checkout.top, effectiveTempRoots, scratchOptions)) return undefined;

  const relPath = relative(checkout.top, realPath).split(sep).join("/");
  let ignoredMemo;
  const isIgnored = () => {
    if (ignoredMemo === undefined) {
      ignoredMemo = !checkout.insideGitDir && isGitIgnored(checkout.top, relPath, git);
    }
    return ignoredMemo;
  };

  // Part C: Unignored secret-like filenames across any git repo checkout (including linked worktrees).
  if (
    op === "write" &&
    !checkout.insideGitDir &&
    isSecretFilename(basename(realPath)) &&
    !isFixtureRelPath(relPath) &&
    !isIgnored()
  ) {
    const via = !samePath(filePath, realPath) ? ` (via "${filePath}")` : "";
    return (
      `creating unignored secret-like file "${realPath}"${via} (${relPath} in git checkout "${checkout.top}") ` +
      `is blocked to prevent committing credentials. Add an ignore entry to "${join(checkout.top, ".gitignore")}" ` +
      `(or an enclosing .gitignore) first, write the file outside the repository (or under a temp/scratch directory), ` +
      `or use a non-secret template name such as ".env.example".`
    );
  }

  // Part B: Shared main checkouts & symlinks into shared main checkouts.
  if (!checkout.isMainCheckout) return undefined;
  if (isIgnored()) return undefined;

  const configRes = git(checkout.top, ["config", "--get", OVERRIDE_KEY]);
  if (configRes && configRes.status === 0 && configRes.stdout.trim().toLowerCase() === "allow") {
    return undefined;
  }

  if (consumeAllowOnce(realPath, { home: effectiveHome, grantFile: effectiveGrantFile, now })) {
    return undefined;
  }

  const via = !samePath(filePath, realPath) ? ` (via "${filePath}")` : "";
  return (
    `target "${realPath}"${via} is inside "${checkout.top}", a shared main checkout that other sessions share. ` +
    `Make edits in your own linked worktree instead (a T3 worktree thread / \`t3_worktree_handoff\`, \`EnterWorktree\` in Claude Code, or \`git worktree add\`). ` +
    `If the user's own message explicitly asked for this edit in this shared checkout (not a step that only follows from a request, and not another agent's brief), ` +
    `authorize this one file once with \`bun ${OVERRIDE_SCRIPT_DISPLAY} allow-once ${shellQuote(realPath)}\` (single-use, 120s TTL; do not set \`git config claude.mainCheckout allow\`) and retry; ` +
    `never ask the user to edit it.`
  );
}

if (import.meta.main) {
  const [subcmd, targetArg] = process.argv.slice(2);
  if (subcmd === "allow-once") {
    if (!targetArg || !targetArg.trim()) {
      process.stderr.write("Usage: bun guard-file-writes.js allow-once <file-path>\n");
      process.exit(1);
    }
    const grant = grantAllowOnce(targetArg, { cwd: process.cwd() });
    process.stdout.write(`Authorized one edit/write to ${grant.path} (expires in ${Math.round(ALLOW_ONCE_TTL_MS / 1000)}s)\n`);
    process.exit(0);
  }

  const raw = readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  const input = JSON.parse(raw);
  const toolName = input?.tool_name ?? "";
  const filePath = extractFilePathArg(input?.tool_input);
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const violation = findFileWriteViolation({ toolName, filePath, cwd });
  if (violation) {
    process.stderr.write(`Blocked by the guard-file-writes hook: ${violation}\n`);
    process.exit(2);
  }
}
