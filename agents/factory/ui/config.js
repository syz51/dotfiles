// UI Hill-Climb v2 configuration: a JSON file in the project pointing to ui-brief.md,
// screens, multi-step journeys, binary screen-job assertions (jobChecks), and the judge.
// Relative paths resolve from the config file's directory. Validated once at the boundary.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { splitFillArg } from "../../skills/headless-browser/scripts/browse.ts";

// Steps a screen or journey step runs via headless-browser flags.
export const STEP_FLAGS = {
  click: "--click",
  hover: "--hover",
  fill: "--fill",
  press: "--press",
  scroll: "--scroll",
  wait: "--wait",
  waitFor: "--wait-for",
  goto: "--goto",
};
const NUMERIC_STEPS = new Set(["scroll", "wait"]);

// Viewports narrower than this are treated as mobile layouts (>= 40px tap targets).
export const NARROW_WIDTH = 600;
// Images in one pairwise judge call (2 versions: Champion + Candidate).
export const MAX_IMAGES = 90;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEFAULT_VIEWPORTS = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };
const DEFAULT_JUDGE = { model: "gemini-4-neon", effort: "high" };

export class ConfigError extends Error {}

const fail = (file, message) => {
  throw new ConfigError(`${file}: ${message}`);
};

function argvList(file, value, where) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((argv) => Array.isArray(argv) && argv.length && argv.every((part) => typeof part === "string" && part)))
    fail(file, `${where} must be a list of commands, each a non-empty list of strings`);
  return value;
}

function text(file, value, where, { optional = false, max = 2000 } = {}) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > max)
    fail(file, `${where} must be a non-empty string of at most ${max} characters`);
  return value.trim();
}

function number(file, value, where, { min, max, integer = false, fallback }) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    fail(file, `${where} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`);
  return value;
}

function paths(file, value, where) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((path) => typeof path === "string" && path.startsWith("/")))
    fail(file, `${where} must be a list of paths starting with /`);
  return value;
}

// A view is <viewport>-<scheme>, such as desktop-light or phone-dark.
export function parseView(view, viewports) {
  const at = typeof view === "string" ? view.lastIndexOf("-") : -1;
  const name = at > 0 ? view.slice(0, at) : null;
  const viewport = name && Object.hasOwn(viewports, name) ? viewports[name] : undefined;
  const scheme = at > 0 ? view.slice(at + 1) : undefined;
  if (!viewport || (scheme !== "light" && scheme !== "dark")) return null;
  return { view, width: viewport.width, height: viewport.height, scheme, narrow: viewport.width < NARROW_WIDTH };
}

function views(file, value, where, viewports) {
  if (!Array.isArray(value) || !value.length) fail(file, `${where} must list at least one view such as "desktop-light"`);
  const parsed = value.map(
    (view) =>
      parseView(view, viewports) ??
      fail(file, `${where}: "${view}" is not <viewport>-<light|dark> with a viewport from "viewports" (${Object.keys(viewports).join(", ")})`),
  );
  if (new Set(value).size !== value.length) fail(file, `${where} lists a view twice`);
  return parsed;
}

function actions(file, value, where) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(file, `${where} must be a list`);
  return value.map((step, index) => {
    const keys = step && typeof step === "object" && !Array.isArray(step) ? Object.keys(step) : [];
    if (keys.length !== 1 || !Object.hasOwn(STEP_FLAGS, keys[0]))
      fail(file, `${where}[${index}] must have exactly one of ${Object.keys(STEP_FLAGS).join(", ")}`);
    const [kind] = keys;
    const arg = step[kind];
    if (NUMERIC_STEPS.has(kind) ? !(Number.isFinite(arg) && arg >= 0) : !(typeof arg === "string" && arg))
      fail(file, `${where}[${index}].${kind} must be ${NUMERIC_STEPS.has(kind) ? "a number of at least 0" : "a non-empty string"}`);
    if (kind === "fill" && !splitFillArg(arg)) fail(file, `${where}[${index}].fill must be SELECTOR=TEXT`);
    return { kind, arg: String(arg) };
  });
}

function plainObject(file, value, where) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(file, `${where} must be a JSON object`);
  return value;
}

function stringMap(file, value, where) {
  const obj = plainObject(file, value, where);
  const out = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!key.trim()) fail(file, `${where} cannot contain an empty key`);
    if (typeof val !== "string") fail(file, `${where}.${key} must be a string`);
    out[key] = val;
  }
  return out;
}

