// Native Capture Adapter for UI Hill-Climb v2:
// Runs a framework-agnostic native capture command (GPUI, SwiftUI, AppKit, Tauri, GTK, Qt,
// mobile simulators, etc.) via a single batch request (`capture-request.json`) -> manifest
// (`capture-manifest.json` or stdout JSON or convention PNG paths) contract.
// Validates every PNG with zero-dep `decodePng`, composites multi-step journey filmstrips,
// normalizes optional Layer-1 UX physics telemetry, evaluates cross-step scroll stability,
// and propagates `runtimeErrors` to Layer-1 gates.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { aggregateJourneyChecks, evaluateScrollStability, MIN_MOBILE_TAP_PX } from "./checks.js";
import { compositeFilmstrip, decodePng, DEFAULT_FILMSTRIP_MAX_WIDTH, downscaleToFit, encodePng } from "./filmstrip.js";

export const NATIVE_REQUEST_VERSION = 1;
export const NATIVE_MANIFEST_VERSION = 1;

const MAX_SAMPLES = 8;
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

function normalizeScroll(raw, where) {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);
  const windowScrollY = raw.windowScrollY === undefined ? 0 : raw.windowScrollY;
  if (typeof windowScrollY !== "number" || !Number.isFinite(windowScrollY)) {
    throw new Error(`${where}.windowScrollY must be a finite number`);
  }
  const rawAnchors = raw.anchors === undefined ? [] : raw.anchors;
  if (!Array.isArray(rawAnchors)) throw new Error(`${where}.anchors must be a list`);
  const anchors = rawAnchors.map((anchor, idx) => {
    if (!isPlainObject(anchor)) throw new Error(`${where}.anchors[${idx}] must be an object`);
    if (typeof anchor.selector !== "string" || !anchor.selector.trim()) {
      throw new Error(`${where}.anchors[${idx}].selector must be a non-empty string`);
    }
    if (typeof anchor.scrollTop !== "number" || !Number.isFinite(anchor.scrollTop)) {
      throw new Error(`${where}.anchors[${idx}].scrollTop must be a finite number`);
    }
    return { selector: anchor.selector, scrollTop: anchor.scrollTop };
  });
  return { windowScrollY, anchors };
}

function mergeCountBuckets(buckets, { includeTested = false } = {}) {
  const merged = { count: 0, samples: [], ...(includeTested ? { tested: false } : {}) };
  for (const item of buckets) {
    if (!item) continue;
    const bucket = item.bucket ?? item;
    const prefix = item.prefix ?? null;
    if (!bucket) continue;
    merged.count += bucket.count ?? 0;
    if (includeTested && bucket.tested) merged.tested = true;
    for (const sample of bucket.samples ?? []) {
      if (merged.samples.length >= MAX_SAMPLES) break;
      merged.samples.push(
        prefix
          ? typeof sample === "string"
            ? `[${prefix}] ${sample}`
            : isPlainObject(sample) && !sample.step
              ? { step: prefix, ...sample }
              : sample
          : sample,
      );
    }
  }
  return merged;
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
  const scroll = normalizeScroll(raw.scroll, `${where}.scroll`);
  if (scroll !== undefined) normalized.scroll = scroll;
  if (raw.url !== undefined && raw.url !== null) normalized.url = String(raw.url);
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
    maxScale: config.capture?.maxScale === undefined ? 1 : config.capture.maxScale,
    shots: reqShots,
  };
  writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
  return { request, requestPath, manifestPath };
}

export function resolveNativeCommand(command, { requestPath, dir, manifestPath, sourceRoot = "" }) {
  const expectsManifestFile = command.some((part) => part.includes("{manifest}"));
  const argv = command.map((part) =>
    part
      .replaceAll("{request}", requestPath)
      .replaceAll("{outDir}", dir)
      .replaceAll("{manifest}", manifestPath)
      .replaceAll("{sourceRoot}", sourceRoot),
  );
  return { argv, expectsManifestFile };
}

