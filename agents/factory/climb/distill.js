// Kernel-owned Closed-Loop Simulation / Self-Play Distillation Verifier & Layer-1 $0 Hard Gates:
// - Strict Artifact vs. Manifest hash separation (rejects volatile telemetry embedded in runtime artifacts)
// - Canonical JSON / binary byte measurement & anti-whitespace-gaming comparison for `--simplify`
// - External zero-leak enforcement (forbiddenSeeds, forbiddenPaths static/manifest checks, and
//   isolated temp workspaces omitting `.git` and `forbiddenPaths` — NEVER trusting self-reported booleans)
// - Isolated two-run SHA-256 reproducibility verification (`CLIMB_DISTILL_ISOLATED=1`)
// - Hard caps: SHA-256 match, maxArtifactBytes, maxInferenceUs, requireZeroRuntimeTokens,
//   end-to-end latency / tool-call / costGuards, and tight simFidelity calibration/diversity/rank-correlation
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { canonicalJson } from "./config.js";
import { escapeRegExp, globToRegExp, hasGlobWildcard } from "./glob.js";

export class DistillError extends Error {}

// Volatile telemetry keys that MUST live strictly in artifact-manifest.json, never inside runtime artifacts.
export const VOLATILE_ARTIFACT_KEYS = new Set([
  "p99_inference_us",
  "p99InferenceUs",
  "p50_inference_us",
  "p50InferenceUs",
  "p95_inference_us",
  "p95InferenceUs",
  "distiller_commit",
  "distillerCommit",
  "git_commit",
  "gitCommit",
  "sim_calib_score",
  "simCalibScore",
  "sim_train_score",
  "simTrainScore",
  "holdout_score",
  "holdoutScore",
  "generated_at",
  "generatedAt",
  "timestamp",
  "created_at",
  "createdAt",
  "updated_at",
  "updatedAt",
  "wall_ms",
  "wallMs",
  "duration_ms",
  "durationMs",
]);

const COLLECTION_KEYS = ["rules", "routes", "entries", "table", "weights", "cases", "buckets", "patterns"];
const SKIP_DEEP_WALK_DIRS = new Set(["node_modules", ".venv", "target", ".git", "__pycache__"]);
const HASH_FIELD_RE = /(?:sha256|hash|commit|timestamp|generated_at|created_at|updated_at)$/i;

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const tail = (value, size = 1200) => (value.length > size ? `…${value.slice(-size)}` : value);

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function normPath(p) {
  return String(p ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function findVolatileArtifactKeys(value, prefix = "") {
  const hits = [];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      hits.push(...findVolatileArtifactKeys(value[i], `${prefix}[${i}]`));
    }
    return hits;
  }
  if (!isPlainObject(value)) return hits;
  for (const [key, val] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (VOLATILE_ARTIFACT_KEYS.has(key)) {
      hits.push(path);
    }
    hits.push(...findVolatileArtifactKeys(val, path));
  }
  return hits;
}

export function countArtifactEntries(parsed) {
  if (Array.isArray(parsed)) return parsed.length;
  if (!isPlainObject(parsed)) return null;
  let foundCollection = false;
  let total = 0;
  for (const key of COLLECTION_KEYS) {
    if (!Object.hasOwn(parsed, key)) continue;
    const val = parsed[key];
    if (Array.isArray(val)) {
      foundCollection = true;
      total += val.length;
    } else if (isPlainObject(val)) {
      foundCollection = true;
      total += Object.keys(val).length;
    }
  }
  if (foundCollection) return total;
  return Object.keys(parsed).length;
}

export function canonicalizeArtifactBuffer(buffer, artifactPath = "") {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const rawBytes = buf.length;
  const rawSha256 = sha256Hex(buf);
  const isJson = String(artifactPath).toLowerCase().endsWith(".json");

  if (!isJson) {
    return {
      ok: true,
      isJson: false,
      rawBytes,
      rawSha256,
      canonicalBytes: rawBytes,
      canonicalSha256: rawSha256,
      entryCount: null,
      volatileKeys: [],
      parsed: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      isJson: true,
      error: `artifact ${artifactPath} is not valid JSON: ${err.message}`,
      rawBytes,
      rawSha256,
      canonicalBytes: rawBytes,
      canonicalSha256: rawSha256,
      entryCount: null,
      volatileKeys: [],
      parsed: null,
    };
  }

  const canonicalStr = canonicalJson(parsed);
  const canonicalBuf = Buffer.from(canonicalStr, "utf8");
  return {
    ok: true,
    isJson: true,
    rawBytes,
    rawSha256,
    canonicalBytes: canonicalBuf.length,
    canonicalSha256: sha256Hex(canonicalBuf),
    entryCount: countArtifactEntries(parsed),
    volatileKeys: findVolatileArtifactKeys(parsed),
    parsed,
  };
}

