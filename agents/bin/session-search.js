#!/usr/bin/env bun
// Read-only unified session discovery and search CLI across Layer-3 cockpits (T3 Code, Orca)
// and core runtimes (standalone agy-cli, agent-board ACP workers).
//
// Reads enabled `core.transcript_globs` + `cockpits[].transcript_globs` from
// `~/.config/agents/cockpit-paths.toml` (with optional host overlay
// `~/.local/state/agents/cockpit-paths.local.toml`) and strictly enforces `exclude_paths`
// (never opening raw SQLite state DBs, vault files, or secret keys).
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  activeNoiseFragments,
  enabledCockpits,
  expandCockpitPath,
  loadCockpitPaths,
  matchWorktreeRootFromRegistry,
  secretExcludePaths,
} from "../lib/cockpit-paths.js";

const CASE_INSENSITIVE = process.platform === "darwin";
const HEAD_READ_BYTES = 32 * 1024;
const TAIL_READ_BYTES = 16 * 1024;
const SCAN_CHUNK_BYTES = 256 * 1024;
const FULL_PROMPT_HEAD_BYTES = 24 * 1024;
const MAX_SNIPPET_CHARS = 180;
const BLOCKED_FILE_EXT_RE = /\.(?:sqlite|sqlite3|db|sqlite-wal|sqlite-shm|db-wal|db-shm|key|pem|p12)$/i;

