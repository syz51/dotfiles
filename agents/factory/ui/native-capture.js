// Native Capture Adapter for UI Hill-Climb v2:
// Runs a framework-agnostic native capture command (GPUI, SwiftUI, AppKit, Tauri, GTK, Qt,
// mobile simulators, etc.) via a single batch request (`capture-request.json`) -> manifest
// (`capture-manifest.json` or stdout JSON or convention PNG paths) contract.
// Validates every PNG with zero-dep `decodePng`, composites multi-step journey filmstrips,
// normalizes optional Layer-1 UX physics telemetry, evaluates cross-step scroll stability,
// and propagates `runtimeErrors` to Layer-1 gates.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { aggregateJourneyChecks, evaluateScrollStability, MIN_MOBILE_TAP_PX } from "./checks.js";
import { compositeFilmstrip, decodePng } from "./filmstrip.js";

export const NATIVE_REQUEST_VERSION = 1;
export const NATIVE_MANIFEST_VERSION = 1;

const tail = (value, size = 1500) => (value.length > size ? `…${value.slice(-size)}` : value);

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function normalizeCountBucket(raw, where, defaults = {}) {
  if (raw === undefined || raw === null) return { count: 0, samples: [], ...defaults };
  if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);
  const samples = raw.samples === undefined ? [] : Array.isArray(raw.samples) ? raw.samples : null;
  if (!samples) throw new Error(`${where}.samples must be a list`);
  const count = raw.count === undefined ? samples.length : raw.count;
  if (!Number.isInteger(count) || count < 0) throw new Error(`${where}.count must be a non-negative integer`);
  return { ...defaults, ...raw, count, samples };
}