export function compareArtifactCanonical(
  championBuf,
  candidateBuf,
  artifactPath = "",
  { championEntryCount = null, candidateEntryCount = null } = {},
) {
  const champ = canonicalizeArtifactBuffer(championBuf, artifactPath);
  const cand = canonicalizeArtifactBuffer(candidateBuf, artifactPath);
  if (!champ.ok) return { ok: false, error: champ.error };
  if (!cand.ok) return { ok: false, error: cand.error };

  const rawBytesDelta = cand.rawBytes - champ.rawBytes;
  const canonicalBytesDelta = cand.canonicalBytes - champ.canonicalBytes;
  const champEntries = championEntryCount ?? champ.entryCount;
  const candEntries = candidateEntryCount ?? cand.entryCount;
  const entryCountDelta = champEntries != null && candEntries != null ? candEntries - champEntries : null;
  const whitespaceOnlyChange =
    cand.isJson && champ.isJson && cand.rawSha256 !== champ.rawSha256 && cand.canonicalSha256 === champ.canonicalSha256;
  const shrunk = canonicalBytesDelta < 0 || (entryCountDelta !== null && entryCountDelta < 0);

  return {
    ok: true,
    isJson: cand.isJson,
    championRawBytes: champ.rawBytes,
    candidateRawBytes: cand.rawBytes,
    rawBytesDelta,
    championCanonicalBytes: champ.canonicalBytes,
    candidateCanonicalBytes: cand.canonicalBytes,
    canonicalBytesDelta,
    championEntryCount: champEntries,
    candidateEntryCount: candEntries,
    entryCountDelta,
    championCanonicalSha256: champ.canonicalSha256,
    candidateCanonicalSha256: cand.canonicalSha256,
    whitespaceOnlyChange,
    shrunk,
  };
}