const SOURCE_ALIASES = Object.freeze({
  t3: "t3",
  "t3-code": "t3",
  orca: "orca",
  "agy-cli": "agy-cli",
  "antigravity-cli": "agy-cli",
  agy: "agy-cli",
  board: "board",
  "agent-board": "board",
});

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function normalizeCmp(p) {
  const clean = stripTrailingSlashes(String(p).replace(/\\/g, "/"));
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

function isAtOrUnder(candidate, root) {
  const nc = normalizeCmp(candidate);
  const nr = normalizeCmp(root);
  if (!nr || nr === "/") return false;
  return nc === nr || nc.startsWith(`${nr}/`);
}

function safeRealpath(p) {
  try {
    return stripTrailingSlashes(realpathSync(p));
  } catch {
    return null;
  }
}

export function normalizeSourceName(raw) {
  if (typeof raw !== "string") return "";
  const lower = raw.trim().toLowerCase();
  return SOURCE_ALIASES[lower] ?? lower;
}

/**
 * Parses `--since` as either a relative duration (`30s`, `15m`, `2h`, `7d`, `2w`)
 * or an ISO-8601 date/timestamp (`2026-12-25`, `2026-12-25T10:00:00Z`).
 * Returns epoch milliseconds.
 */
export function parseSince(raw, nowMs = Date.now()) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("--since requires a non-empty duration (e.g. 24h, 7d) or ISO-8601 timestamp");
  }
  const value = raw.trim();
  const relMatch = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(value);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const multipliers = {
      s: 1_000,
      m: 60_000,
      h: 3_600_000,
      d: 86_400_000,
      w: 604_800_000,
    };
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(`Invalid --since duration: ${raw}`);
    }
    return nowMs - Math.round(amount * multipliers[unit]);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --since value "${raw}" (expected e.g. 24h, 7d, or 2026-12-25T00:00:00Z)`);
  }
  return parsed;
}

/**
 * Builds the complete set of denied paths (secret excludes, per-cockpit excludes,
 * and declared SQLite DB/WAL/SHM files) in both lexical and realpath forms.
 */
export function buildExcludedPaths(registry, { home = homedir(), env = process.env } = {}) {
  const rawList = [...secretExcludePaths(registry, { home, env })];
  for (const cockpit of registry?.cockpits ?? []) {
    for (const item of cockpit?.retention?.exclude ?? []) rawList.push(item);
    for (const item of cockpit?.backup?.exclude ?? []) rawList.push(item);
    for (const db of [
      cockpit?.profiler?.sqlite_db,
      ...(cockpit?.profiler?.extra_sqlite_dbs ?? []),
      cockpit?.backup?.sqlite_db,
      ...(cockpit?.backup?.extra_sqlite_dbs ?? []),
    ]) {
      if (typeof db === "string" && db.trim()) {
        rawList.push(db, `${db}-wal`, `${db}-shm`);
      }
    }
    if (typeof cockpit?.profiler?.sqlite_wal === "string" && cockpit.profiler.sqlite_wal.trim()) {
      rawList.push(cockpit.profiler.sqlite_wal);
    }
  }

  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const clean = stripTrailingSlashes(resolve(p));
    const key = normalizeCmp(clean);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  for (const item of rawList) {
    const expanded = expandCockpitPath(item, { home, env });
    if (!expanded) continue;
    add(expanded);
    const real = safeRealpath(expanded);
    if (real) add(real);
  }
  return out;
}

/**
 * Checks whether a candidate path (or its symlink target) is excluded or points to
 * a forbidden file type (SQLite DB, WAL/SHM, private key). Fails closed on unresolvable
 * symlinks when `requireFile` is true.
 */
export function isPathExcluded(candidatePath, excludedPaths, { requireFile = false } = {}) {
  if (typeof candidatePath !== "string" || !candidatePath.trim()) return true;
  const lexical = stripTrailingSlashes(resolve(candidatePath));
  if (requireFile && BLOCKED_FILE_EXT_RE.test(lexical)) return true;

  for (const excluded of excludedPaths) {
    if (isAtOrUnder(lexical, excluded)) return true;
  }

  const real = safeRealpath(lexical);
  if (real === null) {
    return requireFile;
  }
  if (requireFile && BLOCKED_FILE_EXT_RE.test(real)) return true;

  for (const excluded of excludedPaths) {
    if (isAtOrUnder(real, excluded)) return true;
  }
  return false;
}

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function segmentGlobToRegex(seg) {
  let re = "^";
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else {
      re += escapeRegex(ch);
    }
  }
  re += "$";
  return new RegExp(re, CASE_INSENSITIVE ? "i" : "");
}

function isReadableFile(filePath, excludedPaths) {
  if (isPathExcluded(filePath, excludedPaths, { requireFile: true })) return false;
  if (!filePath.toLowerCase().endsWith(".jsonl")) return false;
  const real = safeRealpath(filePath);
  if (!real || !real.toLowerCase().endsWith(".jsonl")) return false;
  try {
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

function expandTranscriptGlob(expandedPattern, excludedPaths) {
  const normalized = stripTrailingSlashes(expandedPattern.replace(/\\/g, "/"));
  if (!normalized.startsWith("/")) return [];
  const segments = normalized.split("/").filter(Boolean);
  const results = [];

  function walk(currentDir, segIdx, visitedRealDirs) {
    if (isPathExcluded(currentDir, excludedPaths)) return;
    if (segIdx >= segments.length) {
      if (isReadableFile(currentDir, excludedPaths)) {
        results.push(currentDir);
      }
      return;
    }

    const seg = segments[segIdx];
    const isLast = segIdx === segments.length - 1;

    if (seg === "**") {
      // Match zero directories first.
      walk(currentDir, segIdx + 1, visitedRealDirs);
      // Descend into subdirectories recursively while guarding against symlink loops.
      if (!existsSync(currentDir)) return;
      const realDir = safeRealpath(currentDir);
      if (!realDir || visitedRealDirs.has(normalizeCmp(realDir))) return;
      const nextVisited = new Set(visitedRealDirs);
      nextVisited.add(normalizeCmp(realDir));
      let entries;
      try {
        entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const entry of entries) {
        const child = currentDir === "/" ? `/${entry.name}` : join(currentDir, entry.name);
        if (isPathExcluded(child, excludedPaths)) continue;
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            const realChild = safeRealpath(child);
            isDir = Boolean(realChild && !isPathExcluded(realChild, excludedPaths) && statSync(realChild).isDirectory());
          } catch {
            isDir = false;
          }
        }
        if (isDir) {
          walk(child, segIdx, nextVisited);
        }
      }
      return;
    }

    if (!seg.includes("*") && !seg.includes("?")) {
      const nextPath = currentDir === "/" ? `/${seg}` : join(currentDir, seg);
      if (isPathExcluded(nextPath, excludedPaths)) return;
      if (isLast) {
        if (isReadableFile(nextPath, excludedPaths)) {
          results.push(nextPath);
        }
      } else if (existsSync(nextPath)) {
        walk(nextPath, segIdx + 1, visitedRealDirs);
      }
      return;
    }

    if (!existsSync(currentDir)) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    const matcher = segmentGlobToRegex(seg);
    for (const entry of entries) {
      if (!matcher.test(entry.name)) continue;
      const child = currentDir === "/" ? `/${entry.name}` : join(currentDir, entry.name);
      if (isPathExcluded(child, excludedPaths)) continue;
      if (isLast) {
        if (isReadableFile(child, excludedPaths)) {
          results.push(child);
        }
      } else {
        let isDir = entry.isDirectory();
        if (!isDir && entry.isSymbolicLink()) {
          try {
            const realChild = safeRealpath(child);
            isDir = Boolean(realChild && !isPathExcluded(realChild, excludedPaths) && statSync(realChild).isDirectory());
          } catch {
            isDir = false;
          }
        }
        if (isDir) {
          walk(child, segIdx + 1, visitedRealDirs);
        }
      }
    }
  }

  walk("/", 0, new Set());
  return results;
}

export function classifyCoreGlobSource(rawGlob) {
  const lower = String(rawGlob ?? "").toLowerCase();
  if (lower.includes("antigravity-cli")) return "agy-cli";
  if (lower.includes("agent-board")) return "board";
  return "core";
}

/**
 * Returns configured `{ source, glob }` entries from enabled `[[cockpits]]` and `[core]`.
 */
export function listSourceGlobs(registry, { sources = null } = {}) {
  const allowedSources = sources && sources.length > 0
    ? new Set(sources.map(normalizeSourceName).filter(Boolean))
    : null;

  const entries = [];
  for (const cockpit of enabledCockpits(registry)) {
    const source = normalizeSourceName(cockpit.id);
    if (allowedSources && !allowedSources.has(source)) continue;
    for (const rawGlob of cockpit.transcript_globs ?? []) {
      entries.push({ source, rawGlob });
    }
  }
  for (const rawGlob of registry?.core?.transcript_globs ?? []) {
    const source = classifyCoreGlobSource(rawGlob);
    if (allowedSources && !allowedSources.has(source)) continue;
    entries.push({ source, rawGlob });
  }
  return entries;
}

/**
 * Discovers transcript files across all enabled registry sources, enforcing `exclude_paths`
 * and deduplicating by canonical realpath.
 */
export function discoverTranscripts(registry, { home = homedir(), env = process.env, sources = null } = {}) {
  const excludedPaths = buildExcludedPaths(registry, { home, env });
  const globs = listSourceGlobs(registry, { sources });
  const found = [];
  const seen = new Set();

  for (const { source, rawGlob } of globs) {
    const expanded = expandCockpitPath(rawGlob, { home, env });
    if (!expanded) continue;
    const files = expandTranscriptGlob(expanded, excludedPaths);
    for (const filePath of files) {
      // Avoid double-counting sibling transcript_full.jsonl when matched by broad globs.
      if (basename(filePath) === "transcript_full.jsonl") {
        const compactSibling = join(dirname(filePath), "transcript.jsonl");
        if (existsSync(compactSibling)) continue;
      }
      const real = safeRealpath(filePath);
      if (!real) continue;
      const key = normalizeCmp(real);
      if (seen.has(key)) continue;
      seen.add(key);

      let stat;
      try {
        stat = statSync(real);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }

      const fullCandidate = basename(filePath) === "transcript.jsonl"
        ? join(dirname(filePath), "transcript_full.jsonl")
        : null;
      const transcriptFullPath = fullCandidate && existsSync(fullCandidate) && isReadableFile(fullCandidate, excludedPaths)
        ? fullCandidate
        : null;

      found.push({
        source,
        transcriptPath: filePath,
        transcriptFullPath,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
      });
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.transcriptPath.localeCompare(b.transcriptPath));
  return { transcripts: found, excludedPaths };
}

function readHeadAndTail(filePath, sizeBytes) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    if (sizeBytes <= HEAD_READ_BYTES + TAIL_READ_BYTES) {
      const buf = Buffer.allocUnsafe(sizeBytes);
      const bytesRead = sizeBytes > 0 ? readSync(fd, buf, 0, sizeBytes, 0) : 0;
      return {
        headText: buf.subarray(0, bytesRead).toString("utf8"),
        tailText: "",
        headTruncated: false,
        tailPartialFirst: false,
      };
    }

    const headBuf = Buffer.allocUnsafe(HEAD_READ_BYTES);
    const headRead = readSync(fd, headBuf, 0, HEAD_READ_BYTES, 0);
    const headText = headBuf.subarray(0, headRead).toString("utf8");

    const tailPos = sizeBytes - TAIL_READ_BYTES;
    const tailBuf = Buffer.allocUnsafe(TAIL_READ_BYTES);
    const tailRead = readSync(fd, tailBuf, 0, TAIL_READ_BYTES, tailPos);
    const tailText = tailBuf.subarray(0, tailRead).toString("utf8");
    return {
      headText,
      tailText,
      headTruncated: true,
      tailPartialFirst: tailPos > 0,
    };
  } catch {
    return { headText: "", tailText: "", headTruncated: false, tailPartialFirst: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on read-only fd.
      }
    }
  }
}

function readHeadChunk(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const stat = statSync(filePath);
    const len = Math.min(stat.size, maxBytes);
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on read-only fd.
      }
    }
  }
}

function parseJsonLines(text, { dropFirstPartial = false, dropLastPartial = false } = {}) {
  if (!text) return [];
  const rawLines = text.split("\n");
  const start = dropFirstPartial && rawLines.length > 1 ? 1 : 0;
  const end = dropLastPartial && rawLines.length > 1 ? rawLines.length - 1 : rawLines.length;
  const parsed = [];
  for (let i = start; i < end; i += 1) {
    const line = rawLines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed.push(obj);
      }
    } catch {
      // Ignore partial or malformed JSONL lines.
    }
  }
  return parsed;
}

function cleanSnippetText(raw, maxChars = MAX_SNIPPET_CHARS) {
  if (typeof raw !== "string") return "";
  let text = raw;
  // T3 Code wraps prompts in uppercase <USER_REQUEST> containing <t3_code_instructions>...</t3_code_instructions>
  // followed by lowercase <user_request>...</user_request>. Match lowercase <user_request> case-sensitively
  // so the outer <USER_REQUEST> wrapper does not shadow the inner user request.
  const innerUserReq = /<user_request>([\s\S]*?)(?:<\/user_request>|$)/.exec(text);
  if (innerUserReq) {
    text = innerUserReq[1];
  } else {
    text = text
      .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, " ")
      .replace(/<\/?USER_REQUEST>/gi, " ")
      .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, " ");
  }
  text = text
    .replace(/^\[T3 Code:[^\]]*\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return text;
}

function extractUserPromptFromAgyRecord(record, transcriptFullPath) {
  if (!record || typeof record.content !== "string") return "";
  const content = record.content;
  const isTruncatedT3 =
    content.includes("<t3_code_instructions>") &&
    !content.includes("<user_request>") &&
    Array.isArray(record.truncated_fields) &&
    record.truncated_fields.includes("content") &&
    transcriptFullPath;

  if (isTruncatedT3) {
    const fullHead = readHeadChunk(transcriptFullPath, FULL_PROMPT_HEAD_BYTES);
    const fullRecords = parseJsonLines(fullHead, { dropLastPartial: fullHead.length === FULL_PROMPT_HEAD_BYTES });
    const firstFull = fullRecords.find((r) => typeof r.content === "string" && r.content.includes("<user_request>"));
    if (firstFull) {
      const cleaned = cleanSnippetText(firstFull.content);
      if (cleaned) return cleaned;
    }
    const rawMatch = /<user_request>([\s\S]*?)(?:<\/user_request>|$)/.exec(fullHead);
    if (rawMatch) {
      // Unescape JSON string fragment when line 0 exceeded FULL_PROMPT_HEAD_BYTES.
      const unescaped = rawMatch[1].replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      const cleaned = cleanSnippetText(unescaped);
      if (cleaned) return cleaned;
    }
  }
  return cleanSnippetText(content);
}

function deriveProjectFromCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const clean = stripTrailingSlashes(cwd.replace(/\\/g, "/"));
  const worktreeRepoMatch = /\/(?:worktrees|workspaces)\/([^/]+)\/[^/]+(?:\/|$)/.exec(clean);
  if (worktreeRepoMatch) {
    return worktreeRepoMatch[1] === ".config" ? "dotfiles" : worktreeRepoMatch[1];
  }
  const devMatch = /\/Developer\/([^/]+)(?:\/|$)/.exec(clean);
  if (devMatch) {
    return devMatch[1];
  }
  if (clean.endsWith("/.config")) return "dotfiles";
  const base = basename(clean);
  return base || null;
}

function isGlobalDocOrNoisePath(filePath, noiseFragments) {
  const norm = filePath.replace(/\\/g, "/");
  for (const frag of noiseFragments) {
    if (frag && norm.includes(frag)) return true;
  }
  return (
    norm.includes("/.config/gemini/docs/") ||
    norm.includes("/.config/agents/skills/") ||
    norm.includes("/.config/agents/hooks/") ||
    norm.includes("/.gemini/config/")
  );
}

function extractCwdAndProjectFromAgy(records, registry, { home, env }) {
  let cwd = null;
  let fallbackConfigCwd = null;
  let project = null;
  const noiseFragments = activeNoiseFragments(registry);

  for (const rec of records) {
    if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) {
      cwd = rec.cwd.trim();
    }
    if (!project && typeof rec.project === "string" && rec.project.trim()) {
      project = rec.project.trim();
    }

    const content = typeof rec.content === "string" ? rec.content : "";
    if (content) {
      if (!cwd) {
        const cwdMatch = /(?:Command Working Directory|Active Workspaces):\s*\n?(?:-\s*)?(\/[^\n"'<>]+)/i.exec(content);
        if (cwdMatch) cwd = cwdMatch[1].trim();
      }
      if (!project) {
        const boardYouMatch = /^you:\s+\S+\s+\S+\s+·\s+([^·\n]+?)\s+·/m.exec(content);
        if (boardYouMatch) {
          const candidate = boardYouMatch[1].trim();
          if (candidate && candidate !== "(none)") project = candidate;
        }
      }
      if (!project) {
        const boardAttrMatch = /<board\b[^>]*\bboard="([^"]+)"/.exec(content);
        if (boardAttrMatch) project = boardAttrMatch[1].trim();
      }
    }

    if (!cwd && Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        const args = tc?.args;
        if (!args || typeof args !== "object") continue;
        for (const cwdKey of ["Cwd", "cwd"]) {
          const rawCwd = args[cwdKey];
          if (typeof rawCwd !== "string") continue;
          const cleaned = rawCwd.replace(/^"+|"+$/g, "").trim();
          if (cleaned.startsWith("/") && !isGlobalDocOrNoisePath(cleaned, noiseFragments)) {
            cwd = cleaned;
            break;
          }
        }
        if (cwd) break;

        for (const key of ["Path", "TargetFile", "DirectoryPath", "SearchPath", "path"]) {
          const rawVal = args[key];
          if (typeof rawVal !== "string") continue;
          const cleaned = rawVal.replace(/^"+|"+$/g, "").trim();
          if (!cleaned.startsWith("/")) continue;
          if (isGlobalDocOrNoisePath(cleaned, noiseFragments)) continue;
          const wt = matchWorktreeRootFromRegistry(cleaned, registry, { home, env });
          if (wt) {
            cwd = wt;
            break;
          }
          const devMatch = /^(\/.*?\/Developer\/[^/]+)(?:\/|$)/.exec(cleaned);
          if (devMatch) {
            cwd = devMatch[1];
            break;
          }
          if (!fallbackConfigCwd) {
            const cfgMatch = /^(\/.*?\/\.config)(?:\/|$)/.exec(cleaned);
            if (cfgMatch) fallbackConfigCwd = cfgMatch[1];
          }
        }
        if (cwd) break;
      }
    }
    if (cwd && project) break;
  }

  if (!cwd && fallbackConfigCwd && (!project || project.toLowerCase().includes("dotfiles"))) {
    cwd = fallbackConfigCwd;
  }
  if (!project && cwd) {
    project = deriveProjectFromCwd(cwd);
  }
  return { cwd, project };
}

function extractAcpPromptText(params) {
  if (!params || typeof params !== "object") return "";
  if (typeof params.prompt === "string") return params.prompt;
  if (Array.isArray(params.prompt)) {
    const parts = [];
    for (const item of params.prompt) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item.text === "string") parts.push(item.text);
    }
    return parts.join(" ");
  }
  if (typeof params.text === "string") return params.text;
  return "";
}

function extractTimestampMs(record) {
  const raw = record?.created_at ?? record?.at ?? record?.timestamp;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function deriveSessionIdFromPath(transcriptPath, source) {
  const norm = transcriptPath.replace(/\\/g, "/");
  const brainMatch = /\/brain\/([^/]+)\/\.system_generated\/logs\/[^/]+$/.exec(norm);
  if (brainMatch) return brainMatch[1];
  const base = basename(norm);
  return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
}

/**
 * Extracts normalized metadata for one transcript file using bounded head+tail reads.
 */
export function inspectTranscript(entry, registry, { home = homedir(), env = process.env } = {}) {
  const { headText, tailText, headTruncated, tailPartialFirst } = readHeadAndTail(
    entry.transcriptPath,
    entry.sizeBytes,
  );
  const headRecords = parseJsonLines(headText, { dropLastPartial: headTruncated });
  const tailRecords = tailText ? parseJsonLines(tailText, { dropFirstPartial: tailPartialFirst }) : [];

  let startedMs = null;
  let updatedMs = null;
  for (const rec of headRecords) {
    const ms = extractTimestampMs(rec);
    if (ms !== null) {
      if (startedMs === null || ms < startedMs) startedMs = ms;
      if (updatedMs === null || ms > updatedMs) updatedMs = ms;
    }
  }
  for (const rec of tailRecords) {
    const ms = extractTimestampMs(rec);
    if (ms !== null && (updatedMs === null || ms > updatedMs)) {
      updatedMs = ms;
    }
  }

  const effectiveUpdatedMs = updatedMs ?? startedMs ?? entry.mtimeMs;
  const effectiveStartedMs = startedMs ?? effectiveUpdatedMs;

  let sessionId = deriveSessionIdFromPath(entry.transcriptPath, entry.source);
  let acpSessionId = null;
  let cwd = null;
  let project = null;
  let promptSnippet = "";

  const looksLikeBoardAcp = entry.source === "board" || headRecords.some((r) => r.payload && typeof r.dir === "string");

  if (looksLikeBoardAcp) {
    for (const rec of headRecords) {
      if (typeof rec.run_id === "string" && rec.run_id.trim()) {
        sessionId = rec.run_id.trim();
      }
      if (!acpSessionId && typeof rec.session_id === "string" && rec.session_id.trim()) {
        acpSessionId = rec.session_id.trim();
      }
      const method = rec.payload?.method;
      const params = rec.payload?.params;
      if (!cwd && method === "session/new" && typeof params?.cwd === "string" && params.cwd.trim()) {
        cwd = params.cwd.trim();
      }
      if (!promptSnippet && method === "session/prompt") {
        const text = extractAcpPromptText(params);
        if (text) promptSnippet = cleanSnippetText(text);
      }
    }
    project = deriveProjectFromCwd(cwd);
  } else {
    const extracted = extractCwdAndProjectFromAgy(headRecords, registry, { home, env });
    cwd = extracted.cwd;
    project = extracted.project;

    const firstUser = headRecords.find(
      (r) => r.type === "USER_INPUT" || r.source === "USER_EXPLICIT",
    );
    if (firstUser) {
      promptSnippet = extractUserPromptFromAgyRecord(firstUser, entry.transcriptFullPath);
    }
    if (!promptSnippet) {
      const firstContent = headRecords.find((r) => typeof r.content === "string" && r.content.trim());
      if (firstContent) promptSnippet = cleanSnippetText(firstContent.content);
    }
  }

  return {
    session_id: sessionId,
    ...(acpSessionId && acpSessionId !== sessionId ? { acp_session_id: acpSessionId } : {}),
    source: entry.source,
    timestamp: new Date(effectiveUpdatedMs).toISOString(),
    started_at: new Date(effectiveStartedMs).toISOString(),
    timestampMs: effectiveUpdatedMs,
    cwd,
    project,
    snippet: promptSnippet,
    transcript_path: entry.transcriptPath,
    transcript_full_path: entry.transcriptFullPath,
    size_bytes: entry.sizeBytes,
  };
}

function buildMatchSnippet(text, matchIdx, queryLen, maxChars = MAX_SNIPPET_CHARS) {
  const half = Math.floor((maxChars - queryLen) / 2);
  const start = Math.max(0, matchIdx - half);
  const end = Math.min(text.length, matchIdx + queryLen + half);
  let slice = text
    .slice(start, end)
    .replace(/\\n/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  if (start > 0) slice = `…${slice}`;
  if (end < text.length) slice = `${slice}…`;
  if (slice.length > maxChars) {
    slice = `${slice.slice(0, maxChars - 1).trimEnd()}…`;
  }
  return slice;
}

function findKeywordInText(text, query, caseSensitive) {
  if (!text) return -1;
  if (caseSensitive) return text.indexOf(query);
  return text.toLowerCase().indexOf(query.toLowerCase());
}

function scanFileForKeyword(filePath, query, { caseSensitive = false } = {}) {
  const needle = caseSensitive ? query : query.toLowerCase();
  const overlapChars = Math.max(query.length + MAX_SNIPPET_CHARS, 512);
  let fd;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let pos = 0;

    while (true) {
      const bytesRead = readSync(fd, buf, 0, SCAN_CHUNK_BYTES, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const chunk = decoder.write(buf.subarray(0, bytesRead));
      const window = carry + chunk;
      const hay = caseSensitive ? window : window.toLowerCase();
      const idx = hay.indexOf(needle);
      if (idx !== -1) {
        return { matched: true, snippet: buildMatchSnippet(window, idx, query.length) };
      }
      carry = window.length > overlapChars ? window.slice(-overlapChars) : window;
    }

    const flushed = decoder.end();
    if (flushed) {
      const window = carry + flushed;
      const hay = caseSensitive ? window : window.toLowerCase();
      const idx = hay.indexOf(needle);
      if (idx !== -1) {
        return { matched: true, snippet: buildMatchSnippet(window, idx, query.length) };
      }
    }
    return { matched: false, snippet: "" };
  } catch {
    return { matched: false, snippet: "" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on read-only fd.
      }
    }
  }
}

function matchesKeyword(meta, query, { caseSensitive = false, includeFull = false } = {}) {
  if (!query) return { matched: true, snippet: meta.snippet };

  // 1. Check metadata & cleaned prompt snippet first (handles truncated T3 turn-0 user prompts too).
  for (const field of [meta.snippet, meta.session_id, meta.acp_session_id, meta.cwd, meta.project]) {
    if (typeof field !== "string" || !field) continue;
    const idx = findKeywordInText(field, query, caseSensitive);
    if (idx !== -1) {
      return { matched: true, snippet: meta.snippet || buildMatchSnippet(field, idx, query.length) };
    }
  }

  // 2. Stream-scan compact transcript.jsonl in bounded chunks.
  const compactHit = scanFileForKeyword(meta.transcript_path, query, { caseSensitive });
  if (compactHit.matched) {
    return compactHit;
  }

  // 3. Optionally stream-scan transcript_full.jsonl when --full is requested.
  if (includeFull && meta.transcript_full_path) {
    const fullHit = scanFileForKeyword(meta.transcript_full_path, query, { caseSensitive });
    if (fullHit.matched) {
      return fullHit;
    }
  }

  return { matched: false, snippet: meta.snippet };
}

function matchesCwdOrProject(meta, filters, { home = homedir(), env = process.env } = {}) {
  if (!filters || filters.length === 0) return true;
  const haystacks = [meta.cwd, meta.project]
    .filter((v) => typeof v === "string" && v.trim())
    .map((v) => v.toLowerCase());
  if (haystacks.length === 0) return false;

  return filters.every((rawFilter) => {
    const expanded = rawFilter.startsWith("~/") || rawFilter === "~"
      ? expandCockpitPath(rawFilter, { home, env })
      : rawFilter;
    const needles = [rawFilter.toLowerCase(), expanded.toLowerCase()];
    return needles.some((needle) => haystacks.some((h) => h.includes(needle)));
  });
}

/**
 * Searches/lists sessions across all enabled transcript sources from `cockpit-paths.toml`.
 */
export function searchSessions({
  query = null,
  sources = null,
  cwdFilters = [],
  sinceMs = null,
  limit = 20,
  caseSensitive = false,
  includeFull = false,
  configPath,
  localPath,
  home = homedir(),
  env = process.env,
} = {}) {
  const registry = loadCockpitPaths({
    configPath,
    localPath,
    home,
    env,
    fallback: true,
  });

  const { transcripts } = discoverTranscripts(registry, { home, env, sources });
  const hasFilters = Boolean(query || (cwdFilters && cwdFilters.length > 0) || sinceMs !== null);
  const inspected = [];

  for (const entry of transcripts) {
    const meta = inspectTranscript(entry, registry, { home, env });
    if (sinceMs !== null && meta.timestampMs < sinceMs) continue;
    if (!matchesCwdOrProject(meta, cwdFilters, { home, env })) continue;

    const match = matchesKeyword(meta, query, { caseSensitive, includeFull });
    if (!match.matched) continue;

    inspected.push({
      session_id: meta.session_id,
      ...(meta.acp_session_id ? { acp_session_id: meta.acp_session_id } : {}),
      source: meta.source,
      timestamp: meta.timestamp,
      started_at: meta.started_at,
      timestampMs: meta.timestampMs,
      cwd: meta.cwd,
      project: meta.project,
      snippet: match.snippet,
      transcript_path: meta.transcript_path,
      transcript_full_path: meta.transcript_full_path,
      size_bytes: meta.size_bytes,
    });

    // Fast path: when listing without filters, files are already ordered by mtime desc;
    // inspect a small buffer past `limit` so minor mtime vs JSONL timestamp skew still sorts accurately.
    if (!hasFilters && limit > 0 && inspected.length >= Math.max(limit * 3, 60)) {
      break;
    }
  }

  inspected.sort((a, b) => b.timestampMs - a.timestampMs || a.transcript_path.localeCompare(b.transcript_path));
  const totalMatched = !hasFilters ? transcripts.length : inspected.length;
  const sliced = limit > 0 ? inspected.slice(0, limit) : inspected;
  const results = sliced.map(({ timestampMs: _ts, ...rest }) => rest);

  const activeSources = [...new Set(listSourceGlobs(registry, { sources }).map((g) => g.source))];

  return {
    query: query || null,
    sources: activeSources,
    count: results.length,
    total_matched: totalMatched,
    results,
  };
}

export function parseCliArgs(argv, nowMs = Date.now()) {
  const opts = {
    queryParts: [],
    sources: [],
    cwdFilters: [],
    sinceMs: null,
    limit: 20,
    json: false,
    full: false,
    caseSensitive: false,
    configPath: undefined,
    localPath: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = (flag) => {
      if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
      i += 1;
      return argv[i];
    };

    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--full") {
      opts.full = true;
    } else if (arg === "--case-sensitive" || arg === "-s") {
      opts.caseSensitive = true;
    } else if (arg === "--no-local-config") {
      opts.localPath = null;
    } else if (arg === "--query" || arg === "-q") {
      const val = nextVal(arg);
      if (!val.trim()) throw new Error(`${arg} requires a non-empty value`);
      opts.queryParts.push(val);
    } else if (arg.startsWith("--query=")) {
      const val = arg.slice("--query=".length);
      if (!val.trim()) throw new Error("--query requires a non-empty value");
      opts.queryParts.push(val);
    } else if (arg === "--source") {
      const val = nextVal(arg);
      for (const part of val.split(",")) {
        const norm = normalizeSourceName(part);
        if (!norm) throw new Error(`Invalid --source value: "${val}"`);
        opts.sources.push(norm);
      }
    } else if (arg.startsWith("--source=")) {
      const val = arg.slice("--source=".length);
      for (const part of val.split(",")) {
        const norm = normalizeSourceName(part);
        if (!norm) throw new Error(`Invalid --source value: "${val}"`);
        opts.sources.push(norm);
      }
    } else if (arg === "--cwd" || arg === "--project") {
      const val = nextVal(arg).trim();
      if (!val) throw new Error(`${arg} requires a non-empty value`);
      opts.cwdFilters.push(val);
    } else if (arg.startsWith("--cwd=")) {
      const val = arg.slice("--cwd=".length).trim();
      if (!val) throw new Error("--cwd requires a non-empty value");
      opts.cwdFilters.push(val);
    } else if (arg.startsWith("--project=")) {
      const val = arg.slice("--project=".length).trim();
      if (!val) throw new Error("--project requires a non-empty value");
      opts.cwdFilters.push(val);
    } else if (arg === "--since") {
      opts.sinceMs = parseSince(nextVal(arg), nowMs);
    } else if (arg.startsWith("--since=")) {
      opts.sinceMs = parseSince(arg.slice("--since=".length), nowMs);
    } else if (arg === "--limit" || arg === "-n") {
      const raw = nextVal(arg);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value "${raw}" (expected a positive integer)`);
      }
      opts.limit = parsed;
    } else if (arg.startsWith("--limit=")) {
      const raw = arg.slice("--limit=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value "${raw}" (expected a positive integer)`);
      }
      opts.limit = parsed;
    } else if (arg === "--config") {
      const val = nextVal(arg).trim();
      if (!val) throw new Error("--config requires a non-empty path");
      opts.configPath = val;
    } else if (arg.startsWith("--config=")) {
      const val = arg.slice("--config=".length).trim();
      if (!val) throw new Error("--config requires a non-empty path");
      opts.configPath = val;
    } else if (arg === "--local-config") {
      const val = nextVal(arg).trim();
      if (!val) throw new Error("--local-config requires a non-empty path");
      opts.localPath = val;
    } else if (arg.startsWith("--local-config=")) {
      const val = arg.slice("--local-config=".length).trim();
      if (!val) throw new Error("--local-config requires a non-empty path");
      opts.localPath = val;
    } else if (arg === "--") {
      opts.queryParts.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.queryParts.push(arg);
    }
  }

  return {
    ...opts,
    query: opts.queryParts.length > 0 ? opts.queryParts.join(" ") : null,
  };
}