function isPathInsideDir(file, dir) {
  const rel = relative(resolve(dir), resolve(file));
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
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

function validateAndNormalizePng(file, label, { maxWidth = null, maxHeight = null, fallbackOut = file, dir = null } = {}) {
  if (!file || !existsSync(file)) {
    return { error: `screenshot file was not written (${file || label})`, file, img: null };
  }
  let img;
  try {
    const buf = readFileSync(file);
    if (!buf.length) return { error: `screenshot file is empty (${file})`, file, img: null };
    img = decodePng(buf);
    if (!(img.width > 0 && img.height > 0)) {
      return { error: `screenshot has zero dimensions (${img.width}x${img.height})`, file, img: null };
    }
  } catch (err) {
    return { error: `invalid PNG for ${label}: ${err.message}`, file, img: null };
  }

  if (maxWidth || maxHeight) {
    const { img: scaledImg, scaled } = downscaleToFit(img, maxWidth, maxHeight);
    if (scaled) {
      const targetFile = dir && !isPathInsideDir(file, dir) ? fallbackOut : file;
      writeFileSync(targetFile, encodePng(scaledImg));
      return { error: null, file: targetFile, img: scaledImg };
    }
  }
  return { error: null, file, img };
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
    return { manifest: parsed, explicit: true };
  }
  if (expectsManifestFile) {
    throw new ErrorClass(`capture.command references {manifest}, but ${manifestPath} was not written`);
  }
  const trimmed = String(stdout ?? "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) && Array.isArray(parsed.shots)) {
        return { manifest: parsed, explicit: true };
      }
    } catch {
      // Ignore non-JSON stdout banners when convention PNG outputs are used.
    }
  }
  return {
    manifest: {
      version: NATIVE_MANIFEST_VERSION,
      shots: reqShots.map((shot) =>
        shot.kind === "journey"
          ? { id: shot.id, steps: shot.steps.map((s) => ({ id: s.id, file: s.out })) }
          : { id: shot.id, file: shot.out },
      ),
    },
    explicit: false,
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

function indexManifestSteps(entrySteps, journeySteps, shotId, ErrorClass) {
  if (entrySteps === undefined || entrySteps === null) return new Map();
  if (!Array.isArray(entrySteps)) {
    throw new ErrorClass(`${shotId}.steps must be a list`);
  }
  const expectedIds = new Set(journeySteps.map((s) => s.id));
  const byId = new Map();
  entrySteps.forEach((step, idx) => {
    if (!isPlainObject(step)) {
      throw new ErrorClass(`${shotId}.steps[${idx}] must be an object`);
    }
    let stepId;
    if (step.id !== undefined) {
      if (typeof step.id !== "string" || !step.id.trim()) {
        throw new ErrorClass(`${shotId}.steps[${idx}].id must be a non-empty string`);
      }
      if (!expectedIds.has(step.id)) {
        throw new ErrorClass(`${shotId}.steps contains unknown step id "${step.id}" (expected: ${[...expectedIds].join(", ")})`);
      }
      stepId = step.id;
    } else {
      if (idx >= journeySteps.length) {
        throw new ErrorClass(`${shotId}.steps has ${entrySteps.length} entries, exceeding ${journeySteps.length} configured steps`);
      }
      stepId = journeySteps[idx].id;
    }
    if (byId.has(stepId)) {
      throw new ErrorClass(`${shotId}.steps lists step "${stepId}" more than once`);
    }
    byId.set(stepId, step);
  });
  for (const stepDef of journeySteps) {
    if (!byId.has(stepDef.id)) {
      throw new ErrorClass(`${shotId}.steps is missing step "${stepDef.id}"`);
    }
  }
  return byId;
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
    sourceRoot: config.rootDir,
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
    const captured = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
    const logBody = [err.message, captured].filter(Boolean).join("\n");
    writeFileSync(logFile, `${logBody}\n`, "utf8");
    throw new ErrorClass(
      `native capture \`${argv.join(" ")}\` did not finish (see ${logFile}): ${err.message}${captured ? `\n${tail(captured)}` : ""}`,
    );
  }
  const combinedLog = [result.stdout, result.stderr].filter(Boolean).join("\n");
  writeFileSync(logFile, combinedLog, "utf8");
  if (result.code !== 0) {
    throw new ErrorClass(
      `native capture \`${argv.join(" ")}\` exited ${result.code ?? "without finishing"} (see ${logFile}): ${tail(combinedLog.trim())}`,
    );
  }

  const { manifest, explicit } = parseManifest(manifestPath, result.stdout, expectsManifestFile, request.shots, ErrorClass);
  const expectedShotIds = new Set(shots.map((s) => s.id));
  const byId = new Map();
  for (const item of manifest.shots) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !item.id) {
      throw new ErrorClass(`native capture manifest contains a shot without a valid string id`);
    }
    if (byId.has(item.id)) {
      throw new ErrorClass(`native capture manifest lists shot "${item.id}" more than once`);
    }
    if (explicit && !expectedShotIds.has(item.id)) {
      throw new ErrorClass(`native capture manifest contains unknown shot id "${item.id}" (expected: ${[...expectedShotIds].join(", ")})`);
    }
    byId.set(item.id, item);
  }
  if (explicit) {
    const missing = shots.filter((s) => !byId.has(s.id)).map((s) => s.id);
    if (missing.length) {
      throw new ErrorClass(`native capture manifest is missing requested shot${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
    }
  }

  const maxScale = config.capture?.maxScale === undefined ? 1 : config.capture.maxScale;
  const records = [];
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const reqShot = request.shots[i];
    const maxW = maxScale !== null ? Math.max(1, Math.round(shot.width * maxScale)) : null;
    const maxH = maxScale !== null ? Math.max(1, Math.round(shot.height * maxScale)) : null;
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
      const manifestStepsById = entryError ? new Map() : indexManifestSteps(entry?.steps, shot.journeySteps, shot.id, ErrorClass);
      const stepRecords = [];
      const stepFiles = [];
      const stepImgs = [];
      let stepError = null;

      for (let idx = 0; idx < shot.journeySteps.length; idx++) {
        const stepDef = shot.journeySteps[idx];
        const reqStep = reqShot.steps[idx];
        const mStep = manifestStepsById.get(stepDef.id) ?? null;
        let file = resolveManifestFile(mStep?.file, dir, reqStep.out, `${shot.id}.steps[${idx}].file`, ErrorClass);
        let checks = null;
        if (!entryError && mStep?.checks !== undefined && mStep?.checks !== null) {
          try {
            checks = normalizeNativeChecks(mStep.checks, `${shot.id}.steps[${idx}].checks`);
          } catch (err) {
            throw new ErrorClass(err.message);
          }
        }
        if (!entryError && !stepError) {
          const normalized = validateAndNormalizePng(file, `${shot.id}/${stepDef.id}`, {
            maxWidth: maxW,
            maxHeight: maxH,
            fallbackOut: reqStep.out,
            dir,
          });
          if (normalized.error) {
            stepError = `step "${stepDef.id}": ${normalized.error}`;
          } else {
            file = normalized.file;
            stepImgs.push(normalized.img);
          }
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
          const filmstripMaxW =
            maxScale !== null ? Math.max(maxW ?? 0, Math.round(DEFAULT_FILMSTRIP_MAX_WIDTH * maxScale)) + 64 : null;
          const explicitNorm = validateAndNormalizePng(explicitOut, shot.id, {
            maxWidth: filmstripMaxW,
            maxHeight: null,
            fallbackOut: reqShot.out,
            dir,
          });
          if (explicitNorm.error) {
            error = explicitNorm.error;
          } else {
            out = explicitNorm.file;
          }
        } else {
          try {
            compositeFilmstrip(stepFiles, out, { panels: stepImgs });
          } catch (err) {
            error = `filmstrip compositing failed: ${err.message}`;
          }
        }
      }

      let checks = null;
      if (!error) {
        let entryChecks = null;
        let entryFocusRing = null;
        let entryEscRestore = null;
        try {
          if (entry?.checks !== undefined && entry?.checks !== null) {
            entryChecks = normalizeNativeChecks(entry.checks, `${shot.id}.checks`);
          }
          if (entry?.focusRing !== undefined && entry?.focusRing !== null) {
            entryFocusRing = normalizeCountBucket(entry.focusRing, `${shot.id}.focusRing`, { tested: false });
          }
          if (entry?.escRestore !== undefined && entry?.escRestore !== null) {
            entryEscRestore = normalizeCountBucket(entry.escRestore, `${shot.id}.escRestore`, { tested: false });
          }
        } catch (err) {
          throw new ErrorClass(err.message);
        }

        const autoScrollAnchor = evaluateScrollStability(stepRecords, shot.journeySteps);
        const mergedScrollAnchor = mergeCountBuckets([
          autoScrollAnchor,
          ...stepRecords.map((s) => ({ bucket: s.checks?.scrollAnchor, prefix: s.id })),
          entryChecks?.scrollAnchor,
        ]);
        const mergedFocusRing = mergeCountBuckets(
          [
            ...stepRecords.map((s) => ({ bucket: s.checks?.focusRing, prefix: s.id })),
            entryChecks?.focusRing,
            entryFocusRing,
          ],
          { includeTested: true },
        );
        const mergedEscRestore = mergeCountBuckets(
          [
            ...stepRecords.map((s) => ({ bucket: s.checks?.escRestore, prefix: s.id })),
            entryChecks?.escRestore,
            entryEscRestore,
          ],
          { includeTested: true },
        );

        if (hasAnyChecks(stepRecords, entryChecks, mergedScrollAnchor, mergedFocusRing, mergedEscRestore)) {
          if (entryChecks && !stepRecords.some((s) => Boolean(s.checks))) {
            checks = {
              ...entryChecks,
              scrollAnchor: mergedScrollAnchor,
              focusRing: mergedFocusRing,
              escRestore: mergedEscRestore,
            };
          } else {
            const toAggregate = entryChecks
              ? [...stepRecords, { id: "journey", label: "journey", checks: entryChecks }]
              : stepRecords;
            checks = aggregateJourneyChecks(toAggregate, mergedScrollAnchor, mergedFocusRing, mergedEscRestore);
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
      let file = resolveManifestFile(entry?.file, dir, reqShot.out, `${shot.id}.file`, ErrorClass);
      let error = entryError;
      if (!error) {
        const normalized = validateAndNormalizePng(file, shot.id, {
          maxWidth: maxW,
          maxHeight: maxH,
          fallbackOut: reqShot.out,
          dir,
        });
        error = normalized.error;
        file = normalized.file;
      }
      let checks = null;
      if (!error) {
        let entryChecks = null;
        let entryFocusRing = null;
        let entryEscRestore = null;
        try {
          if (entry?.checks !== undefined && entry?.checks !== null) {
            entryChecks = normalizeNativeChecks(entry.checks, `${shot.id}.checks`);
          }
          if (entry?.focusRing !== undefined && entry?.focusRing !== null) {
            entryFocusRing = normalizeCountBucket(entry.focusRing, `${shot.id}.focusRing`, { tested: false });
          }
          if (entry?.escRestore !== undefined && entry?.escRestore !== null) {
            entryEscRestore = normalizeCountBucket(entry.escRestore, `${shot.id}.escRestore`, { tested: false });
          }
        } catch (err) {
          throw new ErrorClass(err.message);
        }

        if (entryChecks || entryFocusRing || entryEscRestore) {
          const baseChecks = entryChecks ?? normalizeNativeChecks({}, `${shot.id}.checks`);
          checks = {
            ...baseChecks,
            focusRing: mergeCountBuckets([baseChecks.focusRing, entryFocusRing], { includeTested: true }),
            escRestore: mergeCountBuckets([baseChecks.escRestore, entryEscRestore], { includeTested: true }),
          };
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
