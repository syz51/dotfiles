// Exact `climb.request/1` -> `climb.round/1` custom adapter contract + environmentFingerprint lock.
// Executes domain adapters (game-sim, kb-eval, kb-bench, canvas-perf, etc.) as pure
// deterministic evaluators without ever spawning inner coding agents.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { canonicalJson } from "./config.js";

export const CLIMB_REQUEST_SCHEMA = "climb.request/1";
export const CLIMB_ROUND_SCHEMA = "climb.round/1";
export const VALID_TEXT_CASE_KINDS = new Set(["bad", "guard", "control"]);

export class AdapterError extends Error {}

const tail = (value, size = 1500) => (value.length > size ? `…${value.slice(-size)}` : value);
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const codepointLen = (value) => [...String(value ?? "")].length;

function resolveAssetPath(rawPath, outDir, workDir) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  if (isAbsolute(rawPath)) return rawPath;
  const fromOut = resolve(outDir, rawPath);
  if (existsSync(fromOut)) return fromOut;
  if (workDir) {
    const fromWork = resolve(workDir, rawPath);
    if (existsSync(fromWork)) return fromWork;
  }
  return fromOut;
}

function sha256IfExists(file) {
  if (!file || !existsSync(file)) return null;
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function buildClimbRequest(
  config,
  {
    runId,
    roundId,
    role = "candidate",
    rev = "HEAD",
    commit,
    dirty = false,
    workDir,
    sourceRoot = config.rootDir,
    outDir,
    champion = null,
    baseline = null,
    checkpointDir = null,
    onlyTargets = [],
    params = {},
  },
) {
  mkdirSync(outDir, { recursive: true });
  const requestPath = join(outDir, "climb-request.json");
  const resultPath = join(outDir, "climb-round.json");
  const request = {
    schema: CLIMB_REQUEST_SCHEMA,
    runId,
    roundId,
    role,
    rev,
    commit,
    dirty: Boolean(dirty),
    workDir,
    sourceRoot,
    champion: champion
      ? {
          roundId: champion.roundId ?? (champion.round === null ? "baseline" : `round-${champion.round}`),
          commit: champion.commit ?? champion.sha ?? "",
          resultPath: champion.resultPath ?? null,
        }
      : null,
    baseline: baseline
      ? {
          commit: baseline.commit ?? baseline.sha ?? "",
          resultPath: baseline.resultPath ?? null,
        }
      : null,
    checkpointDir,
    onlyTargets: Array.isArray(onlyTargets) ? onlyTargets : [],
    params: isPlainObject(params) ? params : {},
  };
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
  return { request, requestPath, resultPath };
}

export function resolveAdapterCommand(command, { requestPath, outDir, resultPath }) {
  const expectsResultFile = command.some((part) => part.includes("{result}"));
  const argv = command.map((part) =>
    part
      .replaceAll("{request}", requestPath)
      .replaceAll("{outDir}", outDir)
      .replaceAll("{result}", resultPath),
  );
  return { argv, expectsResultFile };
}

export function validateClimbRound(raw, { outDir = process.cwd(), workDir = null, where = "climb.round/1" } = {}) {
  if (!isPlainObject(raw)) throw new AdapterError(`${where}: must be a JSON object`);
  if (raw.schema !== CLIMB_ROUND_SCHEMA) {
    throw new AdapterError(`${where}: schema must be "${CLIMB_ROUND_SCHEMA}" (got ${JSON.stringify(raw.schema)})`);
  }

  const environmentFingerprint =
    raw.environmentFingerprint === undefined || raw.environmentFingerprint === null
      ? null
      : isPlainObject(raw.environmentFingerprint)
        ? raw.environmentFingerprint
        : (() => {
            throw new AdapterError(`${where}.environmentFingerprint must be an object`);
          })();

  const rawL0 = raw.layer0 ?? { ok: true, defects: [], metrics: {} };
  if (!isPlainObject(rawL0)) throw new AdapterError(`${where}.layer0 must be an object`);
  const layer0 = {
    ok: rawL0.ok === undefined ? true : Boolean(rawL0.ok),
    defects: Array.isArray(rawL0.defects) ? rawL0.defects.map(String) : [],
    metrics: isPlainObject(rawL0.metrics) ? rawL0.metrics : {},
  };

  const rawL1 = raw.layer1 ?? { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} };
  if (!isPlainObject(rawL1)) throw new AdapterError(`${where}.layer1 must be an object`);
  const l1Defects = Array.isArray(rawL1.defects) ? rawL1.defects.map(String) : [];
  const l1RuntimeErrors = Array.isArray(rawL1.runtimeErrors) ? rawL1.runtimeErrors.map(String) : [];
  const physicsDefectCount =
    typeof rawL1.physicsDefectCount === "number" && Number.isFinite(rawL1.physicsDefectCount)
      ? Math.max(0, Math.round(rawL1.physicsDefectCount))
      : l1Defects.length;
  const layer1 = {
    ok: rawL1.ok === undefined ? l1Defects.length === 0 && l1RuntimeErrors.length === 0 : Boolean(rawL1.ok),
    defects: l1Defects,
    runtimeErrors: l1RuntimeErrors,
    physicsDefectCount,
    metrics: isPlainObject(rawL1.metrics) ? rawL1.metrics : {},
  };

  let metric = null;
  if (raw.metric !== undefined && raw.metric !== null) {
    if (!isPlainObject(raw.metric)) throw new AdapterError(`${where}.metric must be an object`);
    let primary = null;
    if (raw.metric.primary !== undefined && raw.metric.primary !== null) {
      if (!isPlainObject(raw.metric.primary)) throw new AdapterError(`${where}.metric.primary must be an object`);
      if (typeof raw.metric.primary.value !== "number" || !Number.isFinite(raw.metric.primary.value)) {
        throw new AdapterError(`${where}.metric.primary.value must be a finite number`);
      }
      primary = {
        name: typeof raw.metric.primary.name === "string" && raw.metric.primary.name.trim() ? raw.metric.primary.name.trim() : "primary_score",
        value: raw.metric.primary.value,
        ...(raw.metric.primary.direction === "higher" || raw.metric.primary.direction === "lower"
          ? { direction: raw.metric.primary.direction }
          : {}),
        ...(typeof raw.metric.primary.noiseBand === "number" && Number.isFinite(raw.metric.primary.noiseBand) && raw.metric.primary.noiseBand >= 0
          ? { noiseBand: raw.metric.primary.noiseBand }
          : {}),
      };
    }
    const failedGates = Array.isArray(raw.metric.failedGates) ? raw.metric.failedGates.map(String) : [];
    const hardGatesOk = raw.metric.hardGatesOk === undefined ? failedGates.length === 0 : Boolean(raw.metric.hardGatesOk);
    metric = {
      primary,
      secondary: isPlainObject(raw.metric.secondary) ? raw.metric.secondary : {},
      hardGatesOk,
      failedGates,
    };
  }

  let blindBundle = { kind: "none", referenceAssets: [], assets: [], telemetry: {}, textCases: [] };
  if (raw.blindBundle !== undefined && raw.blindBundle !== null) {
    if (!isPlainObject(raw.blindBundle)) throw new AdapterError(`${where}.blindBundle must be an object`);
    const kind = raw.blindBundle.kind ?? "none";
    if (!["visual", "text", "none"].includes(kind)) {
      throw new AdapterError(`${where}.blindBundle.kind must be "visual", "text", or "none"`);
    }
    const mapAsset = (item, idx, listName) => {
      if (!isPlainObject(item)) throw new AdapterError(`${where}.blindBundle.${listName}[${idx}] must be an object`);
      const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `${listName}-${idx}`;
      const rawPath = item.path ?? item.file;
      const file = resolveAssetPath(rawPath, outDir, workDir);
      if (!file) throw new AdapterError(`${where}.blindBundle.${listName}[${idx}] requires a path`);
      return {
        id,
        kind: "screen",
        title: typeof item.label === "string" && item.label.trim() ? item.label.trim() : id,
        label: typeof item.label === "string" ? item.label : id,
        path: file,
        file,
        sha256: typeof item.sha256 === "string" && item.sha256.trim() ? item.sha256.trim() : sha256IfExists(file),
        role: typeof item.role === "string" ? item.role : listName === "referenceAssets" ? "reference" : "candidate",
        view: typeof item.view === "string" ? item.view : "desktop-light",
        width: typeof item.width === "number" ? item.width : 1280,
        height: typeof item.height === "number" ? item.height : 800,
        scheme: item.scheme === "dark" ? "dark" : "light",
      };
    };
    const referenceAssets = Array.isArray(raw.blindBundle.referenceAssets)
      ? raw.blindBundle.referenceAssets.map((a, i) => mapAsset(a, i, "referenceAssets"))
      : [];
    const assets = Array.isArray(raw.blindBundle.assets)
      ? raw.blindBundle.assets.map((a, i) => mapAsset(a, i, "assets"))
      : [];
    const textCases = Array.isArray(raw.blindBundle.textCases)
      ? raw.blindBundle.textCases.map((tc, idx) => {
          if (!isPlainObject(tc)) throw new AdapterError(`${where}.blindBundle.textCases[${idx}] must be an object`);
          const caseId = typeof tc.caseId === "string" && tc.caseId.trim() ? tc.caseId.trim() : null;
          if (!caseId) throw new AdapterError(`${where}.blindBundle.textCases[${idx}].caseId must be a non-empty string`);
          const tcKind = tc.kind ?? "bad";
          if (!VALID_TEXT_CASE_KINDS.has(tcKind)) {
            throw new AdapterError(`${where}.blindBundle.textCases[${idx}].kind must be "bad", "guard", or "control"`);
          }
          const output = typeof tc.output === "string" ? tc.output : String(tc.output ?? "");
          return {
            caseId,
            kind: tcKind,
            prompt: typeof tc.prompt === "string" ? tc.prompt : "",
            output,
            codepointLen:
              typeof tc.codepointLen === "number" && Number.isInteger(tc.codepointLen) && tc.codepointLen >= 0
                ? tc.codepointLen
                : codepointLen(output),
            hardPass: tc.hardPass === undefined ? true : Boolean(tc.hardPass),
            deterministicNotes: Array.isArray(tc.deterministicNotes) ? tc.deterministicNotes.map(String) : [],
          };
        })
      : [];
    blindBundle = {
      kind,
      referenceAssets,
      assets,
      telemetry: isPlainObject(raw.blindBundle.telemetry) ? raw.blindBundle.telemetry : {},
      textCases,
    };
  }

  const checkpoint = isPlainObject(raw.checkpoint)
    ? {
        fingerprint: typeof raw.checkpoint.fingerprint === "string" ? raw.checkpoint.fingerprint : null,
        path: typeof raw.checkpoint.path === "string" ? resolveAssetPath(raw.checkpoint.path, outDir, workDir) : null,
      }
    : null;

  const artifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts
        .filter(isPlainObject)
        .map((a) => ({
          label: typeof a.label === "string" ? a.label : "artifact",
          path: resolveAssetPath(a.path, outDir, workDir) ?? a.path,
        }))
    : [];

  return {
    schema: CLIMB_ROUND_SCHEMA,
    commit: typeof raw.commit === "string" ? raw.commit : "",
    dirty: Boolean(raw.dirty),
    environmentFingerprint,
    layer0,
    layer1,
    metric,
    blindBundle,
    checkpoint,
    artifacts,
  };
}

