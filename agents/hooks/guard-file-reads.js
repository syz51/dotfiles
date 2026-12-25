#!/usr/bin/env bun
// Shared PreToolUse file-read guard for Antigravity (`read_file|view_file|view_file_outline|
// view_code_item`) and Claude Code (`Read`).
//
// Blocks reading secret files under `~/.local/state/agent-board/secrets/` (and
// `$XDG_STATE_HOME/agent-board/secrets/` when set), including through symlinks or relative
// `..` traversals, so agents can only pass the 0600 secret file path to commands such as
// `sudo -S -p '' <cmd> < "$file"` without loading secret bytes into LLM context
// (agent-board-1065, dotfiles-1096).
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

/** Resolves all denied secret directories (always includes ~/.local/state/agent-board/secrets). */
export function resolveDeniedReadDirs({ home = homedir(), env = process.env, registry = null } = {}) {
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
    ...secretExcludePaths(reg, { home, env }),
  ];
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
      add(resolveRealPath(dir, "/", home));
    } catch {
      // Keep lexical path even if ancestor is unreadable.
    }
  }
  return out;
}

/**
 * Evaluates a file-read tool call against denied secret directories.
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

  const dirs = deniedDirs ?? resolveDeniedReadDirs({ home, env, registry });
  for (const secretDir of dirs) {
    if (isWithinDir(realPath, secretDir)) {
      return (
        `reading "${filePath}" (resolves to "${realPath}") is denied because it lies inside "${secretDir}", ` +
        "which holds 0600 request_secret files. Never read secret bytes into LLM context; pass the file path " +
        'directly to the consuming command instead (for example `sudo -S -p \'\' <cmd> < "$file"`).'
      );
    }
  }
  return undefined;
}

if (import.meta.main) {
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) process.exit(0);
  const input = JSON.parse(raw);
  const toolName = input?.tool_name ?? "";
  const filePath = extractFilePathArg(input?.tool_input);
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const violation = findFileReadViolation({ toolName, filePath, cwd });
  if (violation) {
    process.stderr.write(`Blocked by the guard-file-reads hook: ${violation}\n`);
    process.exit(2);
  }
}