export function matchesForbiddenSeed(seed, forbiddenSeeds = []) {
  if (seed === undefined || seed === null || !forbiddenSeeds?.length) return null;
  const seedStr = String(seed).trim();
  if (!seedStr) return null;

  for (const rawPat of forbiddenSeeds) {
    const pat = String(rawPat).trim();
    if (!pat) continue;
    if (hasGlobWildcard(pat)) {
      const re = globToRegExp(pat, { path: false, flags: "i" });
      if (re.test(seedStr)) return pat;
      continue;
    }
    if (/^\d+$/.test(pat)) {
      if (seedStr === pat) return pat;
      continue;
    }
    if (seedStr.toLowerCase() === pat.toLowerCase()) return pat;
    const tokenRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(pat)}(?:$|[^a-z0-9])`, "i");
    if (tokenRe.test(seedStr)) return pat;
  }
  return null;
}

export function matchForbiddenPath(relPath, pattern) {
  const norm = normPath(relPath);
  const pat = normPath(pattern);
  if (!norm || !pat) return false;
  if (hasGlobWildcard(pat)) {
    return globToRegExp(pat, { path: true }).test(norm);
  }
  return norm === pat || norm.startsWith(`${pat}/`);
}

function matchForbiddenPathInArg(value, forbiddenPaths = []) {
  if (typeof value !== "string" || !value.trim() || !forbiddenPaths?.length) return null;
  // Split flag=value tokens (e.g. --input=data/holdout/cases.jsonl)
  const candidates = new Set([value.trim()]);
  const eqIdx = value.indexOf("=");
  if (eqIdx > 0 && eqIdx < value.length - 1) candidates.add(value.slice(eqIdx + 1).trim());

  for (const cand of candidates) {
    const cleaned = normPath(cand.replace(/^["']|["']$/g, ""));
    if (!cleaned) continue;
    // Also check relative suffixes after leading slashes or repo roots
    const segments = cleaned.split("/");
    for (const pat of forbiddenPaths) {
      if (matchForbiddenPath(cleaned, pat)) return pat;
      for (let i = 1; i < segments.length; i++) {
        if (matchForbiddenPath(segments.slice(i).join("/"), pat)) return pat;
      }
    }
  }
  return null;
}

export function findForbiddenPathsInValue(value, forbiddenPaths = [], prefix = "") {
  if (!forbiddenPaths?.length) return [];
  const hits = [];
  if (typeof value === "string") {
    const pat = matchForbiddenPathInArg(value, forbiddenPaths);
    if (pat) hits.push({ where: prefix || "value", value, pattern: pat });
    return hits;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      hits.push(...findForbiddenPathsInValue(value[i], forbiddenPaths, `${prefix}[${i}]`));
    }
    return hits;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (HASH_FIELD_RE.test(k)) continue;
      hits.push(...findForbiddenPathsInValue(v, forbiddenPaths, prefix ? `${prefix}.${k}` : k));
    }
  }
  return hits;
}

function dirMayContainForbidden(relDir, forbiddenPaths) {
  const dir = normPath(relDir);
  for (const rawPat of forbiddenPaths) {
    const pat = normPath(rawPat);
    if (!pat) continue;
    const wildcardIdx = pat.search(/[*?]/);
    if (wildcardIdx !== -1) {
      if (!pat.includes("/") && !pat.includes("**")) {
        if (!dir) return true;
        continue;
      }
      const slashIdx = pat.slice(0, wildcardIdx).lastIndexOf("/");
      const literalDirPrefix = slashIdx === -1 ? "" : pat.slice(0, slashIdx);
      if (!literalDirPrefix || !dir) return true;
      if (literalDirPrefix === dir || literalDirPrefix.startsWith(`${dir}/`) || dir.startsWith(`${literalDirPrefix}/`)) {
        return true;
      }
      continue;
    }
    if (!dir) return true;
    if (pat === dir || pat.startsWith(`${dir}/`) || dir.startsWith(`${pat}/`)) return true;
  }
  return false;
}

// Builds an isolated workspace view of `srcRoot` with `.git` and all `forbiddenPaths` physically omitted.
// Uses O(1) directory symlinks for clean subtrees and recurses only into directories that could hold
// forbidden paths, keeping setup <10ms even on large repos with target/ or node_modules/.
export function createIsolatedDistillWorkspace(srcRoot, forbiddenPaths = []) {
  const isoDir = mkdtempSync(join(tmpdir(), "climb-distill-iso-"));
  const isoWork = join(isoDir, "work");
  const isoOut = join(isoDir, "out");
  const isoTmp = join(isoDir, "tmp");
  mkdirSync(isoWork, { recursive: true });
  mkdirSync(isoOut, { recursive: true });
  mkdirSync(isoTmp, { recursive: true });

  const normalizedForbidden = (forbiddenPaths ?? []).map(normPath).filter(Boolean);

  function populate(srcDir, dstDir, relBase) {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const name = entry.name;
      if (name === ".git") continue;
      const rel = relBase ? `${relBase}/${name}` : name;
      if (normalizedForbidden.some((pat) => matchForbiddenPath(rel, pat))) {
        continue;
      }
      const srcAbs = join(srcDir, name);
      const dstAbs = join(dstDir, name);
      const stat = lstatSync(srcAbs);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const explicitlyMentioned = normalizedForbidden.some((pat) => pat.includes(name));
        if (
          normalizedForbidden.length > 0 &&
          (!SKIP_DEEP_WALK_DIRS.has(name) || explicitlyMentioned) &&
          dirMayContainForbidden(rel, normalizedForbidden)
        ) {
          mkdirSync(dstAbs, { recursive: true });
          populate(srcAbs, dstAbs, rel);
          continue;
        }
      }
      symlinkSync(srcAbs, dstAbs);
    }
  }

  populate(srcRoot, isoWork, "");

  return {
    isoDir,
    isoWork,
    isoOut,
    isoTmp,
    dispose: () => rmSync(isoDir, { recursive: true, force: true }),
  };
}

export function resolveDistillCommand(command, { outArtifact, outManifest, seed, workDir, sourceRoot = workDir }) {
  return command.map((part) =>
    part
      .replaceAll("{outArtifact}", outArtifact)
      .replaceAll("{outManifest}", outManifest)
      .replaceAll("{seed}", String(seed))
      .replaceAll("{workDir}", workDir)
      .replaceAll("{sourceRoot}", sourceRoot),
  );
}

export function spearmanRankCorrelation(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 2) return null;
  const n = pairs.length;
  const rank = (values) => {
    const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const out = new Array(n);
    let idx = 0;
    while (idx < n) {
      let end = idx;
      while (end + 1 < n && indexed[end + 1].v === indexed[idx].v) end++;
      const avgRank = (idx + end) / 2 + 1;
      for (let k = idx; k <= end; k++) out[indexed[k].i] = avgRank;
      idx = end + 1;
    }
    return out;
  };

  const rx = rank(pairs.map((p) => p.simScore));
  const ry = rank(pairs.map((p) => p.holdoutScore));
  const meanX = rx.reduce((a, b) => a + b, 0) / n;
  const meanY = ry.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - meanX;
    const dy = ry[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX === 0 || denY === 0) return null;
  return num / Math.sqrt(denX * denY);
}

function resolveInsideRoot(rootDir, relPath, label) {
  const full = resolve(rootDir, relPath);
  const rel = relative(resolve(rootDir), full);
  if (rel.startsWith("..") || rel.includes("/../") || rel === "..") {
    throw new DistillError(`${label} "${relPath}" resolves outside ${rootDir}`);
  }
  return full;
}

// Pre-commit materialization (`factory climb distill --config <path> [--seed <n>]`).
export async function runDistillMaterialize(config, { seedOverride = null } = {}) {
  const distill = config?.distill;
  if (!distill) {
    throw new DistillError(`${config?.file ?? "climb.json"} has no "distill" configuration`);
  }
  if (!distill.command?.length) {
    throw new DistillError(`${config.file}: distill.command is required to run \`climb distill\``);
  }
  const seed = seedOverride !== null && seedOverride !== undefined ? String(seedOverride).trim() : distill.seed;
  if (!seed) throw new DistillError("--seed must be non-empty");

  const forbiddenSeed = matchesForbiddenSeed(seed, distill.forbiddenSeeds);
  if (forbiddenSeed) {
    throw new DistillError(`distill seed "${seed}" matches forbiddenSeeds pattern "${forbiddenSeed}"`);
  }
  for (const arg of distill.command) {
    const pat = matchForbiddenPathInArg(arg, distill.forbiddenPaths);
    if (pat) {
      throw new DistillError(`distill.command argument "${arg}" references forbiddenPaths pattern "${pat}"`);
    }
  }

  const outArtifact = resolveInsideRoot(config.rootDir, distill.artifactPath, "distill.artifactPath");
  const outManifest = distill.manifestPath
    ? resolveInsideRoot(config.rootDir, distill.manifestPath, "distill.manifestPath")
    : join(dirname(outArtifact), "artifact-manifest.json");
  mkdirSync(dirname(outArtifact), { recursive: true });
  mkdirSync(dirname(outManifest), { recursive: true });

  const argv = resolveDistillCommand(distill.command, {
    outArtifact,
    outManifest,
    seed,
    workDir: config.rootDir,
    sourceRoot: config.rootDir,
  });
  const env = {
    ...childEnv(process.env),
    ...(config.adapter?.env ?? {}),
    ...(distill.env ?? {}),
    CLIMB_OUT_ARTIFACT: outArtifact,
    CLIMB_OUT_MANIFEST: outManifest,
    CLIMB_DISTILL_SEED: seed,
    CLIMB_ROOT: config.rootDir,
    CLIMB_SOURCE_ROOT: config.rootDir,
  };

  let proc;
  try {
    proc = await runProcess(argv, { cwd: config.rootDir, env, timeout: distill.timeoutMs });
  } catch (err) {
    throw new DistillError(`distill command failed: ${err.message}`);
  }
  if (proc.code !== 0) {
    const output = tail(`${proc.stdout}\n${proc.stderr}`.trim());
    throw new DistillError(`distill command \`${argv.join(" ")}\` exited ${proc.code ?? "without finishing"}: ${output}`);
  }
  if (!existsSync(outArtifact)) {
    throw new DistillError(`distill command did not write artifact at ${outArtifact}`);
  }

  const canon = canonicalizeArtifactBuffer(readFileSync(outArtifact), distill.artifactPath);
  if (!canon.ok) throw new DistillError(canon.error);
  if (canon.volatileKeys.length > 0) {
    throw new DistillError(
      `runtime artifact ${distill.artifactPath} embeds volatile telemetry key(s) (${canon.volatileKeys.join(", ")}); move them strictly to artifact-manifest.json`,
    );
  }

  const warnings = [];
  let manifestSha256Matches = null;
  if (existsSync(outManifest)) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(outManifest, "utf8"));
    } catch (err) {
      throw new DistillError(`distill manifest ${outManifest} is not valid JSON: ${err.message}`);
    }
    const manifestSha = manifest.artifact_sha256 ?? manifest.artifactSha256 ?? manifest.sha256 ?? null;
    if (manifestSha !== null) {
      manifestSha256Matches = String(manifestSha).trim().toLowerCase() === canon.rawSha256;
      if (!manifestSha256Matches) {
        throw new DistillError(
          `manifest artifact_sha256 (${manifestSha}) does not match actual artifact sha256 (${canon.rawSha256})`,
        );
      }
    }
    const leakHits = findForbiddenPathsInValue(manifest, distill.forbiddenPaths, "manifest");
    if (leakHits.length > 0) {
      throw new DistillError(
        `manifest references forbiddenPaths: ${leakHits.map((h) => `${h.where}="${h.value}" (${h.pattern})`).join("; ")}`,
      );
    }
  } else if (distill.manifestPath) {
    warnings.push(`manifestPath ${distill.manifestPath} was not written by distill.command`);
  }

  return {
    ok: true,
    seed,
    artifactPath: distill.artifactPath,
    manifestPath: distill.manifestPath,
    outArtifact,
    outManifest: existsSync(outManifest) ? outManifest : null,
    rawBytes: canon.rawBytes,
    canonicalBytes: canon.canonicalBytes,
    sha256: canon.rawSha256,
    canonicalSha256: canon.canonicalSha256,
    entryCount: canon.entryCount,
    manifestSha256Matches,
    warnings,
  };
}

