// Which changed files need a review (review-scope.toml) and the repository each edited
// file belongs to, for the review-skipped detector.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  activeWorktreeRoots,
  defaultCockpitPathsFiles,
  enabledCockpits,
  expandCockpitPath,
  loadCockpitPaths,
} from "../../lib/cockpit-paths.js";

export const REVIEW_SCOPE_FILE = join(import.meta.dir, "review-scope.toml");

// The list, checked: { trivial: [glob] }.
export function loadReviewScope(path = REVIEW_SCOPE_FILE) {
  const raw = Bun.TOML.parse(readFileSync(path, "utf8"));
  const unknown = Object.keys(raw).filter((key) => key !== "trivial");
  if (unknown.length) throw new Error(`${path}: unknown keys ${unknown.join(", ")}; the list is by file kind, never by repository`);
  if (!Array.isArray(raw.trivial) || !raw.trivial.every((glob) => typeof glob === "string" && glob)) throw new Error(`${path}: trivial must be a list of globs`);
  return { trivial: raw.trivial };
}

// A path with symbolic links resolved, such as ~/.claude for the dotfiles' claude
// folder: the deepest folder that exists is resolved and the rest kept.
const realFolders = new Map();
export function realFile(path) {
  const folder = dirname(path);
  if (folder === path) return path;
  if (!realFolders.has(folder)) realFolders.set(folder, existsSync(folder) ? realpathSync(folder) : realFile(folder));
  return join(realFolders.get(folder), basename(path));
}

// This device's checkouts of board repositories, longest root first: [{ repo, root }]
// from the board client's [projects] in config.toml. None when the board is not set up.
export function boardCheckouts(env = process.env) {
  const file = join(env.BOARD_HOME ?? join(homedir(), ".local", "share", "agent-board"), "config.toml");
  if (!existsSync(file)) return [];
  const projects = Bun.TOML.parse(readFileSync(file, "utf8")).projects ?? {};
  return Object.entries(projects)
    .map(([repo, root]) => ({ repo: repo.toLowerCase(), root: realFile(join(String(root), "_")).slice(0, -2) }))
    .sort((a, b) => b.root.length - a.root.length);
}

const CLAUDE_WORKTREE = /^\.claude\/worktrees\/[^/]+\/(.+)$/;
const T3_WORKTREE = /\/\.t3\/worktrees\/([^/]+)\/[^/]+\/(.+)$/;
const BOARD_WORKTREE = /\/agent-board\/worktrees\/([^/]+)\/[^/]+\/(.+)$/;
const WORKTREE_PARTS = /^([^/]+)\/[^/]+\/(.+)$/;
const inRepo = (rest) => CLAUDE_WORKTREE.exec(rest)?.[1] ?? rest;

// The slug agent-board uses under $BOARD_HOME/worktrees/<repo-slug>/<run-id>/...
// e.g. "github.com/syz51/dotfiles" -> "github.com-syz51-dotfiles".
export const repoSlug = (repo) =>
  String(repo ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");

function resolveEnvHome(env = process.env) {
  const home = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : homedir();
  return home.length > 1 ? home.replace(/\/+$/, "") : home;
}

function hasExplicitT3Home(env = process.env) {
  return typeof env?.T3CODE_HOME === "string" && env.T3CODE_HOME.trim().length > 0;
}

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function worktreeRootVariants(dir) {
  const raw = String(dir ?? "").replace(/\/+$/, "");
  if (!raw || raw === "/") return [];
  const resolved = realFile(join(raw, "_")).slice(0, -2);
  return raw === resolved ? [resolved] : [resolved, raw];
}

function fileSig(path) {
  if (!path) return "none";
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing";
    return null;
  }
}

