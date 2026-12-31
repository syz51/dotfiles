// Unified Climb Kernel configuration: supports both `climb.json` / `climb.<target>.json` (version: 3)
// and lossless `ui-climb.json` (version: 2) passthrough with identical v2 run identity hashes.
// Relative paths resolve from the config file's directory. Validated once at the boundary.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

export const VALID_MODES = ["metric", "visual-pairwise", "text-pairwise", "metric+text-pairwise"];
export const VALID_PROMPT_MODES = ["unrestricted-ui", "reference-faithful", "behavioral-qa"];
export const VALID_DRIVERS = ["playwright", "native-ui", "custom"];
export const VALID_WORKTREE_MODES = ["clean-head-reuse", "extract"];
export const VALID_HUB_KINDS = ["ui", "game", "eval", "bench"];
export const VALID_DIRECTIONS = ["higher", "lower"];
export const VALID_LAYER1_PHYSICS = ["playwright", "native", "adapter", "none"];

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

function nullableNumber(file, value, where, { min, max, integer = false, fallback = null }) {
  if (value === undefined) return fallback;
  if (value === null) return null;
  return number(file, value, where, { min, max, integer, fallback });
}

function bool(file, value, where, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(file, `${where} must be true or false`);
  return value;
}

function stringList(file, value, where, { maxLen = 300 } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim() && item.length <= maxLen)) {
    fail(file, `${where} must be a list of non-empty strings`);
  }
  return value.map((s) => s.trim());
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