export function formatTextOutput(payload) {
  if (payload.results.length === 0) {
    return "No matching sessions found.\n";
  }
  const lines = [];
  for (const item of payload.results) {
    const scope = item.cwd || item.project || "-";
    lines.push(`[${item.source}] ${item.timestamp}  ${item.session_id}  (${scope})`);
    if (item.snippet) {
      lines.push(`  snippet: ${item.snippet}`);
    }
    lines.push(`  transcript: ${item.transcript_path}`);
    if (item.transcript_full_path) {
      lines.push(`  full: ${item.transcript_full_path}`);
    }
  }
  const summary = payload.total_matched > payload.count
    ? `Showing ${payload.count} of ${payload.total_matched} sessions (sources: ${payload.sources.join(", ") || "none"}).`
    : `Showing ${payload.count} session${payload.count === 1 ? "" : "s"} (sources: ${payload.sources.join(", ") || "none"}).`;
  lines.push(summary);
  return `${lines.join("\n")}\n`;
}

export function usageText() {
  return `Usage: session-search [query...] [options]

Read-only search and listing across local agent transcripts configured in
~/.config/agents/cockpit-paths.toml (plus ~/.local/state/agents/cockpit-paths.local.toml).
Strictly enforces exclude_paths and never opens raw SQLite state DBs or vault files.

Options:
  -q, --query <text>       Keyword substring to search (also accepted as positional args)
      --source <name>      Filter by source: t3, orca, agy-cli, board (repeatable/comma-separated)
      --cwd <substr>       Filter by working directory or project substring (repeatable)
      --project <substr>   Alias for --cwd
      --since <spec>       Only sessions updated at/after ISO timestamp or duration (e.g. 24h, 7d)
  -n, --limit <n>          Maximum results to return (default: 20)
      --full               Also scan transcript_full.jsonl when compact transcript has no match
  -s, --case-sensitive     Case-sensitive keyword search
      --json               Emit machine-readable JSON
      --config <path>      Override cockpit-paths.toml path
      --local-config <p>   Override cockpit-paths.local.toml path
      --no-local-config    Ignore host-local overlay
  -h, --help               Show this help

Examples:
  session-search --limit 10
  session-search "cockpit-paths" --source t3,orca --since 7d
  session-search --project dotfiles --source board --json
`;
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`session-search: ${err.message}\n`);
    return 2;
  }

  if (opts.help) {
    process.stdout.write(usageText());
    return 0;
  }

  try {
    const payload = searchSessions({
      query: opts.query,
      sources: opts.sources.length > 0 ? opts.sources : null,
      cwdFilters: opts.cwdFilters,
      sinceMs: opts.sinceMs,
      limit: opts.limit,
      caseSensitive: opts.caseSensitive,
      includeFull: opts.full,
      configPath: opts.configPath,
      localPath: opts.localPath,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(formatTextOutput(payload));
    }
    return 0;
  } catch (err) {
    process.stderr.write(`session-search: ${err.message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(main());
}
