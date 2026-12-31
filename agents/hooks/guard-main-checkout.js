// PreToolUse hook for shell commands (Antigravity via gemini/hooks/run-hook.js). Enforces the
// Workflow rule in gemini/GEMINI.md: a repository's main checkout is shared by every thread that
// starts in it, so a session moves into its own worktree before it changes or commits to branches
// there. In a main checkout (its git dir is the common git dir) it blocks commands that switch,
// move, commit to or reset the checked-out branch or set work aside: git switch, checkout of a
// branch, a discarding checkout -f, reset to another commit or with --hard/--keep/--merge/--soft,
// commit, cherry-pick, revert, am, merge, rebase, pull, stash, bisect, gh pr checkout, and gh pr
// merge without an explicit -R/--repo flag. Their read-only and ending forms (--abort, --quit,
// commit --dry-run, am/rebase --show-current-patch, merge/rebase --continue, stash/bisect reads),
// file restores, fast-forward-only merges and pulls (see fastForwardOnly), a switch to
// the default branch with no tracked changes, every command in a linked worktree and every
// repository in a temporary directory or Antigravity/T3 conversation `scratch/` folder still
// run, as does every command over `ssh`, which
// changes a repository on another host. When the user asked for the change in that
// checkout, the agent runs that one git command with `-c claude.mainCheckout=allow`, which
// the guard lets through; the block message says so, so agents never hand the command back
// to the user. Even then it refuses what would lose work another thread may own: a discarding
// reset --hard, checkout -f or switch -f while tracked files have changes, stash clear, and
// stash drop unless one named `stash@{<n>}` entry already has a direct backup ref to its
// commit at `refs/stash-backup/<sha>`. The user can allow every such command for one repository with
// `git config claude.mainCheckout allow`, which the guard refuses to let a session run.
// This is a guardrail against mistakes, not a security
// boundary: it follows an alias that `-c` sets on the command, and blocks one it cannot read
// in a main checkout, but it cannot see aliases in config files, scripts or direct edits of
// .git/config. Exit 2 blocks
// the command and shows stderr to Claude. The guard fails closed when a local command's
// target directory is unknown (e.g., after an untracked `cd -`, `popd`, variable/glob `cd`,
// or dynamic `git -C`) or when a git/gh subcommand uses shell expansion or a glob, while
// preserving remote `ssh` commands, read-only flows, and
// tracked `pushd`/`popd` and `cd -` transitions; it fails open on a crash, on a script
// nested too deeply, and when `--git-dir`/`--work-tree` names another repository. In a main checkout it also
// blocks a command xargs supplies, and words xargs adds to a git or gh command that could
// make it change the branch. Everywhere (main checkout or linked worktree), it also refuses
// `git worktree remove <path>` (including `-f`/`--force`) while another local process has its
// cwd at or under `<path>` (excluding the caller's own process tree) or an active T3 Code
// thread/run is bound to `<path>` (excluding the caller thread), failing open with a warning
// if the process or T3 state check errors (dotfiles-423).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { detectSession } from "../bin/session-env.js";
import { enabledCockpits, expandCockpitPath, loadCockpitPaths } from "../lib/cockpit-paths.js";
import { parseMerge } from "./guard-pr-merge.js";
import { expands, ghSubcommands, gitAlias, gitGlobalOptions, GLOB, globMatches, visitCommands } from "./shell.js";
import { canonicalPath, createWorktreeInUseChecker, parseWorktreeRemoveTargets, resolveWorktreeTarget } from "./worktree-in-use.js";

const OVERRIDE_KEY = "claude.maincheckout"; // git config keys ignore case
// `git -c claude.mainCheckout=allow <command>`: the user asked for this one change here.
const USER_ASKED = `${OVERRIDE_KEY}=allow`;
const USER_ASKED_ROUTE = "If the user's own message asked for this change in this checkout (not a step that only follows from "
  + "a request, and not another agent's brief), run it yourself as `git -c claude.mainCheckout=allow <subcommand> ...`; "
  + "never ask the user to run it.";