function findWorktreeCheckout(key, checkouts) {
  if (!key) return null;
  const slug = key.toLowerCase();
  return (
    checkouts.find(({ repo }) => repoSlug(repo) === slug || repo.toLowerCase() === slug) ??
    checkouts.find(({ root }) => basename(root) === key) ??
    checkouts.find(({ repo }) => basename(repo.toLowerCase()) === slug) ??
    null
  );
}

function matchWorktreeRoot(file, root, checkouts) {
  if (!file.startsWith(`${root}/`)) return null;
  const match = WORKTREE_PARTS.exec(file.slice(root.length + 1));
  if (!match) return null;
  const checkout = findWorktreeCheckout(match[1], checkouts);
  return checkout ? { repo: checkout.repo, root: checkout.root, path: inRepo(match[2]) } : null;
}

const cockpitMatchersCache = new Map();
function cockpitWorktreeMatchers(env = process.env) {
  const home = resolveEnvHome(env);
  const defaults = defaultCockpitPathsFiles({ home, env });
  const envConfig = typeof env?.COCKPIT_PATHS_CONFIG === "string" && env.COCKPIT_PATHS_CONFIG.trim()
    ? env.COCKPIT_PATHS_CONFIG.trim()
    : null;
  const envLocal = typeof env?.COCKPIT_PATHS_LOCAL === "string" && env.COCKPIT_PATHS_LOCAL.trim()
    ? env.COCKPIT_PATHS_LOCAL.trim()
    : null;
  const basePath = envConfig ? expandCockpitPath(envConfig, { home, env }) : defaults.basePath;
  const localPath = envLocal ? expandCockpitPath(envLocal, { home, env }) : defaults.localPath;
  const baseSig = fileSig(basePath);
  const localSig = fileSig(localPath);
  const t3Home = typeof env?.T3CODE_HOME === "string" ? env.T3CODE_HOME.trim() : "";
  const boardHome = typeof env?.BOARD_HOME === "string" ? env.BOARD_HOME.trim() : "";
  const cacheKey = baseSig !== null && localSig !== null
    ? `${home}\0${basePath}\0${baseSig}\0${localPath}\0${localSig}\0${t3Home}\0${boardHome}`
    : null;
  if (cacheKey && cockpitMatchersCache.has(cacheKey)) return cockpitMatchersCache.get(cacheKey);

  const registry = loadCockpitPaths({ home, env, fallback: true });
  const homeVariants = worktreeRootVariants(home);
  const isHomeOrAncestor = (candidate) =>
    homeVariants.some((h) => h === candidate || h.startsWith(`${candidate}/`));
  const prefixSet = new Set();
  const suffixRelSet = new Set();

  for (const { raw, path: expanded } of activeWorktreeRoots(registry, { home, env })) {
    for (const variant of worktreeRootVariants(expanded)) {
      if (!isHomeOrAncestor(variant)) prefixSet.add(variant);
    }
    if (raw.startsWith("~/")) {
      const rel = raw.slice(2).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
      if (rel && !rel.split("/").some((seg) => seg === "." || seg === "..")) suffixRelSet.add(rel);
    }
  }

  const result = {
    prefixes: [...prefixSet].sort((a, b) => b.length - a.length),
    suffixPatterns: [...suffixRelSet]
      .sort((a, b) => b.length - a.length)
      .map((rel) => new RegExp(`/${escapeRegex(rel)}/([^/]+)/[^/]+/(.+)$`)),
  };
  if (cacheKey) {
    if (cockpitMatchersCache.size >= 32) cockpitMatchersCache.clear();
    cockpitMatchersCache.set(cacheKey, result);
  }
  return result;
}

function boardWorktreeRoots(env = process.env) {
  const base = env.BOARD_HOME ?? join(resolveEnvHome(env), ".local", "share", "agent-board");
  return worktreeRootVariants(join(base, "worktrees"));
}