function uniqueIds(file, items, where, seen = new Set()) {
  for (const item of items) {
    if (typeof item?.id !== "string" || !ID.test(item.id))
      fail(file, `${where}: id "${item?.id}" must be lowercase letters, digits and dashes`);
    if (seen.has(item.id)) fail(file, `${where}: id "${item.id}" is used twice`);
    seen.add(item.id);
  }
  return seen;
}

// Canonical JSON serialization with recursively sorted object keys so formatting or key
// ordering differences never invalidate a run identity.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function validateConfig(raw, file, { briefText: providedBrief, only } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(file, "must hold a JSON object");
  if (raw.version !== 2)
    fail(file, `version must be 2 (got ${JSON.stringify(raw.version)}); UI Hill-Climb v2 uses version: 2 with brief, screens/journeys, and jobChecks`);
  const known = new Set([
    "version", "name", "brief", "product", "root", "setup", "checks", "serve", "capture",
    "viewports", "screens", "journeys", "jobChecks", "judge", "budgetUsd", "baseline", "settleMs",
  ]);
  for (const key of Object.keys(raw)) if (!known.has(key)) fail(file, `unknown field "${key}"`);

  const dir = dirname(file);
  if (typeof raw.name !== "string" || !ID.test(raw.name))
    fail(file, "name must be lowercase letters, digits and dashes (it names the run folder)");

  // Project UI brief: ui-brief.md is the primary source of truth for taste, North Star, and anti-patterns.
  let briefFile = null;
  let briefText = providedBrief;
  if (briefText === undefined) {
    if (raw.brief !== undefined) {
      const rel = text(file, raw.brief, "brief", { max: 300 });
      briefFile = resolve(dir, rel);
      if (!existsSync(briefFile)) fail(file, `brief file ${briefFile} does not exist`);
      briefText = readFileSync(briefFile, "utf8").trim();
      if (!briefText) fail(file, `brief file ${briefFile} is empty`);
    } else if (existsSync(resolve(dir, "ui-brief.md"))) {
      briefFile = resolve(dir, "ui-brief.md");
      briefText = readFileSync(briefFile, "utf8").trim();
      if (!briefText) fail(file, `brief file ${briefFile} is empty`);
    } else if (raw.product !== undefined) {
      briefText = text(file, raw.product, "product", { max: 4000 });
    } else {
      fail(file, `missing ui-brief.md: create ui-brief.md beside ${file}, set "brief", or provide "product"`);
    }
  } else {
    briefText = text(file, briefText, "brief", { max: 50_000 });
  }

  const viewports = raw.viewports ?? DEFAULT_VIEWPORTS;
  if (typeof viewports !== "object" || Array.isArray(viewports) || !Object.keys(viewports).length)
    fail(file, "viewports must map names to { width, height }");
  for (const [id, size] of Object.entries(viewports)) {
    if (!ID.test(id) || id.includes("-")) fail(file, `viewport "${id}" must be lowercase letters and digits`);
    number(file, size?.width ?? null, `viewports.${id}.width`, { min: 240, max: 3840, integer: true });
    number(file, size?.height ?? null, `viewports.${id}.height`, { min: 240, max: 2160, integer: true });
  }

  const hasServe = raw.serve !== undefined;
  const hasCapture = raw.capture !== undefined;
  if (hasServe && hasCapture)
    fail(file, "cannot set both serve (web) and capture (native) in the same config");
  if (!hasServe && !hasCapture)
    fail(file, "must set either serve (web: { command, ready }) or capture (native: { command })");

  const driver = hasCapture ? "native" : "web";
  let serveConfig = null;
  let captureConfig = null;

  if (driver === "web") {
    const serve = raw.serve;
    if (!serve || typeof serve !== "object" || Array.isArray(serve))
      fail(file, "serve must say how to start the app: { command, ready }");
    const [command] = argvList(file, [serve.command], "serve.command");
    if (!command.some((part) => part.includes("{port}")))
      fail(file, "serve.command must contain {port}, replaced by a free port");
    serveConfig = {
      command,
      ready: serve.ready === undefined ? "/" : typeof serve.ready === "string" && serve.ready.startsWith("/") ? serve.ready : fail(file, "serve.ready must be a path starting with /"),
      timeoutMs: number(file, serve.timeoutMs, "serve.timeoutMs", { min: 1000, max: 600_000, integer: true, fallback: 60_000 }),
    };
  } else {
    const capture = raw.capture;
    if (!capture || typeof capture !== "object" || Array.isArray(capture))
      fail(file, "capture must be an object: { command, timeoutMs?, env?, maxScale? }");
    const knownCapture = new Set(["command", "timeoutMs", "env", "maxScale"]);
    for (const key of Object.keys(capture)) {
      if (!knownCapture.has(key)) fail(file, `capture: unknown field "${key}"`);
    }
    const [command] = argvList(file, [capture.command], "capture.command");
    let maxScale = 1;
    if (capture.maxScale === null) {
      maxScale = null;
    } else if (capture.maxScale !== undefined) {
      maxScale = number(file, capture.maxScale, "capture.maxScale", { min: 0.25, max: 4 });
    }
    captureConfig = {
      command,
      timeoutMs: number(file, capture.timeoutMs, "capture.timeoutMs", { min: 1000, max: 1_800_000, integer: true, fallback: 300_000 }),
      env: stringMap(file, capture.env, "capture.env"),
      maxScale,
    };
  }

  const rawScreens = raw.screens ?? [];
  const rawJourneys = raw.journeys ?? [];
  if (!Array.isArray(rawScreens)) fail(file, "screens must be a list");
  if (!Array.isArray(rawJourneys)) fail(file, "journeys must be a list");
  if (!rawScreens.length && !rawJourneys.length)
    fail(file, "must list at least one screen in screens[] or journey in journeys[]");

  const targetIds = uniqueIds(file, rawScreens, "screens");
  uniqueIds(file, rawJourneys, "journeys", targetIds);

  const screens = rawScreens.map((screen, index) => {
    const where = `screens[${index}] (${screen.id})`;
    if (driver === "native") {
      if (screen.path !== undefined)
        fail(file, `${where}.path is for web serve configs; use optional "scene" (defaults to id) in native capture configs`);
      if (screen.steps !== undefined)
        fail(file, `${where}.steps is for web serve configs; use optional "params" in native capture configs`);
      if (screen.before !== undefined) fail(file, `${where}.before is only supported with web serve configs`);
      if (screen.after !== undefined) fail(file, `${where}.after is only supported with web serve configs`);
      return {
        id: screen.id,
        title: text(file, screen.title, `${where}.title`, { max: 120 }),
        scene: screen.scene === undefined ? screen.id : text(file, screen.scene, `${where}.scene`, { max: 200 }),
        params: plainObject(file, screen.params, `${where}.params`),
        views: views(file, screen.views, `${where}.views`, viewports),
        steps: [],
        before: [],
        after: [],
      };
    }
      if (screen.scene !== undefined)
        fail(file, `${where}.scene is only supported with native capture configs; use "path" for web serve configs`);
      if (screen.params !== undefined)
        fail(file, `${where}.params is only supported with native capture configs`);
      if (typeof screen.path !== "string" || !screen.path.startsWith("/")) fail(file, `${where}.path must start with /`);
    return {
      id: screen.id,
      title: text(file, screen.title, `${where}.title`, { max: 120 }),
      path: screen.path,
      views: views(file, screen.views, `${where}.views`, viewports),
      steps: actions(file, screen.steps, `${where}.steps`),
      before: paths(file, screen.before, `${where}.before`),
      after: paths(file, screen.after, `${where}.after`),
    };
  });

  const journeys = rawJourneys.map((journey, index) => {
    const where = `journeys[${index}] (${journey.id})`;
    if (driver === "native") {
      if (journey.path !== undefined)
        fail(file, `${where}.path is for web serve configs; use optional "scene" (defaults to id) in native capture configs`);
      if (journey.before !== undefined) fail(file, `${where}.before is only supported with web serve configs`);
      if (journey.after !== undefined) fail(file, `${where}.after is only supported with web serve configs`);
    } else {
      if (journey.scene !== undefined)
        fail(file, `${where}.scene is only supported with native capture configs; use "path" for web serve configs`);
      if (journey.params !== undefined)
        fail(file, `${where}.params is only supported with native capture configs`);
      if (typeof journey.path !== "string" || !journey.path.startsWith("/")) {
        fail(file, `${where}.path must start with /`);
      }
    }
    if (!Array.isArray(journey.steps) || journey.steps.length < 2)
      fail(file, `${where}.steps must list at least 2 steps (use screens[] for single-shot captures)`);
    uniqueIds(file, journey.steps, `${where}.steps`);
    const parsedSteps = journey.steps.map((step, stepIdx) => {
      const sWhere = `${where}.steps[${stepIdx}] (${step.id})`;
      if (step.allowScrollShift !== undefined && typeof step.allowScrollShift !== "boolean")
        fail(file, `${sWhere}.allowScrollShift must be true or false`);
      if (driver === "native") {
        if (step.actions !== undefined)
          fail(file, `${sWhere}.actions is for web serve configs; use optional "params" in native capture configs`);
        return {
          id: step.id,
          label: text(file, step.label, `${sWhere}.label`, { max: 120 }),
          params: plainObject(file, step.params, `${sWhere}.params`),
          actions: [],
          allowScrollShift: step.allowScrollShift ?? false,
        };
      }
      if (step.params !== undefined)
        fail(file, `${sWhere}.params is only supported with native capture configs; use "actions" for web serve configs`);
      return {
        id: step.id,
        label: text(file, step.label, `${sWhere}.label`, { max: 120 }),
        actions: actions(file, step.actions, `${sWhere}.actions`),
        allowScrollShift: step.allowScrollShift ?? false,
      };
    });
    if (driver === "native") {
      return {
        id: journey.id,
        title: text(file, journey.title, `${where}.title`, { max: 120 }),
        scene: journey.scene === undefined ? journey.id : text(file, journey.scene, `${where}.scene`, { max: 200 }),
        params: plainObject(file, journey.params, `${where}.params`),
        views: views(file, journey.views, `${where}.views`, viewports),
        before: [],
        after: [],
        steps: parsedSteps,
      };
    }
    return {
      id: journey.id,
      title: text(file, journey.title, `${where}.title`, { max: 120 }),
      path: journey.path,
      views: views(file, journey.views, `${where}.views`, viewports),
      before: paths(file, journey.before, `${where}.before`),
      after: paths(file, journey.after, `${where}.after`),
      steps: parsedSteps,
    };
  });

  const validShotIds = new Set([
    "all",
    ...targetIds,
    ...screens.flatMap((s) => s.views.map((v) => `${s.id}.${v.view}`)),
    ...journeys.flatMap((j) => j.views.map((v) => `${j.id}.${v.view}`)),
  ]);

  const rawJobChecks = raw.jobChecks ?? [];
  if (!Array.isArray(rawJobChecks)) fail(file, "jobChecks must be a list");
  uniqueIds(file, rawJobChecks, "jobChecks");
  const jobChecks = rawJobChecks.map((check, index) => {
    const where = `jobChecks[${index}] (${check.id})`;
    const screen = check.screen === undefined ? "all" : text(file, check.screen, `${where}.screen`, { max: 100 });
    if (!validShotIds.has(screen))
      fail(file, `${where}.screen "${screen}" does not match "all", any screen/journey id, or any <id>.<view>`);
    return {
      id: check.id,
      screen,
      assertion: text(file, check.assertion, `${where}.assertion`, { max: 500 }),
    };
  });

  const rawJudge = raw.judge ?? DEFAULT_JUDGE;
  if (!rawJudge || typeof rawJudge !== "object" || Array.isArray(rawJudge))
    fail(file, "judge must be { model, effort, structuralEffort? }");
  const knownJudge = new Set(["model", "effort", "structuralEffort"]);
  for (const key of Object.keys(rawJudge)) {
    if (!knownJudge.has(key)) fail(file, `judge: unknown field "${key}"`);
  }
  const judge = {
    model: rawJudge.model === undefined ? DEFAULT_JUDGE.model : text(file, rawJudge.model, "judge.model", { max: 80 }),
    effort:
      rawJudge.effort === undefined
        ? DEFAULT_JUDGE.effort
        : EFFORTS.includes(rawJudge.effort)
          ? rawJudge.effort
          : fail(file, `judge.effort must be one of ${EFFORTS.join(", ")}`),
    ...(rawJudge.structuralEffort !== undefined
      ? {
          structuralEffort: EFFORTS.includes(rawJudge.structuralEffort)
            ? rawJudge.structuralEffort
            : fail(file, `judge.structuralEffort must be one of ${EFFORTS.join(", ")}`),
        }
      : {}),
  };

  const budget = raw.budgetUsd ?? {};
  const config = {
    version: 2,
    name: raw.name,
    briefFile,
    briefText,
    briefHash: createHash("sha256").update(briefText).digest("hex").slice(0, 16),
    driver,
    rootDir: resolve(dir, typeof raw.root === "string" ? raw.root : raw.root === undefined ? "." : fail(file, "root must be a path")),
    setup: argvList(file, raw.setup, "setup"),
    checks: argvList(file, raw.checks, "checks"),
    serve: serveConfig,
    capture: captureConfig,
    viewports,
    screens,
    journeys,
    jobChecks,
    judge,
    budgetUsd: {
      call: number(file, budget.call, "budgetUsd.call", { min: 0.01, max: 100, fallback: 2 }),
      round: number(file, budget.round, "budgetUsd.round", { min: 0.01, max: 1000, fallback: 15 }),
      run: number(file, budget.run, "budgetUsd.run", { min: 0.01, max: 10_000, fallback: 100 }),
    },
    baseline: raw.baseline === undefined ? "origin/main" : text(file, raw.baseline, "baseline", { max: 200 }),
    settleMs: number(file, raw.settleMs, "settleMs", { min: 0, max: 10_000, integer: true, fallback: 300 }),
  };

  if (config.budgetUsd.call > config.budgetUsd.round)
    fail(file, "budgetUsd.call must not exceed budgetUsd.round");

  // Pairwise calls show 2 versions (Champion and Candidate); each screen view = 1 PNG, each journey view = 1 filmstrip PNG.
  // When --only is set (for `ui capture --only`), check the image cap against the selected subset rather than the full config.
  const hasOnly = only !== undefined && only !== null;
  const targets = hasOnly ? selectCaptureTargets(config, only) : captureTargets(config);
  const images = 2 * targets.length;
  if (images > MAX_IMAGES) {
    fail(
      file,
      hasOnly
        ? `--only selection would carry ${images} images (two versions of ${targets.length} selected screen/journey views); keep it at most ${MAX_IMAGES}`
        : `a pairwise judge call would carry ${images} images (two versions of every screen/journey view); keep it at most ${MAX_IMAGES}`,
    );
  }

  return config;
}