async function runIsolatedDistillOnce(config, workDir, runIndex) {
  const distill = config.distill;
  const iso = createIsolatedDistillWorkspace(workDir, distill.forbiddenPaths);
  try {
    const outArtifact = join(iso.isoOut, basename(distill.artifactPath));
    const outManifest = join(iso.isoOut, basename(distill.manifestPath || "artifact-manifest.json"));
    const argv = resolveDistillCommand(distill.command, {
      outArtifact,
      outManifest,
      seed: distill.seed,
      workDir: iso.isoWork,
      sourceRoot: iso.isoWork,
    });
    const env = {
      ...childEnv(process.env),
      ...(config.adapter?.env ?? {}),
      ...(distill.env ?? {}),
      TMPDIR: iso.isoTmp,
      CLIMB_DISTILL_ISOLATED: "1",
      CLIMB_DISTILL_RUN: String(runIndex),
      CLIMB_DISTILL_SEED: String(distill.seed),
      CLIMB_OUT_ARTIFACT: outArtifact,
      CLIMB_OUT_MANIFEST: outManifest,
      CLIMB_ROOT: iso.isoWork,
      CLIMB_SOURCE_ROOT: iso.isoWork,
    };

    let proc;
    try {
      proc = await runProcess(argv, { cwd: iso.isoWork, env, timeout: distill.timeoutMs });
    } catch (err) {
      return { ok: false, error: `isolated distill run ${runIndex} failed: ${err.message}` };
    }
    if (proc.code !== 0) {
      const output = tail(`${proc.stdout}\n${proc.stderr}`.trim(), 800);
      return {
        ok: false,
        error: `isolated distill run ${runIndex} exited ${proc.code ?? "without finishing"}${output ? `: ${output}` : ""}`,
      };
    }
    if (!existsSync(outArtifact)) {
      return { ok: false, error: `isolated distill run ${runIndex} did not produce ${basename(distill.artifactPath)}` };
    }
    const canon = canonicalizeArtifactBuffer(readFileSync(outArtifact), distill.artifactPath);
    if (!canon.ok) {
      return { ok: false, error: `isolated distill run ${runIndex}: ${canon.error}` };
    }

    const leakErrors = [];
    if (existsSync(outManifest)) {
      try {
        const m = JSON.parse(readFileSync(outManifest, "utf8"));
        const mSeed = m.seed ?? null;
        const badSeed = matchesForbiddenSeed(mSeed, distill.forbiddenSeeds);
        if (badSeed) leakErrors.push(`isolated run ${runIndex} manifest seed "${mSeed}" matches forbiddenSeeds "${badSeed}"`);
        const badPaths = findForbiddenPathsInValue(m, distill.forbiddenPaths, `isolatedRun${runIndex}.manifest`);
        for (const hit of badPaths) {
          leakErrors.push(`${hit.where} references forbidden path "${hit.value}" (matches ${hit.pattern})`);
        }
      } catch (err) {
        leakErrors.push(`isolated run ${runIndex} emitted invalid JSON manifest: ${err.message}`);
      }
    }

    return { ok: leakErrors.length === 0, canon, leakErrors };
  } finally {
    iso.dispose();
  }
}