// The repository, its checkout root and the repository-relative path of an absolute
// file path: in a checkout, in a Claude Code worktree inside one
// (<root>/.claude/worktrees/<name>/), in an active cockpit worktree root from
// cockpit-paths.toml / cockpit-paths.local.toml (such as Orca ~/orca/workspaces/<repo>/<name>/
// or cross-host /Users/<other>/orca/workspaces/<repo>/<name>/), in a T3 Code worktree
// (~/.t3/worktrees/<checkout folder name>/<name>/ or $T3CODE_HOME/worktrees/...), or in
// an agent-board worktree ($BOARD_HOME/worktrees/<repo-slug>/<run-id>/), any of which
// may hold a Claude Code worktree. null for other files.
export function locate(file, checkouts, env = process.env) {
  for (const { repo, root } of checkouts) {
    if (file.startsWith(`${root}/`)) return { repo, root, path: inRepo(file.slice(root.length + 1)) };
  }
  const { prefixes, suffixPatterns } = cockpitWorktreeMatchers(env);
  for (const root of prefixes) {
    const found = matchWorktreeRoot(file, root, checkouts);
    if (found) return found;
  }
  for (const pattern of suffixPatterns) {
    const match = pattern.exec(file);
    if (!match) continue;
    const checkout = findWorktreeCheckout(match[1], checkouts);
    if (checkout) return { repo: checkout.repo, root: checkout.root, path: inRepo(match[2]) };
  }
  if (hasExplicitT3Home(env)) {
    const t3Root = join(expandCockpitPath("~/.t3", { env }), "worktrees");
    for (const root of worktreeRootVariants(t3Root)) {
      const found = matchWorktreeRoot(file, root, checkouts);
      if (found) return found;
    }
  }
  const t3 = T3_WORKTREE.exec(file);
  if (t3) {
    const checkout = checkouts.find(({ root }) => basename(root) === t3[1]);
    if (checkout) return { repo: checkout.repo, root: checkout.root, path: inRepo(t3[2]) };
  }
  let boardMatch = null;
  for (const root of boardWorktreeRoots(env)) {
    if (file.startsWith(`${root}/`)) {
      boardMatch = WORKTREE_PARTS.exec(file.slice(root.length + 1));
      if (boardMatch) break;
    }
  }
  if (!boardMatch) boardMatch = BOARD_WORKTREE.exec(file);
  if (boardMatch) {
    const slug = boardMatch[1].toLowerCase();
    const checkout = checkouts.find(({ repo }) => repoSlug(repo) === slug || repo.toLowerCase() === slug);
    if (checkout) return { repo: checkout.repo, root: checkout.root, path: inRepo(boardMatch[2]) };
  }
  return null;
}

// A repository's name from its remote URL, as the board writes it: host/owner/name,
// lowercased, such as github.com/syz51/papers. A remote without a host, such as a local
// path, is its own name.
export function repoName(url) {
  const scp = /^(?:[\w.-]+@)?([^:/]+):(?!\/\/)(.+)$/.exec(url);
  const parsed = scp ? { host: scp[1], path: scp[2] } : URL.canParse(url) ? { host: new URL(url).hostname, path: new URL(url).pathname } : null;
  if (!parsed?.host) return url;
  return `${parsed.host}/${parsed.path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "")}`.toLowerCase();
}

// The repository, checkout root and repository-relative path of a file in a git checkout
// that the board does not list, from git itself: the repository is the `origin` remote,
// or the checkout root when it has none. null outside a checkout git can read on this
// device: a repository git refuses, such as one with dubious ownership, cannot be named.
// A removed Claude Code worktree maps to its parent checkout. The Review rule covers
// every repository, not only those with a board.
const NOT_FOLDER = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);
function isFolder(path) {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if (NOT_FOLDER.has(error.code)) return false;
    throw error;
  }
}
const gitRoots = new Map();
export function gitCheckout(file) {
  let folder = dirname(file);
  // The nearest readable folder: a command's path may name a file as a folder, or
  // pass through a folder this user cannot read.
  while (!isFolder(folder)) folder = dirname(folder);
  if (!gitRoots.has(folder)) {
    const top = Bun.spawnSync(["git", "-C", folder, "rev-parse", "--show-toplevel"], { stderr: "pipe" });
    let found = null;
    if (top.exitCode === 0) {
      const root = realpathSync(top.stdout.toString().trim());
      const remote = Bun.spawnSync(["git", "-C", root, "remote", "get-url", "origin"], { stderr: "pipe" });
      found = { repo: remote.exitCode === 0 ? repoName(remote.stdout.toString().trim()) : root, root };
    }
    gitRoots.set(folder, found);
  }
  const found = gitRoots.get(folder);
  return found && file.startsWith(`${found.root}/`) ? { ...found, path: inRepo(file.slice(found.root.length + 1)) } : null;
}

