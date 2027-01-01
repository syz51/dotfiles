#!/usr/bin/env bun
// Shared PreToolUse file-read guard for Antigravity (`read_file|view_file|view_file_outline|
// view_code_item`) and Claude Code (`Read`).
//
// Blocks reading protected secret files and directories — including
// `~/.local/state/agent-board/secrets/` (and `$XDG_STATE_HOME/agent-board/secrets/` when set),
// `~/.local/share/agent-board/token` (and `$BOARD_HOME/token` when set),
// `~/.config/gh/hosts.yml` (and `$GH_CONFIG_DIR/hosts.yml` / `$XDG_CONFIG_HOME/gh/hosts.yml` when set),
// `~/.local/share/shell/secrets.zsh` (and `$XDG_DATA_HOME/shell/secrets.zsh` when set),
// `~/Library/Application Support/orca/antigravity-accounts/vault`,
// `~/Library/Application Support/orca/orca-e2ee-keypair.json`,
// `~/Library/Application Support/orca/agent-session-authority.key`, and any additional
// `[core] exclude_paths` from `cockpit-paths.toml` — including through symlinks or relative
// `..` traversals, so agents never load secret bytes into LLM context (agent-board-1065,
// dotfiles-1096, dotfiles-1109, dotfiles-1169, dotfiles-1182, dotfiles-1298).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadCockpitPaths, secretExcludePaths } from "../lib/cockpit-paths.js";
import { extractFilePathArg, resolveRealPath } from "./guard-file-writes.js";

export const READ_TOOLS = new Set([
  "Read",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
]);

const CASE_INSENSITIVE = process.platform === "darwin";

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function normalizeCmp(p) {
  const clean = stripTrailingSlashes(String(p).replace(/\\/g, "/"));
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

function isWithinDir(target, root) {
  const nt = normalizeCmp(target);
  const nr = normalizeCmp(root);
  if (!nr || nr === "/") return false;
  return nt === nr || nt.startsWith(`${nr}/`);
}

export function isReadFileTool(toolName) {
  return typeof toolName === "string" && READ_TOOLS.has(toolName);
}

/** Resolves all denied secret paths (files and directories; always includes mandatory secret excludes). */
export function resolveDeniedReadDirs({ home = homedir(), env = process.env, registry = null, cwd = process.cwd() } = {}) {
  let reg = registry;
  if (!reg) {
    try {
      reg = loadCockpitPaths({ home, env, fallback: true });
    } catch {
      reg = null;
    }
  }
  const rawDirs = [
    join(home, ".local", "state", "agent-board", "secrets"),
    join(home, ".local", "share", "agent-board", "token"),
    join(home, ".config", "gh", "hosts.yml"),
    join(home, ".local", "share", "shell", "secrets.zsh"),
    ...secretExcludePaths(reg, { home, env }),
  ];
  const baseDir = cwd || "/";
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const clean = stripTrailingSlashes(p);
    const key = normalizeCmp(clean);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const dir of rawDirs) {
    add(dir);
    try {
      add(resolveRealPath(dir, baseDir, home));
    } catch {
      // Keep lexical path even if ancestor is unreadable.
    }
  }
  return out;
}

/**
 * Evaluates a file-read tool call against denied secret paths (files and directories).
 * Returns a human-readable deny reason string, or `undefined` when allowed.
 * Fails closed if symlink resolution throws (e.g. symlink loop).
 */
export function findFileReadViolation(
  { toolName, filePath, cwd = process.cwd() } = {},
  { home = homedir(), env = process.env, registry = null, deniedDirs } = {},
) {
  if (!isReadFileTool(toolName)) return undefined;
  if (typeof filePath !== "string" || !filePath.trim()) return undefined;

  let resolvedCwd;
  let realPath;
  try {
    resolvedCwd = cwd ? resolveRealPath(cwd, "/", home) : resolveRealPath(process.cwd(), "/", home);
    realPath = stripTrailingSlashes(resolveRealPath(filePath, resolvedCwd, home));
  } catch (err) {
    return `refused to read "${filePath}" because its real path could not be verified (${err.message}).`;
  }

  const dirs = deniedDirs ?? resolveDeniedReadDirs({ home, env, registry, cwd: resolvedCwd });
  for (const secretPath of dirs) {
    if (isWithinDir(realPath, secretPath)) {
      const relation = normalizeCmp(realPath) === normalizeCmp(secretPath)
        ? `matches protected secret path "${secretPath}"`
        : `lies inside protected secret path "${secretPath}"`;
      return (
        `reading "${filePath}" (resolves to "${realPath}") is denied because it ${relation} ` +
        "(protected secret files/directories such as 0600 request_secret files, agent-board device token, gh CLI hosts.yml, shell secrets.zsh, and Orca vault/keys). " +
        "Never read secret bytes into LLM context; pass secret file paths directly to the consuming " +
        'command when needed (for example `sudo -S -p \'\' <cmd> < "$file"`).'
      );
    }
  }
  return undefined;
}

export function evaluateFileReadCli(
  raw,
  { defaultCwd = process.cwd, evaluate = findFileReadViolation } = {},
) {
  try {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) {
      throw new Error("stdin hook payload is empty");
    }
    const input = JSON.parse(trimmed);
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("stdin hook payload is not a JSON object");
    }
    const toolName = input.tool_name ?? "";
    const filePath = extractFilePathArg(input.tool_input);
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : defaultCwd();
    return evaluate({ toolName, filePath, cwd });
  } catch (error) {
    // A crash would be a non-blocking hook error and let the read through, so it blocks instead.
    const message = error instanceof Error ? error.message : String(error);
    return `the guard failed (${message}), so it cannot check this file read.`;
  }
}

if (import.meta.main) {
  let violation;
  try {
    violation = evaluateFileReadCli(readFileSync(0, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    violation = `the guard failed (${message}), so it cannot check this file read.`;
  }
  if (violation) {
    process.stderr.write(`Blocked by the guard-file-reads hook: ${violation}\n`);
    process.exit(2);
  }
}