// Evaluates ALL kernel-owned Layer-1 $0 distillation hard gates for a candidate workDir + adapterRound.
// Strictly ignores any self-reported `zero_leak_attestation` boolean; relies exclusively on external
// checks (boundaryGuard, forbiddenSeeds, forbiddenPaths, isolated temp-dir two-run execution).
export async function evaluateDistillGates(
  config,
  { workDir, adapterRound = null, history = [], verifyReproducibility = true } = {},
) {
  const distill = config?.distill;
  if (!distill) {
    return { ok: true, failures: [], warnings: [], summary: null };
  }

  const failures = [];
  const warnings = [];
  const art = adapterRound?.artifact ?? null;
  const secondary = adapterRound?.metric?.secondary ?? {};

  // 1. External zero-leak: forbidden seeds & static forbidden paths in command
  let staticLeakFailed = false;
  const cfgBadSeed = matchesForbiddenSeed(distill.seed, distill.forbiddenSeeds);
  if (cfgBadSeed) {
    staticLeakFailed = true;
    failures.push(`distill zero-leak: configured seed "${distill.seed}" matches forbiddenSeeds "${cfgBadSeed}"`);
  }
  if (art?.seed) {
    const artBadSeed = matchesForbiddenSeed(art.seed, distill.forbiddenSeeds);
    if (artBadSeed) {
      staticLeakFailed = true;
      failures.push(`distill zero-leak: artifact seed "${art.seed}" matches forbiddenSeeds "${artBadSeed}"`);
    }
  }
  for (const arg of distill.command ?? []) {
    const pat = matchForbiddenPathInArg(arg, distill.forbiddenPaths);
    if (pat) {
      staticLeakFailed = true;
      failures.push(`distill zero-leak: distill.command arg "${arg}" matches forbiddenPaths "${pat}"`);
    }
  }
  if (art?.inputs?.length) {
    for (const input of art.inputs) {
      const pat = matchForbiddenPathInArg(input, distill.forbiddenPaths);
      if (pat) {
        staticLeakFailed = true;
        failures.push(`distill zero-leak: artifact input "${input}" matches forbiddenPaths "${pat}"`);
      }
    }
  }

  // 2. Read actual committed/staged runtime artifact + optional manifest
  const relArtifactPath = distill.artifactPath;
  const fullArtifactPath = resolveInsideRoot(workDir, relArtifactPath, "distill.artifactPath");
  let canon = null;
  if (!existsSync(fullArtifactPath)) {
    failures.push(`distill artifact missing at ${relArtifactPath}; run \`climb distill\` and commit the artifact`);
  } else {
    canon = canonicalizeArtifactBuffer(readFileSync(fullArtifactPath), relArtifactPath);
    if (!canon.ok) {
      failures.push(`distill artifact invalid: ${canon.error}`);
    } else if (canon.volatileKeys.length > 0) {
      failures.push(
        `distill hash-separation violation: volatile telemetry key(s) [${canon.volatileKeys.join(", ")}] found inside runtime artifact ${relArtifactPath} (must live strictly in artifact-manifest.json)`,
      );
    }
  }

  let manifest = null;
  const relManifestPath = distill.manifestPath ?? art?.manifestPath ?? null;
  if (relManifestPath) {
    const fullManifestPath = resolveInsideRoot(workDir, relManifestPath, "distill.manifestPath");
    if (!existsSync(fullManifestPath)) {
      if (distill.manifestPath) {
        failures.push(`distill manifest missing at ${relManifestPath}`);
      }
    } else {
      try {
        manifest = JSON.parse(readFileSync(fullManifestPath, "utf8"));
      } catch (err) {
        failures.push(`distill manifest ${relManifestPath} is not valid JSON: ${err.message}`);
      }
    }
  }

  if (manifest && isPlainObject(manifest)) {
    const mSeed = manifest.seed ?? null;
    const mBadSeed = matchesForbiddenSeed(mSeed, distill.forbiddenSeeds);
    if (mBadSeed) {
      staticLeakFailed = true;
      failures.push(`distill zero-leak: manifest seed "${mSeed}" matches forbiddenSeeds "${mBadSeed}"`);
    }
    const mLeakHits = findForbiddenPathsInValue(manifest, distill.forbiddenPaths, "manifest");
    for (const hit of mLeakHits) {
      staticLeakFailed = true;
      failures.push(`distill zero-leak: ${hit.where}="${hit.value}" matches forbiddenPaths "${hit.pattern}"`);
    }
  }

  // 3. SHA-256 & byte-size integrity checks
  if (canon?.ok) {
    const manifestSha = manifest?.artifact_sha256 ?? manifest?.artifactSha256 ?? manifest?.sha256 ?? null;
    if (manifestSha !== null && String(manifestSha).trim().toLowerCase() !== canon.rawSha256) {
      failures.push(
        `distill sha256 mismatch: manifest reports ${String(manifestSha).slice(0, 12)} but ${relArtifactPath} is ${canon.rawSha256.slice(0, 12)}`,
      );
    }
    if (art?.sha256 && art.sha256.toLowerCase() !== canon.rawSha256) {
      failures.push(
        `distill sha256 mismatch: adapter artifact.sha256 reports ${art.sha256.slice(0, 12)} but ${relArtifactPath} is ${canon.rawSha256.slice(0, 12)}`,
      );
    }
    if (art?.sizeBytes !== null && art?.sizeBytes !== undefined && art.sizeBytes !== canon.rawBytes) {
      failures.push(
        `distill sizeBytes mismatch: adapter reports ${art.sizeBytes}B but ${relArtifactPath} is ${canon.rawBytes}B`,
      );
    }
    if (distill.maxArtifactBytes !== null && canon.rawBytes > distill.maxArtifactBytes) {
      failures.push(
        `distill maxArtifactBytes exceeded: ${canon.rawBytes}B > ${distill.maxArtifactBytes}B (${relArtifactPath})`,
      );
    }
  }

  // 4. Runtime inference latency & zero-LLM token caps
  const p99InferenceUs =
    art?.p99InferenceUs ??
    (typeof secondary.p99_inference_us === "number" ? secondary.p99_inference_us : null) ??
    (typeof secondary.p99InferenceUs === "number" ? secondary.p99InferenceUs : null);
  if (distill.maxInferenceUs !== null) {
    if (typeof p99InferenceUs !== "number" || !Number.isFinite(p99InferenceUs)) {
      failures.push(`distill maxInferenceUs gate requires numeric artifact.p99InferenceUs (max ${distill.maxInferenceUs}us)`);
    } else if (p99InferenceUs > distill.maxInferenceUs) {
      failures.push(`distill maxInferenceUs exceeded: ${p99InferenceUs}us > ${distill.maxInferenceUs}us`);
    }
  }

  const runtimeLlmTokens =
    art?.runtimeLlmTokens ??
    (typeof secondary.runtime_llm_tokens === "number" ? secondary.runtime_llm_tokens : null) ??
    (typeof secondary.runtimeLlmTokens === "number" ? secondary.runtimeLlmTokens : null);
  if (distill.requireZeroRuntimeTokens) {
    if (typeof runtimeLlmTokens !== "number" || !Number.isFinite(runtimeLlmTokens)) {
      failures.push("distill requireZeroRuntimeTokens gate requires numeric artifact.runtimeLlmTokens === 0");
    } else if (runtimeLlmTokens !== 0) {
      failures.push(`distill requireZeroRuntimeTokens violated: runtimeLlmTokens=${runtimeLlmTokens} (must be 0)`);
    }
  }

  // 5. End-to-end work / cost budget gates
  const endToEndLatencyMs =
    art?.endToEndLatencyMs ??
    (typeof secondary.end_to_end_latency_ms === "number" ? secondary.end_to_end_latency_ms : null) ??
    (typeof secondary.endToEndLatencyMs === "number" ? secondary.endToEndLatencyMs : null);
  if (distill.maxEndToEndLatencyMs !== null) {
    if (typeof endToEndLatencyMs !== "number" || !Number.isFinite(endToEndLatencyMs)) {
      failures.push(
        `distill maxEndToEndLatencyMs gate requires numeric artifact.endToEndLatencyMs (max ${distill.maxEndToEndLatencyMs}ms)`,
      );
    } else if (endToEndLatencyMs > distill.maxEndToEndLatencyMs) {
      failures.push(
        `distill maxEndToEndLatencyMs exceeded: ${endToEndLatencyMs}ms > ${distill.maxEndToEndLatencyMs}ms`,
      );
    }
  }

  const toolCalls =
    art?.toolCalls ??
    (typeof secondary.tool_calls === "number" ? secondary.tool_calls : null) ??
    (typeof secondary.toolCalls === "number" ? secondary.toolCalls : null);
  if (distill.maxToolCalls !== null) {
    if (typeof toolCalls !== "number" || !Number.isFinite(toolCalls)) {
      failures.push(`distill maxToolCalls gate requires numeric artifact.toolCalls (max ${distill.maxToolCalls})`);
    } else if (toolCalls > distill.maxToolCalls) {
      failures.push(`distill maxToolCalls exceeded: ${toolCalls} > ${distill.maxToolCalls}`);
    }
  }

  for (const [metricName, bounds] of Object.entries(distill.costGuards ?? {})) {
    const val = art?.costMetrics?.[metricName] ?? secondary?.[metricName];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      failures.push(`distill costGuards.${metricName} requires a finite numeric measurement`);
      continue;
    }
    if (bounds.min !== null && val < bounds.min) {
      failures.push(`distill costGuards.${metricName} below minimum: ${val} < ${bounds.min}`);
    }
    if (bounds.max !== null && val > bounds.max) {
      failures.push(`distill costGuards.${metricName} exceeded maximum: ${val} > ${bounds.max}`);
    }
  }

  // 6. Tight simFidelity calibration / diversity / rank-correlation gate
  let simFidelitySummary = null;
  if (distill.simFidelity?.enabled) {
    const sf = art?.simFidelity ?? {};
    const simTrainScore =
      sf.simTrainScore ??
      (typeof manifest?.sim_train_score === "number" ? manifest.sim_train_score : null) ??
      (typeof manifest?.simTrainScore === "number" ? manifest.simTrainScore : null);
    const simCalibScore =
      sf.simCalibScore ??
      (typeof manifest?.sim_calib_score === "number" ? manifest.sim_calib_score : null) ??
      (typeof manifest?.simCalibScore === "number" ? manifest.simCalibScore : null);
    const holdoutScore = sf.holdoutScore ?? adapterRound?.metric?.primary?.value ?? null;
    const distinctCases =
      sf.distinctCases ??
      (typeof manifest?.distinct_cases === "number" ? manifest.distinct_cases : null) ??
      (typeof manifest?.distinctCases === "number" ? manifest.distinctCases : null);

    let gap = null;
    if (typeof simCalibScore !== "number" || !Number.isFinite(simCalibScore)) {
      failures.push("distill simFidelity requires numeric simCalibScore (in artifact.simFidelity or manifest)");
    } else if (typeof holdoutScore !== "number" || !Number.isFinite(holdoutScore)) {
      failures.push("distill simFidelity requires numeric holdoutScore (in artifact.simFidelity or metric.primary)");
    } else {
      gap = Math.abs(simCalibScore - holdoutScore);
      if (gap > distill.simFidelity.maxSimHoldoutGap + 1e-12) {
        failures.push(
          `distill simFidelity gap exceeded: |simCalib(${simCalibScore}) - holdout(${holdoutScore})| = ${gap.toFixed(4)} > maxSimHoldoutGap (${distill.simFidelity.maxSimHoldoutGap})`,
        );
      }
    }

    if (distill.simFidelity.minDistinctCases !== null) {
      if (typeof distinctCases !== "number" || !Number.isInteger(distinctCases)) {
        failures.push(
          `distill simFidelity requires integer distinctCases >= ${distill.simFidelity.minDistinctCases}`,
        );
      } else if (distinctCases < distill.simFidelity.minDistinctCases) {
        failures.push(
          `distill simFidelity distinctCases=${distinctCases} < minDistinctCases (${distill.simFidelity.minDistinctCases})`,
        );
      }
    }

    const identicalTrainCalib =
      typeof simTrainScore === "number" &&
      Number.isFinite(simTrainScore) &&
      typeof simCalibScore === "number" &&
      Number.isFinite(simCalibScore) &&
      Math.abs(simTrainScore - simCalibScore) <= 1e-12;
    if (identicalTrainCalib) {
      const msg = `simFidelity: simTrainScore (${simTrainScore}) === simCalibScore (${simCalibScore}); possible zero-variance or train/calib split collapse`;
      if (distill.simFidelity.warnOnIdenticalTrainCalib) warnings.push(msg);
      if (distill.simFidelity.failOnIdenticalTrainCalib) failures.push(`distill ${msg}`);
    }

    let rankCorrelation = null;
    if (distill.simFidelity.minRankCorrelation !== null) {
      let pairs = null;
      let explicitCandidates = false;
      if (Array.isArray(sf.candidates) && sf.candidates.length > 0) {
        explicitCandidates = true;
        pairs = sf.candidates;
      } else if (typeof simCalibScore === "number" && typeof holdoutScore === "number") {
        const histPairs = [];
        for (const r of history ?? []) {
          const prevSf = r?.distill?.simFidelity;
          if (
            typeof prevSf?.simCalibScore === "number" &&
            Number.isFinite(prevSf.simCalibScore) &&
            typeof prevSf?.holdoutScore === "number" &&
            Number.isFinite(prevSf.holdoutScore)
          ) {
            histPairs.push({ simScore: prevSf.simCalibScore, holdoutScore: prevSf.holdoutScore });
          }
        }
        histPairs.push({ simScore: simCalibScore, holdoutScore });
        if (histPairs.length >= 3) pairs = histPairs;
      }

      if (pairs && (explicitCandidates ? pairs.length >= 2 : pairs.length >= 3)) {
        rankCorrelation = spearmanRankCorrelation(pairs);
        if (rankCorrelation === null) {
          failures.push(
            `distill simFidelity rank correlation undefined (zero variance across ${pairs.length} candidates; minRankCorrelation=${distill.simFidelity.minRankCorrelation})`,
          );
        } else if (rankCorrelation < distill.simFidelity.minRankCorrelation - 1e-12) {
          failures.push(
            `distill simFidelity rank correlation too low: rho=${rankCorrelation.toFixed(4)} < minRankCorrelation (${distill.simFidelity.minRankCorrelation}) across ${pairs.length} candidates`,
          );
        }
      }
    }

    simFidelitySummary = {
      simTrainScore,
      simCalibScore,
      holdoutScore,
      gap,
      distinctCases,
      identicalTrainCalib,
      rankCorrelation,
    };
  }

  // 7. Isolated two-run SHA-256 reproducibility verification
  let reproducible = null;
  if (verifyReproducibility && distill.verifyReproducibility && distill.command?.length && !staticLeakFailed && canon?.ok) {
    const run1 = await runIsolatedDistillOnce(config, workDir, 1);
    if (!run1.ok) {
      reproducible = false;
      if (run1.error) failures.push(`distill reproducibility: ${run1.error}`);
      for (const err of run1.leakErrors ?? []) failures.push(`distill zero-leak: ${err}`);
    } else {
      const run2 = await runIsolatedDistillOnce(config, workDir, 2);
      if (!run2.ok) {
        reproducible = false;
        if (run2.error) failures.push(`distill reproducibility: ${run2.error}`);
        for (const err of run2.leakErrors ?? []) failures.push(`distill zero-leak: ${err}`);
      } else {
        const vol1 = run1.canon.volatileKeys;
        const vol2 = run2.canon.volatileKeys;
        if (vol1.length > 0 || vol2.length > 0) {
          reproducible = false;
          failures.push(
            `distill reproducibility: isolated run embedded volatile keys (${[...new Set([...vol1, ...vol2])].join(", ")})`,
          );
        } else if (
          run1.canon.rawSha256 !== run2.canon.rawSha256 ||
          run1.canon.canonicalSha256 !== run2.canon.canonicalSha256
        ) {
          reproducible = false;
          failures.push(
            `distill non-deterministic: isolated run 1 (${run1.canon.rawSha256.slice(0, 12)}) !== isolated run 2 (${run2.canon.rawSha256.slice(0, 12)})`,
          );
        } else if (
          run1.canon.rawSha256 !== canon.rawSha256 ||
          run1.canon.canonicalSha256 !== canon.canonicalSha256
        ) {
          reproducible = false;
          failures.push(
            `distill artifact mismatch: committed ${relArtifactPath} (${canon.rawSha256.slice(0, 12)}) !== isolated distillation (${run1.canon.rawSha256.slice(0, 12)}); run \`climb distill\` and commit`,
          );
        } else {
          reproducible = true;
        }
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    warnings,
    summary: {
      artifactPath: relArtifactPath,
      manifestPath: relManifestPath,
      seed: distill.seed,
      rawBytes: canon?.rawBytes ?? null,
      canonicalBytes: canon?.canonicalBytes ?? null,
      sha256: canon?.rawSha256 ?? null,
      canonicalSha256: canon?.canonicalSha256 ?? null,
      entryCount: art?.entryCount ?? canon?.entryCount ?? null,
      p99InferenceUs,
      runtimeLlmTokens,
      endToEndLatencyMs,
      toolCalls,
      reproducible,
      simFidelity: simFidelitySummary,
      warnings,
    },
  };
}