// Forms that finish, end or inspect an operation in progress rather than start one.
const SAFE_FORMS = {
  merge: ["--abort", "--quit", "--continue"],
  rebase: ["--abort", "--quit", "--continue", "--skip", "--edit-todo", "--show-current-patch"],
  "cherry-pick": ["--abort", "--quit"],
  revert: ["--abort", "--quit"],
  am: ["--abort", "--quit", "--show-current-patch"],
};
const SAFE_FORM_VALUE_OPTIONS = {
  "cherry-pick": {
    short: new Set(["m", "X"]),
    long: ["--cleanup", "--mainline", "--strategy", "--strategy-option", "--empty"],
  },
  revert: {
    short: new Set(["m", "X"]),
    long: ["--cleanup", "--mainline", "--strategy", "--strategy-option"],
  },
  am: {
    short: new Set(["C", "p"]),
    long: ["--quoted-cr", "--whitespace", "--directory", "--exclude", "--include", "--patch-format", "--resolvemsg", "--empty"],
  },
};
const COMMIT_VALUE_LONG = [
  "--file", "--author", "--date", "--message", "--reedit-message", "--reuse-message",
  "--fixup", "--squash", "--trailer", "--template", "--cleanup", "--unified",
  "--inter-hunk-context", "--pathspec-from-file",
];
const COMMIT_VALUE_SHORT = new Set(["F", "m", "c", "C", "t", "U"]);
const SAFE_SUBCOMMANDS = {
  stash: ["list", "show"],
  bisect: ["log", "view", "visualize", "reset", "terms", "help"],
};
const MOVING_RESETS = ["--hard", "--keep", "--merge", "--soft"];
const STASH_BACKUP_PREFIX = "refs/stash-backup/";
const STASH_REF = /^(?:refs\/)?stash@\{\d+\}$/;
const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// Shell loop or function forms that can execute a verified `stash drop` more than once.
const REPEATING_SHELL = /(?:^|[;|&({\n'"`])\s*(?:for|while|until|select|repeat|function)\b|(?:^|[;|&({\n'"`])\s*[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*[{(]/;
const FF_MODES = ["--ff", "--no-ff", "--ff-only"];
// Options that leave a --ff-only merge or pull a fast-forward: output, and turning rebase,
// autostash and the editor off.
const FAST_FORWARD_OPTIONS = new Set([...FF_MODES, "-q", "--quiet", "-v", "--verbose", "--stat", "-n", "--no-stat",
  "--progress", "--no-progress", "--no-edit", "--no-autostash", "--no-rebase", "--rebase=false"]);
const HINTS = {
  checkout: " To restore files, use `git restore <path>` or `git checkout -- <path>`."
    + " A switch to the default branch may run here when no tracked file has changes.",
  switch: " A switch to the default branch may run here when no tracked file has changes.",
  reset: " To unstage files, use `git restore --staged <path>` or `git reset -- <path>`.",
  merge: " A fast-forward, `git merge --ff-only <commit>`, may run here.",
  pull: " A fast-forward, `git pull --ff-only`, may run here.",
};
// The git config forms that only read, so the words xargs adds cannot make them write.
const CONFIG_READS = ["get", "list", "--get", "--get-all", "--get-regexp", "--list", "-l"];
const XARGS_ROUTE = "Write the command out literally, or run it from your own worktree (EnterWorktree in Claude Code, a worktree thread in T3).";
const XARGS_OPAQUE_ROUTE = 'Write the command out literally, pass each item as an argument (`xargs -I{} sh -c \'… "$1" …\' _ {}`), loop with `while read`, '
  + "or run it from your own worktree (EnterWorktree in Claude Code, a worktree thread in T3).";
const CONFIG_WRITES = ["set", "unset", "rename-section", "remove-section", "edit", "--unset", "--unset-all", "--add",
  "--replace-all", "--rename-section", "--remove-section", "--edit", "-e"];
const CASE_INSENSITIVE = process.platform === "darwin";
// Scoped relative path inside `~/.gemini/` or `<t3Home>/userdata/` for per-conversation scratch dirs:
//   - `~/.gemini/<app>/brain/<conv-id>/scratch[/...]` (e.g. `antigravity-cli`, `antigravity-acp`, `antigravity`)
//   - `<t3Home>/userdata/<...>/brain/<conv-id>/scratch[/...]` (e.g. `providers/antigravity/<hash>/antigravity-acp/brain/<conv-id>/scratch`)
const NESTED_BRAIN_SCRATCH_RE = /^(?:[^/]+\/)+brain\/[^/]+\/scratch(?:\/|$)/;
const DIRECT_BRAIN_SCRATCH_RE = /^brain\/[^/]+\/scratch(?:\/|$)/;

/** Whether `arg` is long option `name`, git's unambiguous-prefix spelling of it, or either with `=value`. */
const isLong = (arg, name) => {
  const option = arg.split("=")[0];
  return option.length > 3 && name.startsWith(option);
};
// A short-option word such as -fq or -bfeature: its letters, or "" for any other word.
const shortLetters = (arg) => (/^-[a-zA-Z]/.test(arg) ? arg.slice(1) : "");

/** Whether `git checkout args` switches or detaches the branch, or discards every change. */
function checkoutChanges(args) {
  const dash = args.indexOf("--");
  const options = dash < 0 ? args : args.slice(0, dash);
  let force = false;
  let positional = 0;
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (arg === "-") return true; // the previous branch
    if (arg.startsWith("--")) {
      if (isLong(arg, "--orphan") || isLong(arg, "--detach")) return true;
      if (isLong(arg, "--patch") || isLong(arg, "--pathspec-from-file")) return false;
      if (isLong(arg, "--force")) force = true;
      if (isLong(arg, "--conflict") && !arg.includes("=")) i++;
    } else if (shortLetters(arg)) {
      // -b and -B take the branch name as the rest of the word or the next word.
      const letters = shortLetters(arg);
      if (/[bB]/.test(letters)) return true;
      if (letters.includes("p")) return false;
      if (letters.includes("f")) force = true;
    } else {
      positional++;
    }
  }
  // `[<tree-ish>] -- <paths>` and `<tree-ish> <paths>` restore files; one bare word may be a branch.
  if (dash >= 0 && dash < args.length - 1) return false;
  return positional === 1 || (positional === 0 && force);
}

/**
 * Whether `git merge` or `git pull` with `args` only fast-forwards. It is an allowlist: the
 * last of --ff, --no-ff and --ff-only is --ff-only, every option is in FAST_FORWARD_OPTIONS
 * (spelled out, as abbreviations and values are not followed), and no refspec forces (`+a`)
 * or names a destination (`a:b`), which pull's fetch would force-update. Anything else, such
 * as a strategy (`-s ours` merges even with --ff-only), --autostash or --squash, is an
 * ordinary merge or pull.
 */
function fastForwardOnly(args) {
  let mode;
  let afterDash = false;
  for (const arg of args) {
    if (!afterDash && arg === "--") afterDash = true;
    else if (afterDash || !arg.startsWith("-") || arg === "-") {
      if (arg.startsWith("+") || arg.includes(":")) return false;
    } else if (/^-[a-zA-Z]{2,}$/.test(arg)) {
      if (![...arg.slice(1)].every((letter) => FAST_FORWARD_OPTIONS.has(`-${letter}`))) return false;
    } else if (!FAST_FORWARD_OPTIONS.has(arg)) {
      return false;
    } else if (FF_MODES.includes(arg)) {
      mode = arg;
    }
  }
  return mode === "--ff-only";
}

/** Whether `git reset args` moves the branch or discards changes; resetting paths in the index does neither. */
function resetChanges(args) {
  const dash = args.indexOf("--");
  const options = dash < 0 ? args : args.slice(0, dash);
  if (options.some((arg) => MOVING_RESETS.some((name) => isLong(arg, name)))) return true;
  if (dash >= 0 && dash < args.length - 1) return false;
  if (options.some((arg) => isLong(arg, "--patch") || isLong(arg, "--pathspec-from-file") || shortLetters(arg).includes("p"))) return false;
  const positional = options.filter((arg) => !arg.startsWith("-"));
  return positional.length === 1 && !["HEAD", "@"].includes(positional[0]);
}

/** Whether `git commit args` creates or amends a commit (everything except `--dry-run`). */
function commitChanges(args) {
  const dash = args.indexOf("--");
  const options = dash < 0 ? args : args.slice(0, dash);
  let dryRun = false;
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (arg.startsWith("--")) {
      if (!arg.includes("=")) {
        if (isLong(arg, "--dry-run")) {
          dryRun = true;
          continue;
        }
        if (isLong(arg, "--no-dry-run")) {
          dryRun = false;
          continue;
        }
        if (COMMIT_VALUE_LONG.some((name) => isLong(arg, name))) {
          i++;
        }
      }
    } else if (shortLetters(arg)) {
      const letters = shortLetters(arg);
      for (let j = 0; j < letters.length; j++) {
        if (COMMIT_VALUE_SHORT.has(letters[j])) {
          if (j === letters.length - 1) i++;
          break;
        }
      }
    }
  }
  return !dryRun;
}

/** Whether `git <subcommand> args` carries one of its safe non-starting flags before `--`. */
function hasSafeForm(subcommand, args) {
  const safeForms = SAFE_FORMS[subcommand];
  if (!safeForms) return false;
  const dash = args.indexOf("--");
  const options = dash < 0 ? args : args.slice(0, dash);
  const valueOpts = SAFE_FORM_VALUE_OPTIONS[subcommand];
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (arg.startsWith("--")) {
      if (safeForms.some((name) => (name === "--show-current-patch" || !arg.includes("=")) && isLong(arg, name))) {
        return true;
      }
      if (valueOpts && !arg.includes("=") && valueOpts.long.some((name) => isLong(arg, name))) {
        i++;
      }
    } else if (valueOpts && shortLetters(arg)) {
      const letters = shortLetters(arg);
      for (let j = 0; j < letters.length; j++) {
        if (valueOpts.short.has(letters[j])) {
          if (j === letters.length - 1) i++;
          break;
        }
      }
    }
  }
  return false;
}

/** Whether git `subcommand` with `args` switches, moves, commits to or resets the branch, or sets work aside. */
export function changesBranch(subcommand, args) {
  switch (subcommand) {
    case "switch":
      return true;
    // A fast-forward only moves the branch ahead along its own history, so it may run.
    case "pull":
      return !fastForwardOnly(args);
    case "merge":
      return !fastForwardOnly(args) && !hasSafeForm("merge", args);
    case "rebase":
    case "cherry-pick":
    case "revert":
    case "am":
      return !hasSafeForm(subcommand, args);
    case "commit":
      return commitChanges(args);
    case "stash":
    case "bisect":
      // `git stash -- <paths>` is a push.
      return !SAFE_SUBCOMMANDS[subcommand].includes(args[0] ?? "");
    case "reset":
      return resetChanges(args);
    case "checkout":
      return checkoutChanges(args);
    default:
      return false;
  }
}

/**
 * Whether git `subcommand` with `args` stays a form the guard lets run whatever words xargs adds
 * after them: paths after `--`, an abort/quit/continue, a stash or bisect read, or a subcommand
 * that never changes the branch.
 */
function keepsForm(subcommand, args) {
  if (subcommand === "checkout" || subcommand === "reset") return args.includes("--");
  if (subcommand === "commit") return !commitChanges(args) && args.includes("--");
  if (SAFE_FORMS[subcommand]) return hasSafeForm(subcommand, args);
  if (subcommand === "stash" || subcommand === "bisect") return SAFE_SUBCOMMANDS[subcommand].includes(args[0] ?? "");
  return subcommand !== undefined && !["switch", "pull"].includes(subcommand);
}

/** Whether `git config args` writes the override key. */
function setsOverride(args) {
  const at = args.findIndex((arg) => arg.toLowerCase() === OVERRIDE_KEY);
  if (at < 0) return false;
  return args.some((arg) => CONFIG_WRITES.includes(arg)) || args.slice(at + 1).some((arg) => !arg.startsWith("-"));
}

function relativeWithin(target, base) {
  if (!target || !base) return undefined;
  const cleanTarget = target.length > 1 ? target.replace(/\/+$/, "") : target;
  const cleanBase = base.length > 1 ? base.replace(/\/+$/, "") : base;
  const normTarget = CASE_INSENSITIVE ? cleanTarget.toLowerCase() : cleanTarget;
  const normBase = CASE_INSENSITIVE ? cleanBase.toLowerCase() : cleanBase;
  if (normBase === "/") return undefined;
  if (!normTarget.startsWith(`${normBase}/`)) return undefined;
  return normTarget.slice(normBase.length + 1);
}

function resolveScratchContext(options = {}) {
  const explicitHome = typeof options.home === "string" && options.home.length > 0;
  const env = options.env ?? (explicitHome ? {} : process.env);
  const home = explicitHome
    ? options.home
    : (typeof env?.HOME === "string" && env.HOME.length > 0 ? env.HOME : homedir());
  const t3Userdata = typeof env?.T3CODE_HOME === "string" && env.T3CODE_HOME.trim()
    ? expandCockpitPath("~/.t3/userdata", { home, env })
    : undefined;
  return { home, env, t3Userdata };
}

const COCKPIT_GLOB_META_RE = /[*?[\]{}]/;

function stripGlobPrefix(path, home) {
  const cleanHome = typeof home === "string" && home.length > 1
    ? home.replace(/\\/g, "/").replace(/\/+$/, "")
    : (typeof home === "string" ? home.replace(/\\/g, "/") : "");
  let prefix = "";
  let rest = path;
  if (cleanHome && cleanHome !== "/" && rest.startsWith(`${cleanHome}/`)) {
    prefix = cleanHome;
    rest = rest.slice(cleanHome.length + 1);
  }
  const parts = rest.split("/");
  const wildIdx = parts.findIndex((seg) => COCKPIT_GLOB_META_RE.test(seg));
  const concrete = wildIdx >= 0 ? parts.slice(0, wildIdx) : parts;
  const joined = concrete.join("/").replace(/\/+$/, "");
  if (prefix) return joined ? `${prefix}/${joined}` : prefix;
  return joined;
}

function isBroadBase(base, home) {
  if (!base || base === "/") return true;
  const realBase = canonicalPath(base);
  if (realBase === "/") return true;
  if (!home) return false;
  const realHome = canonicalPath(home);
  const normBase = CASE_INSENSITIVE ? realBase.toLowerCase() : realBase;
  const normHome = CASE_INSENSITIVE ? realHome.toLowerCase() : realHome;
  return normBase === normHome || normHome.startsWith(`${normBase}/`);
}

function cockpitUserdataBases(home, env) {
  const bases = [];
  try {
    const reg = loadCockpitPaths({ home, env, fallback: true });
    for (const cockpit of enabledCockpits(reg)) {
      for (const glob of cockpit.transcript_globs ?? []) {
        const expanded = expandCockpitPath(glob, { home, env }).replace(/\\/g, "/");
        const idx = expanded.indexOf("/providers/");
        const brainIdx = expanded.indexOf("/brain/");
        const cut = idx > 0 ? idx : brainIdx;
        if (cut <= 0) continue;
        const base = stripGlobPrefix(expanded.slice(0, cut), home);
        if (!isBroadBase(base, home)) bases.push(base);
      }
    }
  } catch {
    bases.push(join(home, ".t3", "userdata"));
  }
  return bases;
}

/**
 * Whether `targetPath` lies inside an Antigravity or enabled Layer-3 cockpit per-conversation
 * `scratch/` folder (`~/.gemini/<app>/brain/<id>/scratch[/...]` or
 * `<cockpit-userdata>/.../brain/<id>/scratch[/...]`).
 * Anchored to the resolved user home / enabled `cockpit-paths.toml` entries so shared
 * repositories containing `.gemini/` or `.t3/` segments, non-scratch `brain/` paths, and
 * symlinks pointing out of `scratch/` are not exempted.
 */
export function isConversationScratchPath(targetPath, options = {}) {
  if (typeof targetPath !== "string" || !targetPath) return false;
  const realTarget = canonicalPath(targetPath);
  const { home, env, t3Userdata } = resolveScratchContext(options);
  if (!home) return false;

  const nestedBases = [
    canonicalPath(join(home, ".gemini")),
    ...cockpitUserdataBases(home, env).map((base) => canonicalPath(base)),
  ];
  if (t3Userdata) {
    nestedBases.push(canonicalPath(t3Userdata));
  }
  const seen = new Set();
  for (const base of nestedBases) {
    if (seen.has(base)) continue;
    seen.add(base);
    const rel = relativeWithin(realTarget, base);
    if (rel !== undefined && NESTED_BRAIN_SCRATCH_RE.test(rel)) return true;
  }

  // Handle isolated-home runs (e.g. `agy-run`) where `$HOME/.gemini/antigravity-cli` is a symlink
  // to the user's real `~/.gemini/antigravity-cli` outside the isolated home.
  const cliDir = join(home, ".gemini", "antigravity-cli");
  if (existsSync(cliDir)) {
    const realCliDir = canonicalPath(cliDir);
    const rel = relativeWithin(realTarget, realCliDir);
    if (rel !== undefined && DIRECT_BRAIN_SCRATCH_RE.test(rel)) return true;
  }
  return false;
}

/**
 * The top folder of `dir` when it is a main checkout that other threads share, or undefined.
 * `git(dir, args)` returns trimmed stdout, or undefined when git fails (not a repository, no
 * such config).
 */
function sharedMainCheckout(dir, git, tempRoots, scratchOptions) {
  const lines = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"])?.split("\n");
  if (lines?.length !== 3 || resolve(lines[0]) !== resolve(lines[1])) return undefined;
  const top = resolve(lines[2]);
  const realTop = canonicalPath(top);
  // A repository in a temporary directory or conversation scratch folder is a session's own
  // scratch copy, not a shared checkout.
  if (tempRoots.some((root) => {
    const realRoot = canonicalPath(root);
    return realTop === realRoot || realTop.startsWith(realRoot + sep);
  })) return undefined;
  if (isConversationScratchPath(realTop, scratchOptions)) return undefined;
  if (git(dir, ["config", "--get", OVERRIDE_KEY])?.toLowerCase() === "allow") return undefined;
  return top;
}

function blockReason(top, hint, route) {
  return `it changes the branch of ${top}, a main checkout other threads share. `
    + `Move into your own worktree first (EnterWorktree in Claude Code, a worktree thread in T3) and run it there.${hint} `
    + `${route} Do not run it from a script to get past this guard.`;
}

const UNKNOWN_DIR_ROUTE = "Run it from a literal directory path (for example `cd /path/to/worktree && ...` or `git -C /path/to/worktree ...`) "
  + "so the guard can verify it is not a shared main checkout.";

function unknownDirBlockReason(hint) {
  return "its target directory is unknown (for example after `cd -`, `popd`, a variable or glob `cd`, or `git -C` with an unknown path), "
    + `so it may change the branch of a main checkout other threads share. ${UNKNOWN_DIR_ROUTE}${hint} `
    + "Do not run it from a script to get past this guard.";
}

const UNKNOWN_DIR_GH_CHECKOUT = "its target directory is unknown (for example after `cd -`, `popd`, or a variable or glob `cd`), "
  + "so it may change the branch of a main checkout other threads share. "
  + "Run it from a literal worktree path (for example `cd /path/to/worktree && gh pr checkout ...`) "
  + "so the guard can verify it is not a shared main checkout. Do not run it from a script to get past this guard.";

const UNKNOWN_DIR_GH_MERGE = "its target directory is unknown (for example after `cd -`, `popd`, or a variable or glob `cd`), "
  + "so `gh pr merge` may switch or pull the branch of a main checkout other threads share. "
  + "Run it from a literal worktree path, or pass an explicit literal `-R OWNER/REPO` (`--repo`) flag before any shell-expanded arguments so gh leaves the local checkout untouched "
  + "(a full PR URL or `GH_REPO` alone does not disable gh's local branch cleanup). "
  + "Do not run it from a script to get past this guard.";

/** Whether no tracked file in `dir` has changes. A failed status counts as changes. */
function noTrackedChanges(dir, git) {
  // Porcelain v2 with --branch always prints `# branch.*` headers, so empty output is a failure.
  const status = git(dir, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"]);
  return status !== undefined && status.split("\n").every((line) => line.startsWith("#"));
}

/**
 * Whether `git switch` or `git checkout` with `args` moves `dir` back to its default branch
 * (origin/HEAD's name) while no tracked file has changes, so it loses nothing.
 */
function switchesToCleanDefault(subcommand, args, dir, git) {
  if (!["switch", "checkout"].includes(subcommand)) return false;
  const words = args.filter((arg) => arg !== "-q" && arg !== "--quiet");
  if (words.length !== 1 || words[0].startsWith("-")) return false;
  const remoteHead = git(dir, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
  if (remoteHead !== `origin/${words[0]}`) return false;
  return noTrackedChanges(dir, git);
}

/** Whether git `subcommand` with `args` throws away changes to tracked files. */
function discardsChanges(subcommand, args) {
  const dash = args.indexOf("--");
  const options = dash < 0 ? args : args.slice(0, dash);
  const has = (...names) => options.some((arg) => arg.startsWith("--") && names.some((name) => isLong(arg, name)));
  // -b, -B, -c and -C take the new branch's name as the rest of the word: -bfix has no -f.
  const hasShort = (letter) => options.some((arg) => shortLetters(arg).split(/[bBcC]/)[0].includes(letter));
  if (subcommand === "reset") return has("--hard");
  if (subcommand === "checkout") return has("--force") || hasShort("f");
  if (subcommand === "switch") return has("--force", "--discard-changes") || hasShort("f");
  return false;
}

/**
 * The single named stash entry (`stash@{<n>}` or `refs/stash@{<n>}`) in `git stash drop`, or
 * undefined when the entry is omitted, not a `stash@{<n>}` ref, repeated, or paired with an
 * unrecognized option.
 */
function stashDropRef(args) {
  let ref;
  let afterDash = false;
  for (const arg of args.slice(1)) {
    if (!afterDash && arg === "--") {
      afterDash = true;
    } else if (!afterDash && (arg === "-q" || arg === "--quiet")) {
      continue;
    } else if (!afterDash && arg.startsWith("-")) {
      return undefined;
    } else if (ref !== undefined) {
      return undefined;
    } else {
      ref = arg;
    }
  }
  return ref !== undefined && STASH_REF.test(ref) ? ref : undefined;
}

/** Whether a git command beside a verified `stash drop` may shift `refs/stash` or alter backup refs. */
function mayMutateStash(subcommand, args) {
  if (subcommand === "stash") return !SAFE_SUBCOMMANDS.stash.includes(args[0] ?? "");
  return ["update-ref", "symbolic-ref", "reflog", "merge", "rebase", "pull"].includes(subcommand);
}

/**
 * Why `git -c claude.mainCheckout=allow stash drop|clear ...` in `top` must still not run, or
 * undefined when dropping one named `stash@{<n>}` whose commit is kept by a direct backup ref at
 * `refs/stash-backup/<sha>`.
 */
function stashLossReason(top, args, dir, git) {
  if (args[0] === "clear") {
    return `it deletes stashed work in ${top}, a main checkout other threads share, and \`stash clear\` is never allowed there. `
      + "Leave other stashes in place, or back up and drop one named `stash@{<n>}` entry at a time.";
  }
  const ref = stashDropRef(args);
  if (ref === undefined) {
    return `it deletes stashed work in ${top}, a main checkout other threads share, and a dropped entry has no backup. `
      + "Name one entry as `stash@{<n>}`, keep its commit first with `git update-ref refs/stash-backup/<sha> refs/stash@{<n>}`, "
      + "then run `git -c claude.mainCheckout=allow stash drop <ref>`.";
  }
  const fullRef = ref.startsWith("refs/") ? ref : `refs/${ref}`;
  const sha = git(dir, ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`]);
  if (!sha || !COMMIT_SHA.test(sha)) {
    return `it deletes stashed work in ${top}, a main checkout other threads share, and \`${fullRef}\` did not resolve to a stash commit to verify against ${STASH_BACKUP_PREFIX}. `
      + "Check `git stash list`, keep the commit with `git update-ref refs/stash-backup/<sha> refs/stash@{<n>}`, then run this command again.";
  }
  const backupRef = `${STASH_BACKUP_PREFIX}${sha}`;
  const backup = git(dir, ["for-each-ref", "--count=1", "--format=%(refname) %(objecttype) %(objectname) %(symref)", backupRef]);
  if (backup !== `${backupRef} commit ${sha}`) {
    return `it deletes stashed work in ${top}, a main checkout other threads share, and \`${ref}\` (${sha}) has no backup ref at \`${backupRef}\`. `
      + `Keep it recoverable first with \`git update-ref ${backupRef} ${fullRef}\`, then run this command again.`;
  }
  return undefined;
}

/**
 * Why a change the user asked for in the shared checkout `top` must still not run, or undefined:
 * it would lose work that may be another thread's.
 */
function lossReason(top, subcommand, args, dir, git) {
  if (subcommand === "stash" && ["drop", "clear"].includes(args[0])) return stashLossReason(top, args, dir, git);
  if (!discardsChanges(subcommand, args) || noTrackedChanges(dir, git)) return undefined;
  return `it would discard changes to tracked files in ${top}, a main checkout other threads share, and they may be another thread's work. `
    + "Set them aside first with `git -c claude.mainCheckout=allow stash push -m <why>`, which keeps them recoverable, then run the command again.";
}

const isDynamic = (word) => typeof word === "string" && (expands(word) || GLOB.test(word));

function gitCommand(words, cwd, git, tempRoots, appended, getWorktreeChecker, worktreeOptions, resolvePath) {
  const { dir, settings, otherRepo: unknownRepo, index } = gitGlobalOptions(words, cwd, resolvePath);
  // `-c merge.autostash=true` and the like can turn a fast-forward into something else.
  const configured = settings.length > 0;
  // Git uses the last value given for a key. --config-env takes its value from a variable,
  // which the guard cannot see, so it never counts as the user's request.
  const override = settings.findLast(({ key }) => key === OVERRIDE_KEY);
  const userAsked = override?.option === "-c" && override.setting.toLowerCase() === USER_ASKED;
  let [subcommand, ...args] = words.slice(index);
  const alias = gitAlias(settings, subcommand);
  if (alias?.unknown !== undefined) {
    if (unknownRepo) return undefined;
    if (dir === undefined) {
      return { reason: `\`${alias.unknown}\` makes the git subcommand an alias the guard cannot read, and its target directory is unknown, so it may change the branch of a main checkout other threads share. `
        + "Run the command it stands for from a literal directory path instead." };
    }
    const top = sharedMainCheckout(dir, git, tempRoots, worktreeOptions);
    return top ? { reason: `\`${alias.unknown}\` makes the git subcommand an alias the guard cannot read, and it may change the branch of ${top}, `
      + "a main checkout other threads share. Run the command it stands for instead." } : undefined;
  }
  if (alias !== undefined) [subcommand, ...args] = [...alias.words, ...args];
  if (subcommand === "worktree") {
    let afterDash = false;
    const removeArgs = alias === undefined && resolvePath && args[0] === "remove"
      ? args.map((arg, idx) => {
        if (idx === 0) return arg;
        if (!afterDash && arg === "--") {
          afterDash = true;
          return arg;
        }
        if (!afterDash && arg.startsWith("-") && arg !== "-") return arg;
        const resolved = resolvePath(index + 1 + idx, arg);
        return (!afterDash && resolved.startsWith("-")) ? arg : resolved;
      })
      : args;
    const remove = parseWorktreeRemoveTargets(removeArgs);
    if (remove && !remove.help) {
      const checker = getWorktreeChecker();
      if (remove.targets.length === 0 && appended) {
        checker.warn(
          "Warning (guard-main-checkout): `git worktree remove` receives its target from xargs, so active sessions cannot be verified; allowing command (fail open).",
        );
      } else {
        for (const rawTarget of remove.targets) {
          const targetPath = resolveWorktreeTarget(rawTarget, dir, git, { home: worktreeOptions.home });
          if (targetPath === null) {
            checker.warn(
              `Warning (guard-main-checkout): could not statically resolve \`git worktree remove\` target \`${rawTarget}\`, so active sessions cannot be verified; allowing command (fail open).`,
            );
            continue;
          }
          const inUseReason = checker.check(targetPath);
          if (inUseReason) return { reason: inUseReason };
        }
      }
    }
  }
  if ((subcommand === "config" || isDynamic(subcommand)) && setsOverride(args))
    return { reason: "claude.mainCheckout in git config is the user's standing switch for the guard-main-checkout hook, and only the user sets it. "
      + `For one change the user asked for in a main checkout, pass it on that git command instead: ${USER_ASKED_ROUTE}` };
  // The words xargs adds to a bare `git` can hold `-C <path>`, which names any repository.
  if (appended && subcommand === undefined) {
    return { reason: "xargs adds the git subcommand and options the guard cannot see, and they may switch a main checkout other threads share. Write the command out literally." };
  }
  if (subcommand === "config" && appended && !args.some((arg) => CONFIG_READS.includes(arg))) {
    return { reason: "xargs adds words the guard cannot see to `git config`, and they may set claude.mainCheckout, which only the user sets. Write the command out literally." };
  }
  if (isDynamic(subcommand)) {
    if (!unknownRepo) {
      if (dir === undefined) {
        return { reason: `the git subcommand \`${subcommand}\` uses shell expansion or a glob the guard cannot read, and its target directory is unknown, `
          + `so it may change the branch of a main checkout other threads share. ${UNKNOWN_DIR_ROUTE} Write the subcommand out literally.` };
      }
      const top = sharedMainCheckout(dir, git, tempRoots, worktreeOptions);
      if (top !== undefined) {
        return { reason: `the git subcommand \`${subcommand}\` uses shell expansion or a glob the guard cannot read, and it may change the branch of ${top}, `
          + "a main checkout other threads share. Write the subcommand out literally, or move into your own worktree first "
          + "(EnterWorktree in Claude Code, a worktree thread in T3) and run it there. Do not run it from a script to get past this guard." };
      }
    }
    return { stashMutator: true };
  }
  // The words xargs adds can make a safe form change the branch, as `git checkout` plus a branch name does.
  if (appended && !keepsForm(subcommand, args) && !unknownRepo) {
    if (dir === undefined) {
      return { reason: `xargs adds words the guard cannot see, and its target directory is unknown, so they may change the branch of a main checkout other threads share. ${XARGS_ROUTE}` };
    }
    const top = sharedMainCheckout(dir, git, tempRoots, worktreeOptions);
    if (top !== undefined) return { reason: `xargs adds words the guard cannot see, and they may change the branch of ${top}, a main checkout other threads share. ${XARGS_ROUTE}` };
  }
  const stashMutator = mayMutateStash(subcommand, args);
  const configuredFastForward = configured && ["merge", "pull"].includes(subcommand) && fastForwardOnly(args);
  if (!(changesBranch(subcommand, args) || configuredFastForward) || unknownRepo) {
    return stashMutator ? { stashMutator: true } : undefined;
  }
  if (dir === undefined) {
    return { reason: unknownDirBlockReason(HINTS[subcommand] ?? "") };
  }
  const top = sharedMainCheckout(dir, git, tempRoots, worktreeOptions);
  if (top === undefined) return stashMutator ? { stashMutator: true } : undefined;
  if (userAsked) {
    const reason = lossReason(top, subcommand, args, dir, git);
    if (reason) return { reason };
    if (subcommand === "stash" && args[0] === "drop") return { stashDrop: true };
    return stashMutator ? { stashMutator: true } : undefined;
  }
  if (switchesToCleanDefault(subcommand, args, dir, git)) return undefined;
  return { reason: blockReason(top, HINTS[subcommand] ?? "", USER_ASKED_ROUTE) };
}

const isValidRepoValue = (repo) => typeof repo === "string" && repo.length > 0 && !repo.startsWith("-") && repo !== "=" && !isDynamic(repo);

/**
 * Whether `gh pr merge` has an explicit literal, non-empty `-R`/`--repo` flag (either before
 * `merge` as `repoBefore`, or among `args` before `--`) with no unknown options and no shell
 * expansions/globs before or inside `-R`/`--repo` that could shift arguments or turn `-R` into
 * another flag's value.
 *
 * Proof from `cli/cli` v2.106.0 (also verified at v2.103.3) `pkg/cmd/pr/merge/merge.go`:
 * line 124 sets `opts.CanDeleteLocalBranch = !cmd.Flags().Changed("repo")`. Every local
 * checkout write (`CheckoutBranch` :471, `CheckoutNewBranch` :475, `Pull` :480,
 * `WorktreeRemove` :496, `DeleteLocalBranch` :504) sits inside `deleteLocalBranch()`, which
 * returns early at :398 when `CanDeleteLocalBranch` is false. Thus an explicit `-R`/`--repo`
 * leaves the local checkout untouched, with or without `--delete-branch` or `--auto`.
 * Neither `GH_REPO` (`pkg/cmdutil/repo_override.go`) nor a full PR URL selector
 * (`pkg/cmd/pr/shared/finder.go:117-120` `ParseURL`) sets Cobra's `--repo` flag, so
 * `Changed("repo")` stays false and `deleteLocalBranch()` can still switch/pull the main
 * checkout or remove a linked worktree when a branch matching `pr.HeadRefName` exists in cwd.
 * Once pflag parses a literal `-R`/`--repo`, `Changed("repo")` stays true regardless of later
 * arguments, so shell expansions strictly after `-R`/`--repo` (e.g. `--match-head-commit "$SHA"`)
 * cannot re-enable local branch cleanup here and are left to `guard-pr-merge` (dotfiles-1046).
 */
function ghMergeHasRepo(args, repoBefore, prefix = []) {
  if (prefix.some(isDynamic)) return false;
  if (repoBefore !== undefined && !isValidRepoValue(repoBefore)) return false;
  const { repo, repoEndIndex, unknown } = parseMerge(args, repoBefore);
  if (unknown !== undefined || repoEndIndex === undefined || !isValidRepoValue(repo)) return false;
  return !args.slice(0, repoEndIndex + 1).some(isDynamic);
}

// `gh pr checkout` takes no git options, so the user-asked route goes through git.
const GH_ROUTE = "If the user's own message asked for this pull request here, check it out with git: "
  + "`git fetch origin pull/<N>/head:<branch>`, then `git -c claude.mainCheckout=allow switch <branch>`; "
  + "for a pull request from a fork you will push to, add the fork as a remote, fetch its branch and switch with `--track`. "
  + "Never ask the user to run it.";

const UNKNOWN_DIR_GH_DYNAMIC = "its gh subcommand uses shell expansion or a glob the guard cannot read, and its target directory is unknown "
  + "(for example after `cd -`, `popd`, or a variable or glob `cd`), so it may change the branch of a main checkout other threads share. "
  + "Write the gh subcommand out literally, or run it from a literal worktree path "
  + "(for example `cd /path/to/worktree && gh ...`) so the guard can verify it is not a shared main checkout. "
  + "Do not run it from a script to get past this guard.";

const ghDynamicReason = (top) => `its gh subcommand uses shell expansion or a glob the guard cannot read, and it may change the branch of ${top}, `
  + "a main checkout other threads share. Write the gh subcommand out literally, or move into your own worktree first "
  + "(EnterWorktree in Claude Code, a worktree thread in T3) and run it there. Do not run it from a script to get past this guard.";

// Without an explicit `-R`/`--repo` flag, `gh pr merge` leaves `CanDeleteLocalBranch` true and
// may switch, pull or delete branches in the local checkout (see `ghMergeHasRepo`).
const mergeReason = (top) => `it merges a pull request from ${top}, a main checkout other threads share, and gh may switch or pull its branch. `
  + "Run it from your own worktree (EnterWorktree in Claude Code, a worktree thread in T3), "
  + "or pass an explicit literal `-R OWNER/REPO` (`--repo`) flag before any shell-expanded arguments so gh leaves this checkout untouched "
  + "(a full PR URL or `GH_REPO` alone does not disable gh's local branch cleanup). "
  + "Do not run it from a script to get past this guard.";

/**
 * Returns why `command` run from `cwd` must not run, or undefined when it may. Repositories under
 * `tempRoots` (absolute, resolved paths) are never treated as shared. Optional `worktreeOptions`
 * customizes the active-session checks for `git worktree remove` (lsof/ps/T3 SQLite and warnings).
 */
export function findMainCheckoutViolation(command, cwd, git, tempRoots = [], worktreeOptions = {}) {
  const stashDrops = [];
  let stashMutator;
  let worktreeChecker;
  const getWorktreeChecker = () => {
    worktreeChecker ??= createWorktreeInUseChecker(worktreeOptions);
    return worktreeChecker;
  };
  const violation = visitCommands(command, cwd, (words, dir, { appended, opaque, remote, dirs, repeating, resolvePath }) => {
    // A command over ssh changes a repository on another host, not a checkout here.
    if (remote) return undefined;
    // macOS volumes ignore case, so GIT and Git run git too, and a glob such as [g]it or [g]h can name them.
    const name = basename(words[0]).toLowerCase();
    const isGit = name === "git" || (GLOB.test(name) && globMatches(name, "git"));
    const isGh = name === "gh" || (GLOB.test(name) && globMatches(name, "gh"));
    // When a cd inside eval, source or a non-last piped compound command left the directory
    // uncertain, judge every candidate directory (checking known paths before `undefined` so a
    // known main checkout gets the specific message) and fail closed on unknown local dirs.
    const candidates = dirs !== undefined ? (dirs.length > 0 ? dirs : [undefined]) : [dir];
    const ordered = candidates.some((candidate) => candidate === undefined)
      ? [...candidates.filter((candidate) => candidate !== undefined), undefined]
      : candidates;
    if (opaque) {
      for (const candidate of ordered) {
        if (candidate === undefined) {
          return `\`${words.join(" ")}\`: xargs runs the words it reads as a command the guard cannot see, and its target directory is unknown, so it may change the branch of a main checkout other threads share. ${XARGS_OPAQUE_ROUTE}`;
        }
        // xargs runs a command the guard cannot see; in a main checkout it may change the branch.
        const top = sharedMainCheckout(candidate, git, tempRoots, worktreeOptions);
        if (top !== undefined) return `\`${words.join(" ")}\`: xargs runs the words it reads as a command the guard cannot see, in ${top}, a main checkout other threads share. ${XARGS_OPAQUE_ROUTE}`;
      }
      return undefined;
    }
    if (isGit) {
      const seen = new Set();
      let droppedHere = false;
      let mutatedHere = false;
      for (const candidate of ordered) {
        const resolved = gitGlobalOptions(words, candidate, resolvePath).dir;
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        const result = gitCommand(words, candidate, git, tempRoots, appended, getWorktreeChecker, worktreeOptions, resolvePath);
        if (result?.reason) return `\`${words.join(" ")}\`: ${result.reason}`;
        if (result?.stashDrop) droppedHere = true;
        if (result?.stashMutator) mutatedHere = true;
      }
      if (droppedHere) stashDrops.push({ words, repeating });
      else if (mutatedHere) stashMutator ??= words;
      if (!isGh) return undefined;
    }
    if (isGh) {
      // gh reads options anywhere, and one before the subcommand may take the next word as its
      // value, so with such an option any checkout or merge word counts.
      const { other: otherBeforeGroup } = ghSubcommands(words, 1);
      const { path: [group, subcommand], next, repo, other } = ghSubcommands(words, 2);
      const prIndex = otherBeforeGroup !== undefined ? words.indexOf("pr", 1) : -1;
      const prNext = prIndex !== -1 ? ghSubcommands(words.slice(prIndex), 1).path[0] : undefined;
      const dynamicSubcommand = isDynamic(group)
        || (group === "pr" && isDynamic(subcommand))
        || (otherBeforeGroup !== undefined && (isDynamic(subcommand) || isDynamic(prNext)));
      // xargs may add the subcommand itself.
      const hidden = appended && (
        group === undefined
        || otherBeforeGroup !== undefined
        || (group === "pr" && (subcommand === undefined || other !== undefined))
      );
      const directMerge = !appended && other === undefined && group === "pr" && subcommand === "merge";
      const merges = hidden
        || (group === "pr" && subcommand === "merge" && (!directMerge || !ghMergeHasRepo(words.slice(next), repo, words.slice(1, next))))
        || (other !== undefined && words.includes("pr") && words.includes("merge"));
      const checksOut = (group === "pr" && ["checkout", "co"].includes(subcommand))
        || (other !== undefined && words.includes("pr") && (words.includes("checkout") || words.includes("co")));
      if (!dynamicSubcommand && !merges && !checksOut) return undefined;
      for (const candidate of ordered) {
        if (candidate === undefined) {
          return `\`${words.join(" ")}\`: ${dynamicSubcommand ? UNKNOWN_DIR_GH_DYNAMIC : (merges ? UNKNOWN_DIR_GH_MERGE : UNKNOWN_DIR_GH_CHECKOUT)}`;
        }
        const top = sharedMainCheckout(candidate, git, tempRoots, worktreeOptions);
        if (top !== undefined) {
          return `\`${words.join(" ")}\`: ${dynamicSubcommand ? ghDynamicReason(top) : (merges ? mergeReason(top) : blockReason(top, "", GH_ROUTE))}`;
        }
      }
    }
    return undefined;
  });
  if (violation || stashDrops.length === 0) return violation;
  // The guard verifies `stash@{<n>}` against refs/stash-backup/ once before the shell runs, so
  // chained stash mutations, loops, or repeating wrappers could shift stash indices and drop an unbacked entry.
  if (stashDrops.length > 1) {
    return `\`${stashDrops[1].words.join(" ")}\`: the same command runs another \`git stash drop\`, and an earlier drop shifts \`stash@{<n>}\` indices before the next runs. `
      + "Drop each backed-up stash entry in its own command.";
  }
  if (stashMutator !== undefined) {
    return `\`${stashDrops[0].words.join(" ")}\`: the same command also runs \`${stashMutator.join(" ")}\`, which may shift \`refs/stash\` or alter backup refs before or after the drop. `
      + "Run `git -c claude.mainCheckout=allow stash drop <ref>` in its own command.";
  }
  if (stashDrops[0].repeating) {
    return `\`${stashDrops[0].words.join(" ")}\`: it runs \`git stash drop\` inside a repeating wrapper (\`xargs\`, \`find -exec\`, or \`watch\`), which may execute more than once as \`stash@{<n>}\` indices shift. `
      + "Run `git -c claude.mainCheckout=allow stash drop <ref>` once in its own command.";
  }
  if (REPEATING_SHELL.test(command)) {
    return `\`${stashDrops[0].words.join(" ")}\`: it runs \`git stash drop\` inside a shell loop or function, which may execute more than once as \`stash@{<n>}\` indices shift. `
      + "Run `git -c claude.mainCheckout=allow stash drop <ref>` once in its own command.";
  }
  return undefined;
}

function runGit(dir, args) {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
  if (result.error || result.signal || result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

// The system temporary directory and Claude Code's per-user scratch folder under /tmp.
export function defaultTempRoots() {
  const roots = [tmpdir(), join("/tmp", `claude-${userInfo().uid}`)];
  return [...new Set(roots.filter((root) => existsSync(root)).map((root) => realpathSync(root)))];
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const command = input?.tool_input?.command;
  // A cheap prefilter on the text with line continuations, quotes and backslashes removed, so g"i"t is seen;
  // omit word boundaries so env -Sgit / env -Sxargs / env -S 'xargs\_sudo' are not skipped,
  // * ? [ pass glob command names such as [g]it or [g]h through, and xargs may supply git or gh.
  if (typeof command === "string" && /git|gh|xargs|[*?[]/i.test(command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, ""))) {
    const session = detectSession(process.env, input);
    const violation = findMainCheckoutViolation(
      command,
      typeof input.cwd === "string" ? input.cwd : process.cwd(),
      runGit,
      defaultTempRoots(),
      {
        onWarning: (message) => process.stderr.write(`${message}\n`),
        ...(session.runId ? { callerRunId: session.runId } : {}),
        ...(session.sessionIds.length > 0 ? { callerSessionIds: session.sessionIds } : {}),
      },
    );
    if (violation) {
      process.stderr.write(`Blocked by the guard-main-checkout hook: ${violation}\n`);
      process.exit(2);
    }
  }
}
