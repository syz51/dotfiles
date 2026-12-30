// Tier-2 local pre-push public-repository hygiene scanner.
// Reads private host/domain/repo deny-patterns from host-local
// ~/.local/state/agents/public-hygiene-deny.json (or PUBLIC_HYGIENE_DENY_FILE)
// and scans outgoing commits/diffs destined for public remotes while allowing private remotes.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const USAGE = `Usage: check-public-hygiene [options]

Scan outgoing commits/diffs against host-local private deny-patterns before pushing
to a public remote. Private remotes are allowed without blocking.

Options:
  --dir <path>         Git checkout directory (default: current directory)
  --remote <name>      Git remote name or URL (default: origin)
  --ref <ref>          Local ref to check (repeatable; default: HEAD)
  --deny-file <path>   Host-local JSON deny config (default: ~/.local/state/agents/public-hygiene-deny.json)
  --force-public       Treat target remote as public regardless of visibility lookup
  --json               Print machine-readable JSON result
  --help, -h           Show this help`;

const MAX_BUFFER = 10 * 1024 * 1024;
const ghVisibilityCache = new Map();

export function defaultDenyFile(env = process.env, home = homedir()) {
  if (env && Object.hasOwn(env, "PUBLIC_HYGIENE_DENY_FILE")) {
    const raw = env.PUBLIC_HYGIENE_DENY_FILE;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
  }
  return join(home, ".local", "state", "agents", "public-hygiene-deny.json");
}

function stripDotGit(value) {
  return value.replace(/\/+$/, "").replace(/\.git$/i, "");
}

/**
 * Normalizes a git remote URL to `{ host, owner, repo, slug, shortSlug }` (lowercased),
 * or returns null for non-remote local filesystem paths.
 */
export function normalizeRemoteSlug(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // SCP-style SSH: git@github.com:owner/repo.git
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^/\s]+\/[^\s]+)$/.exec(trimmed);
  if (scp) {
    const host = scp[1].toLowerCase();
    const path = stripDotGit(scp[2]).toLowerCase();
    const parts = path.split("/").filter(Boolean);
    if (parts.length >= 2) {
      const owner = parts[0];
      const repo = parts.slice(1).join("/");
      return { host, owner, repo, slug: `${host}/${owner}/${repo}`, shortSlug: `${owner}/${repo}` };
    }
  }

  // URL-style: https://..., ssh://..., git://...
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") return null;
      const host = parsed.hostname.toLowerCase();
      const path = stripDotGit(parsed.pathname.replace(/^\/+/, "")).toLowerCase();
      const parts = path.split("/").filter(Boolean);
      if (host && parts.length >= 2) {
        const owner = parts[0];
        const repo = parts.slice(1).join("/");
        return { host, owner, repo, slug: `${host}/${owner}/${repo}`, shortSlug: `${owner}/${repo}` };
      }
    } catch {
      return null;
    }
  }

  return null;
}

function normalizeRemoteEntry(entry) {
  if (typeof entry !== "string") return null;
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const parsed = normalizeRemoteSlug(trimmed);
  if (parsed) return parsed.slug;
  return stripDotGit(trimmed).toLowerCase();
}

export function normalizeDenyConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const literals = Array.isArray(raw.literals)
    ? raw.literals.filter((v) => typeof v === "string" && v.trim() !== "").map((v) => v.trim())
    : [];

  const patterns = [];
  if (Array.isArray(raw.patterns)) {
    for (const item of raw.patterns) {
      if (typeof item === "string" && item.trim() !== "") {
        patterns.push({ label: "configured private pattern", regex: new RegExp(item, "i") });
      } else if (item && typeof item === "object" && typeof item.pattern === "string" && item.pattern.trim() !== "") {
        const flags = typeof item.flags === "string" ? item.flags : "i";
        patterns.push({
          label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : "configured private pattern",
          regex: new RegExp(item.pattern, flags),
        });
      }
    }
  }

  if (literals.length === 0 && patterns.length === 0) return null;

  const toSet = (arr) =>
    new Set(
      Array.isArray(arr)
        ? arr.map(normalizeRemoteEntry).filter(Boolean)
        : [],
    );

  const publicOwners = new Set(
    Array.isArray(raw.publicOwners)
      ? raw.publicOwners.filter((v) => typeof v === "string" && v.trim() !== "").map((v) => v.trim().toLowerCase())
      : [],
  );

  const skipPaths = Array.isArray(raw.skipPaths)
    ? raw.skipPaths.filter((v) => typeof v === "string" && v.trim() !== "")
    : [];

  return {
    publicRemotes: toSet(raw.publicRemotes),
    privateRemotes: toSet(raw.privateRemotes),
    publicOwners,
    literals,
    patterns,
    skipPaths,
    detectViaGh: raw.detectViaGh !== false,
  };
}

export function loadDenyConfig(denyFile) {
  if (!denyFile || !existsSync(denyFile)) return null;
  const raw = JSON.parse(readFileSync(denyFile, "utf8"));
  return normalizeDenyConfig(raw);
}

function defaultQueryGh(shortSlug) {
  if (ghVisibilityCache.has(shortSlug)) return ghVisibilityCache.get(shortSlug);
  const res = spawnSync("gh", ["repo", "view", shortSlug, "--json", "isPrivate", "--jq", ".isPrivate"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000,
  });
  let visibility = "unknown";
  if (!res.error && res.status === 0) {
    const out = (res.stdout ?? "").trim();
    if (out === "false") visibility = "public";
    else if (out === "true") visibility = "private";
  }
  ghVisibilityCache.set(shortSlug, visibility);
  return visibility;
}

export function classifyRemoteVisibility(remoteUrl, denyConfig, { queryGh = defaultQueryGh } = {}) {
  if (!remoteUrl || !denyConfig) return "unknown";
  const rawNorm = stripDotGit(remoteUrl.trim()).toLowerCase();
  const parsed = normalizeRemoteSlug(remoteUrl);
  const candidates = parsed ? [rawNorm, parsed.slug, parsed.shortSlug] : [rawNorm];

  if (candidates.some((c) => denyConfig.privateRemotes.has(c))) return "private";
  if (candidates.some((c) => denyConfig.publicRemotes.has(c))) return "public";

  if (parsed && (denyConfig.publicOwners.has(parsed.owner) || denyConfig.publicOwners.has(`${parsed.host}/${parsed.owner}`))) {
    return "public";
  }

  if (parsed && parsed.host === "github.com" && denyConfig.detectViaGh && typeof queryGh === "function") {
    return queryGh(parsed.shortSlug) ?? "unknown";
  }

  return "unknown";
}

function shouldSkipPath(filePath, skipPaths) {
  if (!filePath || !skipPaths?.length) return false;
  return skipPaths.some((prefix) => filePath === prefix || filePath.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
}

/**
 * Scans unified diff output (from `git log -p --unified=0` or `git diff --unified=0`)
 * for added lines matching any configured Tier-2 private literal or regex pattern.
 */
export function scanDiffText(diffText, denyConfig) {
  if (typeof diffText !== "string" || !diffText || !denyConfig) return [];
  const findings = [];
  const loweredLiterals = denyConfig.literals.map((lit, idx) => ({
    index: idx + 1,
    lower: lit.toLowerCase(),
  }));

  let commit = null;
  let currentFile = null;
  let newLine = 0;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("commit ")) {
      const m = /^commit\s+([0-9a-f]{7,40})\b/.exec(rawLine);
      if (m) {
        commit = m[1].slice(0, 12);
        currentFile = null;
        newLine = 0;
        continue;
      }
    }
    if (rawLine.startsWith("+++ ")) {
      const pathPart = rawLine.slice(4).trim();
      currentFile = pathPart === "/dev/null" ? null : pathPart.replace(/^b\//, "");
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const hunk = /\+(\d+)(?:,\d+)?\s+@@/.exec(rawLine);
      if (hunk) newLine = Number(hunk[1]);
      continue;
    }
    if (!currentFile || shouldSkipPath(currentFile, denyConfig.skipPaths)) continue;
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const added = rawLine.slice(1);
      const lowered = added.toLowerCase();
      for (const lit of loweredLiterals) {
        if (lowered.includes(lit.lower)) {
          findings.push({
            commit,
            file: currentFile,
            line: newLine || 1,
            rule: `private-literal#${lit.index}`,
          });
        }
      }
      for (const pat of denyConfig.patterns) {
        if (pat.regex.test(added)) {
          findings.push({
            commit,
            file: currentFile,
            line: newLine || 1,
            rule: pat.label,
          });
        }
      }
      newLine += 1;
    }
  }
  return findings;
}