export function loadConfig(path, options = {}) {
  const file = resolve(path);
  if (!existsSync(file))
    throw new ConfigError(`${file} does not exist: write one (the ui-climb skill has a v2 template) or pass --config`);
  const source = readFileSync(file, "utf8");
  let raw;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${error.message}`);
  }
  const validated = validateConfig(raw, file, options);
  const hash = createHash("sha256").update(canonicalJson(raw)).digest("hex").slice(0, 16);
  return { ...validated, file, hash };
}

// Unified capture targets: one entry per screen view and one per journey view.
export function captureTargets(config) {
  const screenTargets = config.screens.flatMap((screen) =>
    screen.views.map((view) => ({
      kind: "screen",
      id: `${screen.id}.${view.view}`,
      targetId: screen.id,
      screen: screen.id,
      title: screen.title,
      ...(screen.path !== undefined ? { path: screen.path } : {}),
      ...(screen.scene !== undefined ? { scene: screen.scene } : {}),
      ...(screen.params !== undefined ? { params: screen.params } : {}),
      steps: screen.steps,
      before: screen.before,
      after: screen.after,
      ...view,
    })),
  );
  const journeyTargets = config.journeys.flatMap((journey) =>
    journey.views.map((view) => ({
      kind: "journey",
      id: `${journey.id}.${view.view}`,
      targetId: journey.id,
      journey: journey.id,
      title: journey.title,
      ...(journey.path !== undefined ? { path: journey.path } : {}),
      ...(journey.scene !== undefined ? { scene: journey.scene } : {}),
      ...(journey.params !== undefined ? { params: journey.params } : {}),
      journeySteps: journey.steps,
      before: journey.before,
      after: journey.after,
      ...view,
    })),
  );
  return [...screenTargets, ...journeyTargets];
}

export const productShots = captureTargets;

const RAW_SHA_RE = /^[0-9a-f]{40}$/i;
export const isRawCommitSha = (ref) => typeof ref === "string" && RAW_SHA_RE.test(ref.trim());

// Filter captureTargets(config) by a comma-separated --only list matching targetId or exact shot id.
export function selectCaptureTargets(config, onlySpec) {
  const all = captureTargets(config);
  if (onlySpec === undefined || onlySpec === null) return all;
  const tokens = String(onlySpec)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!tokens.length) {
    throw new ConfigError("--only requires at least one target id (e.g. --only home or --only home.phone-light)");
  }
  const matchedIds = new Set();
  const unknown = [];
  for (const token of tokens) {
    const hits = all.filter((shot) => shot.id === token || shot.targetId === token);
    if (!hits.length) {
      unknown.push(token);
      continue;
    }
    for (const hit of hits) matchedIds.add(hit.id);
  }
  if (unknown.length) {
    const validTargets = [...new Set(all.map((shot) => shot.targetId))];
    throw new ConfigError(
      `unknown --only target${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")} (valid targets: ${validTargets.join(", ")}, or <id>.<view>)`,
    );
  }
  return all.filter((shot) => matchedIds.has(shot.id));
}