// This device's T3 Code worktree folder and project roots, from T3's project list in its
// state database, deleted projects too: { worktrees, roots }. No roots when T3 Code is
// not set up or is disabled in cockpit-paths.toml / cockpit-paths.local.toml (unless
// T3CODE_HOME is explicitly set).
export function t3Projects(env = process.env) {
  const home = expandCockpitPath("~/.t3", { env });
  const worktrees = realFile(join(home, "worktrees", "_")).slice(0, -2);
  if (!hasExplicitT3Home(env)) {
    const registry = loadCockpitPaths({ env, fallback: true });
    if (!enabledCockpits(registry).some((cockpit) => cockpit.id === "t3")) {
      return { worktrees, roots: [] };
    }
  }
  const file = join(home, "userdata", "statev2.sqlite");
  if (!existsSync(file)) return { worktrees, roots: [] };
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return { worktrees, roots: db.query("SELECT workspace_root AS root FROM projection_projects").all().map(({ root }) => root) };
  } catch (error) {
    throw new Error(`T3 Code project list in ${file}: ${error.message}`, { cause: error });
  } finally {
    db.close();
  }
}

// The repository, checkout root and repository-relative path of a file in a T3 Code
// worktree (<worktrees>/<checkout folder name>/<name>/) whose folder may be gone: the T3
// projects on disk whose root has that folder name, read through git. null when no
// project matches, or the matches are checkouts of different repositories.
const T3_PARTS = /^([^/]+)\/[^/]+\/(.+)$/;
export function t3Checkout(file, { worktrees, roots }, git = gitCheckout) {
  const t3 = file.startsWith(`${worktrees}/`) && T3_PARTS.exec(file.slice(worktrees.length + 1));
  if (!t3) return null;
  // A root no longer on disk would map to whatever checkout holds its parent folder.
  const found = roots.filter((root) => basename(root) === t3[1] && isFolder(root)).map((root) => git(join(root, "_"))).filter(Boolean);
  if (!found.length || found.some(({ repo }) => repo !== found[0].repo)) return null;
  return { repo: found[0].repo, root: found[0].root, path: inRepo(t3[2]) };
}

// Whether git ignores a repository's file in its checkout: such files are never pushed.
// false when the checkout is not on this device.
const ignoredFiles = new Map();
export function gitIgnored({ root, path }) {
  const key = `${root}\0${path}`;
  if (!ignoredFiles.has(key)) {
    if (!existsSync(root)) return false;
    const run = Bun.spawnSync(["git", "-C", root, "check-ignore", "-q", "--", path], { stderr: "pipe" });
    if (run.exitCode !== 0 && run.exitCode !== 1) throw new Error(`git check-ignore in ${root}: ${run.stderr.toString().trim()}`);
    ignoredFiles.set(key, run.exitCode === 0);
  }
  return ignoredFiles.get(key);
}

// A test of whether a repository's changed file needs a review: every file does unless
// it is on the trivial list, in any repository.
export function reviewMatcher(scope) {
  const trivial = scope.trivial.map((glob) => new Bun.Glob(glob));
  return ({ path }) => !trivial.some((glob) => glob.match(path));
}