function defaultRunGit(dir, args) {
  const res = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
    maxBuffer: MAX_BUFFER,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) return undefined;
  return res.stdout || undefined;
}

/**
 * Checks outgoing commits for `refs` pushed to `remote` in `dir` against Tier-2 deny patterns.
 */
export function checkOutgoingPush({
  dir,
  remote = "origin",
  refs = ["HEAD"],
  git = defaultRunGit,
  denyFile,
  denyConfig: explicitDenyConfig,
  queryGh = defaultQueryGh,
  forcePublic = false,
} = {}) {
  const config = explicitDenyConfig !== undefined
    ? normalizeDenyConfig(explicitDenyConfig)
    : loadDenyConfig(denyFile !== undefined ? denyFile : defaultDenyFile());

  if (!config) {
    return { blocked: false, skipped: "no-config", findings: [] };
  }

  let remoteUrl = remote;
  try {
    const pushUrl = git(dir, ["remote", "get-url", "--push", remote])?.trim();
    const fetchUrl = pushUrl || git(dir, ["remote", "get-url", remote])?.trim();
    if (fetchUrl) remoteUrl = fetchUrl;
  } catch {
    // Keep remote string as-is (may already be a direct URL).
  }

  const visibility = forcePublic ? "public" : classifyRemoteVisibility(remoteUrl, config, { queryGh });
  if (visibility !== "public") {
    return { blocked: false, visibility, remoteUrl, findings: [] };
  }

  const scanRefs = Array.isArray(refs) && refs.length > 0 ? [...new Set(refs.filter(Boolean))] : ["HEAD"];
  const findings = [];
  const seen = new Set();

  for (const ref of scanRefs) {
    let diffText;
    try {
      diffText = git(dir, ["log", "-p", "--unified=0", "--no-color", ref, "--not", `--remotes=${remote}`]);
    } catch {
      continue;
    }
    if (!diffText) continue;
    for (const item of scanDiffText(diffText, config)) {
      const key = `${item.commit ?? ""}\0${item.file}\0${item.line}\0${item.rule}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(item);
    }
  }

  if (findings.length === 0) {
    return { blocked: false, visibility, remoteUrl, findings: [] };
  }

  const preview = findings
    .slice(0, 5)
    .map((f) => `${f.commit ? `${f.commit}:` : ""}${f.file}:${f.line} (${f.rule})`)
    .join(", ");
  const extra = findings.length > 5 ? ` and ${findings.length - 5} more` : "";
  const reason = `outgoing push to public remote (${remoteUrl}) matched ${findings.length} host-local public-hygiene deny pattern(s): ${preview}${extra}. Remove the private literal from outgoing commits before pushing.`;

  return { blocked: true, visibility, remoteUrl, findings, reason };
}

export function runCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        dir: { type: "string", default: process.cwd() },
        remote: { type: "string", default: "origin" },
        ref: { type: "string", multiple: true },
        "deny-file": { type: "string" },
        "force-public": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 1;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  let result;
  try {
    result = checkOutgoingPush({
      dir: resolve(values.dir),
      remote: values.remote,
      refs: values.ref?.length ? values.ref : ["HEAD"],
      denyFile: values["deny-file"],
      forcePublic: values["force-public"],
    });
  } catch (error) {
    console.error(`check-public-hygiene error: ${error.message}`);
    return 1;
  }

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.blocked) {
    console.error(`Blocked: ${result.reason}`);
  } else if (result.skipped) {
    console.log("check-public-hygiene: skipped (no host-local deny patterns configured).");
  } else {
    console.log(`check-public-hygiene: ok (${result.visibility} remote).`);
  }

  return result.blocked ? 2 : 0;
}

if (import.meta.main) {
  process.exitCode = runCli(process.argv.slice(2));
}