function parseViewportsAndTargets(raw, file, driver) {
  const viewports = raw.viewports ?? DEFAULT_VIEWPORTS;
  if (typeof viewports !== "object" || Array.isArray(viewports) || !Object.keys(viewports).length)
    fail(file, "viewports must map names to { width, height }");
  for (const [id, size] of Object.entries(viewports)) {
    if (!ID.test(id) || id.includes("-")) fail(file, `viewport "${id}" must be lowercase letters and digits`);
    number(file, size?.width ?? null, `viewports.${id}.width`, { min: 240, max: 3840, integer: true });
    number(file, size?.height ?? null, `viewports.${id}.height`, { min: 240, max: 2160, integer: true });
  }

  const rawScreens = raw.screens ?? [];
  const rawJourneys = raw.journeys ?? [];
  if (!Array.isArray(rawScreens)) fail(file, "screens must be a list");
  if (!Array.isArray(rawJourneys)) fail(file, "journeys must be a list");
  if (!rawScreens.length && !rawJourneys.length)
    fail(file, "must list at least one screen in screens[] or journey in journeys[]");

  const targetIds = uniqueIds(file, rawScreens, "screens");
  uniqueIds(file, rawJourneys, "journeys", targetIds);

  const isNative = driver === "native" || driver === "native-ui";

  const screens = rawScreens.map((screen, index) => {
    const where = `screens[${index}] (${screen.id})`;
    if (isNative) {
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
    if (isNative) {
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
      if (isNative) {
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
    if (isNative) {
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

  return { viewports, screens, journeys, targetIds };
}

function parseServeConfig(file, serve) {
  if (!serve || typeof serve !== "object" || Array.isArray(serve))
    fail(file, "serve must say how to start the app: { command, ready }");
  const [command] = argvList(file, [serve.command], "serve.command");
  if (!command.some((part) => part.includes("{port}")))
    fail(file, "serve.command must contain {port}, replaced by a free port");
  return {
    command,
    ready:
      serve.ready === undefined
        ? "/"
        : typeof serve.ready === "string" && serve.ready.startsWith("/")
          ? serve.ready
          : fail(file, "serve.ready must be a path starting with /"),
    timeoutMs: number(file, serve.timeoutMs, "serve.timeoutMs", { min: 1000, max: 600_000, integer: true, fallback: 60_000 }),
  };
}

function parseCaptureConfig(file, capture) {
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
  return {
    command,
    timeoutMs: number(file, capture.timeoutMs, "capture.timeoutMs", { min: 1000, max: 1_800_000, integer: true, fallback: 300_000 }),
    env: stringMap(file, capture.env, "capture.env"),
    maxScale,
  };
}

function parseJobChecks(file, rawJobChecks, validShotIds) {
  if (rawJobChecks === undefined) return [];
  if (!Array.isArray(rawJobChecks)) fail(file, "jobChecks must be a list");
  uniqueIds(file, rawJobChecks, "jobChecks");
  return rawJobChecks.map((check, index) => {
    const where = `jobChecks[${index}] (${check.id})`;
    const screen = check.screen === undefined ? "all" : text(file, check.screen, `${where}.screen`, { max: 100 });
    if (validShotIds && !validShotIds.has(screen))
      fail(file, `${where}.screen "${screen}" does not match "all", any screen/journey id, or any <id>.<view>`);
    return {
      id: check.id,
      screen,
      assertion: text(file, check.assertion, `${where}.assertion`, { max: 500 }),
    };
  });
}

function validateV2Config(raw, file, { briefText: providedBrief, only } = {}) {
  const known = new Set([
    "version", "name", "brief", "product", "root", "setup", "checks", "serve", "capture",
    "viewports", "screens", "journeys", "jobChecks", "judge", "budgetUsd", "baseline", "settleMs",
  ]);
  for (const key of Object.keys(raw)) if (!known.has(key)) fail(file, `unknown field "${key}"`);

  const dir = dirname(file);
  if (typeof raw.name !== "string" || !ID.test(raw.name))
    fail(file, "name must be lowercase letters, digits and dashes (it names the run folder)");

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

  const hasServe = raw.serve !== undefined;
  const hasCapture = raw.capture !== undefined;
  if (hasServe && hasCapture)
    fail(file, "cannot set both serve (web) and capture (native) in the same config");
  if (!hasServe && !hasCapture)
    fail(file, "must set either serve (web: { command, ready }) or capture (native: { command })");

  const driver = hasCapture ? "native" : "web";
  const serveConfig = driver === "web" ? parseServeConfig(file, raw.serve) : null;
  const captureConfig = driver === "native" ? parseCaptureConfig(file, raw.capture) : null;

  const { viewports, screens, journeys, targetIds } = parseViewportsAndTargets(raw, file, driver);

  const validShotIds = new Set([
    "all",
    ...targetIds,
    ...screens.flatMap((s) => s.views.map((v) => `${s.id}.${v.view}`)),
    ...journeys.flatMap((j) => j.views.map((v) => `${j.id}.${v.view}`)),
  ]);

  const jobChecks = parseJobChecks(file, raw.jobChecks ?? [], validShotIds);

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
  const budgetUsd = {
    call: number(file, budget.call, "budgetUsd.call", { min: 0.01, max: 100, fallback: 2 }),
    round: number(file, budget.round, "budgetUsd.round", { min: 0.01, max: 1000, fallback: 15 }),
    run: number(file, budget.run, "budgetUsd.run", { min: 0.01, max: 10_000, fallback: 100 }),
  };

  if (budgetUsd.call > budgetUsd.round)
    fail(file, "budgetUsd.call must not exceed budgetUsd.round");

  const config = {
    version: 2,
    name: raw.name,
    mode: "visual-pairwise",
    briefFile,
    briefText,
    briefHash: createHash("sha256").update(briefText).digest("hex").slice(0, 16),
    driver,
    rootDir: resolve(dir, typeof raw.root === "string" ? raw.root : raw.root === undefined ? "." : fail(file, "root must be a path")),
    setup: argvList(file, raw.setup, "setup"),
    checks: argvList(file, raw.checks, "checks"),
    boundaryGuard: { immutablePaths: [], scriptFromBase: null },
    adapter: {
      driver: driver === "native" ? "native-ui" : "playwright",
      command: captureConfig?.command ?? null,
      timeoutMs: captureConfig?.timeoutMs ?? serveConfig?.timeoutMs ?? 300_000,
      worktreeMode: "clean-head-reuse",
      serializeTournament: false,
      env: captureConfig?.env ?? {},
      checkpoint: { enabled: false, dir: null },
    },
    layer0: { enabled: false, description: "" },
    layer1: { physics: driver === "native" ? "native" : "playwright", minFontPx: null, maxDefects: 0 },
    layer2: {
      zeroLeakScrubber: {
        enabled: false,
        forbiddenPatternsFile: null,
        forbiddenPatterns: [],
        skipAssetPatterns: [],
        neutralTelemetryKeys: [],
      },
    },
    distill: null,
    serve: serveConfig,
    capture: captureConfig,
    viewports,
    screens,
    journeys,
    jobChecks,
    judge,
    metric: {
      primary: "primary_score",
      direction: "higher",
      minDelta: 0,
      noiseBand: "adapter",
      targetScore: null,
      minAttempts: 1,
      revertOnInconclusive: true,
      requireEnvMatch: false,
    },
    budgetUsd,
    budgets: {
      perRound: { maxJudgeCalls: null, maxUncachedInputTokens: null, maxOutputTokens: null, maxWallMs: null, maxUsd: budgetUsd.round },
      perRun: { maxRounds: null, maxJudgeCalls: null, maxUncachedInputTokens: null, maxOutputTokens: null, maxWallMs: null, maxUsd: budgetUsd.run },
    },
    plateau: { stalledRounds: 2, allowStructural: true, simplifyAfterWin: false, maxTournamentBranches: 4 },
    hooks: { postRound: null },
    hub: { kind: "ui", autoPublish: true },
    baseline: raw.baseline === undefined ? "origin/main" : text(file, raw.baseline, "baseline", { max: 200 }),
    settleMs: number(file, raw.settleMs, "settleMs", { min: 0, max: 10_000, integer: true, fallback: 300 }),
  };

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

function parseBudgetBlock(file, raw, where, { allowRounds = false } = {}) {
  const obj = plainObject(file, raw, where);
  const known = new Set([
    "maxJudgeCalls",
    "maxUncachedInputTokens",
    "maxOutputTokens",
    "maxWallMs",
    "maxUsd",
    ...(allowRounds ? ["maxRounds"] : []),
  ]);
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) fail(file, `${where}: unknown field "${key}"`);
  }
  return {
    ...(allowRounds ? { maxRounds: nullableNumber(file, obj.maxRounds, `${where}.maxRounds`, { min: 1, max: 1000, integer: true, fallback: null }) } : {}),
    maxJudgeCalls: nullableNumber(file, obj.maxJudgeCalls, `${where}.maxJudgeCalls`, { min: 1, max: 10_000, integer: true, fallback: null }),
    maxUncachedInputTokens: nullableNumber(file, obj.maxUncachedInputTokens, `${where}.maxUncachedInputTokens`, { min: 1, max: 1_000_000_000, integer: true, fallback: null }),
    maxOutputTokens: nullableNumber(file, obj.maxOutputTokens, `${where}.maxOutputTokens`, { min: 1, max: 100_000_000, integer: true, fallback: null }),
    maxWallMs: nullableNumber(file, obj.maxWallMs, `${where}.maxWallMs`, { min: 1000, max: 86_400_000, integer: true, fallback: null }),
    maxUsd: nullableNumber(file, obj.maxUsd, `${where}.maxUsd`, { min: 0.01, max: 10_000, fallback: null }),
  };
}

function safeRelPath(file, value, where) {
  const p = text(file, value, where, { max: 400 });
  const norm = p.replaceAll("\\", "/");
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) {
    fail(file, `${where} must be a repo-relative path (got "${p}")`);
  }
  const parts = norm.split("/");
  if (parts.some((part) => part === "..")) {
    fail(file, `${where} must not traverse above the repository root (got "${p}")`);
  }
  return norm.replace(/^\.\//, "");
}

function parseDistillConfig(file, rawDistill) {
  if (rawDistill === undefined || rawDistill === null) return null;
  if (typeof rawDistill !== "object" || Array.isArray(rawDistill)) {
    fail(file, "distill must be a JSON object");
  }
  const knownDistill = new Set([
    "command",
    "seed",
    "artifactPath",
    "manifestPath",
    "timeoutSec",
    "verifyReproducibility",
    "forbiddenSeeds",
    "forbiddenPaths",
    "maxArtifactBytes",
    "maxInferenceUs",
    "requireZeroRuntimeTokens",
    "maxEndToEndLatencyMs",
    "maxToolCalls",
    "costGuards",
    "simFidelity",
    "env",
  ]);
  for (const key of Object.keys(rawDistill)) {
    if (!knownDistill.has(key)) fail(file, `distill: unknown field "${key}"`);
  }

  let command = null;
  if (rawDistill.command !== undefined && rawDistill.command !== null) {
    const [cmd] = argvList(file, [rawDistill.command], "distill.command");
    command = cmd;
  }

  let seed = "0";
  if (rawDistill.seed !== undefined && rawDistill.seed !== null) {
    if (typeof rawDistill.seed === "number" && Number.isInteger(rawDistill.seed)) {
      seed = String(rawDistill.seed);
    } else if (typeof rawDistill.seed === "string" && rawDistill.seed.trim() && rawDistill.seed.length <= 120) {
      seed = rawDistill.seed.trim();
    } else {
      fail(file, "distill.seed must be an integer or a non-empty string of at most 120 characters");
    }
  }

  const artifactPath = safeRelPath(file, rawDistill.artifactPath, "distill.artifactPath");
  const manifestPath =
    rawDistill.manifestPath === undefined || rawDistill.manifestPath === null
      ? null
      : safeRelPath(file, rawDistill.manifestPath, "distill.manifestPath");

  const timeoutSec = number(file, rawDistill.timeoutSec, "distill.timeoutSec", { min: 1, max: 3600, fallback: 300 });
  const verifyReproducibility = bool(file, rawDistill.verifyReproducibility, "distill.verifyReproducibility", Boolean(command));
  if (verifyReproducibility && !command) {
    fail(file, "distill.verifyReproducibility requires distill.command");
  }

  let forbiddenSeeds = [];
  if (rawDistill.forbiddenSeeds !== undefined) {
    if (!Array.isArray(rawDistill.forbiddenSeeds)) fail(file, "distill.forbiddenSeeds must be a list");
    forbiddenSeeds = rawDistill.forbiddenSeeds.map((item, idx) => {
      if (typeof item === "number" && Number.isInteger(item)) return String(item);
      if (typeof item === "string" && item.trim() && item.length <= 120) return item.trim();
      fail(file, `distill.forbiddenSeeds[${idx}] must be an integer or non-empty string`);
    });
  }

  const forbiddenPaths = stringList(file, rawDistill.forbiddenPaths, "distill.forbiddenPaths", { maxLen: 400 });

  const maxArtifactBytes = nullableNumber(file, rawDistill.maxArtifactBytes, "distill.maxArtifactBytes", {
    min: 1,
    max: 1_000_000_000,
    integer: true,
    fallback: null,
  });
  const maxInferenceUs = nullableNumber(file, rawDistill.maxInferenceUs, "distill.maxInferenceUs", {
    min: 0,
    max: 1e9,
    fallback: null,
  });
  const requireZeroRuntimeTokens = bool(file, rawDistill.requireZeroRuntimeTokens, "distill.requireZeroRuntimeTokens", true);
  const maxEndToEndLatencyMs = nullableNumber(file, rawDistill.maxEndToEndLatencyMs, "distill.maxEndToEndLatencyMs", {
    min: 0,
    max: 1e9,
    fallback: null,
  });
  const maxToolCalls = nullableNumber(file, rawDistill.maxToolCalls, "distill.maxToolCalls", {
    min: 0,
    max: 1_000_000,
    integer: true,
    fallback: null,
  });

  const costGuards = {};
  if (rawDistill.costGuards !== undefined && rawDistill.costGuards !== null) {
    const rawCg = plainObject(file, rawDistill.costGuards, "distill.costGuards");
    for (const [metricName, spec] of Object.entries(rawCg)) {
      if (!metricName.trim()) fail(file, "distill.costGuards cannot contain an empty metric name");
      if (typeof spec === "number" && Number.isFinite(spec)) {
        costGuards[metricName] = { min: null, max: spec };
        continue;
      }
      const obj = plainObject(file, spec, `distill.costGuards.${metricName}`);
      for (const k of Object.keys(obj)) {
        if (k !== "min" && k !== "max") fail(file, `distill.costGuards.${metricName}: unknown field "${k}"`);
      }
      const min = nullableNumber(file, obj.min, `distill.costGuards.${metricName}.min`, { min: -1e12, max: 1e12, fallback: null });
      const max = nullableNumber(file, obj.max, `distill.costGuards.${metricName}.max`, { min: -1e12, max: 1e12, fallback: null });
      if (min === null && max === null) {
        fail(file, `distill.costGuards.${metricName} must specify min and/or max`);
      }
      if (min !== null && max !== null && min > max) {
        fail(file, `distill.costGuards.${metricName}.min (${min}) cannot exceed max (${max})`);
      }
      costGuards[metricName] = { min, max };
    }
  }

  let simFidelity = {
    enabled: false,
    maxSimHoldoutGap: 0.15,
    minDistinctCases: null,
    warnOnIdenticalTrainCalib: true,
    failOnIdenticalTrainCalib: false,
    minRankCorrelation: null,
  };
  if (rawDistill.simFidelity !== undefined && rawDistill.simFidelity !== null) {
    const rawSf = plainObject(file, rawDistill.simFidelity, "distill.simFidelity");
    const knownSf = new Set([
      "enabled",
      "maxSimHoldoutGap",
      "minDistinctCases",
      "warnOnIdenticalTrainCalib",
      "failOnIdenticalTrainCalib",
      "minRankCorrelation",
    ]);
    for (const k of Object.keys(rawSf)) {
      if (!knownSf.has(k)) fail(file, `distill.simFidelity: unknown field "${k}"`);
    }
    simFidelity = {
      enabled: bool(file, rawSf.enabled, "distill.simFidelity.enabled", true),
      maxSimHoldoutGap: number(file, rawSf.maxSimHoldoutGap, "distill.simFidelity.maxSimHoldoutGap", {
        min: 0,
        max: 100,
        fallback: 0.15,
      }),
      minDistinctCases: nullableNumber(file, rawSf.minDistinctCases, "distill.simFidelity.minDistinctCases", {
        min: 1,
        max: 1_000_000,
        integer: true,
        fallback: null,
      }),
      warnOnIdenticalTrainCalib: bool(file, rawSf.warnOnIdenticalTrainCalib, "distill.simFidelity.warnOnIdenticalTrainCalib", true),
      failOnIdenticalTrainCalib: bool(file, rawSf.failOnIdenticalTrainCalib, "distill.simFidelity.failOnIdenticalTrainCalib", false),
      minRankCorrelation: nullableNumber(file, rawSf.minRankCorrelation, "distill.simFidelity.minRankCorrelation", {
        min: -1,
        max: 1,
        fallback: null,
      }),
    };
  }

  return {
    command,
    seed,
    artifactPath,
    manifestPath,
    timeoutSec,
    timeoutMs: Math.round(timeoutSec * 1000),
    verifyReproducibility,
    forbiddenSeeds,
    forbiddenPaths,
    maxArtifactBytes,
    maxInferenceUs,
    requireZeroRuntimeTokens,
    maxEndToEndLatencyMs,
    maxToolCalls,
    costGuards,
    simFidelity,
    env: stringMap(file, rawDistill.env, "distill.env"),
  };
}

function validateV3Config(raw, file, { briefText: providedBrief, only } = {}) {
  const known = new Set([
    "version", "name", "mode", "root", "baseline", "setup", "checks",
    "boundaryGuard", "adapter", "layer0", "layer1", "layer2", "distill",
    "judge", "metric", "budgets", "budgetUsd", "plateau", "hooks", "hub",
    // Ergonomic top-level fields for playwright / native-ui v3 configs:
    "serve", "capture", "viewports", "screens", "journeys", "settleMs", "jobChecks", "brief", "product",
  ]);
  for (const key of Object.keys(raw)) if (!known.has(key)) fail(file, `unknown field "${key}"`);

  const dir = dirname(file);
  if (typeof raw.name !== "string" || !ID.test(raw.name))
    fail(file, "name must be lowercase letters, digits and dashes (it names the run folder)");

  const mode = raw.mode;
  if (!VALID_MODES.includes(mode)) {
    fail(file, `mode must be one of ${VALID_MODES.join(", ")} (got ${JSON.stringify(mode)})`);
  }

  const rawAdapter = plainObject(file, raw.adapter, "adapter");
  const knownAdapter = new Set([
    "driver", "command", "timeoutMs", "worktreeMode", "serializeTournament", "env", "checkpoint",
    "serve", "capture", "viewports", "screens", "journeys", "settleMs", "maxScale",
  ]);
  for (const key of Object.keys(rawAdapter)) {
    if (!knownAdapter.has(key)) fail(file, `adapter: unknown field "${key}"`);
  }

  let adapterDriver = rawAdapter.driver;
  if (adapterDriver === undefined) {
    if (raw.serve || rawAdapter.serve) adapterDriver = "playwright";
    else if (raw.capture || rawAdapter.capture) adapterDriver = "native-ui";
    else adapterDriver = "custom";
  }
  if (!VALID_DRIVERS.includes(adapterDriver)) {
    fail(file, `adapter.driver must be one of ${VALID_DRIVERS.join(", ")} (got ${JSON.stringify(adapterDriver)})`);
  }

  const worktreeMode = rawAdapter.worktreeMode ?? "clean-head-reuse";
  if (!VALID_WORKTREE_MODES.includes(worktreeMode)) {
    fail(file, `adapter.worktreeMode must be one of ${VALID_WORKTREE_MODES.join(", ")}`);
  }

  const rawCheckpoint = plainObject(file, rawAdapter.checkpoint, "adapter.checkpoint");
  const checkpoint = {
    enabled: bool(file, rawCheckpoint.enabled, "adapter.checkpoint.enabled", false),
    dir: rawCheckpoint.dir === undefined || rawCheckpoint.dir === null ? null : text(file, rawCheckpoint.dir, "adapter.checkpoint.dir", { max: 400 }),
  };

  let serveConfig = null;
  let captureConfig = null;
  let customCommand = null;
  let viewports = DEFAULT_VIEWPORTS;
  let screens = [];
  let journeys = [];
  let validShotIds = null;

  if (adapterDriver === "playwright") {
    const rawServe = rawAdapter.serve ?? raw.serve;
    serveConfig = parseServeConfig(file, rawServe);
    const mergedTargetRaw = {
      viewports: rawAdapter.viewports ?? raw.viewports,
      screens: rawAdapter.screens ?? raw.screens,
      journeys: rawAdapter.journeys ?? raw.journeys,
    };
    const parsed = parseViewportsAndTargets(mergedTargetRaw, file, "web");
    viewports = parsed.viewports;
    screens = parsed.screens;
    journeys = parsed.journeys;
    validShotIds = new Set([
      "all",
      ...parsed.targetIds,
      ...screens.flatMap((s) => s.views.map((v) => `${s.id}.${v.view}`)),
      ...journeys.flatMap((j) => j.views.map((v) => `${j.id}.${v.view}`)),
    ]);
  } else if (adapterDriver === "native-ui") {
    const rawCapture = rawAdapter.capture ?? raw.capture ?? (rawAdapter.command ? {
      command: rawAdapter.command,
      timeoutMs: rawAdapter.timeoutMs,
      env: rawAdapter.env,
      maxScale: rawAdapter.maxScale,
    } : undefined);
    captureConfig = parseCaptureConfig(file, rawCapture);
    const mergedTargetRaw = {
      viewports: rawAdapter.viewports ?? raw.viewports,
      screens: rawAdapter.screens ?? raw.screens,
      journeys: rawAdapter.journeys ?? raw.journeys,
    };
    const parsed = parseViewportsAndTargets(mergedTargetRaw, file, "native");
    viewports = parsed.viewports;
    screens = parsed.screens;
    journeys = parsed.journeys;
    validShotIds = new Set([
      "all",
      ...parsed.targetIds,
      ...screens.flatMap((s) => s.views.map((v) => `${s.id}.${v.view}`)),
      ...journeys.flatMap((j) => j.views.map((v) => `${j.id}.${v.view}`)),
    ]);
  } else {
    const [command] = argvList(file, [rawAdapter.command], "adapter.command");
    customCommand = command;
  }

  const adapter = {
    driver: adapterDriver,
    command: customCommand ?? captureConfig?.command ?? null,
    timeoutMs: number(file, rawAdapter.timeoutMs, "adapter.timeoutMs", {
      min: 1000,
      max: 3_600_000,
      integer: true,
      fallback: captureConfig?.timeoutMs ?? serveConfig?.timeoutMs ?? 300_000,
    }),
    worktreeMode,
    serializeTournament: bool(file, rawAdapter.serializeTournament, "adapter.serializeTournament", false),
    env: stringMap(file, rawAdapter.env ?? captureConfig?.env, "adapter.env"),
    checkpoint,
  };

  // boundaryGuard
  const rawBg = plainObject(file, raw.boundaryGuard, "boundaryGuard");
  const boundaryGuard = {
    immutablePaths: stringList(file, rawBg.immutablePaths, "boundaryGuard.immutablePaths"),
    scriptFromBase:
      rawBg.scriptFromBase === undefined || rawBg.scriptFromBase === null
        ? null
        : text(file, rawBg.scriptFromBase, "boundaryGuard.scriptFromBase", { max: 300 }),
  };

  // layer0
  const rawL0 = plainObject(file, raw.layer0, "layer0");
  const layer0 = {
    enabled: bool(file, rawL0.enabled, "layer0.enabled", false),
    description: rawL0.description === undefined ? "" : text(file, rawL0.description, "layer0.description", { max: 500 }),
  };

  // layer1
  const rawL1 = plainObject(file, raw.layer1, "layer1");
  const defaultPhysics = adapterDriver === "playwright" ? "playwright" : adapterDriver === "native-ui" ? "native" : "adapter";
  const l1Physics = rawL1.physics ?? defaultPhysics;
  if (!VALID_LAYER1_PHYSICS.includes(l1Physics)) {
    fail(file, `layer1.physics must be one of ${VALID_LAYER1_PHYSICS.join(", ")}`);
  }
  const layer1 = {
    physics: l1Physics,
    minFontPx: nullableNumber(file, rawL1.minFontPx, "layer1.minFontPx", { min: 6, max: 72, fallback: null }),
    maxDefects: number(file, rawL1.maxDefects, "layer1.maxDefects", { min: 0, max: 1000, integer: true, fallback: 0 }),
  };

  // layer2.zeroLeakScrubber
  const rawL2 = plainObject(file, raw.layer2, "layer2");
  const rawScrubber = plainObject(file, rawL2.zeroLeakScrubber, "layer2.zeroLeakScrubber");
  const layer2 = {
    zeroLeakScrubber: {
      enabled: bool(file, rawScrubber.enabled, "layer2.zeroLeakScrubber.enabled", false),
      forbiddenPatternsFile:
        rawScrubber.forbiddenPatternsFile === undefined || rawScrubber.forbiddenPatternsFile === null
          ? null
          : text(file, rawScrubber.forbiddenPatternsFile, "layer2.zeroLeakScrubber.forbiddenPatternsFile", { max: 300 }),
      forbiddenPatterns: stringList(file, rawScrubber.forbiddenPatterns, "layer2.zeroLeakScrubber.forbiddenPatterns", { maxLen: 500 }),
      skipAssetPatterns: stringList(file, rawScrubber.skipAssetPatterns, "layer2.zeroLeakScrubber.skipAssetPatterns"),
      neutralTelemetryKeys: stringList(file, rawScrubber.neutralTelemetryKeys, "layer2.zeroLeakScrubber.neutralTelemetryKeys"),
    },
  };

  // judge
  const rawJudge = plainObject(file, raw.judge, "judge");
  const knownJudge = new Set([
    "model", "effort", "structuralEffort", "promptMode", "brief", "product", "rubricAxes",
    "pairwiseSwap", "hardReject", "verbosityBiasCheck", "settledFixes", "jobChecks",
    "blindHumanExport", "sampling", "alwaysPairwise",
  ]);
  for (const key of Object.keys(rawJudge)) {
    if (!knownJudge.has(key)) fail(file, `judge: unknown field "${key}"`);
  }
  const defaultPromptMode =
    mode === "text-pairwise" || mode === "metric+text-pairwise" ? "behavioral-qa" : "unrestricted-ui";
  const promptMode = rawJudge.promptMode ?? defaultPromptMode;
  if (!VALID_PROMPT_MODES.includes(promptMode)) {
    fail(file, `judge.promptMode must be one of ${VALID_PROMPT_MODES.join(", ")}`);
  }

  let briefFile = null;
  let briefText = providedBrief;
  const rawBriefPath = rawJudge.brief ?? raw.brief;
  const rawProduct = rawJudge.product ?? raw.product;
  if (briefText === undefined) {
    if (rawBriefPath !== undefined && rawBriefPath !== null) {
      const rel = text(file, rawBriefPath, "judge.brief", { max: 300 });
      briefFile = resolve(dir, rel);
      if (!existsSync(briefFile)) fail(file, `brief file ${briefFile} does not exist`);
      briefText = readFileSync(briefFile, "utf8").trim();
      if (!briefText) fail(file, `brief file ${briefFile} is empty`);
    } else if (mode === "visual-pairwise" && existsSync(resolve(dir, "ui-brief.md"))) {
      briefFile = resolve(dir, "ui-brief.md");
      briefText = readFileSync(briefFile, "utf8").trim();
    } else if (rawProduct !== undefined && rawProduct !== null) {
      briefText = text(file, rawProduct, "product", { max: 8000 });
    } else {
      briefText = "";
    }
  } else {
    briefText = text(file, briefText, "brief", { max: 50_000 });
  }

  const rawSampling = plainObject(file, rawJudge.sampling, "judge.sampling");
  const sampling = {
    samples: number(file, rawSampling.samples, "judge.sampling.samples", { min: 1, max: 5, integer: true, fallback: 1 }),
    tieBreaker: bool(file, rawSampling.tieBreaker, "judge.sampling.tieBreaker", false),
    failRateThreshold: number(file, rawSampling.failRateThreshold, "judge.sampling.failRateThreshold", { min: 0.01, max: 1, fallback: 0.5 }),
  };

  const jobChecks = parseJobChecks(file, rawJudge.jobChecks ?? raw.jobChecks ?? [], validShotIds);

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
    promptMode,
    rubricAxes: stringList(file, rawJudge.rubricAxes, "judge.rubricAxes"),
    pairwiseSwap: bool(file, rawJudge.pairwiseSwap, "judge.pairwiseSwap", true),
    hardReject: bool(file, rawJudge.hardReject, "judge.hardReject", false),
    verbosityBiasCheck: bool(file, rawJudge.verbosityBiasCheck, "judge.verbosityBiasCheck", mode === "text-pairwise" || mode === "metric+text-pairwise"),
    settledFixes: bool(file, rawJudge.settledFixes, "judge.settledFixes", true),
    blindHumanExport: bool(file, rawJudge.blindHumanExport, "judge.blindHumanExport", false),
    alwaysPairwise: bool(file, rawJudge.alwaysPairwise, "judge.alwaysPairwise", false),
    sampling,
  };

  // metric
  const rawMetric = plainObject(file, raw.metric, "metric");
  const direction = rawMetric.direction ?? "higher";
  if (!VALID_DIRECTIONS.includes(direction)) {
    fail(file, `metric.direction must be "higher" or "lower"`);
  }
  let noiseBand = "adapter";
  if (rawMetric.noiseBand !== undefined) {
    if (rawMetric.noiseBand === "adapter") {
      noiseBand = "adapter";
    } else {
      noiseBand = number(file, rawMetric.noiseBand, "metric.noiseBand", { min: 0, max: 1e9 });
    }
  }
  const metric = {
    primary: rawMetric.primary === undefined ? "primary_score" : text(file, rawMetric.primary, "metric.primary", { max: 120 }),
    direction,
    minDelta: number(file, rawMetric.minDelta, "metric.minDelta", { min: 0, max: 1e9, fallback: 0 }),
    noiseBand,
    targetScore: nullableNumber(file, rawMetric.targetScore, "metric.targetScore", { min: -1e9, max: 1e9, fallback: null }),
    minAttempts: number(file, rawMetric.minAttempts, "metric.minAttempts", { min: 1, max: 1000, integer: true, fallback: 1 }),
    revertOnInconclusive: bool(file, rawMetric.revertOnInconclusive, "metric.revertOnInconclusive", true),
    requireEnvMatch: bool(file, rawMetric.requireEnvMatch, "metric.requireEnvMatch", true),
  };

  // budgets (quota-aware + optional USD compatibility)
  const rawBudgets = plainObject(file, raw.budgets, "budgets");
  const perRound = parseBudgetBlock(file, rawBudgets.perRound, "budgets.perRound");
  const perRun = parseBudgetBlock(file, rawBudgets.perRun, "budgets.perRun", { allowRounds: true });
  const rawLegacyBudget = plainObject(file, raw.budgetUsd, "budgetUsd");
  const budgetUsd = {
    call: number(file, rawLegacyBudget.call, "budgetUsd.call", { min: 0.01, max: 100, fallback: 2 }),
    round: number(file, rawLegacyBudget.round ?? perRound.maxUsd ?? undefined, "budgetUsd.round", { min: 0.01, max: 1000, fallback: 15 }),
    run: number(file, rawLegacyBudget.run ?? perRun.maxUsd ?? undefined, "budgetUsd.run", { min: 0.01, max: 10_000, fallback: 100 }),
  };
  if (rawLegacyBudget.round !== undefined) {
    perRound.maxUsd = perRound.maxUsd != null ? Math.min(perRound.maxUsd, budgetUsd.round) : budgetUsd.round;
  }
  if (rawLegacyBudget.run !== undefined) {
    perRun.maxUsd = perRun.maxUsd != null ? Math.min(perRun.maxUsd, budgetUsd.run) : budgetUsd.run;
  }

  // plateau
  const rawPlateau = plainObject(file, raw.plateau, "plateau");
  const plateau = {
    stalledRounds: number(file, rawPlateau.stalledRounds, "plateau.stalledRounds", { min: 1, max: 20, integer: true, fallback: 2 }),
    allowStructural: bool(file, rawPlateau.allowStructural, "plateau.allowStructural", true),
    simplifyAfterWin: bool(file, rawPlateau.simplifyAfterWin, "plateau.simplifyAfterWin", false),
    maxTournamentBranches: number(file, rawPlateau.maxTournamentBranches, "plateau.maxTournamentBranches", { min: 2, max: 8, integer: true, fallback: 4 }),
  };

  // hooks
  const rawHooks = plainObject(file, raw.hooks, "hooks");
  let postRound = null;
  if (rawHooks.postRound !== undefined && rawHooks.postRound !== null) {
    const [cmd] = argvList(file, [rawHooks.postRound], "hooks.postRound");
    postRound = cmd;
  }
  const hooks = { postRound };

  // hub
  const rawHub = plainObject(file, raw.hub, "hub");
  const defaultKind = mode === "visual-pairwise" ? "ui" : mode === "metric" ? "bench" : "eval";
  const hubKind = rawHub.kind ?? defaultKind;
  if (!VALID_HUB_KINDS.includes(hubKind)) {
    fail(file, `hub.kind must be one of ${VALID_HUB_KINDS.join(", ")}`);
  }
  const hub = {
    kind: hubKind,
    autoPublish: bool(file, rawHub.autoPublish, "hub.autoPublish", true),
  };

  const distill = parseDistillConfig(file, raw.distill);

  const legacyDriver = adapterDriver === "native-ui" ? "native" : adapterDriver === "playwright" ? "web" : "custom";

  const config = {
    version: 3,
    name: raw.name,
    mode,
    briefFile,
    briefText,
    briefHash: createHash("sha256").update(briefText).digest("hex").slice(0, 16),
    driver: legacyDriver,
    rootDir: resolve(dir, typeof raw.root === "string" ? raw.root : raw.root === undefined ? "." : fail(file, "root must be a path")),
    setup: argvList(file, raw.setup, "setup"),
    checks: argvList(file, raw.checks, "checks"),
    boundaryGuard,
    adapter,
    layer0,
    layer1,
    layer2,
    distill,
    serve: serveConfig,
    capture: captureConfig,
    viewports,
    screens,
    journeys,
    jobChecks,
    judge,
    metric,
    budgetUsd,
    budgets: { perRound, perRun },
    plateau,
    hooks,
    hub,
    baseline: raw.baseline === undefined ? "origin/main" : text(file, raw.baseline, "baseline", { max: 200 }),
    settleMs: number(file, rawAdapter.settleMs ?? raw.settleMs, "settleMs", { min: 0, max: 10_000, integer: true, fallback: 300 }),
  };

  if (adapterDriver === "playwright" || adapterDriver === "native-ui") {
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
  }

  return config;
}

export function validateConfig(raw, file, options = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(file, "must hold a JSON object");
  if (raw.version === 2) return validateV2Config(raw, file, options);
  if (raw.version === 3) return validateV3Config(raw, file, options);
  fail(
    file,
    `version must be 2 or 3 (got ${JSON.stringify(raw.version)}); UI Hill-Climb v2 uses version: 2 and unified climb uses version: 3`,
  );
}

export function loadConfig(path, options = {}) {
  const file = resolve(path);
  if (!existsSync(file))
    throw new ConfigError(`${file} does not exist: write climb.json / ui-climb.json or pass --config`);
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

// Multi-config discovery: finds climb.json, climb.<target>.json, legacy ui-climb.json,
// and desktop/ui-climb.json if present in `dir`.
const TARGET_CONFIG_RE = /^climb\.[a-z0-9][a-z0-9._-]*\.json$/i;

export function discoverConfigs(dir = process.cwd()) {
  const root = resolve(dir);
  if (!existsSync(root)) return [];
  const found = [];
  const entries = readdirSync(root, { withFileTypes: true }).map((e) => e.name).sort();
  if (entries.includes("climb.json")) found.push(join(root, "climb.json"));
  for (const name of entries) {
    if (TARGET_CONFIG_RE.test(name)) found.push(join(root, name));
  }
  if (entries.includes("ui-climb.json")) found.push(join(root, "ui-climb.json"));
  const desktopUi = join(root, "desktop", "ui-climb.json");
  if (existsSync(desktopUi)) found.push(desktopUi);
  return found;
}

export function resolveDefaultConfigPath(dir = process.cwd(), { preferUi = false } = {}) {
  const root = resolve(dir);
  if (preferUi) return join(root, "ui-climb.json");
  if (existsSync(join(root, "climb.json"))) return join(root, "climb.json");
  const named = discoverConfigs(root).filter((p) => TARGET_CONFIG_RE.test(p.split(/[\\/]/).pop()));
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    throw new ConfigError(
      `multiple climb configs found in ${root} (${named.map((p) => p.split(/[\\/]/).pop()).join(", ")}); pass --config <path> or use \`climb status --all\``,
    );
  }
  if (existsSync(join(root, "ui-climb.json"))) return join(root, "ui-climb.json");
  return join(root, "climb.json");
}

// Unified capture targets: one entry per screen view and one per journey view.
export function captureTargets(config) {
  const screenTargets = (config.screens ?? []).flatMap((screen) =>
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
  const journeyTargets = (config.journeys ?? []).flatMap((journey) =>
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