// Normalizes and validates optional Layer-1 UX physics checks emitted by a native harness
// into the exact shape consumed by checks.js / gates.js / report.js.
export function normalizeNativeChecks(raw, where = "checks") {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);

  const overflowX = raw.overflowX === undefined ? false : raw.overflowX;
  if (typeof overflowX !== "boolean") throw new Error(`${where}.overflowX must be a boolean`);
  const overflowDeltaPx = raw.overflowDeltaPx === undefined ? 0 : raw.overflowDeltaPx;
  if (typeof overflowDeltaPx !== "number" || !Number.isFinite(overflowDeltaPx) || overflowDeltaPx < 0) {
    throw new Error(`${where}.overflowDeltaPx must be a non-negative number`);
  }

  let missingAlt;
  if (raw.missingAlt === undefined || raw.missingAlt === null) {
    missingAlt = { count: 0, samples: [] };
  } else if (typeof raw.missingAlt === "number") {
    if (!Number.isInteger(raw.missingAlt) || raw.missingAlt < 0) {
      throw new Error(`${where}.missingAlt must be a non-negative integer or { count, samples }`);
    }
    missingAlt = { count: raw.missingAlt, samples: [] };
  } else {
    missingAlt = normalizeCountBucket(raw.missingAlt, `${where}.missingAlt`);
  }

  let cls;
  if (raw.cls !== undefined && raw.cls !== null) {
    if (!isPlainObject(raw.cls)) throw new Error(`${where}.cls must be an object`);
    const value = raw.cls.value === undefined ? 0 : raw.cls.value;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${where}.cls.value must be a non-negative number`);
    }
    const count = raw.cls.count === undefined ? (value > 0 ? 1 : 0) : raw.cls.count;
    if (!Number.isInteger(count) || count < 0) throw new Error(`${where}.cls.count must be a non-negative integer`);
    cls = { value, count };
  }

  const normalized = {
    overflowX,
    overflowDeltaPx,
    contrast: normalizeCountBucket(raw.contrast, `${where}.contrast`, { unknown: 0, checked: 0 }),
    unlabeled: normalizeCountBucket(raw.unlabeled, `${where}.unlabeled`),
    targets: normalizeCountBucket(raw.targets, `${where}.targets`, { minPx: MIN_MOBILE_TAP_PX }),
    missingAlt,
    clippedText: normalizeCountBucket(raw.clippedText, `${where}.clippedText`),
    clippedOverlays: normalizeCountBucket(raw.clippedOverlays, `${where}.clippedOverlays`),
    overlappingSiblings: normalizeCountBucket(raw.overlappingSiblings, `${where}.overlappingSiblings`),
    proseMeasure: normalizeCountBucket(raw.proseMeasure, `${where}.proseMeasure`, { checked: 0 }),
    scrollAnchor: normalizeCountBucket(raw.scrollAnchor, `${where}.scrollAnchor`),
    focusRing: normalizeCountBucket(raw.focusRing, `${where}.focusRing`, { tested: false }),
    escRestore: normalizeCountBucket(raw.escRestore, `${where}.escRestore`, { tested: false }),
  };
  if (cls !== undefined) normalized.cls = cls;
  if (raw.scroll !== undefined) {
    if (!isPlainObject(raw.scroll)) throw new Error(`${where}.scroll must be an object`);
    normalized.scroll = raw.scroll;
  }
  if (raw.url !== undefined) normalized.url = String(raw.url);
  return normalized;
}

function viewportNameOf(view) {
  const at = typeof view === "string" ? view.lastIndexOf("-") : -1;
  return at > 0 ? view.slice(0, at) : "default";
}

// Writes `capture-request.json` and pre-creates output/step directories so native capture
// harnesses have deterministic target paths for every screen and journey step.
export function buildNativeRequest(config, shots, { root, dir }) {
  mkdirSync(dir, { recursive: true });
  const requestPath = join(dir, "capture-request.json");
  const manifestPath = join(dir, "capture-manifest.json");

  const reqShots = shots.map((shot) => {
    const out = join(dir, `${shot.id}.png`);
    const base = {
      id: shot.id,
      kind: shot.kind,
      targetId: shot.targetId,
      title: shot.title,
      scene: shot.scene ?? shot.targetId,
      params: shot.params ?? {},
      view: shot.view,
      viewport: viewportNameOf(shot.view),
      scheme: shot.scheme,
      width: shot.width,
      height: shot.height,
      narrow: Boolean(shot.narrow),
      out,
    };
    if (shot.kind === "journey") {
      const stepDir = join(dir, `${shot.id}.steps`);
      mkdirSync(stepDir, { recursive: true });
      return {
        ...base,
        steps: shot.journeySteps.map((step, idx) => ({
          id: step.id,
          label: step.label,
          params: step.params ?? {},
          allowScrollShift: Boolean(step.allowScrollShift),
          out: join(stepDir, `${String(idx + 1).padStart(2, "0")}-${step.id}.png`),
        })),
      };
    }
    return base;
  });

  const request = {
    version: NATIVE_REQUEST_VERSION,
    project: config.name,
    root,
    sourceRoot: config.rootDir,
    outDir: dir,
    manifest: manifestPath,
    settleMs: config.settleMs,
    shots: reqShots,
  };
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
  return { request, requestPath, manifestPath };
}

export function resolveNativeCommand(command, { requestPath, dir, manifestPath }) {
  const expectsManifestFile = command.some((part) => part.includes("{manifest}"));
  const argv = command.map((part) =>
    part
      .replaceAll("{request}", requestPath)
      .replaceAll("{outDir}", dir)
      .replaceAll("{manifest}", manifestPath),
  );
  return { argv, expectsManifestFile };
}

export function validatePngFile(file, label) {
  if (!file || !existsSync(file)) return `screenshot file was not written (${file || label})`;
  try {
    const buf = readFileSync(file);
    if (!buf.length) return `screenshot file is empty (${file})`;
    const img = decodePng(buf);
    if (!(img.width > 0 && img.height > 0)) return `screenshot has zero dimensions (${img.width}x${img.height})`;
    return null;
  } catch (err) {
    return `invalid PNG for ${label}: ${err.message}`;
  }
}

function parseManifest(manifestPath, stdout, expectsManifestFile, reqShots, ErrorClass) {
  if (existsSync(manifestPath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (err) {
      throw new ErrorClass(`native capture manifest ${manifestPath} is not valid JSON: ${err.message}`);
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.shots)) {
      throw new ErrorClass(`native capture manifest ${manifestPath} must hold { shots: [...] }`);
    }
    return parsed;
  }
  if (expectsManifestFile) {
    throw new ErrorClass(`capture.command references {manifest}, but ${manifestPath} was not written`);
  }
  const trimmed = String(stdout ?? "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) && Array.isArray(parsed.shots)) return parsed;
    } catch {
      // Ignore non-JSON stdout banners when convention PNG outputs are used.
    }
  }
  return {
    version: NATIVE_MANIFEST_VERSION,
    shots: reqShots.map((shot) =>
      shot.kind === "journey"
        ? { id: shot.id, steps: shot.steps.map((s) => ({ id: s.id, file: s.out })) }
        : { id: shot.id, file: shot.out },
    ),
  };
}

function parseRuntimeErrors(value, where, ErrorClass) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ErrorClass(`${where} must be a list of strings`);
  }
  return value;
}

function resolveManifestFile(value, dir, fallback, where, ErrorClass) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string" || !value.trim()) {
    throw new ErrorClass(`${where} must be a non-empty file path string`);
  }
  return resolve(dir, value);
}

function matchManifestStep(entrySteps, stepDef, idx) {
  if (!Array.isArray(entrySteps)) return null;
  const byId = entrySteps.find((s) => isPlainObject(s) && s.id === stepDef.id);
  if (byId) return byId;
  const positional = entrySteps[idx];
  return isPlainObject(positional) && positional.id === undefined ? positional : null;
}

function hasAnyChecks(stepRecords, entryChecks, scrollAnchor, focusRing, escRestore) {
  return (
    Boolean(entryChecks) ||
    stepRecords.some((s) => Boolean(s.checks)) ||
    (scrollAnchor?.count ?? 0) > 0 ||
    (focusRing?.count ?? 0) > 0 ||
    (escRestore?.count ?? 0) > 0 ||
    Boolean(focusRing?.tested) ||
    Boolean(escRestore?.tested)
  );
}

export async function captureNative(config, root, shots, { dir, ErrorClass = Error }) {
  const { request, requestPath, manifestPath } = buildNativeRequest(config, shots, { root, dir });
  const { argv, expectsManifestFile } = resolveNativeCommand(config.capture.command, {
    requestPath,
    dir,
    manifestPath,
  });
  const logFile = join(dir, "capture.log");
  const env = {
    ...childEnv(process.env),
    ...(config.capture.env ?? {}),
    UI_CLIMB_REQUEST: requestPath,
    UI_CLIMB_OUT_DIR: dir,
    UI_CLIMB_MANIFEST: manifestPath,
    UI_CLIMB_ROOT: root,
    UI_CLIMB_SOURCE_ROOT: config.rootDir,
  };

  let result;
  try {
    result = await runProcess(argv, { cwd: root, env, timeout: config.capture.timeoutMs });
  } catch (err) {
    writeFileSync(logFile, `${err.message}\n`, "utf8");
    throw new ErrorClass(`native capture \`${argv.join(" ")}\` did not finish: ${err.message}`);
  }
  const combinedLog = [result.stdout, result.stderr].filter(Boolean).join("\n");
  writeFileSync(logFile, combinedLog, "utf8");
  if (result.code !== 0) {
    throw new ErrorClass(
      `native capture \`${argv.join(" ")}\` exited ${result.code ?? "without finishing"} (see ${logFile}): ${tail(combinedLog.trim())}`,
    );
  }

  const manifest = parseManifest(manifestPath, result.stdout, expectsManifestFile, request.shots, ErrorClass);
  const byId = new Map();
  for (const item of manifest.shots) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !item.id) {
      throw new ErrorClass(`native capture manifest contains a shot without a valid string id`);
    }
    if (byId.has(item.id)) {
      throw new ErrorClass(`native capture manifest lists shot "${item.id}" more than once`);
    }
    byId.set(item.id, item);
  }

  const records = [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const reqShot = request.shots[i];
    const entry = byId.get(shot.id) ?? null;
    const runtimeErrors = parseRuntimeErrors(entry?.runtimeErrors, `${shot.id}.runtimeErrors`, ErrorClass);
    const pageErrors = parseRuntimeErrors(entry?.pageErrors, `${shot.id}.pageErrors`, ErrorClass);
    const consoleErrors = parseRuntimeErrors(entry?.consoleErrors, `${shot.id}.consoleErrors`, ErrorClass);
    const failedRequests = parseRuntimeErrors(entry?.failedRequests, `${shot.id}.failedRequests`, ErrorClass);

    let entryError = null;
    if (entry?.error !== undefined && entry?.error !== null) {
      if (typeof entry.error !== "string" || !entry.error.trim()) {
        throw new ErrorClass(`${shot.id}.error must be null or a non-empty string`);
      }
      entryError = entry.error.trim();
    }

    if (shot.kind === "journey") {
      const stepRecords = [];
      const stepFiles = [];
      let stepError = null;

      for (let idx = 0; idx < shot.journeySteps.length; idx++) {
        const stepDef = shot.journeySteps[idx];
        const reqStep = reqShot.steps[idx];
        const mStep = matchManifestStep(entry?.steps, stepDef, idx);
        const file = resolveManifestFile(mStep?.file, dir, reqStep.out, `${shot.id}.steps[${idx}].file`, ErrorClass);
        let checks = null;
        if (!entryError && mStep?.checks !== undefined && mStep?.checks !== null) {
          try {
            checks = normalizeNativeChecks(mStep.checks, `${shot.id}.steps[${idx}].checks`);
          } catch (err) {
            throw new ErrorClass(err.message);
          }
        }
        if (!entryError && !stepError) {
          const pngErr = validatePngFile(file, `${shot.id}/${stepDef.id}`);
          if (pngErr) stepError = `step "${stepDef.id}": ${pngErr}`;
        }
        stepFiles.push(file);
        stepRecords.push({
          id: stepDef.id,
          label: stepDef.label,
          file,
          checks,
        });
      }

      let out = reqShot.out;
      let error = entryError ?? stepError;
      if (!error) {
        if (entry?.file !== undefined && entry?.file !== null) {
          const explicitOut = resolveManifestFile(entry.file, dir, reqShot.out, `${shot.id}.file`, ErrorClass);
          const explicitErr = validatePngFile(explicitOut, shot.id);
          if (explicitErr) {
            error = explicitErr;
          } else {
            out = explicitOut;
          }
        } else {
          try {
            compositeFilmstrip(stepFiles, out);
          } catch (err) {
            error = `filmstrip compositing failed: ${err.message}`;
          }
        }
      }

      let checks = null;
      if (!error) {
        let entryChecks = null;
        let focusRing = { tested: false, count: 0, samples: [] };
        let escRestore = { tested: false, count: 0, samples: [] };
        try {
          if (entry?.checks !== undefined && entry?.checks !== null) {
            entryChecks = normalizeNativeChecks(entry.checks, `${shot.id}.checks`);
          }
          if (entry?.focusRing !== undefined && entry?.focusRing !== null) {
            focusRing = normalizeCountBucket(entry.focusRing, `${shot.id}.focusRing`, { tested: false });
          } else if (entryChecks?.focusRing) {
            focusRing = entryChecks.focusRing;
          }
          if (entry?.escRestore !== undefined && entry?.escRestore !== null) {
            escRestore = normalizeCountBucket(entry.escRestore, `${shot.id}.escRestore`, { tested: false });
          } else if (entryChecks?.escRestore) {
            escRestore = entryChecks.escRestore;
          }
        } catch (err) {
          throw new ErrorClass(err.message);
        }

        const scrollAnchor = evaluateScrollStability(stepRecords, shot.journeySteps);
        if (hasAnyChecks(stepRecords, entryChecks, scrollAnchor, focusRing, escRestore)) {
          if (entryChecks && !stepRecords.some((s) => Boolean(s.checks))) {
            checks = {
              ...entryChecks,
              scrollAnchor: scrollAnchor.count > 0 ? scrollAnchor : entryChecks.scrollAnchor,
              focusRing,
              escRestore,
            };
          } else {
            const toAggregate = entryChecks
              ? [...stepRecords, { id: "journey", label: "journey", checks: entryChecks }]
              : stepRecords;
            const mergedScroll =
              entryChecks?.scrollAnchor?.count > 0
                ? {
                    count: scrollAnchor.count + entryChecks.scrollAnchor.count,
                    samples: [...scrollAnchor.samples, ...entryChecks.scrollAnchor.samples],
                  }
                : scrollAnchor;
            checks = aggregateJourneyChecks(toAggregate, mergedScroll, focusRing, escRestore);
            if (!toAggregate.some((s) => s.checks?.cls !== undefined)) {
              delete checks.cls;
            }
          }
        }
      }

      records.push({
        id: shot.id,
        kind: "journey",
        file: out,
        error,
        status: null,
        checks,
        steps: stepRecords,
        runtimeErrors,
        pageErrors,
        consoleErrors,
        failedRequests,
      });
    } else {
      const file = resolveManifestFile(entry?.file, dir, reqShot.out, `${shot.id}.file`, ErrorClass);
      const error = entryError ?? validatePngFile(file, shot.id);
      let checks = null;
      if (!error && entry?.checks !== undefined && entry?.checks !== null) {
        try {
          checks = normalizeNativeChecks(entry.checks, `${shot.id}.checks`);
        } catch (err) {
          throw new ErrorClass(err.message);
        }
      }
      records.push({
        id: shot.id,
        kind: "screen",
        file,
        error,
        status: null,
        checks,
        runtimeErrors,
        pageErrors,
        consoleErrors,
        failedRequests,
      });
    }
  }

  return records;
}