export function compareEnvFingerprints(baselineFp, candidateFp) {
  if (!baselineFp && !candidateFp) return { ok: true, diffs: [] };
  if (!baselineFp || !candidateFp) {
    return {
      ok: false,
      diffs: [`environmentFingerprint presence mismatch (baseline=${Boolean(baselineFp)}, candidate=${Boolean(candidateFp)})`],
    };
  }
  const keys = [...new Set([...Object.keys(baselineFp), ...Object.keys(candidateFp)])].sort();
  const diffs = [];
  for (const key of keys) {
    const a = canonicalJson(baselineFp[key]);
    const b = canonicalJson(candidateFp[key]);
    if (a !== b) {
      diffs.push(`${key}: baseline=${a} vs candidate=${b}`);
    }
  }
  return { ok: diffs.length === 0, diffs };
}

export async function runCustomAdapter(config, opts) {
  const { request, requestPath, resultPath } = buildClimbRequest(config, opts);
  const { argv, expectsResultFile } = resolveAdapterCommand(config.adapter.command, {
    requestPath,
    outDir: opts.outDir,
    resultPath,
  });
  const logFile = join(opts.outDir, "adapter.log");
  const env = {
    ...childEnv(process.env),
    ...(config.adapter.env ?? {}),
    CLIMB_REQUEST: requestPath,
    CLIMB_OUT_DIR: opts.outDir,
    CLIMB_RESULT: resultPath,
    CLIMB_ROOT: opts.workDir,
    CLIMB_SOURCE_ROOT: opts.sourceRoot ?? config.rootDir,
  };

  let proc;
  try {
    proc = await runProcess(argv, { cwd: opts.workDir, env, timeout: config.adapter.timeoutMs });
  } catch (err) {
    const captured = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
    writeFileSync(logFile, `${[err.message, captured].filter(Boolean).join("\n")}\n`, "utf8");
    throw new AdapterError(
      `adapter \`${argv.join(" ")}\` did not finish (see ${logFile}): ${err.message}${captured ? `\n${tail(captured)}` : ""}`,
    );
  }
  const combinedLog = [proc.stdout, proc.stderr].filter(Boolean).join("\n");
  writeFileSync(logFile, combinedLog, "utf8");
  if (proc.code !== 0) {
    throw new AdapterError(
      `adapter \`${argv.join(" ")}\` exited ${proc.code ?? "without finishing"} (see ${logFile}): ${tail(combinedLog.trim())}`,
    );
  }

  let parsed = null;
  if (existsSync(resultPath)) {
    try {
      parsed = JSON.parse(readFileSync(resultPath, "utf8"));
    } catch (err) {
      throw new AdapterError(`adapter result ${resultPath} is not valid JSON: ${err.message}`);
    }
  } else if (!expectsResultFile) {
    const trimmed = String(proc.stdout ?? "").trim();
    if (trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed);
        writeFileSync(resultPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      } catch (err) {
        throw new AdapterError(`adapter stdout is not valid JSON: ${err.message}`);
      }
    }
  }
  if (!parsed) {
    throw new AdapterError(`adapter did not write ${resultPath}`);
  }
  const round = validateClimbRound(parsed, { outDir: opts.outDir, workDir: opts.workDir, where: resultPath });
  return { request, requestPath, resultPath, round };
}
