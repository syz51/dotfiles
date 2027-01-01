import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromiumLaunchOptions, resolvePlaywrightInstall } from "../../skills/headless-browser/scripts/browse.ts";
import { runProcess } from "../../tests/lib/process.js";
import { browseArgv, CaptureError, captureShots, journeyBrowseArgv, prepareRevision, serve } from "./capture.js";
import {
  aggregateJourneyChecks,
  checkTotals,
  evaluateScrollStability,
  focusProbeInitExpression,
  focusRingCheckExpression,
  MIN_MOBILE_TAP_PX,
  sumPhysicsDefects,
} from "./checks.js";
import { applyAutoRevert, championJobChecksOf, championOf, plateau, printVerifyJudge, resolveRoundJudge, restoreCommand, run as runCli, scoreLine, structuralTried } from "./cli.js";
import { canonicalJson, captureTargets, ConfigError, isRawCommitSha, loadConfig, MAX_IMAGES, selectCaptureTargets, validateConfig } from "./config.js";
import {
  buildPairwiseContent,
  checkRequestSize,
  combineSwappedPasses,
  councilVersion,
  decideRound,
  diffVersions,
  encodeImages,
  formatDuration,
  formatTokens,
  JudgeFailedError,
  JudgeOutputError,
  MAX_IMAGE_BYTES,
  MAX_REQUEST_BYTES,
  optionalAvoidList,
  planPairwiseDiff,
  readPairwiseOutput,
  runSwappedPairwise,
  sumTokenUsage,
  systemPrompt,
} from "./council.js";
import { ClaudeCallError } from "../lib/claude.js";
import { compositeFilmstrip, decodePng, DEFAULT_FILMSTRIP_MAX_WIDTH, downscaleRgba, downscaleToFit, encodePng } from "./filmstrip.js";
import { evaluateGates } from "./gates.js";
import {
  analyzeTsv,
  buildSyncArgvs,
  DEFAULT_SYNC_TIMEOUT_MS,
  detectWebpEncoder,
  HubError,
  ingestAsset,
  isRemoteSshTarget,
  isSyncLockHeld,
  loadHubConfig,
  parseTsv,
  publishTsvRun,
  publishUiRun,
  rebuildHubIndex,
  resolveSyncTimeoutMs,
  rsyncSupportsSkipCompress,
  runBackgroundSyncWorker,
  scanHubManifests,
  scheduleHubSync,
  SYNC_DIRTY_FILE,
  SYNC_LOCK_FILE,
  SYNC_LOG_FILE,
  SYNC_SKIP_COMPRESS,
  SYNC_SSH_COMMAND,
  SYNC_STATE_FILE,
  syncHub,
} from "./hub.js";
import { run as runClimbPublish } from "./hub-cli.js";
import { appendDecisionRow, DECISION_COLUMNS, jobLedger, markJobChecks, readDecisions, sanitizeTsv, SETTLED_MAX, settledFixes } from "./ledger.js";
import { buildNativeRequest, captureNative, normalizeNativeChecks, resolveNativeCommand, validatePngFile } from "./native-capture.js";
import { deriveUiStatus, escape, renderReport, stepTelemetryLine } from "./report.js";
import { identity, lockRun, RunError } from "./run.js";

const CLI = join(import.meta.dir, "..", "cli.js");
const FAKE = join(import.meta.dir, "..", "lib", "testing", "fake-claude.js");
const FAKE_JUDGE = join(import.meta.dir, "testing", "fake-judge.js");

// Generate valid 8-bit RGBA PNG buffers of arbitrary size/color for unit tests.
function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return encodePng({ width, height, data });
}

// Generate a textured/gradient PNG (deterministic pseudo-noise) where lossy WebP is substantially smaller than PNG.
function makeTexturedPng(width, height, seed = 1) {
  const data = new Uint8Array(width * height * 4);
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const n = next() & 31;
      data[i] = Math.min(255, Math.round((x / width) * 220) + n);
      data[i + 1] = Math.min(255, Math.round((y / height) * 220) + ((n * 3) & 31));
      data[i + 2] = Math.min(255, Math.round(((x + y) / (width + height)) * 200) + ((n * 5) & 31));
      data[i + 3] = 255;
    }
  }
  return encodePng({ width, height, data });
}

let scratch;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-ui-v2-test-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const FILE = "/project/ui-climb.json";
const BRIEF = "# UI Brief\nNorth Star: calm, crisp reading workspace with clear visual hierarchy.";
const base = (extra = {}) => ({
  version: 2,
  name: "demo-app",
  serve: { command: ["bun", "server.ts", "--port", "{port}"], ready: "/healthz" },
  screens: [
    { id: "home", title: "Home", path: "/", views: ["desktop-light", "phone-dark"] },
  ],
  journeys: [
    {
      id: "search-flow",
      title: "Search Flow",
      path: "/",
      views: ["desktop-light"],
      steps: [
        { id: "initial", label: "Initial state", actions: [] },
        { id: "opened", label: "Open item", actions: [{ click: "button" }, { wait: 50 }] },
      ],
    },
  ],
  jobChecks: [
    { id: "cta-clear", screen: "home", assertion: "Primary CTA is obvious above the fold." },
    { id: "flow-smooth", screen: "search-flow", assertion: "Opening an item reveals clean prose hierarchy." },
  ],
  ...extra,
});

describe("config v2", () => {
  test("validates v2 config, fills defaults, and builds unified screen + journey targets", () => {
    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    expect(config.version).toBe(2);
    expect(config.rootDir).toBe("/project");
    expect(config.judge).toEqual({ model: "gemini-4-neon", effort: "high" });
    expect(config.budgetUsd).toEqual({ call: 2, round: 15, run: 100 });
    expect(config.baseline).toBe("origin/main");
    expect(config.settleMs).toBe(300);
    expect(captureTargets(config).map((t) => [t.kind, t.id, t.width, t.scheme, t.narrow])).toEqual([
      ["screen", "home.desktop-light", 1280, "light", false],
      ["screen", "home.phone-dark", 390, "dark", true],
      ["journey", "search-flow.desktop-light", 1280, "light", false],
    ]);
  });

  test("the ui-climb v2 skill template is a valid configuration using Gemini 4 Neon (high)", () => {
    const skill = readFileSync(join(import.meta.dir, "..", "..", "skills", "ui-climb", "SKILL.md"), "utf8");
    const template = JSON.parse(skill.match(/^```json\n([\s\S]*?)^```$/m)[1]);
    const config = validateConfig(template, FILE, { briefText: BRIEF });
    expect(config.version).toBe(2);
    expect(config.judge).toEqual({ model: "gemini-4-neon", effort: "high" });
    expect(config.screens.length).toBeGreaterThan(0);
    expect(config.journeys.length).toBeGreaterThan(0);
    expect(config.jobChecks.length).toBeGreaterThan(0);
  });

  test("reads ui-brief.md from disk when configured or colocated, and rejects missing brief", () => {
    const dir = join(scratch, "brief-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ui-brief.md"), "# Product Brief\nSharp typography.\n");
    const loaded = validateConfig(base(), join(dir, "ui-climb.json"));
    expect(loaded.briefFile).toBe(join(dir, "ui-brief.md"));
    expect(loaded.briefText).toContain("Sharp typography.");

    const emptyDir = join(scratch, "no-brief-dir");
    mkdirSync(emptyDir, { recursive: true });
    expect(() => validateConfig(base(), join(emptyDir, "ui-climb.json"))).toThrow(/missing ui-brief\.md/);
  });

  test("canonicalJson ignores object key ordering so reordered configs keep the same identity", () => {
    const a = canonicalJson({ b: 1, a: { y: 2, x: 3 } });
    const b = canonicalJson({ a: { x: 3, y: 2 }, b: 1 });
    expect(a).toBe(b);
  });

  test.each([
    [{ version: 1 }, "version must be 2"],
    [{ extra: 1 }, 'unknown field "extra"'],
    [{ references: [] }, 'unknown field "references"'],
    [{ name: "Bad Name" }, "name must be"],
    [{ serve: { command: ["bun", "server.ts"] } }, "must contain {port}"],
    [{ screens: [], journeys: [] }, "at least one screen"],
    [{ journeys: [{ id: "j", title: "J", path: "/", views: ["desktop-light"], steps: [{ id: "only", label: "One" }] }] }, "at least 2 steps"],
    [{ screens: [{ id: "dup", title: "A", path: "/", views: ["desktop-light"] }], journeys: [{ id: "dup", title: "B", path: "/", views: ["desktop-light"], steps: [{ id: "s1", label: "1" }, { id: "s2", label: "2" }] }] }, "used twice"],
    [{ jobChecks: [{ id: "bad", screen: "nonexistent", assertion: "x" }] }, 'does not match "all"'],
    [{ judge: { model: "gemini-4-neon", effort: "turbo" } }, "effort must be one of"],
    [{ budgetUsd: { call: 20, round: 10 } }, "call must not exceed"],
    [{ screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light"], steps: [{ fill: "input[name=q]" }] }] }, "must be SELECTOR=TEXT"],
    [{ screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light"], steps: [{ fill: "data-testid=team-invite-email" }] }] }, "must be SELECTOR=TEXT"],
    [{ screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light"], steps: [{ fill: "=hello" }] }] }, "must be SELECTOR=TEXT"],
  ])("rejects invalid config %j", (extra, message) => {
    expect(() => validateConfig(base(extra), FILE, { briefText: BRIEF })).toThrow(ConfigError);
    expect(() => validateConfig(base(extra), FILE, { briefText: BRIEF })).toThrow(message);
  });

  test("accepts fill steps with CSS attribute selectors containing '='", () => {
    const config = validateConfig(
      base({
        screens: [{
          id: "home",
          title: "Home",
          path: "/",
          views: ["desktop-light"],
          steps: [
            { fill: "[data-testid='team-invite-email']=alex@example.com" },
            { fill: 'textarea[aria-label="a=b"]=x=y' },
          ],
        }],
      }),
      FILE,
      { briefText: BRIEF },
    );
    expect(config.screens[0].steps).toEqual([
      { kind: "fill", arg: "[data-testid='team-invite-email']=alex@example.com" },
      { kind: "fill", arg: 'textarea[aria-label="a=b"]=x=y' },
    ]);
  });

  test("enforces MAX_IMAGES across two pairwise versions", () => {
    const views = ["desktop-light", "desktop-dark", "phone-light", "phone-dark"];
    const screens = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, title: "S", path: "/", views }));
    expect(() => validateConfig(base({ screens, journeys: [], jobChecks: [] }), FILE, { briefText: BRIEF })).toThrow(`carry 96 images`);
    expect(2 * 4 * 11).toBeLessThanOrEqual(MAX_IMAGES);
    expect(() => validateConfig(base({ screens: screens.slice(0, 11), journeys: [], jobChecks: [] }), FILE, { briefText: BRIEF })).not.toThrow();
  });

  test("checks MAX_IMAGES against the --only subset while preserving all other validation errors", () => {
    const views = ["desktop-light", "desktop-dark", "phone-light", "phone-dark"];
    const screens = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, title: `S${i}`, path: "/", views }));
    const oversized = base({ screens, journeys: [], jobChecks: [] });
    // Full config has 48 targets (96 pairwise images > 90)
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF })).toThrow(/carry 96 images/);

    // Subsets within MAX_IMAGES (including the exact 45-target = 90-image boundary) succeed
    const byTarget = validateConfig(oversized, FILE, { briefText: BRIEF, only: "s0" });
    expect(selectCaptureTargets(byTarget, "s0")).toHaveLength(4);
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: "s0.desktop-light,s11.phone-dark" })).not.toThrow();
    const fortyFive = [...Array.from({ length: 11 }, (_, i) => `s${i}`), "s11.desktop-light"].join(",");
    expect(selectCaptureTargets(byTarget, fortyFive)).toHaveLength(45);
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: fortyFive })).not.toThrow();

    // Selected subsets exceeding MAX_IMAGES still fail cleanly
    const fortySix = [...Array.from({ length: 11 }, (_, i) => `s${i}`), "s11.desktop-light", "s11.desktop-dark"].join(",");
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: fortySix })).toThrow(ConfigError);
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: fortySix })).toThrow(/carry 92 images/);
    const allTwelve = Array.from({ length: 12 }, (_, i) => `s${i}`).join(",");
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: allTwelve })).toThrow(/carry 96 images/);

    // Invalid --only values still throw ConfigError
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: "" })).toThrow(/--only requires at least one target id/);
    expect(() => validateConfig(oversized, FILE, { briefText: BRIEF, only: "missing-target" })).toThrow(/unknown --only target: missing-target/);

    // Other config validation errors are still enforced when --only is set
    expect(() => validateConfig({ ...oversized, extraField: true }, FILE, { briefText: BRIEF, only: "s0" })).toThrow(/unknown field "extraField"/);
    expect(() => validateConfig({ ...oversized, budgetUsd: { call: 20, round: 10, run: 100 } }, FILE, { briefText: BRIEF, only: "s0" })).toThrow(
      /budgetUsd\.call must not exceed budgetUsd\.round/,
    );
    expect(() =>
      validateConfig({ ...oversized, jobChecks: [{ id: "bad", screen: "nope", assertion: "x" }] }, FILE, { briefText: BRIEF, only: "s0" }),
    ).toThrow(/does not match/);

    // loadConfig forwards { only } to validateConfig and keeps the full-config hash
    const dir = join(scratch, "oversized-load");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ui-brief.md"), BRIEF);
    const cfgPath = join(dir, "ui-climb.json");
    writeFileSync(cfgPath, JSON.stringify(oversized));
    expect(() => loadConfig(cfgPath)).toThrow(/carry 96 images/);
    const loaded = loadConfig(cfgPath, { only: "s0" });
    expect(loaded.screens).toHaveLength(12);
    expect(() => loadConfig(cfgPath, { only: fortySix })).toThrow(/carry 92 images/);
  });

  test("accepts QHD (2560x1440) and 4K (3840x2160) viewports and rejects dimensions above 3840x2160", () => {
    const qhd = validateConfig(
      base({
        viewports: { qhd: { width: 2560, height: 1440 }, uhd: { width: 3840, height: 2160 }, phone: { width: 390, height: 844 } },
        screens: [{ id: "home", title: "Home", path: "/", views: ["qhd-light", "uhd-dark"] }],
        journeys: [],
        jobChecks: [],
      }),
      FILE,
      { briefText: BRIEF },
    );
    expect(captureTargets(qhd).map((t) => [t.id, t.width, t.height])).toEqual([
      ["home.qhd-light", 2560, 1440],
      ["home.uhd-dark", 3840, 2160],
    ]);

    expect(() =>
      validateConfig(
        base({ viewports: { wide: { width: 3841, height: 1440 } }, screens: [{ id: "home", title: "Home", path: "/", views: ["wide-light"] }], journeys: [], jobChecks: [] }),
        FILE,
        { briefText: BRIEF },
      ),
    ).toThrow(/viewports\.wide\.width must be an integer from 240 to 3840/);
    expect(() =>
      validateConfig(
        base({ viewports: { tall: { width: 2560, height: 2161 } }, screens: [{ id: "home", title: "Home", path: "/", views: ["tall-light"] }], journeys: [], jobChecks: [] }),
        FILE,
        { briefText: BRIEF },
      ),
    ).toThrow(/viewports\.tall\.height must be an integer from 240 to 2160/);
  });

  test("selectCaptureTargets filters by targetId or exact shot id and rejects unknown targets; isRawCommitSha detects 40-char SHAs", () => {
    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    expect(selectCaptureTargets(config, "home").map((t) => t.id)).toEqual(["home.desktop-light", "home.phone-dark"]);
    expect(selectCaptureTargets(config, "home.phone-dark").map((t) => t.id)).toEqual(["home.phone-dark"]);
    expect(selectCaptureTargets(config, "search-flow,home.phone-dark,search-flow.desktop-light").map((t) => t.id)).toEqual([
      "home.phone-dark",
      "search-flow.desktop-light",
    ]);
    expect(() => selectCaptureTargets(config, "")).toThrow(ConfigError);
    expect(() => selectCaptureTargets(config, "unknown-screen")).toThrow(/unknown --only target: unknown-screen/);

    expect(isRawCommitSha("a".repeat(40))).toBe(true);
    expect(isRawCommitSha("0123456789abcdefABCDEF0123456789abcdef01")).toBe(true);
    expect(isRawCommitSha("origin/main")).toBe(false);
    expect(isRawCommitSha("abcdef123456")).toBe(false);
  });
});

describe("filmstrip PNG compositor", () => {
  test("encodes, decodes, and composites 2-step, 3-step horizontal, and 4-step grid filmstrips", () => {
    const dir = join(scratch, "filmstrips");
    mkdirSync(dir, { recursive: true });
    const f1 = join(dir, "s1.png");
    const f2 = join(dir, "s2.png");
    const f3 = join(dir, "s3.png");
    const f4 = join(dir, "s4.png");
    writeFileSync(f1, makeSolidPng(140, 80, [255, 0, 0]));
    writeFileSync(f2, makeSolidPng(140, 80, [0, 255, 0]));
    writeFileSync(f3, makeSolidPng(140, 80, [0, 0, 255]));
    writeFileSync(f4, makeSolidPng(140, 80, [255, 255, 0]));

    const strip3 = compositeFilmstrip([f1, f2, f3], join(dir, "strip3.png"));
    const decoded3 = decodePng(readFileSync(strip3.file));
    expect(decoded3.width).toBe(strip3.width);
    expect(decoded3.height).toBe(strip3.height);
    expect(decoded3.width).toBeGreaterThan(140 * 3);
    expect(decoded3.height).toBeGreaterThan(80);

    const grid4 = compositeFilmstrip([f1, f2, f3, f4], join(dir, "grid4.png"));
    const decoded4 = decodePng(readFileSync(grid4.file));
    expect(decoded4.height).toBeGreaterThan(decoded3.height);
  });

  test("downscales Retina images cleanly and packs wide 3-panel filmstrips into a capped 2x2 grid", () => {
    const dir = join(scratch, "filmstrips-retina");
    mkdirSync(dir, { recursive: true });

    // Exact 2x box-average fast path: 4x4 checkerboard of (0,0,0,255) & (200,100,40,255) -> 2x2 exact average (100,50,20,255)
    const src4x4 = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 4;
        const on = (x + y) % 2 === 0;
        src4x4[i] = on ? 200 : 0;
        src4x4[i + 1] = on ? 100 : 0;
        src4x4[i + 2] = on ? 40 : 0;
        src4x4[i + 3] = 255;
      }
    }
    const half = downscaleRgba({ width: 4, height: 4, data: src4x4 }, 2, 2);
    expect(half.width).toBe(2);
    expect(half.height).toBe(2);
    expect([...half.data.subarray(0, 4)]).toEqual([100, 50, 20, 255]);

    // Never upscales; non-2x area-averaging preserves aspect ratio inside bounds.
    const noUp = downscaleToFit(half, 10, 10);
    expect(noUp.scaled).toBe(false);
    expect(noUp.img.width).toBe(2);

    const rect = decodePng(makeSolidPng(300, 150, [80, 120, 160]));
    const fitted = downscaleToFit(rect, 100, 100);
    expect(fitted.scaled).toBe(true);
    expect(fitted.img.width).toBe(100);
    expect(fitted.img.height).toBe(50);

    // Wide 3-panel strip whose 3-across width exceeds maxWidth packs into 2x2 instead of 3x1.
    const w1 = join(dir, "w1.png");
    const w2 = join(dir, "w2.png");
    const w3 = join(dir, "w3.png");
    writeFileSync(w1, makeSolidPng(600, 340, [40, 60, 80]));
    writeFileSync(w2, makeSolidPng(600, 340, [60, 80, 100]));
    writeFileSync(w3, makeSolidPng(600, 340, [80, 100, 120]));

    const packed = compositeFilmstrip([w1, w2, w3], join(dir, "packed.png"), { maxWidth: 1200 });
    expect(packed.cols).toBe(2);
    expect(packed.rows).toBe(2);
    expect(packed.width).toBe(24 + 2 * 600 + 12); // crisp 1x panels, no fractional blur

    // Oversized 3-panel Retina strip (each panel 1200px wide, cap 1200px) packs to 2x2 AND downscales 2x.
    const r1 = join(dir, "r1.png");
    const r2 = join(dir, "r2.png");
    const r3 = join(dir, "r3.png");
    writeFileSync(r1, makeSolidPng(1200, 680, [40, 60, 80]));
    writeFileSync(r2, makeSolidPng(1200, 680, [60, 80, 100]));
    writeFileSync(r3, makeSolidPng(1200, 680, [80, 100, 120]));
    const capped = compositeFilmstrip([r1, r2, r3], join(dir, "capped.png"), { maxWidth: 1200 });
    expect(capped.cols).toBe(2);
    expect(capped.rows).toBe(2);
    expect(capped.width).toBe(24 + 2 * 600 + 12);
    expect(DEFAULT_FILMSTRIP_MAX_WIDTH).toBe(3840);
  });
});

describe("Layer 1 UX physics & gates", () => {
  test("builds single-screen and multi-step journey browseArgv with physics evals, relative goto resolution, and focus/Esc probes", () => {
    const config = validateConfig(
      base({
        screens: [
          { id: "home", title: "Home", path: "/", views: ["desktop-light"], steps: [{ goto: "/settings" }] },
        ],
      }),
      FILE,
      { briefText: BRIEF },
    );
    const [screenShot, journeyShot] = captureTargets(config);

    const sArgv = browseArgv(screenShot, { url: "http://127.0.0.1:4321/", out: "/tmp/s.png", settleMs: 200 });
    expect(sArgv[sArgv.indexOf("--goto") + 1]).toBe("http://127.0.0.1:4321/settings");
    expect(sArgv).toContain("--press");
    expect(sArgv).toContain("Tab");
    expect(sArgv).toContain("Escape");
    expect(sArgv.find((a) => a.includes("pageChecks"))).toContain(String(MIN_MOBILE_TAP_PX));

    const jArgv = journeyBrowseArgv(journeyShot, {
      url: "http://127.0.0.1:4321/",
      stepOuts: ["/tmp/j1.png", "/tmp/j2.png"],
      settleMs: 100,
    });
    expect(jArgv.filter((a) => a === "--shot")).toHaveLength(2);
    expect(jArgv.at(-1)).toContain("escRestoreCheck");
  });

  test("captureShots reuses one browse --session across multiple shots in before/after order and falls back if --session is unsupported", async () => {
    const tmp = mkdtempSync(join(scratch, "capture-session-"));
    const events = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        events.push(`http:${pathname}`);
        return new Response("ok");
      },
    });
    const prevBrowse = process.env.CLAUDE_FACTORY_BROWSE;
    try {
      const sessionLog = join(tmp, "session-log.jsonl");
      const sessionBrowse = join(tmp, "session-browse.js");
      writeFileSync(
        sessionBrowse,
        `import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(sessionLog)}, JSON.stringify({ argv: args }) + "\\n");
if (args[0] === "--session") {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const job = JSON.parse(line);
    const out = job[job.indexOf("--shot") + 1];
    writeFileSync(out, "png");
    process.stdout.write(JSON.stringify({ status: 200, error: null, evals: [{ value: { overflowX: false } }, {}, { value: { tested: true, count: 0, samples: [] } }, { value: { tested: false, count: 0, samples: [] } }] }) + "\\n");
  }
  process.exit(0);
}
const out = args[args.indexOf("--shot") + 1];
writeFileSync(out, "png");
console.log(JSON.stringify({ status: 200, error: null, evals: [{ value: { overflowX: false } }, {}, { value: { tested: true, count: 0, samples: [] } }, { value: { tested: false, count: 0, samples: [] } }] }));
`,
      );
      process.env.CLAUDE_FACTORY_BROWSE = sessionBrowse;
      const shots = [
        { id: "a.desktop-light", kind: "screen", path: "/a", width: 1280, height: 800, scheme: "light", before: ["/before-a"], after: ["/after-a"] },
        { id: "b.phone-light", kind: "screen", path: "/b", width: 390, height: 844, scheme: "light", before: ["/before-b"], after: ["/after-b"] },
      ];
      const outDir1 = join(tmp, "out1");
      const recs1 = await captureShots(shots, { dir: outDir1, origin: `http://127.0.0.1:${server.port}`, settleMs: 0 });
      expect(recs1.map((r) => ({ id: r.id, error: r.error, status: r.status }))).toEqual([
        { id: "a.desktop-light", error: null, status: 200 },
        { id: "b.phone-light", error: null, status: 200 },
      ]);
      expect(events).toEqual(["http:/before-a", "http:/after-a", "http:/before-b", "http:/after-b"]);
      const sessionSpawns = readFileSync(sessionLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(sessionSpawns).toEqual([{ argv: ["--session"] }]);

      // Legacy single-shot browse script that rejects --session falls back automatically.
      const legacyLog = join(tmp, "legacy-log.jsonl");
      const legacyBrowse = join(tmp, "legacy-browse.js");
      writeFileSync(
        legacyBrowse,
        `import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(legacyLog)}, JSON.stringify({ argv: args }) + "\\n");
if (args[0] === "--session") {
  console.error("unknown option: --session");
  process.exit(2);
}
const out = args[args.indexOf("--shot") + 1];
writeFileSync(out, "png");
console.log(JSON.stringify({ status: 200, error: null, evals: [{ value: { overflowX: false } }, {}, { value: { tested: true, count: 0, samples: [] } }, { value: { tested: false, count: 0, samples: [] } }] }));
`,
      );
      process.env.CLAUDE_FACTORY_BROWSE = legacyBrowse;
      const outDir2 = join(tmp, "out2");
      const recs2 = await captureShots(shots, { dir: outDir2, origin: `http://127.0.0.1:${server.port}`, settleMs: 0 });
      expect(recs2.map((r) => ({ id: r.id, error: r.error, status: r.status }))).toEqual([
        { id: "a.desktop-light", error: null, status: 200 },
        { id: "b.phone-light", error: null, status: 200 },
      ]);
      const legacySpawns = readFileSync(legacyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(legacySpawns).toHaveLength(3); // 1 rejected --session probe + 2 single-shot runs
    } finally {
      if (prevBrowse === undefined) delete process.env.CLAUDE_FACTORY_BROWSE;
      else process.env.CLAUDE_FACTORY_BROWSE = prevBrowse;
      server.stop(true);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("evaluateScrollStability catches unexpected jumps while allowing explicit scroll or allowScrollShift", () => {
    const steps = [
      { id: "s1", actions: [], allowScrollShift: false },
      { id: "s2", actions: [{ kind: "click", arg: "#toggle" }], allowScrollShift: false },
      { id: "s3", actions: [{ kind: "scroll", arg: "300" }], allowScrollShift: false },
      { id: "s4", actions: [{ kind: "click", arg: "#jump" }], allowScrollShift: true },
    ];
    const records = [
      { id: "s1", checks: { url: "http://127.0.0.1/", scroll: { windowScrollY: 200, anchors: [{ selector: "pane", scrollTop: 120 }] } } },
      { id: "s2", checks: { url: "http://127.0.0.1/", scroll: { windowScrollY: 0, anchors: [{ selector: "pane", scrollTop: 0 }] } } },
      { id: "s3", checks: { url: "http://127.0.0.1/", scroll: { windowScrollY: 300, anchors: [{ selector: "pane", scrollTop: 0 }] } } },
      { id: "s4", checks: { url: "http://127.0.0.1/", scroll: { windowScrollY: 0, anchors: [{ selector: "pane", scrollTop: 0 }] } } },
    ];
    const res = evaluateScrollStability(records, steps);
    expect(res.count).toBe(2); // window + pane jumped on s2; s3 had scroll action; s4 had allowScrollShift
    expect(res.samples[0]).toMatchObject({ step: "s2", target: "window", before: 200, after: 0 });
    expect(res.samples[1]).toMatchObject({ step: "s2", target: "pane", before: 120, after: 0 });
  });

  test("evaluateGates refuses candidate whenever ANY Layer 1 UX physics defect or runtime error > 0", () => {
    const cleanChecks = () => ({
      overflowX: false,
      contrast: { count: 0, samples: [] },
      unlabeled: { count: 0, samples: [] },
      targets: { count: 0, samples: [] },
      missingAlt: { count: 0, samples: [] },
      clippedText: { count: 0, samples: [] },
      clippedOverlays: { count: 0, samples: [] },
      overlappingSiblings: { count: 0, samples: [] },
      proseMeasure: { count: 0, samples: [] },
      cls: { value: 0, count: 0 },
      scrollAnchor: { count: 0, samples: [] },
      focusRing: { tested: true, count: 0, samples: [] },
      escRestore: { tested: false, count: 0, samples: [] },
    });
    const cleanShot = { id: "home.desktop-light", error: null, pageErrors: [], consoleErrors: [], failedRequests: [], checks: cleanChecks() };
    expect(evaluateGates({ candidate: [cleanShot], baseline: [cleanShot] })).toMatchObject({ ok: true, physicsDefects: 0, failures: [] });

    const brokenShot = {
      ...cleanShot,
      checks: {
        ...cleanChecks(),
        clippedText: { count: 1, samples: [{ selector: "span.title", text: "Long truncated label", scrollWidth: 220, clientWidth: 120 }] },
        proseMeasure: { count: 1, samples: [{ selector: "article.body", ch: 102, range: "45-80ch" }] },
        cls: { value: 0.14, count: 1 },
        focusRing: { tested: true, count: 1, samples: ["button.save has no visible keyboard focus ring"] },
      },
    };
    // Even if baseline also had defects, Layer 1 v2 demands a zero-defect candidate floor!
    const gate = evaluateGates({ candidate: [brokenShot], baseline: [brokenShot] });
    expect(gate.ok).toBe(false);
    expect(gate.physicsDefects).toBe(4);
    expect(gate.failures.join("\n")).toContain("span.title");
    expect(gate.failures.join("\n")).toContain("102ch");
    expect(gate.failures.join("\n")).toContain("CLS=0.14");
    expect(gate.failures.join("\n")).toContain("no visible keyboard focus ring");
  });

  test("aggregateJourneyChecks merges step physics counts, samples, CLS max, scrollAnchor, and focus probes", () => {
    const merged = aggregateJourneyChecks(
      [
        { id: "s1", checks: { overflowX: false, contrast: { count: 1, samples: [{ selector: "p", text: "a", ratio: 2, required: 4.5 }] }, cls: { value: 0.01, count: 1 } } },
        { id: "s2", checks: { overflowX: true, overflowDeltaPx: 18, contrast: { count: 0, samples: [] }, cls: { value: 0.05, count: 1 } } },
      ],
      { count: 1, samples: [{ step: "s2", target: "window", before: 100, after: 0, delta: -100 }] },
      { tested: true, count: 0, samples: [] },
      { tested: true, count: 1, samples: ["focus was lost to <body> after pressing Escape"] },
    );
    expect(merged.overflowX).toBe(true);
    expect(merged.contrast.count).toBe(1);
    expect(merged.cls.value).toBe(0.05);
    expect(sumPhysicsDefects(checkTotals([{ checks: merged }]))).toBe(5); // overflow + contrast + cls + scrollAnchor + escRestore
  });
});

describe("Layer 3 binary jobChecks + 2-pass swapped pairwise A/B", () => {
  const config = validateConfig(base(), FILE, { briefText: BRIEF });

  test("systemPrompt anchors to ui-brief.md, permits unrestricted evolution, and makes frontend-avoid optional & non-invalidating", () => {
    const avoidPath = join(scratch, "optional-avoid.md");
    writeFileSync(avoidPath, "# Avoid\n## Patterns\n- Neon rainbow gradients\n");
    expect(optionalAvoidList(avoidPath)).toEqual(["Neon rainbow gradients"]);
    expect(optionalAvoidList(join(scratch, "does-not-exist.md"))).toEqual([]);

    const prompt = systemPrompt(config, optionalAvoidList(avoidPath), [{ id: "cta-clear", fix: "Elevate button contrast" }]);
    expect(prompt).toContain("Unrestricted design evolution is explicitly welcome");
    expect(prompt).toContain(BRIEF);
    expect(prompt).toContain("Optional supplementary preferences");
    expect(prompt).toContain("Neon rainbow gradients");
    expect(prompt).toContain("[cta-clear] Elevate button contrast");

    // Changing frontend-avoid.md NEVER changes run identity!
    const id1 = identity(config);
    writeFileSync(avoidPath, "# Avoid\n## Patterns\n- Completely different pattern\n");
    const id2 = identity(config);
    expect(id1).toBe(id2);
    expect(councilVersion()).toHaveLength(12);
  });

  test("readPairwiseOutput enforces concrete region citation & actionable fix on every FAIL", () => {
    const valid = readPairwiseOutput(
      {
        winner: "B",
        confidence: "clear",
        rationale: "Design B has cleaner hierarchy.",
        improvements: [],
        regressions: [],
        jobChecks: [
          { id: "cta-clear", designA: { pass: false, region: "top bar", reason: "buried", fix: "elevate CTA" }, designB: { pass: true, region: "", reason: "", fix: "" } },
          { id: "flow-smooth", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
        ],
      },
      { aKey: "champion", bKey: "candidate" },
      config,
    );
    expect(valid.winner).toBe("candidate");
    expect(valid.checks["cta-clear"].champion.pass).toBe(false);
    expect(valid.checks["cta-clear"].candidate.pass).toBe(true);

    // Missing region citation on FAIL -> JudgeOutputError
    expect(() =>
      readPairwiseOutput(
        {
          winner: "A",
          confidence: "clear",
          rationale: "x",
          improvements: [],
          regressions: [],
          jobChecks: [
            { id: "cta-clear", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: false, region: "   ", reason: "bad", fix: "fix it" } },
            { id: "flow-smooth", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
          ],
        },
        { aKey: "champion", bKey: "candidate" },
        config,
      ),
    ).toThrow(JudgeOutputError);
  });

  test("combineSwappedPasses handles consistent win, consistent loss, and order flip = Tie", () => {
    const mkPass = (winner, candPass = true, champPass = true) => ({
      winner,
      rationale: "r",
      checks: {
        "cta-clear": {
          candidate: { pass: candPass, region: candPass ? "" : "hero", reason: candPass ? "" : "dim", fix: candPass ? "" : "brighten" },
          champion: { pass: champPass, region: champPass ? "" : "hero", reason: champPass ? "" : "dim", fix: champPass ? "" : "brighten" },
        },
        "flow-smooth": {
          candidate: { pass: true, region: "", reason: "", fix: "" },
          champion: { pass: true, region: "", reason: "", fix: "" },
        },
      },
    });

    expect(combineSwappedPasses(mkPass("candidate"), mkPass("candidate"), config)).toMatchObject({
      pairwiseVerdict: "candidate",
      orderFlip: false,
      candidatePassed: 2,
      totalChecks: 2,
    });
    expect(combineSwappedPasses(mkPass("champion"), mkPass("champion"), config)).toMatchObject({
      pairwiseVerdict: "champion",
      orderFlip: false,
    });
    // Order flip (Pass 1 picks candidate, Pass 2 picks champion) -> Tie!
    expect(combineSwappedPasses(mkPass("candidate"), mkPass("champion"), config)).toMatchObject({
      pairwiseVerdict: "tie",
      orderFlip: true,
    });
    // Binary check must pass BOTH passes to count as PASS.
    const splitCheck = combineSwappedPasses(mkPass("candidate", true), mkPass("candidate", false), config);
    expect(splitCheck.candidatePassed).toBe(1);
    expect(splitCheck.jobChecks[0]).toMatchObject({ id: "cta-clear", pass: false, candidatePasses: 1, region: "hero", fix: "brighten" });
  });

  test("decideRound promotes winners, reverts regressions, and avoids churn on ties", () => {
    expect(decideRound({ pairwiseVerdict: "candidate", candidatePassed: 2, championPassed: 1, totalChecks: 2, eligible: true }))
      .toEqual({ verdict: "pass", pass: true, promoteChampion: true });
    expect(decideRound({ pairwiseVerdict: "candidate", candidatePassed: 1, championPassed: 1, totalChecks: 2, eligible: true }))
      .toEqual({ verdict: "keep", pass: false, promoteChampion: true });
    expect(decideRound({ pairwiseVerdict: "tie", candidatePassed: 2, championPassed: 1, totalChecks: 2, eligible: true }))
      .toEqual({ verdict: "pass", pass: true, promoteChampion: true });
    expect(decideRound({ pairwiseVerdict: "tie", candidatePassed: 1, championPassed: 1, totalChecks: 2, eligible: true }))
      .toEqual({ verdict: "tie", pass: false, promoteChampion: false });
    expect(decideRound({ pairwiseVerdict: "champion", candidatePassed: 2, championPassed: 2, totalChecks: 2, eligible: true }))
      .toEqual({ verdict: "revert", pass: false, promoteChampion: false });
    expect(decideRound({ pairwiseVerdict: "candidate", candidatePassed: 1, championPassed: 2, totalChecks: 2, eligible: true }))
      .toEqual({ verdict: "revert", pass: false, promoteChampion: false });
  });

  test("runSwappedPairwise executes swapped order [Champion, Candidate] and [Candidate, Champion] and retries output errors", async () => {
    const imgA = join(scratch, "a.png");
    const imgB = join(scratch, "b.png");
    writeFileSync(imgA, makeSolidPng(4, 4, [10, 20, 30]));
    writeFileSync(imgB, makeSolidPng(4, 4, [200, 100, 50]));
    const champ = { key: "champion", shots: [{ id: "home.desktop-light", kind: "screen", title: "Home", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: imgA }] };
    const cand = { key: "candidate", shots: [{ id: "home.desktop-light", kind: "screen", title: "Home", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: imgB }] };

    const expectedCandB64 = encodeImages([cand]).get(imgB).data;
    const seenOrders = [];
    let attempt = 0;
    const outcome = await runSwappedPairwise({
      judge: config.judge,
      championVersion: champ,
      candidateVersion: cand,
      config,
      budgetUsd: 1,
      spend: () => {},
      avoid: [],
      call: async ({ content }) => {
        attempt++;
        const imgs = content.filter((b) => b.type === "image").map((b) => b.source.data);
        const firstIsCand = imgs[0] === expectedCandB64;
        seenOrders.push(firstIsCand ? "cand-first" : "champ-first");
        if (attempt === 1) {
          // Force one JudgeOutputError retry by omitting region on a FAIL
          return {
            costUSD: 0.05,
            output: {
              winner: "B",
              confidence: "clear",
              rationale: "bad",
              improvements: [],
              regressions: [],
              jobChecks: [
                { id: "cta-clear", designA: { pass: false, region: "", reason: "x", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
                { id: "flow-smooth", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
              ],
            },
          };
        }
        return {
          costUSD: 0.05,
          output: {
            winner: firstIsCand ? "A" : "B",
            confidence: "clear",
            rationale: "Candidate wins cleanly",
            improvements: [],
            regressions: [],
            jobChecks: [
              { id: "cta-clear", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
              { id: "flow-smooth", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
            ],
          },
        };
      },
    });
    expect(outcome.pairwiseVerdict).toBe("candidate");
    expect(outcome.orderFlip).toBe(false);
    expect(seenOrders).toContain("champ-first");
    expect(seenOrders).toContain("cand-first");
    expect(attempt).toBe(3); // 1 failed output + 1 retry + 1 swapped pass
    expect(typeof outcome.durationMs).toBe("number");
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
    expect(outcome.usage).toBeUndefined();
    expect(outcome.passes.every((p) => typeof p.durationMs === "number" && p.durationMs >= 0)).toBe(true);
    expect(outcome.passes.every((p) => p.usage === undefined)).toBe(true);
  });

  test("runSwappedPairwise records per-pass durationMs and usage without changing councilVersion()", async () => {
    // Pin councilVersion() so telemetry changes never invalidate existing runs.
    expect(councilVersion()).toBe("2d6a2519519d");

    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(12_340)).toBe("12.3s");
    expect(formatDuration(149_000)).toBe("2m 29s");
    expect(
      sumTokenUsage([
        { input_tokens: 12_000, output_tokens: 200, cache_read_tokens: 4000, total_tokens: 12_200 },
        { input_tokens: 10_000, output_tokens: 300, cache_read_tokens: 2000, total_tokens: 10_300 },
      ]),
    ).toEqual({
      input_tokens: 22_000,
      output_tokens: 500,
      cache_read_tokens: 6000,
      total_tokens: 22_500,
    });
    // Claude CLI usage shape (no total_tokens, uses cache_read_input_tokens / cache_creation_input_tokens).
    const claudeAgg = sumTokenUsage([
      { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 },
    ]);
    expect(claudeAgg).toEqual({
      input_tokens: 500,
      output_tokens: 100,
      cache_read_tokens: 2000,
      cache_creation_tokens: 400,
      total_tokens: 3000,
    });
    // Closed under composition across rounds.
    expect(sumTokenUsage([claudeAgg, claudeAgg])).toEqual({
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 4000,
      cache_creation_tokens: 800,
      total_tokens: 6000,
    });
    expect(formatTokens(claudeAgg)).toContain("3.0k tok");
    expect(formatTokens(claudeAgg)).toContain("2.0k cached");

    // Antigravity / reasoning usage shape with thinking_tokens: preserved in sum & formatted in display without double-counting total_tokens.
    const thinkingAgg = sumTokenUsage([
      { input_tokens: 40_000, output_tokens: 19_500, thinking_tokens: 15_600, cache_read_tokens: 10_000, total_tokens: 59_500 },
      { input_tokens: 41_400, output_tokens: 19_600, thinking_tokens: 15_700, cache_read_tokens: 12_000, total_tokens: 61_000 },
    ]);
    expect(thinkingAgg).toEqual({
      input_tokens: 81_400,
      output_tokens: 39_100,
      thinking_tokens: 31_300,
      cache_read_tokens: 22_000,
      total_tokens: 120_500,
    });
    expect(sumTokenUsage([thinkingAgg, thinkingAgg])).toEqual({
      input_tokens: 162_800,
      output_tokens: 78_200,
      thinking_tokens: 62_600,
      cache_read_tokens: 44_000,
      total_tokens: 241_000,
    });
    expect(formatTokens(thinkingAgg)).toBe("120.5k tok (81.4k in / 39.1k out / 31.3k thinking / 22.0k cached)");
    // Without total_tokens, thinking_tokens does not double-count output_tokens, and reasoning/thoughts aliases map to thinking_tokens.
    expect(sumTokenUsage([{ input_tokens: 1000, output_tokens: 500, reasoning_tokens: 400 }])).toEqual({
      input_tokens: 1000,
      output_tokens: 500,
      thinking_tokens: 400,
      total_tokens: 1500,
    });
    expect(sumTokenUsage([{ thoughts_tokens: 250 }])).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 250,
      total_tokens: 250,
    });

    const imgA = join(scratch, "tel-a.png");
    const imgB = join(scratch, "tel-b.png");
    writeFileSync(imgA, makeSolidPng(8, 8, [10, 20, 30]));
    writeFileSync(imgB, makeSolidPng(8, 8, [200, 100, 50]));
    const champ = { key: "champion", shots: [{ id: "home.desktop-light", kind: "screen", title: "Home", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: imgA }] };
    const cand = { key: "candidate", shots: [{ id: "home.desktop-light", kind: "screen", title: "Home", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: imgB }] };

    let callNum = 0;
    const res = await runSwappedPairwise({
      judge: config.judge,
      championVersion: champ,
      candidateVersion: cand,
      config,
      budgetUsd: 1,
      spend: () => {},
      avoid: [],
      call: async () => {
        const idx = ++callNum;
        return {
          costUSD: 0,
          durationMs: idx === 1 ? 1200 : 1500,
          usage: {
            input_tokens: 10_000 * idx,
            output_tokens: 1000 * idx,
            thinking_tokens: 800 * idx,
            cache_read_tokens: 1000,
            total_tokens: 11_000 * idx,
          },
          output: {
            winner: "tie",
            confidence: "clear",
            rationale: "Equal",
            improvements: [],
            regressions: [],
            jobChecks: [
              { id: "cta-clear", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
              { id: "flow-smooth", designA: { pass: true, region: "", reason: "", fix: "" }, designB: { pass: true, region: "", reason: "", fix: "" } },
            ],
          },
        };
      },
    });
    expect(res.durationMs).toBeGreaterThanOrEqual(1500);
    expect(res.passes[0].durationMs).toBe(1200);
    expect(res.passes[1].durationMs).toBe(1500);
    expect(res.passes[0].usage).toEqual({
      input_tokens: 10_000,
      output_tokens: 1000,
      thinking_tokens: 800,
      cache_read_tokens: 1000,
      total_tokens: 11_000,
    });
    expect(res.passes[1].usage).toEqual({
      input_tokens: 20_000,
      output_tokens: 2000,
      thinking_tokens: 1600,
      cache_read_tokens: 1000,
      total_tokens: 22_000,
    });
    expect(res.usage).toEqual({
      input_tokens: 30_000,
      output_tokens: 3000,
      thinking_tokens: 2400,
      cache_read_tokens: 2000,
      total_tokens: 33_000,
    });
    expect(formatTokens(res.usage)).toContain("2.4k thinking");
  });

  test("checkRequestSize rejects oversized single image or total payload and shotCaption omits steps on single screens", () => {
    expect(() => checkRequestSize(new Map([["big.png", { data: "a".repeat(MAX_IMAGE_BYTES + 1) }]]))).toThrow(JudgeFailedError);
    const chunk = "a".repeat(MAX_IMAGE_BYTES - 10);
    const many = new Map(Array.from({ length: Math.ceil(MAX_REQUEST_BYTES / chunk.length) + 1 }, (_, i) => [`i${i}.png`, { data: chunk }]));
    expect(() => checkRequestSize(many)).toThrow(JudgeFailedError);

    const screenWithSteps = {
      id: "menu.desktop-light",
      kind: "screen",
      title: "Menu",
      view: "desktop-light",
      scheme: "light",
      width: 1280,
      height: 800,
      file: "x.png",
      steps: [{ kind: "click", arg: "button" }],
    };
    const { content } = buildPairwiseContent({ shots: [screenWithSteps] }, { shots: [screenWithSteps] }, config, new Map());
    const textBlocks = content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    expect(textBlocks).not.toContain("undefined");
    expect(textBlocks).not.toContain("· steps:");
  });

  test("pixel-identical short-circuit makes 0 judge calls when all shots match Champion", async () => {
    const dir = mkdtempSync(join(scratch, "short-circuit-all-"));
    const p1 = join(dir, "s1.png");
    const p2 = join(dir, "s2.png");
    const p1Copy = join(dir, "s1-copy.png");
    const p2Copy = join(dir, "s2-copy.png");
    const b1 = makeSolidPng(16, 16, [20, 40, 60]);
    const b2 = makeSolidPng(16, 16, [80, 100, 120]);
    writeFileSync(p1, b1);
    writeFileSync(p1Copy, b1);
    writeFileSync(p2, b2);
    writeFileSync(p2Copy, b2);

    const champ = {
      key: "champion",
      shots: [
        { id: "home.desktop-light", targetId: "home", kind: "screen", title: "Home", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: p1 },
        { id: "search-flow.desktop-light", targetId: "search-flow", kind: "journey", title: "Search", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: p2 },
      ],
    };
    const cand = {
      key: "candidate",
      shots: [
        { ...champ.shots[0], file: p1Copy },
        { ...champ.shots[1], file: p2Copy },
      ],
    };

    const diff = diffVersions(champ, cand);
    expect(diff.allIdentical).toBe(true);
    expect([...diff.unchangedTargetIds].sort()).toEqual(["home", "search-flow"]);

    let calls = 0;
    let spentUsd = 0;
    const result = await runSwappedPairwise({
      judge: config.judge,
      championVersion: champ,
      candidateVersion: cand,
      config,
      budgetUsd: 2,
      spend: (usd) => { spentUsd += usd; },
      avoid: [],
      championJobChecks: new Map([
        ["cta-clear", { pass: true, region: "", reason: "", fix: "" }],
        ["flow-smooth", { pass: false, region: "pane", reason: "cramped", fix: "widen" }],
      ]),
      call: async () => {
        calls++;
        throw new Error("should not call judge");
      },
    });
    expect(calls).toBe(0);
    expect(spentUsd).toBe(0);
    expect(result.shortCircuited).toBe(true);
    expect(result.pairwiseVerdict).toBe("tie");
    expect(result.orderFlip).toBe(false);
    expect(result.candidatePassed).toBe(1);
    expect(result.championPassed).toBe(1);
    expect(result.jobChecks.map((c) => [c.id, c.pass, c.carriedForward])).toEqual([
      ["cta-clear", true, true],
      ["flow-smooth", false, true],
    ]);
    expect(decideRound({ ...result, eligible: true })).toEqual({ verdict: "tie", pass: false, promoteChampion: false });
  });

  test("partial pixel-diff omits identical shots from prompt, carries forward unchanged screen-scoped jobChecks, and evaluates changed + all checks", async () => {
    const dir = mkdtempSync(join(scratch, "short-circuit-partial-"));
    const homeBase = join(dir, "home-base.png");
    const homeNew = join(dir, "home-new.png");
    const flowSameA = join(dir, "flow-a.png");
    const flowSameB = join(dir, "flow-b.png");
    writeFileSync(homeBase, makeSolidPng(16, 16, [10, 20, 30]));
    writeFileSync(homeNew, makeSolidPng(16, 16, [220, 150, 30]));
    const flowBuf = makeSolidPng(16, 16, [90, 90, 90]);
    writeFileSync(flowSameA, flowBuf);
    writeFileSync(flowSameB, flowBuf);

    const cfgWithAll = validateConfig(
      base({
        screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light"] }],
        jobChecks: [
          { id: "cta-clear", screen: "home", assertion: "Primary CTA clear." },
          { id: "flow-smooth", screen: "search-flow", assertion: "Search flow smooth." },
          { id: "global-coherence", screen: "all", assertion: "Coherent across screens." },
        ],
      }),
      FILE,
      { briefText: BRIEF },
    );

    const champ = {
      key: "champion",
      shots: [
        { id: "home.desktop-light", targetId: "home", kind: "screen", title: "Home", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: homeBase },
        { id: "search-flow.desktop-light", targetId: "search-flow", kind: "journey", title: "Search", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: flowSameA },
      ],
    };
    const cand = {
      key: "candidate",
      shots: [
        { ...champ.shots[0], file: homeNew },
        { ...champ.shots[1], file: flowSameB },
      ],
    };

    // Without prior Champion check outcomes (Round 1), unchanged screen needed by flow-smooth stays attached!
    const planNoHistory = planPairwiseDiff(champ, cand, cfgWithAll, null);
    expect(planNoHistory.activeJobChecks.map((c) => c.id)).toEqual(["cta-clear", "flow-smooth", "global-coherence"]);
    expect(planNoHistory.omittedShotIds.has("search-flow.desktop-light")).toBe(false);

    // With Champion jobCheck history, flow-smooth is carried forward and search-flow.desktop-light is omitted!
    const champHistory = championJobChecksOf(
      [
        {
          round: 1,
          sha: "1111",
          jobChecks: [
            { id: "cta-clear", pass: false, region: "hero", reason: "dim", fix: "brighten" },
            { id: "flow-smooth", pass: true, region: "", reason: "", fix: "" },
            { id: "global-coherence", pass: true, region: "", reason: "", fix: "" },
          ],
        },
      ],
      { round: 1, sha: "1111" },
    );

    const seenSchemas = [];
    const seenImageCounts = [];
    const seenTexts = [];
    const expectedHomeNewB64 = encodeImages([{ shots: [cand.shots[0]] }]).get(homeNew).data;

    const outcome = await runSwappedPairwise({
      judge: cfgWithAll.judge,
      championVersion: champ,
      candidateVersion: cand,
      config: cfgWithAll,
      budgetUsd: 1,
      spend: () => {},
      avoid: [],
      championJobChecks: champHistory,
      call: async ({ content, schema }) => {
        const imgs = content.filter((b) => b.type === "image");
        seenImageCounts.push(imgs.length);
        seenSchemas.push(schema.properties.jobChecks.items.properties.id.enum);
        seenTexts.push(content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
        const firstIsCand = imgs[0].source.data === expectedHomeNewB64;
        return {
          costUSD: 0.01,
          output: {
            winner: firstIsCand ? "A" : "B",
            confidence: "clear",
            rationale: "Changed home screen improved",
            improvements: [],
            regressions: [],
            // Judge returns ONLY activeJobChecks (cta-clear + global-coherence), NOT carried-forward flow-smooth!
            jobChecks: [
              {
                id: "cta-clear",
                designA: firstIsCand ? { pass: true, region: "", reason: "", fix: "" } : { pass: false, region: "hero", reason: "dim", fix: "brighten" },
                designB: firstIsCand ? { pass: false, region: "hero", reason: "dim", fix: "brighten" } : { pass: true, region: "", reason: "", fix: "" },
              },
              {
                id: "global-coherence",
                designA: { pass: true, region: "", reason: "", fix: "" },
                designB: { pass: true, region: "", reason: "", fix: "" },
              },
            ],
          },
        };
      },
    });

    // Only 1 changed shot per design = 2 image blocks total (not 4!)
    expect(seenImageCounts).toEqual([2, 2]);
    expect(seenSchemas).toEqual([["cta-clear", "global-coherence"], ["cta-clear", "global-coherence"]]);
    expect(seenTexts[0]).toContain("Unchanged captures omitted (pixel-identical between Design A and Design B): search-flow.desktop-light");
    expect(seenTexts[0]).not.toContain("- flow-smooth");
    expect(outcome.shortCircuited).toBe(false);
    expect(outcome.omittedShots).toEqual(["search-flow.desktop-light"]);
    expect(outcome.pairwiseVerdict).toBe("candidate");
    expect(outcome.candidatePassed).toBe(3);
    expect(outcome.championPassed).toBe(2);
    expect(outcome.totalChecks).toBe(3);
    expect(outcome.jobChecks.map((c) => [c.id, c.pass, c.championPass, Boolean(c.carriedForward)])).toEqual([
      ["cta-clear", true, false, false],
      ["flow-smooth", true, true, true],
      ["global-coherence", true, true, false],
    ]);

    // Partially-changed target: home.desktop-light changes while home.phone-light stays identical.
    // Because cta-clear targets "home" (active), BOTH views of "home" must remain attached!
    const phoneSameA = join(dir, "phone-a.png");
    const phoneSameB = join(dir, "phone-b.png");
    const phoneBuf = makeSolidPng(16, 16, [45, 55, 65]);
    writeFileSync(phoneSameA, phoneBuf);
    writeFileSync(phoneSameB, phoneBuf);
    const multiViewCfg = validateConfig(
      base({
        screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light", "phone-dark"] }],
        jobChecks: [
          { id: "cta-clear", screen: "home", assertion: "CTA clear on all home views." },
          { id: "flow-smooth", screen: "search-flow", assertion: "Search flow smooth." },
        ],
      }),
      FILE,
      { briefText: BRIEF },
    );
    const multiPlan = planPairwiseDiff(
      {
        key: "champion",
        shots: [
          { id: "home.desktop-light", targetId: "home", file: homeBase },
          { id: "home.phone-dark", targetId: "home", file: phoneSameA },
          { id: "search-flow.desktop-light", targetId: "search-flow", file: flowSameA },
        ],
      },
      {
        key: "candidate",
        shots: [
          { id: "home.desktop-light", targetId: "home", file: homeNew },
          { id: "home.phone-dark", targetId: "home", file: phoneSameB },
          { id: "search-flow.desktop-light", targetId: "search-flow", file: flowSameB },
        ],
      },
      multiViewCfg,
      champHistory,
    );
    expect(multiPlan.omittedShotIds.has("home.phone-dark")).toBe(false);
    expect(multiPlan.omittedShotIds.has("search-flow.desktop-light")).toBe(true);
    expect(multiPlan.activeJobChecks.map((c) => c.id)).toEqual(["cta-clear"]);
  });

  test("partial pixel-diff never carries forward prior FAIL jobChecks when any capture changed", async () => {
    const dir = mkdtempSync(join(scratch, "partial-recheck-fail-"));
    const patOld = join(dir, "pat-old.png");
    const patFixed = join(dir, "pat-fixed.png");
    const flowSameA = join(dir, "flow-a.png");
    const flowSameB = join(dir, "flow-b.png");
    const settingsSameA = join(dir, "settings-a.png");
    const settingsSameB = join(dir, "settings-b.png");
    writeFileSync(patOld, makeSolidPng(16, 16, [20, 30, 40]));
    writeFileSync(patFixed, makeSolidPng(16, 16, [230, 210, 40]));
    const flowBuf = makeSolidPng(16, 16, [90, 95, 100]);
    writeFileSync(flowSameA, flowBuf);
    writeFileSync(flowSameB, flowBuf);
    const settingsBuf = makeSolidPng(16, 16, [140, 145, 150]);
    writeFileSync(settingsSameA, settingsBuf);
    writeFileSync(settingsSameB, settingsBuf);

    const cfg = validateConfig(
      base({
        screens: [
          { id: "api-access-pat", title: "API Access PAT", path: "/pat", views: ["phone-light"] },
          { id: "settings", title: "Settings", path: "/settings", views: ["desktop-light"] },
        ],
        journeys: [
          {
            id: "workspace-mobile-flow",
            title: "Workspace mobile flow",
            path: "/workspace",
            views: ["phone-light"],
            steps: [
              { id: "initial", label: "Open workspace", actions: [] },
              { id: "panel", label: "Open panel", actions: [{ click: "button" }] },
            ],
          },
        ],
        jobChecks: [
          { id: "mobile-ergonomics", screen: "workspace-mobile-flow", assertion: "Mobile flows and controls stay ergonomic." },
          { id: "settings-ok", screen: "settings", assertion: "Settings form stays legible." },
        ],
      }),
      FILE,
      { briefText: BRIEF },
    );

    const champ = {
      key: "champion",
      shots: [
        { id: "api-access-pat.phone-light", targetId: "api-access-pat", kind: "screen", title: "API Access PAT", view: "phone-light", scheme: "light", width: 390, height: 844, file: patOld },
        { id: "workspace-mobile-flow.phone-light", targetId: "workspace-mobile-flow", kind: "journey", title: "Workspace mobile flow", view: "phone-light", scheme: "light", width: 390, height: 844, file: flowSameA },
        { id: "settings.desktop-light", targetId: "settings", kind: "screen", title: "Settings", view: "desktop-light", scheme: "light", width: 1280, height: 800, file: settingsSameA },
      ],
    };
    const cand = {
      key: "candidate",
      shots: [
        { ...champ.shots[0], file: patFixed },
        { ...champ.shots[1], file: flowSameB },
        { ...champ.shots[2], file: settingsSameB },
      ],
    };

    // Round 1 failed mobile-ergonomics citing api-access-pat.phone-light while settings-ok passed.
    const champHistory = championJobChecksOf(
      [
        {
          round: 1,
          sha: "1111",
          jobChecks: [
            {
              id: "mobile-ergonomics",
              pass: false,
              region: "api-access-pat.phone-light token button",
              reason: "crowded mobile action row",
              fix: "stack token actions vertically on phone",
            },
            { id: "settings-ok", pass: true, region: "", reason: "", fix: "" },
          ],
        },
      ],
      { round: 1, sha: "1111" },
    );

    // Even though workspace-mobile-flow.phone-light is pixel-identical, mobile-ergonomics must NOT be carried forward!
    const plan = planPairwiseDiff(champ, cand, cfg, champHistory);
    expect(plan.allIdentical).toBe(false);
    expect(plan.activeJobChecks.map((c) => c.id)).toEqual(["mobile-ergonomics"]);
    expect([...plan.carriedChecks.keys()]).toEqual(["settings-ok"]);
    expect(plan.carriedChecks.get("settings-ok").pass).toBe(true);
    expect(plan.omittedShotIds.has("workspace-mobile-flow.phone-light")).toBe(false);
    expect(plan.omittedShotIds.has("api-access-pat.phone-light")).toBe(false);
    expect(plan.omittedShotIds.has("settings.desktop-light")).toBe(true);

    // Also verify shot-id-scoped prior FAIL check is never carried forward when another shot changed.
    const shotScopedCfg = validateConfig(
      base({
        screens: [
          { id: "api-access-pat", title: "API Access PAT", path: "/pat", views: ["phone-light"] },
          { id: "settings", title: "Settings", path: "/settings", views: ["desktop-light"] },
        ],
        journeys: [
          {
            id: "workspace-mobile-flow",
            title: "Workspace mobile flow",
            path: "/workspace",
            views: ["phone-light"],
            steps: [
              { id: "initial", label: "Open workspace", actions: [] },
              { id: "panel", label: "Open panel", actions: [{ click: "button" }] },
            ],
          },
        ],
        jobChecks: [
          { id: "mobile-ergonomics", screen: "workspace-mobile-flow.phone-light", assertion: "Mobile flow ergonomic." },
          { id: "settings-ok", screen: "settings.desktop-light", assertion: "Settings legible." },
        ],
      }),
      FILE,
      { briefText: BRIEF },
    );
    const shotScopedPlan = planPairwiseDiff(champ, cand, shotScopedCfg, champHistory);
    expect(shotScopedPlan.activeJobChecks.map((c) => c.id)).toEqual(["mobile-ergonomics"]);
    expect([...shotScopedPlan.carriedChecks.keys()]).toEqual(["settings-ok"]);
    expect(shotScopedPlan.omittedShotIds.has("workspace-mobile-flow.phone-light")).toBe(false);
    expect(shotScopedPlan.omittedShotIds.has("settings.desktop-light")).toBe(true);

    // End-to-end swapped pairwise run: judge re-evaluates mobile-ergonomics and sees the cross-screen fix pass!
    const seenSchemas = [];
    const seenImageCounts = [];
    const seenTexts = [];
    const expectedPatFixedB64 = encodeImages([{ shots: [cand.shots[0]] }]).get(patFixed).data;

    const outcome = await runSwappedPairwise({
      judge: cfg.judge,
      championVersion: champ,
      candidateVersion: cand,
      config: cfg,
      budgetUsd: 1,
      spend: () => {},
      avoid: [],
      championJobChecks: champHistory,
      call: async ({ content, schema }) => {
        const imgs = content.filter((b) => b.type === "image");
        seenImageCounts.push(imgs.length);
        seenSchemas.push(schema.properties.jobChecks.items.properties.id.enum);
        seenTexts.push(content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
        const firstIsCand = imgs[0].source.data === expectedPatFixedB64;
        return {
          costUSD: 0.01,
          output: {
            winner: firstIsCand ? "A" : "B",
            confidence: "clear",
            rationale: "Fixed api-access-pat mobile action row resolves mobile ergonomics",
            improvements: [],
            regressions: [],
            jobChecks: [
              {
                id: "mobile-ergonomics",
                designA: firstIsCand
                  ? { pass: true, region: "", reason: "", fix: "" }
                  : { pass: false, region: "api-access-pat.phone-light token button", reason: "crowded", fix: "stack vertically" },
                designB: firstIsCand
                  ? { pass: false, region: "api-access-pat.phone-light token button", reason: "crowded", fix: "stack vertically" }
                  : { pass: true, region: "", reason: "", fix: "" },
              },
            ],
          },
        };
      },
    });

    // Changed shot (api-access-pat) + re-evaluated FAIL screen (workspace-mobile-flow) = 2 shots per design = 4 images
    expect(seenImageCounts).toEqual([4, 4]);
    expect(seenSchemas).toEqual([["mobile-ergonomics"], ["mobile-ergonomics"]]);
    expect(seenTexts[0]).toContain("Unchanged captures omitted (pixel-identical between Design A and Design B): settings.desktop-light");
    expect(seenTexts[0]).toContain("- mobile-ergonomics");
    expect(seenTexts[0]).not.toContain("- settings-ok");
    expect(outcome.shortCircuited).toBe(false);
    expect(outcome.omittedShots).toEqual(["settings.desktop-light"]);
    expect(outcome.pairwiseVerdict).toBe("candidate");
    expect(outcome.candidatePassed).toBe(2);
    expect(outcome.championPassed).toBe(1);
    expect(outcome.totalChecks).toBe(2);
    expect(outcome.jobChecks.map((c) => [c.id, c.pass, c.championPass, Boolean(c.carriedForward)])).toEqual([
      ["mobile-ergonomics", true, false, false],
      ["settings-ok", true, true, true],
    ]);
    expect(decideRound({ ...outcome, eligible: true })).toEqual({
      verdict: "pass",
      pass: true,
      promoteChampion: true,
    });
  });

  test("championJobChecksOf ignores unjudged short-circuited baseline rounds and preserves citations across carried-forward rounds", () => {
    // Round 1 short-circuited against baseline before baseline was ever judged -> must return null (no fabricated FAILs!)
    const onlyShortCircuited = [
      {
        round: 1,
        champion: { round: null, sha: "0000", promoted: false },
        pairwise: { shortCircuited: true, passes: [] },
        jobChecks: [
          { id: "cta-clear", pass: false, championPass: false, carriedForward: true, unjudged: true, region: "", reason: "pixel-identical", fix: "" },
        ],
      },
    ];
    expect(championJobChecksOf(onlyShortCircuited, { round: null, sha: "0000" })).toBeNull();

    // Round 1 judged baseline (failing check with real citation); Round 2 carried it forward (not in passes);
    // Round 3 must still preserve Round 1's real region/reason/fix!
    const judgedThenCarried = [
      {
        round: 1,
        champion: { round: null, sha: "0000", promoted: false },
        pairwise: {
          shortCircuited: false,
          passes: [
            { checks: { "cta-clear": { champion: { pass: false, region: "top nav", reason: "low contrast", fix: "darken button" } } } },
            { checks: { "cta-clear": { champion: { pass: false, region: "top nav", reason: "low contrast", fix: "darken button" } } } },
          ],
        },
        jobChecks: [{ id: "cta-clear", pass: false, championPass: false, region: "top nav", reason: "low contrast", fix: "darken button" }],
      },
      {
        round: 2,
        champion: { round: null, sha: "0000", promoted: false },
        pairwise: { shortCircuited: false, passes: [{ checks: {} }, { checks: {} }] },
        jobChecks: [{ id: "cta-clear", pass: false, championPass: false, carriedForward: true, region: "top nav", reason: "low contrast", fix: "darken button" }],
      },
    ];
    const preserved = championJobChecksOf(judgedThenCarried, { round: null, sha: "0000" });
    expect(preserved.get("cta-clear")).toEqual({
      pass: false,
      region: "top nav",
      reason: "low contrast",
      fix: "darken button",
    });
  });

  test("encodeImages uses WebP q=85 when cwebp/ffmpeg is available (smaller payload) and falls back cleanly to PNG", () => {
    const dir = mkdtempSync(join(scratch, "webp-judge-"));
    const pngFile = join(dir, "textured.png");
    const pngBytes = makeTexturedPng(240, 160, 42);
    writeFileSync(pngFile, pngBytes);
    const ver = { shots: [{ id: "home.desktop-light", file: pngFile }] };

    // Fallback path (encoder: "none") -> raw PNG
    const pngMap = encodeImages([ver], { encoder: "none" });
    expect(pngMap.get(pngFile).media_type).toBe("image/png");
    expect(pngMap.get(pngFile).data).toBe(pngBytes.toString("base64"));

    // Failing encoder -> clean fallback to PNG
    const failMap = encodeImages([ver], { encoder: "cwebp", spawn: () => ({ exitCode: 1 }) });
    expect(failMap.get(pngFile).media_type).toBe("image/png");

    // Real WebP q=85 encoding on host with cwebp/ffmpeg -> image/webp and smaller base64 payload!
    const hostEncoder = detectWebpEncoder();
    if (hostEncoder !== "none") {
      const webpMap = encodeImages([ver], { encoder: hostEncoder, quality: 85 });
      expect(webpMap.get(pngFile).media_type).toBe("image/webp");
      expect(webpMap.get(pngFile).data.length).toBeLessThan(pngMap.get(pngFile).data.length);
    }
  });

  test("runSwappedPairwise records $0 (not phantom budgetUsd) on failed $0 Antigravity / empty-stream judge calls", async () => {
    const dir = mkdtempSync(join(scratch, "zero-cost-fail-"));
    const imgA = join(dir, "a.png");
    const imgB = join(dir, "b.png");
    writeFileSync(imgA, makeSolidPng(8, 8, [10, 10, 10]));
    writeFileSync(imgB, makeSolidPng(8, 8, [200, 200, 200]));
    const champ = { key: "champion", shots: [{ id: "home.desktop-light", file: imgA }] };
    const cand = { key: "candidate", shots: [{ id: "home.desktop-light", file: imgB }] };

    // 1. Antigravity ClaudeCallError with costUSD: 0 -> records $0 across all retries
    const agySpends = [];
    await expect(
      runSwappedPairwise({
        judge: config.judge,
        championVersion: champ,
        candidateVersion: cand,
        config,
        budgetUsd: 3,
        spend: (usd) => agySpends.push(usd),
        avoid: [],
        call: async () => {
          throw new ClaudeCallError("Judge call: Empty stream (exit 1)", { code: 1, costUSD: 0, provider: "antigravity" });
        },
      }),
    ).rejects.toThrow(JudgeFailedError);
    expect(agySpends.length).toBeGreaterThan(0);
    expect(agySpends.reduce((a, b) => a + b, 0)).toBe(0);

    // 2. Empty-stream error with null costUSD and no events -> also records $0
    const emptySpends = [];
    await expect(
      runSwappedPairwise({
        judge: config.judge,
        championVersion: champ,
        candidateVersion: cand,
        config,
        budgetUsd: 3,
        spend: (usd) => emptySpends.push(usd),
        avoid: [],
        call: async () => {
          throw new ClaudeCallError("Judge call: Empty stream (exit 1)", { code: 1 });
        },
      }),
    ).rejects.toThrow(JudgeFailedError);
    expect(emptySpends.reduce((a, b) => a + b, 0)).toBe(0);

    // 3. Unknown-cost billed failure (non-empty stream, costUSD: null, not Antigravity) -> still records conservative budgetUsd
    const paidSpends = [];
    await expect(
      runSwappedPairwise({
        judge: { model: "claude-opus-5-5", effort: "high" },
        championVersion: champ,
        candidateVersion: cand,
        config,
        budgetUsd: 2.5,
        spend: (usd) => paidSpends.push(usd),
        avoid: [],
        call: async () => {
          throw new ClaudeCallError("Judge call did not finish: Process timeout", {
            events: [{ type: "system", subtype: "init" }],
          });
        },
      }),
    ).rejects.toThrow(JudgeFailedError);
    expect(paidSpends.every((usd) => usd === 2.5)).toBe(true);
  });
});

describe("Layer 4 decision.tsv ledger, plateau, locks, and HTML report", () => {
  test("writes and reads decision.tsv with exact schema columns and sanitizes tabs/newlines", () => {
    const file = join(scratch, "ledger", "decision.tsv");
    appendDecisionRow(file, {
      id: "round-1",
      hypothesis: "Improve\tcard\nspacing",
      commit: "abcdef123456",
      physics_defects: 0,
      job_checks_passed: "2/2",
      pairwise_verdict: "candidate",
      verdict: "pass",
      note: "new champion",
    });
    const raw = readFileSync(file, "utf8");
    expect(raw.split("\n")[0]).toBe(DECISION_COLUMNS.join("\t"));
    const rows = readDecisions(file);
    expect(rows).toEqual([
      {
        id: "round-1",
        hypothesis: "Improve card spacing",
        commit: "abcdef123456",
        physics_defects: "0",
        job_checks_passed: "2/2",
        pairwise_verdict: "candidate",
        verdict: "pass",
        note: "new champion",
      },
    ]);
    expect(sanitizeTsv("a\tb\nc")).toBe("a b c");
  });

  test("jobLedger tracks unfixed, resolved, returning jobChecks and caps settledFixes", () => {
    const r = (round, sha, passMap) => ({
      round,
      sha,
      jobChecks: Object.entries(passMap).map(([id, pass]) => ({ id, pass, fix: `Fix ${id} in Design A` })),
    });
    const entries = jobLedger([
      r(1, "s1", { a: false, b: false }),
      r(2, "s2", { a: true, b: false }),
    ]);
    expect(entries.get("a")).toMatchObject({ state: "resolved", resolvedIn: 2 });
    expect(entries.get("b")).toMatchObject({ state: "open", since: 1 });
    expect(settledFixes(entries)).toEqual([{ id: "a", fix: "Fix a in the interface" }]);

    const marked = markJobChecks([{ id: "a", pass: false }, { id: "b", pass: false }], entries);
    expect(marked[0].returns).toMatchObject({ round: 2 });
    expect(marked[1].since).toBe(1);

    const many = jobLedger([
      r(1, "x1", Object.fromEntries(Array.from({ length: SETTLED_MAX + 5 }, (_, i) => [`c${i}`, false]))),
      r(2, "x2", Object.fromEntries(Array.from({ length: SETTLED_MAX + 5 }, (_, i) => [`c${i}`, true]))),
    ]);
    expect(settledFixes(many)).toHaveLength(SETTLED_MAX);
  });

  test("jobLedger skips short-circuited rounds and unjudged placeholders without corrupting since/returns or falsely resolving", () => {
    const shortCircuitedR1 = {
      round: 1,
      sha: "s1",
      pairwise: { shortCircuited: true },
      jobChecks: [
        { id: "a", pass: false, unjudged: true, carriedForward: true, fix: "" },
        { id: "b", pass: false, unjudged: true, carriedForward: true, fix: "" },
      ],
    };
    const judgedR2 = {
      round: 2,
      sha: "s2",
      pairwise: { shortCircuited: false },
      jobChecks: [
        { id: "a", pass: false, fix: "Fix a" },
        { id: "b", pass: true, fix: "" },
      ],
    };
    const judgedR3 = {
      round: 3,
      sha: "s3",
      pairwise: { shortCircuited: false },
      jobChecks: [
        { id: "a", pass: true, fix: "" },
        { id: "b", pass: false, fix: "Fix b" },
      ],
    };

    // Unjudged short-circuited Round 1 records no open failures.
    const afterR1 = jobLedger([shortCircuitedR1]);
    expect(afterR1.size).toBe(0);
    expect(markJobChecks([{ id: "a", pass: false }, { id: "b", pass: true }], afterR1)).toEqual([
      { id: "a", pass: false },
      { id: "b", pass: true },
    ]);

    // Round 2 opens "a" at round 2 (not 1) and does not falsely resolve "b" in round 2.
    const afterR2 = jobLedger([shortCircuitedR1, judgedR2]);
    expect(afterR2.get("a")).toMatchObject({ state: "open", since: 2, fix: "Fix a", resolvedIn: null, settled: null });
    expect(afterR2.has("b")).toBe(false);
    expect(settledFixes(afterR2)).toEqual([]);
    const markedAtR3 = markJobChecks([{ id: "a", pass: false }, { id: "b", pass: false }], afterR2);
    expect(markedAtR3[0].since).toBe(2);
    expect(markedAtR3[0].returns).toBeUndefined();
    expect(markedAtR3[1].since).toBeUndefined();
    expect(markedAtR3[1].returns).toBeUndefined();

    // Round 3 resolves "a" at round 3 and opens "b" at round 3; a later regression of "a" cites round 3.
    const afterR3 = jobLedger([shortCircuitedR1, judgedR2, judgedR3]);
    expect(afterR3.get("a")).toMatchObject({ state: "resolved", since: 2, resolvedIn: 3, settled: { round: 3, fix: "Fix a" } });
    expect(afterR3.get("b")).toMatchObject({ state: "open", since: 3, fix: "Fix b", resolvedIn: null, settled: null });
    const markedAtR4 = markJobChecks([{ id: "a", pass: false }, { id: "b", pass: false }], afterR3);
    expect(markedAtR4[0].returns).toEqual({ round: 3, fix: "Fix a" });
    expect(markedAtR4[0].since).toBeUndefined();
    expect(markedAtR4[1].since).toBe(3);
    expect(markedAtR4[1].returns).toBeUndefined();

    // A short-circuited round after an open failure does not falsely resolve it.
    const openR1 = {
      round: 1,
      sha: "o1",
      pairwise: { shortCircuited: false },
      jobChecks: [
        { id: "a", pass: false, fix: "Fix a" },
        { id: "b", pass: false, fix: "Fix b" },
        { id: "c", pass: false, fix: "Fix c" },
      ],
    };
    const shortCircuitedAfterOpen = {
      round: 2,
      sha: "o2",
      pairwise: { shortCircuited: true },
      jobChecks: [
        { id: "a", pass: true, carriedForward: true, fix: "" },
        { id: "b", pass: false, unjudged: true, carriedForward: true, fix: "" },
        { id: "c", pass: true, unjudged: true, carriedForward: true, fix: "" },
      ],
    };
    const afterShortCircuit = jobLedger([openR1, shortCircuitedAfterOpen]);
    expect(afterShortCircuit.get("a")).toMatchObject({ state: "open", since: 1, sha: "o1", resolvedIn: null, settled: null });
    expect(afterShortCircuit.get("b")).toMatchObject({ state: "open", since: 1, sha: "o1", resolvedIn: null, settled: null });
    expect(afterShortCircuit.get("c")).toMatchObject({ state: "open", since: 1, sha: "o1", resolvedIn: null, settled: null });
    expect(settledFixes(afterShortCircuit)).toEqual([]);

    // Individual unjudged checks in a non-short-circuited round neither open nor resolve entries,
    // while judged passing checks in the same round still resolve.
    const unjudgedChecksAfterOpen = {
      round: 3,
      sha: "o3",
      pairwise: { shortCircuited: false },
      jobChecks: [
        { id: "a", pass: false, unjudged: true, fix: "" },
        { id: "b", pass: true, unjudged: true, fix: "" },
        { id: "c", pass: true, fix: "" },
        { id: "d", pass: false, unjudged: true, fix: "" },
      ],
    };
    const afterUnjudgedChecks = jobLedger([openR1, shortCircuitedAfterOpen, unjudgedChecksAfterOpen]);
    expect(afterUnjudgedChecks.get("a")).toMatchObject({ state: "open", since: 1, sha: "o1", resolvedIn: null, settled: null });
    expect(afterUnjudgedChecks.get("b")).toMatchObject({ state: "open", since: 1, sha: "o1", resolvedIn: null, settled: null });
    expect(afterUnjudgedChecks.get("c")).toMatchObject({ state: "resolved", since: 1, resolvedIn: 3, settled: { round: 3, fix: "Fix c" } });
    expect(afterUnjudgedChecks.has("d")).toBe(false);
    expect(settledFixes(afterUnjudgedChecks)).toEqual([{ id: "c", fix: "Fix c" }]);
    expect(markJobChecks([{ id: "a", pass: false, unjudged: true }], afterUnjudgedChecks)).toEqual([
      { id: "a", pass: false, unjudged: true },
    ]);
  });

  test("jobLedger ignores dirty rounds so they cannot resolve issues or pollute settledFixes, while a later clean round resolves", () => {
    const cleanOpen = {
      round: 1,
      sha: "s1",
      dirty: false,
      jobChecks: [
        { id: "a", pass: false, fix: "Fix a" },
        { id: "b", pass: false, fix: "Fix b" },
      ],
    };
    const dirtyTrial = {
      round: 2,
      sha: "s2",
      dirty: true,
      jobChecks: [
        { id: "a", pass: true, fix: "" },
        { id: "b", pass: false, fix: "Dirty fix b" },
        { id: "c", pass: false, fix: "Dirty fix c" },
      ],
    };

    // Dirty round 2 must not resolve "a", overwrite "b"'s sha/fix, or open phantom "c".
    const afterDirty = jobLedger([cleanOpen, dirtyTrial]);
    expect(afterDirty.get("a")).toMatchObject({ state: "open", since: 1, sha: "s1", fix: "Fix a", resolvedIn: null, settled: null });
    expect(afterDirty.get("b")).toMatchObject({ state: "open", since: 1, sha: "s1", fix: "Fix b", resolvedIn: null, settled: null });
    expect(afterDirty.has("c")).toBe(false);
    expect(settledFixes(afterDirty)).toEqual([]);
    expect(markJobChecks([{ id: "a", pass: false }, { id: "c", pass: false }], afterDirty)).toEqual([
      { id: "a", pass: false, since: 1 },
      { id: "c", pass: false },
    ]);

    // A later clean round on another commit still resolves "a" and "b" (even on s2) and does not settle dirty-only "c".
    const cleanResolve = {
      round: 3,
      sha: "s2",
      dirty: false,
      jobChecks: [
        { id: "a", pass: true, fix: "" },
        { id: "b", pass: true, fix: "" },
        { id: "c", pass: true, fix: "" },
      ],
    };
    const afterClean = jobLedger([cleanOpen, dirtyTrial, cleanResolve]);
    expect(afterClean.get("a")).toMatchObject({ state: "resolved", since: 1, resolvedIn: 3, settled: { round: 3, fix: "Fix a" } });
    expect(afterClean.get("b")).toMatchObject({ state: "resolved", since: 1, resolvedIn: 3, settled: { round: 3, fix: "Fix b" } });
    expect(afterClean.has("c")).toBe(false);
    expect(settledFixes(afterClean)).toEqual([
      { id: "a", fix: "Fix a" },
      { id: "b", fix: "Fix b" },
    ]);

    // A later dirty regression cannot reopen a settled issue to overwrite settledFixes on a subsequent clean pass.
    const dirtyRegression = {
      round: 4,
      sha: "s2",
      dirty: true,
      jobChecks: [{ id: "a", pass: false, fix: "Dirty regression fix" }],
    };
    const cleanAfterDirtyRegression = {
      round: 5,
      sha: "s3",
      dirty: false,
      jobChecks: [{ id: "a", pass: true, fix: "" }],
    };
    const afterDirtyRegress = jobLedger([cleanOpen, dirtyTrial, cleanResolve, dirtyRegression, cleanAfterDirtyRegression]);
    expect(afterDirtyRegress.get("a")).toMatchObject({ state: "resolved", resolvedIn: 3, settled: { round: 3, fix: "Fix a" } });
    expect(settledFixes(afterDirtyRegress)).toEqual([
      { id: "a", fix: "Fix a" },
      { id: "b", fix: "Fix b" },
    ]);
  });

  test("championOf, plateau, structuralTried, and scoreLine track climb progression", () => {
    const run = { baseline: { sha: "000000000000" } };
    const r = (round, sha, promoted, verdict, extra = {}) => ({
      round,
      id: `round-${round}`,
      sha,
      verdict,
      pass: verdict === "pass",
      gates: { physicsDefects: 0 },
      pairwise: { pairwiseVerdict: promoted ? "candidate" : "tie", orderFlip: false, candidatePassed: 1, totalChecks: 2 },
      champion: { promoted },
      costUSD: 0.04,
      ...extra,
    });
    const list = [r(1, "111111111111", true, "keep"), r(2, "222222222222", false, "tie"), r(3, "333333333333", false, "revert")];
    expect(championOf(list, run)).toEqual({ round: 1, sha: "111111111111" });
    expect(plateau(list)).toEqual({ plateau: true, judged: 3, lastPromotedAt: 1 });
    expect(structuralTried(list, 1)).toBeNull();
    expect(structuralTried([...list, r(4, "444444444444", false, "tie", { structural: true })], 1)).toEqual({ round: 4, followed: false });
    expect(structuralTried([...list, r(4, "444444444444", false, "tie", { structural: true }), r(5, "555555555555", false, "tie")], 1)).toEqual({ round: 4, followed: true });
    expect(scoreLine(list[0])).toContain("score: round 1 keep · physics=0 · jobs=1/2 · pairwise=candidate · new champion");
  });

  test("lockRun rejects live holder and cleans up stale dead pid lock", () => {
    const dir = join(scratch, "lock-run");
    mkdirSync(dir, { recursive: true });
    const unlock = lockRun({ id: "r1", dir });
    expect(() => lockRun({ id: "r1", dir })).toThrow(RunError);
    unlock();
    writeFileSync(join(dir, "lock"), "99999999");
    utimesSync(join(dir, "lock"), 0, 0);
    const unlock2 = lockRun({ id: "r1", dir });
    unlock2();
  });

  test("renderReport escapes untrusted HTML and embeds filmstrips, physics table, jobChecks matrix, and decision.tsv", () => {
    expect(escape(`<script>"x" & 'y'</script>`)).toBe("&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;");
    const pngPath = join(scratch, "rep.png");
    writeFileSync(pngPath, makeSolidPng(8, 8, [120, 140, 200]));
    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    const html = renderReport({
      config,
      run: { id: "r1", baseline: { rev: "origin/main", sha: "abcdef1234567890" }, council: "abc123" },
      champion: { round: 1, sha: "1234567890ab" },
      spentUSD: 0.04,
      decisions: [{ id: "round-1", hypothesis: "<b>XSS</b>", commit: "1234567890ab", physics_defects: "0", job_checks_passed: "1/2", pairwise_verdict: "candidate", verdict: "keep", note: "new champion" }],
      rounds: [
        {
          round: 1,
          id: "round-1",
          sha: "1234567890ab",
          verdict: "keep",
          pass: false,
          gates: { ok: true, physicsDefects: 0, runtimeErrors: 0, captureErrors: 0, failures: [], totals: { candidate: checkTotals([]), baseline: checkTotals([]) } },
          pairwise: { pairwiseVerdict: "candidate", orderFlip: false, pass1Winner: "candidate", pass2Winner: "candidate", candidatePassed: 1, totalChecks: 2, passes: [{ rationale: "<img onerror=1>" }] },
          jobChecks: [{ id: "cta-clear", screen: "home", assertion: "CTA", pass: false, championPass: false, candidatePasses: 0, region: "<script>bad</script>", reason: "hidden", fix: "<b>show</b>" }],
        },
      ],
      versions: {
        baseline: [{ id: "search-flow.desktop-light", kind: "journey", file: pngPath, steps: [{ id: "s1", label: "Init", file: pngPath, checks: null }] }],
        "round-1": [{ id: "search-flow.desktop-light", kind: "journey", file: pngPath, steps: [{ id: "s1", label: "Init", file: pngPath, checks: null }] }],
      },
    });
    const hostEncoder = detectWebpEncoder();
    const expectedMime = hostEncoder !== "none" ? "data:image/webp;base64," : "data:image/png;base64,";
    expect(html).toContain(expectedMime);
    expect(html).not.toContain("<script>bad</script>");
    expect(html).not.toContain("<b>XSS</b>");
    expect(html).toContain("&lt;script&gt;bad&lt;/script&gt;");
    expect(html).toContain("Decision Ledger (decision.tsv)");
    expect(html).toContain("Binary Job-Check Matrix");
    expect(html).toContain("2-Pass Swapped Pairwise A/B");
    expect(html).toContain("journey filmstrip");

    // PNG fallback when encoder is "none"
    const pngHtml = renderReport({
      config,
      run: { id: "r1", baseline: { rev: "origin/main", sha: "abcdef1234567890" }, council: "abc123" },
      champion: { round: 1, sha: "1234567890ab" },
      spentUSD: 0.04,
      decisions: [],
      rounds: [],
      versions: { baseline: [{ id: "home.desktop-light", kind: "screen", file: pngPath }] },
      encoder: "none",
    });
    expect(pngHtml).toContain("data:image/png;base64,");
  });

  test("renderReport embeds WebP q=82 (smaller than PNG) and --champions-only omits non-champion rounds and their images", () => {
    const dir = mkdtempSync(join(scratch, "report-compact-"));
    const pBase = join(dir, "base.png");
    const pFail = join(dir, "fail.png");
    const pChamp = join(dir, "champ.png");
    const pRev = join(dir, "rev.png");
    writeFileSync(pBase, makeTexturedPng(220, 140, 1));
    writeFileSync(pFail, makeTexturedPng(220, 140, 2));
    writeFileSync(pChamp, makeTexturedPng(220, 140, 3));
    writeFileSync(pRev, makeTexturedPng(220, 140, 4));

    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    const commonArgs = {
      config,
      run: { id: "r-compact", baseline: { rev: "origin/main", sha: "000000000000" }, council: "c1" },
      champion: { round: 2, sha: "222222222222" },
      spentUSD: 0.12,
      decisions: [
        { id: "round-1", hypothesis: "Broken physics", commit: "111111111111", physics_defects: "2", job_checks_passed: "-", pairwise_verdict: "skipped", verdict: "physics_fail", note: "gates" },
        { id: "round-2", hypothesis: "Champion polish", commit: "222222222222", physics_defects: "0", job_checks_passed: "2/2", pairwise_verdict: "candidate", verdict: "pass", note: "new champion" },
        { id: "round-3", hypothesis: "Regressed tweak", commit: "333333333333", physics_defects: "0", job_checks_passed: "1/2", pairwise_verdict: "champion", verdict: "revert", note: "reverted" },
      ],
      rounds: [
        { round: 1, id: "round-1", sha: "111111111111", hypothesis: "Broken physics", verdict: "physics_fail", pass: false, champion: { promoted: false }, gates: { ok: false, physicsDefects: 2, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } } },
        { round: 2, id: "round-2", sha: "222222222222", hypothesis: "Champion polish", verdict: "pass", pass: true, champion: { promoted: true }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } }, pairwise: { pairwiseVerdict: "candidate", orderFlip: false, pass1Winner: "candidate", pass2Winner: "candidate", candidatePassed: 2, championPassed: 0, totalChecks: 2 } },
        { round: 3, id: "round-3", sha: "333333333333", hypothesis: "Regressed tweak", verdict: "revert", pass: false, champion: { promoted: false }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } }, pairwise: { pairwiseVerdict: "champion", orderFlip: false, pass1Winner: "champion", pass2Winner: "champion", candidatePassed: 1, championPassed: 2, totalChecks: 2 } },
      ],
      versions: {
        baseline: [{ id: "home.desktop-light", kind: "screen", file: pBase }],
        "round-1": [{ id: "home.desktop-light", kind: "screen", file: pFail }],
        "round-2": [{ id: "home.desktop-light", kind: "screen", file: pChamp }],
        "round-3": [{ id: "home.desktop-light", kind: "screen", file: pRev }],
      },
    };

    const fullPng = renderReport({ ...commonArgs, encoder: "none" });
    const fullAuto = renderReport(commonArgs);
    const champOnly = renderReport({ ...commonArgs, championsOnly: true });

    const hostEncoder = detectWebpEncoder();
    if (hostEncoder !== "none") {
      expect(fullAuto).toContain("data:image/webp;base64,");
      expect(fullAuto).not.toContain("data:image/png;base64,");
      expect(fullAuto.length).toBeLessThan(fullPng.length);
    }

    // championsOnly keeps baseline + round-2 only, omitting round-1 (physics_fail) & round-3 (revert) timeline/images!
    expect(champOnly).toContain('data-round-key="baseline"');
    expect(champOnly).toContain('data-round-key="round-2"');
    expect(champOnly).not.toContain('data-round-key="round-1"');
    expect(champOnly).not.toContain('data-round-key="round-3"');
    expect(champOnly).toContain("champions-only (2 omitted)");
    // Full decision.tsv ledger stays intact!
    expect(champOnly).toContain("Broken physics");
    expect(champOnly).toContain("Regressed tweak");
    expect(champOnly.length).toBeLessThan(fullAuto.length);
  });

  test("renderReport --champions-only omits redundant individual step frames when composited filmstrips are embedded and falls back when filmstrip is missing", () => {
    const dir = mkdtempSync(join(scratch, "report-steps-omit-"));
    const makeSteps = (prefix, seedBase) => {
      const files = [1, 2, 3].map((idx) => {
        const f = join(dir, `${prefix}-step-${idx}.png`);
        writeFileSync(f, makeTexturedPng(360, 220, seedBase + idx * 17));
        return f;
      });
      const strip = join(dir, `${prefix}-strip.png`);
      compositeFilmstrip(files, strip);
      return {
        strip,
        steps: files.map((file, idx) => ({
          id: `step-${idx + 1}`,
          label: `Step ${idx + 1} label`,
          file,
          checks: { overflowX: false },
        })),
      };
    };

    const baseFlow = makeSteps("base", 10);
    const champFlow = makeSteps("champ", 100);
    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    const round1 = {
      round: 1,
      id: "round-1",
      sha: "111111111111",
      hypothesis: "Champion journey polish",
      verdict: "pass",
      pass: true,
      champion: { promoted: true },
      gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } },
      pairwise: {
        pairwiseVerdict: "candidate",
        orderFlip: false,
        pass1Winner: "candidate",
        pass2Winner: "candidate",
        candidatePassed: 2,
        championPassed: 0,
        totalChecks: 2,
        durationMs: 4200,
        // Legacy round shape: round-level usage omitted thinking_tokens, while passes[].usage retains it.
        usage: { input_tokens: 20_000, output_tokens: 10_000, total_tokens: 30_000 },
        passes: [
          { pass: 1, rationale: "P1", usage: { input_tokens: 10_000, output_tokens: 5_000, thinking_tokens: 4_000, total_tokens: 15_000 } },
          { pass: 2, rationale: "P2", usage: { input_tokens: 10_000, output_tokens: 5_000, thinking_tokens: 4_000, total_tokens: 15_000 } },
        ],
      },
    };
    const reportArgs = {
      config,
      run: { id: "r-steps", baseline: { rev: "origin/main", sha: "000000000000" }, council: "c1" },
      champion: { round: 1, sha: "111111111111" },
      spentUSD: 0.04,
      decisions: [],
      rounds: [round1],
      versions: {
        baseline: [{ id: "flow.desktop-light", kind: "journey", file: baseFlow.strip, steps: baseFlow.steps }],
        "round-1": [{ id: "flow.desktop-light", kind: "journey", file: champFlow.strip, steps: champFlow.steps }],
      },
      encoder: "none",
    };

    const parsePayload = (html) => {
      const m = html.match(/<script id="observatory-data" type="application\/json">([\s\S]*?)<\/script>/);
      expect(m).toBeTruthy();
      return JSON.parse(m[1]);
    };

    const fullHtml = renderReport(reportArgs);
    const fullPayload = parsePayload(fullHtml);
    // Full report embeds 2 filmstrips + 6 individual step frames = 8 inline assets.
    expect(Object.keys(fullPayload.assets)).toHaveLength(8);
    expect(fullPayload.entries.baseline.shots[0].stepsOmitted).toBeUndefined();
    expect(fullPayload.entries.baseline.shots[0].steps.every((s) => Boolean(s.assetKey))).toBe(true);
    expect(fullHtml).toContain("step frames (3)");
    // Re-summed passes[].usage surfaces thinking_tokens even on legacy round JSONs.
    expect(fullHtml).toContain("8.0k thinking");

    const champHtml = renderReport({ ...reportArgs, championsOnly: true });
    const champPayload = parsePayload(champHtml);
    // --champions-only embeds only the 2 composited filmstrips (omitting all 6 redundant step frames).
    expect(Object.keys(champPayload.assets)).toHaveLength(2);
    expect(champPayload.entries.baseline.shots[0].assetKey).toBeTruthy();
    expect(champPayload.entries["round-1"].shots[0].assetKey).toBeTruthy();
    expect(champPayload.entries.baseline.shots[0].stepsOmitted).toBe(true);
    expect(champPayload.entries["round-1"].shots[0].stepsOmitted).toBe(true);
    expect(champPayload.entries.baseline.shots[0].steps.every((s) => s.assetKey === null)).toBe(true);
    const champBody = champHtml.split('<script id="observatory-data"')[0];
    expect(champBody).toContain('data-steps-omitted="true"');
    expect(champBody).toContain("frames in filmstrip above");
    expect(champBody).toContain("Step 1 label");
    expect(champBody).toContain("0 defects");
    expect(champBody).not.toContain("<p class=\"muted\">missing</p>");
    expect(champBody).not.toContain('data-lb-kind="step"');
    expect(champHtml.length).toBeLessThan(fullHtml.length * 0.65);

    // Fallback: when a journey's composited filmstrip is missing, --champions-only still embeds its step frames.
    const missingStripHtml = renderReport({
      ...reportArgs,
      championsOnly: true,
      versions: {
        baseline: [{ id: "flow.desktop-light", kind: "journey", file: join(dir, "missing-strip.png"), steps: baseFlow.steps }],
        "round-1": [{ id: "flow.desktop-light", kind: "journey", file: champFlow.strip, steps: champFlow.steps }],
      },
    });
    const missingPayload = parsePayload(missingStripHtml);
    // 3 baseline step frames (fallback) + 1 round-1 filmstrip = 4 assets.
    expect(Object.keys(missingPayload.assets)).toHaveLength(4);
    expect(missingPayload.entries.baseline.shots[0].stepsOmitted).toBeUndefined();
    expect(missingPayload.entries.baseline.shots[0].steps.every((s) => Boolean(s.assetKey))).toBe(true);
    expect(missingPayload.entries["round-1"].shots[0].stepsOmitted).toBe(true);
  });

  test("printVerifyJudge formats failing jobChecks, result path, non-tie warning, and --json output", () => {
    const sample = {
      run: "20261225-010000",
      at: "2026-12-25T01:00:00.000Z",
      baseline: { rev: "origin/main", sha: "aaaa111122223333" },
      judge: "gemini-4-neon@high",
      ok: true,
      pairwiseVerdict: "tie",
      orderFlip: true,
      pass1Winner: "champion",
      pass2Winner: "candidate",
      candidatePassed: 1,
      championPassed: 1,
      totalChecks: 3,
      costUSD: 0.04,
      spentUSD: 0.12,
      resultFile: "/tmp/runs/20261225-010000/verify-judge.json",
      jobChecks: [
        { id: "cta-clear", screen: "home", assertion: "CTA clear", pass: true, championPass: true, candidatePasses: 2, championPasses: 2, region: "", reason: "", fix: "" },
        { id: "flow-smooth", screen: "search-flow", assertion: "Smooth flow", pass: false, championPass: false, candidatePasses: 1, championPasses: 1, region: "step 2 drawer", reason: "Header overlaps subtitle", fix: "Add 12px top padding to drawer body" },
        { id: "nav-focus", screen: "all", assertion: "Nav focus clear", pass: false, championPass: false, candidatePasses: 0, championPasses: 0, region: "top nav", reason: "Active link indistinct", fix: "Add bottom underline to active nav item" },
      ],
      passes: [],
    };

    const lines = [];
    printVerifyJudge(sample, { write: (line) => lines.push(line) });
    const text = lines.join("\n");
    expect(text).toContain("Judge verify (gemini-4-neon@high): pairwise=tie(flip) (pass1=champion, pass2=candidate) · jobChecks=1/3 · $0.04");
    expect(text).toContain("Binary job checks: 1/3 passed");
    expect(text).toContain("  PASS  cta-clear (home)");
    expect(text).toContain("  FAIL  flow-smooth (search-flow) [1/2]: step 2 drawer — Header overlaps subtitle");
    expect(text).toContain("        fix: Add 12px top padding to drawer body");
    expect(text).toContain("  FAIL  nav-focus (all) [0/2]: top nav — Active link indistinct");
    expect(text).toContain("        fix: Add bottom underline to active nav item");
    expect(text).toContain("Result: /tmp/runs/20261225-010000/verify-judge.json");
    expect(text).not.toContain("Warning:");

    const nonTieLines = [];
    printVerifyJudge(
      { ...sample, ok: false, pairwiseVerdict: "champion", orderFlip: false, pass2Winner: "champion", warning: "judge did not call identical baseline copies a tie across swapped passes.", jobChecks: [] },
      { write: (line) => nonTieLines.push(line) },
    );
    const nonTieText = nonTieLines.join("\n");
    expect(nonTieText).toContain("pairwise=champion");
    expect(nonTieText).not.toContain("Binary job checks:");
    expect(nonTieText).toContain("Warning: judge did not call identical baseline copies a tie across swapped passes.");

    const jsonLines = [];
    printVerifyJudge(sample, { json: true, write: (line) => jsonLines.push(line) });
    expect(JSON.parse(jsonLines.join("\n"))).toEqual(sample);
  });

  test("CLI rejects unknown subcommands and stray arguments with exit 2", async () => {
    expect(await runCli(["bogus"])).toBe(2);
    expect(await runCli(["status", "extra"])).toBe(2);
    expect(await runCli(["--help"])).toBe(0);
  });

  test("applyAutoRevert skips gitignored config files and rolls back cleanly if commit fails", async () => {
    const tmpRepo = mkdtempSync(join(scratch, "revert-rollback-"));
    const git = async (...args) => {
      const r = await runProcess(["git", "-C", tmpRepo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: tmpRepo, env: process.env });
      return r;
    };
    expect((await git("init", "-b", "main")).code).toBe(0);
    expect((await git("config", "user.name", "t")).code).toBe(0);
    expect((await git("config", "user.email", "t@example.invalid")).code).toBe(0);
    expect((await git("config", "commit.gpgsign", "false")).code).toBe(0);
    writeFileSync(join(tmpRepo, ".gitignore"), "ui-climb.json\nui-brief.md\n");
    writeFileSync(join(tmpRepo, "app.txt"), "champion\n");
    expect((await git("add", ".gitignore", "app.txt")).code).toBe(0);
    expect((await git("commit", "-m", "champ")).code).toBe(0);
    const champSha = (await git("rev-parse", "HEAD")).stdout.trim();

    writeFileSync(join(tmpRepo, "app.txt"), "regressed\n");
    expect((await git("add", "app.txt")).code).toBe(0);
    expect((await git("commit", "-m", "regress")).code).toBe(0);
    const regressSha = (await git("rev-parse", "HEAD")).stdout.trim();
    // Untracked gitignored ui-climb.json & ui-brief.md beside repo must not break restore!
    writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2}');
    writeFileSync(join(tmpRepo, "ui-brief.md"), "# Brief\n");

    const cfg = { file: join(tmpRepo, "ui-climb.json"), briefFile: join(tmpRepo, "ui-brief.md") };
    // Force a failing commit via pre-commit hook to verify clean rollback.
    const hook = join(tmpRepo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failed = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: regressSha });
    expect(failed.ok).toBe(false);
    // Working tree must remain cleanly at HEAD ("regressed") with no staged changes left behind!
    expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("regressed\n");
    expect((await git("diff", "--cached")).stdout.trim()).toBe("");
    rmSync(hook);

    // Without failing hook, auto-revert succeeds even when config/brief are gitignored/untracked.
    const ok = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: regressSha });
    expect(ok.ok).toBe(true);
    expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("champion\n");
    expect(readFileSync(join(tmpRepo, "ui-climb.json"), "utf8")).toBe('{"version":2}');
  });

  test("applyAutoRevert refuses dirty working tree or moved HEAD without modifying worktree, index, or HEAD", async () => {
    const tmpRepo = mkdtempSync(join(scratch, "revert-guard-"));
    const git = (...args) =>
      runProcess(["git", "-C", tmpRepo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd: tmpRepo,
        env: process.env,
      });
    expect((await git("init", "-b", "main")).code).toBe(0);
    expect((await git("config", "user.name", "t")).code).toBe(0);
    expect((await git("config", "user.email", "t@example.invalid")).code).toBe(0);
    expect((await git("config", "commit.gpgsign", "false")).code).toBe(0);
    writeFileSync(join(tmpRepo, "app.txt"), "champion\n");
    writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2}');
    writeFileSync(join(tmpRepo, "ui-brief.md"), "# Brief\n");
    expect((await git("add", "app.txt", "ui-climb.json", "ui-brief.md")).code).toBe(0);
    expect((await git("commit", "-m", "champ")).code).toBe(0);
    const champSha = (await git("rev-parse", "HEAD")).stdout.trim();

    writeFileSync(join(tmpRepo, "app.txt"), "regressed\n");
    expect((await git("add", "app.txt")).code).toBe(0);
    expect((await git("commit", "-m", "regress")).code).toBe(0);
    const regressSha = (await git("rev-parse", "HEAD")).stdout.trim();
    const cfg = { file: join(tmpRepo, "ui-climb.json"), briefFile: join(tmpRepo, "ui-brief.md") };

    // 1. Dirty unstaged edit + staged edit + untracked file -> refused both with and without expectedCommit.
    writeFileSync(join(tmpRepo, "app.txt"), "uncommitted wip edit\n");
    writeFileSync(join(tmpRepo, "staged.txt"), "staged wip\n");
    expect((await git("add", "staged.txt")).code).toBe(0);
    writeFileSync(join(tmpRepo, "notes.tmp"), "untracked wip\n");

    const dirtyWithExpected = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: regressSha });
    expect(dirtyWithExpected.ok).toBe(false);
    expect(dirtyWithExpected.error).toContain("working tree is dirty");
    expect(dirtyWithExpected.error).toContain("app.txt");
    expect((await git("rev-parse", "HEAD")).stdout.trim()).toBe(regressSha);
    expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("uncommitted wip edit\n");
    expect((await git("diff", "--cached", "--name-only")).stdout.trim()).toBe("staged.txt");
    expect(readFileSync(join(tmpRepo, "staged.txt"), "utf8")).toBe("staged wip\n");
    expect(readFileSync(join(tmpRepo, "notes.tmp"), "utf8")).toBe("untracked wip\n");

    const dirtyWithoutExpected = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo);
    expect(dirtyWithoutExpected.ok).toBe(false);
    expect(dirtyWithoutExpected.error).toContain("working tree is dirty");
    expect((await git("rev-parse", "HEAD")).stdout.trim()).toBe(regressSha);
    expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("uncommitted wip edit\n");

    // Clean up dirty changes and verify an untracked file alone also refuses auto-revert.
    expect((await git("reset", "--hard", regressSha)).code).toBe(0);
    const untrackedOnly = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: regressSha });
    expect(untrackedOnly.ok).toBe(false);
    expect(untrackedOnly.error).toContain("working tree is dirty");
    expect(untrackedOnly.error).toContain("notes.tmp");
    expect((await git("rev-parse", "HEAD")).stdout.trim()).toBe(regressSha);
    expect(readFileSync(join(tmpRepo, "notes.tmp"), "utf8")).toBe("untracked wip\n");
    rmSync(join(tmpRepo, "notes.tmp"));

    // 2. Clean tree, but HEAD moved to a newer commit than expectedCommit -> refused without touching HEAD or worktree.
    writeFileSync(join(tmpRepo, "app.txt"), "newer committed work\n");
    expect((await git("add", "app.txt")).code).toBe(0);
    expect((await git("commit", "-m", "newer work")).code).toBe(0);
    const newerSha = (await git("rev-parse", "HEAD")).stdout.trim();

    const moved = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: regressSha });
    expect(moved.ok).toBe(false);
    expect(moved.error).toContain("HEAD moved");
    expect(moved.error).toContain(regressSha.slice(0, 12));
    expect(moved.error).toContain(newerSha.slice(0, 12));
    expect((await git("rev-parse", "HEAD")).stdout.trim()).toBe(newerSha);
    expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("newer committed work\n");
    expect((await git("status", "--porcelain")).stdout.trim()).toBe("");

    // 3. Matching clean HEAD succeeds and reverts cleanly to champion.
    const reverted = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: newerSha });
    expect(reverted.ok).toBe(true);
    expect(reverted.sha).toBeTruthy();
    expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("champion\n");
    expect((await git("status", "--porcelain")).stdout.trim()).toBe("");
  });

  test("restoreCommand filters preserved paths to files present in HEAD and generated commands run cleanly", async () => {
    const initRepo = async (prefix) => {
      const tmpRepo = mkdtempSync(join(scratch, prefix));
      const git = (...args) =>
        runProcess(["git", "-C", tmpRepo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
          cwd: tmpRepo,
          env: process.env,
        });
      expect((await git("init", "-b", "main")).code).toBe(0);
      expect((await git("config", "user.name", "t")).code).toBe(0);
      expect((await git("config", "user.email", "t@example.invalid")).code).toBe(0);
      expect((await git("config", "commit.gpgsign", "false")).code).toBe(0);
      return { tmpRepo, git };
    };

    // 1. Untracked config + gitignored brief: second git restore --source=HEAD is omitted and command runs cleanly.
    {
      const { tmpRepo, git } = await initRepo("restore-cmd-untracked-");
      writeFileSync(join(tmpRepo, ".gitignore"), "ui-brief.md\n");
      writeFileSync(join(tmpRepo, "app.txt"), "champion\n");
      expect((await git("add", ".gitignore", "app.txt")).code).toBe(0);
      expect((await git("commit", "-m", "champ")).code).toBe(0);
      const champSha = (await git("rev-parse", "HEAD")).stdout.trim();

      writeFileSync(join(tmpRepo, "app.txt"), "regressed\n");
      expect((await git("add", "app.txt")).code).toBe(0);
      expect((await git("commit", "-m", "regress")).code).toBe(0);

      writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2}');
      writeFileSync(join(tmpRepo, "ui-brief.md"), "# Ignored Brief\n");
      const cfg = { file: join(tmpRepo, "ui-climb.json"), briefFile: join(tmpRepo, "ui-brief.md") };

      const cmd = restoreCommand({ round: 1, sha: champSha }, cfg, tmpRepo);
      expect(cmd).not.toContain("--source=HEAD");
      expect(cmd).not.toContain("ui-climb.json");
      expect(cmd).not.toContain("ui-brief.md");

      const run = await runProcess(["sh", "-c", cmd], { cwd: tmpRepo, env: process.env });
      expect(run.code).toBe(0);
      expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("champion\n");
      expect(readFileSync(join(tmpRepo, "ui-climb.json"), "utf8")).toBe('{"version":2}');
      expect(readFileSync(join(tmpRepo, "ui-brief.md"), "utf8")).toBe("# Ignored Brief\n");
      expect((await git("log", "-1", "--pretty=%s")).stdout.trim()).toBe("Revert to champion (round 1)");
    }

    // 2. Newly-staged (not in HEAD) config + untracked brief: restoreCommand omits them; applyAutoRevert refuses dirty index/worktree.
    {
      const { tmpRepo, git } = await initRepo("restore-cmd-staged-");
      writeFileSync(join(tmpRepo, "app.txt"), "champion\n");
      expect((await git("add", "app.txt")).code).toBe(0);
      expect((await git("commit", "-m", "champ")).code).toBe(0);
      const champSha = (await git("rev-parse", "HEAD")).stdout.trim();

      writeFileSync(join(tmpRepo, "app.txt"), "regressed\n");
      expect((await git("add", "app.txt")).code).toBe(0);
      expect((await git("commit", "-m", "regress")).code).toBe(0);

      writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2}');
      writeFileSync(join(tmpRepo, "ui-brief.md"), "# Brief\n");
      expect((await git("add", "ui-climb.json")).code).toBe(0);
      const cfg = { file: join(tmpRepo, "ui-climb.json"), briefFile: join(tmpRepo, "ui-brief.md") };

      const cmd = restoreCommand({ round: 1, sha: champSha }, cfg, tmpRepo);
      expect(cmd).not.toContain("--source=HEAD");
      expect(cmd).not.toContain("ui-climb.json");

      const run = await runProcess(["sh", "-c", cmd], { cwd: tmpRepo, env: process.env });
      expect(run.code).toBe(0);
      expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("champion\n");
      expect((await git("log", "-1", "--pretty=%s")).stdout.trim()).toBe("Revert to champion (round 1)");

      // applyAutoRevert refuses when a preserved file is newly staged (index is dirty) without disturbing staged changes.
      writeFileSync(join(tmpRepo, "app.txt"), "regressed-again\n");
      expect((await git("add", "app.txt")).code).toBe(0);
      expect((await git("commit", "-m", "regress2")).code).toBe(0);
      const regress2Sha = (await git("rev-parse", "HEAD")).stdout.trim();
      writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2,"staged":true}');
      expect((await git("add", "ui-climb.json")).code).toBe(0);
      const refused = await applyAutoRevert({ round: 1, sha: champSha }, cfg, tmpRepo, { expectedCommit: regress2Sha });
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain("working tree is dirty");
      expect((await git("rev-parse", "HEAD")).stdout.trim()).toBe(regress2Sha);
      expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("regressed-again\n");
      expect((await git("diff", "--cached", "--name-only")).stdout.trim()).toBe("ui-climb.json");
    }

    // 3. Mixed (tracked config in HEAD + gitignored brief) and both tracked in HEAD: only HEAD files are restored from HEAD.
    {
      const { tmpRepo, git } = await initRepo("restore-cmd-tracked-");
      writeFileSync(join(tmpRepo, ".gitignore"), "ui-brief.md\n");
      writeFileSync(join(tmpRepo, "app.txt"), "champion\n");
      writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2,"rev":1}');
      expect((await git("add", ".gitignore", "app.txt", "ui-climb.json")).code).toBe(0);
      expect((await git("commit", "-m", "champ")).code).toBe(0);
      const champSha = (await git("rev-parse", "HEAD")).stdout.trim();

      writeFileSync(join(tmpRepo, "app.txt"), "regressed\n");
      writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2,"rev":2}');
      writeFileSync(join(tmpRepo, "ui-brief.md"), "# Ignored Brief\n");
      expect((await git("add", "app.txt", "ui-climb.json")).code).toBe(0);
      expect((await git("commit", "-m", "regress")).code).toBe(0);

      const cfg = { file: join(tmpRepo, "ui-climb.json"), briefFile: join(tmpRepo, "ui-brief.md") };
      const mixedCmd = restoreCommand({ round: 1, sha: champSha }, cfg, tmpRepo);
      expect(mixedCmd).toContain('--source=HEAD --staged --worktree -- "ui-climb.json"');
      expect(mixedCmd).not.toContain("ui-brief.md");

      const mixedRun = await runProcess(["sh", "-c", mixedCmd], { cwd: tmpRepo, env: process.env });
      expect(mixedRun.code).toBe(0);
      expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("champion\n");
      expect(readFileSync(join(tmpRepo, "ui-climb.json"), "utf8")).toBe('{"version":2,"rev":2}');
      expect(readFileSync(join(tmpRepo, "ui-brief.md"), "utf8")).toBe("# Ignored Brief\n");

      // Now track both config and brief in HEAD (added/updated after Champion).
      writeFileSync(join(tmpRepo, ".gitignore"), "");
      writeFileSync(join(tmpRepo, "app.txt"), "regressed-2\n");
      writeFileSync(join(tmpRepo, "ui-climb.json"), '{"version":2,"rev":3}');
      writeFileSync(join(tmpRepo, "ui-brief.md"), "# Tracked Brief v3\n");
      expect((await git("add", ".gitignore", "app.txt", "ui-climb.json", "ui-brief.md")).code).toBe(0);
      expect((await git("commit", "-m", "regress-both-tracked")).code).toBe(0);

      const bothCmd = restoreCommand({ round: 1, sha: champSha }, cfg, tmpRepo);
      expect(bothCmd).toContain('--source=HEAD --staged --worktree -- "ui-climb.json" "ui-brief.md"');

      const bothRun = await runProcess(["sh", "-c", bothCmd], { cwd: tmpRepo, env: process.env });
      expect(bothRun.code).toBe(0);
      expect(readFileSync(join(tmpRepo, "app.txt"), "utf8")).toBe("champion\n");
      expect(readFileSync(join(tmpRepo, "ui-climb.json"), "utf8")).toBe('{"version":2,"rev":3}');
      expect(readFileSync(join(tmpRepo, "ui-brief.md"), "utf8")).toBe("# Tracked Brief v3\n");
      expect((await git("status", "--porcelain")).stdout.trim()).toBe("");
    }
  });
});

// End-to-end tests in real headless Chromium against a live Bun fixture server + git repo.
const localBrowseSkillDir = join(import.meta.dir, "..", "..", "skills", "headless-browser");
const localBrowsePath = join(localBrowseSkillDir, "scripts", "browse.ts");
const localPlaywright = resolvePlaywrightInstall(localBrowseSkillDir, join(localBrowseSkillDir, "scripts", "setup.sh"), {
  autoSetup: false,
});
const browsePath = process.env.CLAUDE_FACTORY_BROWSE
  ? process.env.CLAUDE_FACTORY_BROWSE
  : localPlaywright.ok
    ? localBrowsePath
    : [
        localBrowsePath,
        join(homedir(), ".config", "agents", "skills", "headless-browser", "scripts", "browse.ts"),
      ].find((file) => existsSync(join(file, "..", "..", "node_modules", "playwright")));

async function loadPlaywright() {
  if (!process.env.CLAUDE_FACTORY_BROWSE && localPlaywright.ok) {
    return import(pathToFileURL(localPlaywright.entry).href);
  }
  return import(join(dirname(browsePath), "..", "node_modules", "playwright", "index.mjs"));
}

if (!browsePath) console.warn("ui v2 end to end: skipped, Playwright is not installed.");

describe.skipIf(!browsePath)("UI Hill-Climb v2 end-to-end in headless Chromium", () => {
  const SERVER = `const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const page = (name) => Bun.file(new URL(\`./\${name}.html\`, import.meta.url)).text();
Bun.serve({ hostname: "127.0.0.1", port, async fetch(request) {
  const { pathname } = new URL(request.url);
  if (pathname === "/healthz") return new Response("ok");
  return new Response(await page(pathname === "/modal" ? "modal" : "index"), { headers: { "content-type": "text/html; charset=utf-8" } });
} });
`;

  const cleanPage = (title, { extraCss = "", extraBody = "", accent = "#1d4ed8", proseWidth = "60ch", tapPx = 44 } = {}) => `<!doctype html>
<html><head><meta name="viewport" content="width=device-width"><style>
  * { box-sizing: border-box; }
  body { font: 16px/1.6 system-ui, sans-serif; margin: 0; padding: 24px; background: #ffffff; color: #111111; }
  @media (prefers-color-scheme: dark) { body { background: #141416; color: #f2f2f3; } }
  h1 { margin: 0 0 12px; color: ${accent}; }
  .toolbar { display: flex; gap: 12px; margin-bottom: 16px; }
  button { font: inherit; min-width: ${tapPx}px; min-height: ${tapPx}px; ${tapPx < 40 ? `height: ${tapPx}px; padding: 0 6px; line-height: 1;` : "padding: 8px 16px;"} background: #1e293b; color: #ffffff; border: 1px solid #334155; border-radius: 6px; cursor: pointer; }
  button:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
  [data-ui-role="prose"] { max-width: ${proseWidth}; width: 100%; }
  #details { display: none; margin-top: 12px; padding: 12px; border: 1px solid #cbd5e1; }
  #details.open { display: block; }
  ${extraCss}
</style></head>
<body>
  <h1>${title}</h1>
  <div class="toolbar">
    <button id="open-btn" type="button" onclick="document.getElementById('details').classList.add('open')">Open Details</button>
    <button id="save-btn" type="button">Save</button>
  </div>
  <article data-ui-role="prose">
    <p>Focused reading pane demonstrating clean typography and comfortable reading measure for users.</p>
  </article>
  <div style="opacity: 0; pointer-events: none;" aria-hidden="false"><p style="color: #999;">Hidden opacity-zero toast text must not false-positive contrast</p></div>
  <section id="details"><p>Expanded journey details panel.</p></section>
  ${extraBody}
</body></html>`;

  const modalPage = ({ clipped = false, restoreFocus = true } = {}) => `<!doctype html>
<html><head><meta name="viewport" content="width=device-width"><style>
  body { font: 16px system-ui; margin: 0; padding: 24px; background: #fff; color: #111; }
  button { min-width: 44px; min-height: 44px; padding: 8px 16px; background: #111; color: #fff; border: 0; }
  button:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
  #dlg { position: fixed; ${clipped ? "right: -120px; width: 320px;" : "left: 40px; width: 320px;"} top: 60px; padding: 16px; background: #f8fafc; color: #0f172a; border: 1px solid #334155; }
</style></head>
<body>
  <button id="trigger" type="button">Open Dialog</button>
  <div id="dlg" role="dialog" aria-label="Settings">
    <p>Dialog body</p>
    <button id="close" type="button">Close</button>
  </div>
  <script>
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const dlg = document.getElementById("dlg");
        dlg.style.display = "none";
        ${restoreFocus ? 'document.getElementById("trigger").focus();' : "document.activeElement?.blur?.();"}
      }
    });
  </script>
</body></html>`;

  let repo;
  let state;
  let env;

  const git = async (...args) => {
    const res = await runProcess(["git", "-C", repo, "-c", "user.name=test", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      env: process.env,
    });
    expect(res.code, res.stderr).toBe(0);
    return res.stdout.trim();
  };

  const write = (rel, content) => {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), content);
  };

  const commit = async (msg) => {
    await git("add", "-A");
    await git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };

  const runUi = (args, extraEnv = {}) =>
    runProcess(["bun", CLI, "ui", ...args], { cwd: repo, env: { ...env, ...extraEnv }, timeout: 120_000 });

  beforeAll(async () => {
    repo = mkdtempSync(join(scratch, "e2e-repo-"));
    state = mkdtempSync(join(scratch, "e2e-state-"));
    env = {
      ...process.env,
      XDG_DATA_HOME: state,
      CLAUDE_FACTORY_STATE: "",
      CLIMB_HUB_CONFIG: join(state, "no-climb-hub.json"),
      CLIMB_HUB_TARGET: "",
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
      CLAUDE_FACTORY_BIN: FAKE,
      CLAUDE_FACTORY_BROWSE: browsePath,
      FAKE_CLAUDE_MODE: "script",
      FAKE_CLAUDE_SCRIPT: FAKE_JUDGE,
      FAKE_UI_RUNS: join(state, "agent-factory", "ui", "demo-e2e", "runs"),
      FAKE_CLAUDE_COST: "0.02",
    };
    await git("init", "-b", "main");
    await git("config", "user.name", "Test");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "commit.gpgsign", "false");
    write("server.ts", SERVER);
    write("index.html", cleanPage("Baseline App", { accent: "#1e293b" }));
    write("modal.html", modalPage({ clipped: false, restoreFocus: true }));
    write("ui-brief.md", "# Demo Brief\nClean, calm reading interface with strong hierarchy and zero visual clutter.\n");
    write(
      "ui-climb.json",
      JSON.stringify(
        {
          version: 2,
          name: "demo-e2e",
          brief: "ui-brief.md",
          serve: { command: ["bun", "server.ts", "--port", "{port}"], ready: "/healthz" },
          screens: [
            { id: "home", title: "Home", path: "/", views: ["desktop-light", "phone-light"] },
            { id: "modal", title: "Modal", path: "/modal", views: ["desktop-light"] },
          ],
          journeys: [
            {
              id: "expand-flow",
              title: "Expand Details Journey",
              path: "/",
              views: ["desktop-light"],
              steps: [
                { id: "before", label: "Initial", actions: [] },
                { id: "after", label: "Expanded", actions: [{ click: "#open-btn" }] },
              ],
            },
          ],
          jobChecks: [
            { id: "clear-cta", screen: "home", assertion: "Primary actions are clear above the fold." },
            { id: "clean-expand", screen: "expand-flow", assertion: "Details panel expands smoothly below toolbar." },
          ],
          judge: { model: "gemini-4-neon", effort: "high" },
          budgetUsd: { call: 1, round: 4, run: 10 },
          baseline: "main",
          settleMs: 50,
        },
        null,
        2,
      ),
    );
    await commit("Initial baseline");
    await git("checkout", "-b", "climb");
  });

  test("Layer 1 catches every extended UX physics defect in real Chromium and spends $0 (0 LLM calls)", async () => {
    const callsFile = join(scratch, "calls-physics.jsonl");
    write(
      "index.html",
      cleanPage("Broken Physics", {
        tapPx: 20, // < 40px mobile tap target
        proseWidth: "110ch", // > 80ch prose measure
        extraCss: `
          button:focus-visible { outline: none !important; box-shadow: none !important; }
          .clipped { display: inline-block; width: 40px; overflow: hidden; white-space: nowrap; }
          .overlap-wrap { position: relative; height: 50px; }
          .overlap-wrap button { position: absolute; left: 0; top: 0; }
        `,
        extraBody: `
          <span class="clipped">Very long clipped text without tooltip</span>
          <div class="overlap-wrap"><button id="ov1">One</button><button id="ov2">Two</button></div>
          <script>
            setTimeout(() => {
              const b = document.createElement("div");
              b.style.height = "120px";
              b.textContent = "Late banner causing CLS";
              document.body.prepend(b);
            }, 10);
          </script>
        `,
      }),
    );
    write("modal.html", modalPage({ clipped: true, restoreFocus: false }));
    await commit("Introduce UX physics defects");

    const res = await runUi(["round", "-m", "Broken physics round"], {
      FAKE_UI_CALLS: callsFile,
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("0 LLM judge calls spent");
    expect(res.stdout).toContain("mobile tap targets under 40px");
    expect(res.stdout).toContain("unintended text clipping");
    expect(res.stdout).toContain("overlapping interactive siblings");
    expect(res.stdout).toContain("prose measure outside 45-80ch");
    expect(res.stdout).toContain("viewport- or ancestor-clipped modals/popovers");
    expect(res.stdout).toContain("missing keyboard focus ring");
    expect(res.stdout).toContain("Esc overlay dismiss or focus-restore failure");
    expect(res.stdout).toContain("cumulative layout shift (CLS > 0)");
    // Zero LLM calls were made!
    expect(existsSync(callsFile)).toBe(false);
    expect(res.stdout).toContain("score: round 1 physics_fail");
  }, 60_000);

  test("clean physics unlocks Layer 3 swapped pairwise A/B, promotes Champion, handles order-flip Tie, auto-reverts regression, logs decision.tsv, and renders HTML filmstrip report", async () => {
    const leaksFile = join(scratch, "leaks.txt");
    const callsFile = join(scratch, "calls-e2e.jsonl");

    // Round 2: clean physics, Candidate wins both swapped passes + 1/2 jobChecks -> keep & promoted to Champion!
    write("index.html", cleanPage("Improved Candidate V1", { accent: "#0f766e" }));
    write("modal.html", modalPage({ clipped: false, restoreFocus: true }));
    const shaR2 = await commit("Refine visual hierarchy and fix physics");

    const r2 = await runUi(["round", "-m", "Refine hierarchy"], {
      FAKE_UI_LEAKS: leaksFile,
      FAKE_UI_CALLS: callsFile,
      FAKE_UI_PLAN: JSON.stringify({
        winner: "candidate",
        championChecks: { "clear-cta": false, "clean-expand": true },
        candidateChecks: { "clear-cta": true, "clean-expand": false },
      }),
    });
    expect(r2.code, `${r2.stderr}\n${r2.stdout}`).toBe(0); // 1/2 jobChecks -> keep & promoted to Champion (exit 0)
    expect(r2.stdout).toContain("UX physics floor: 0 defects");
    expect(r2.stdout).toContain("Champion updated: round-2");
    expect(r2.stdout).toContain("score: round 2 keep · physics=0 · jobs=1/2 · pairwise=candidate · new champion");
    // Prompt leak check: zero leaked words!
    expect(existsSync(leaksFile)).toBe(false);

    // Round 3: position-bias order flip (always picks A) -> collapses to Tie, Champion stays round-2!
    write("index.html", cleanPage("Tie Candidate V2", { accent: "#4338ca" }));
    await commit("Subtle color tweak");
    const r3 = await runUi(["round", "-m", "Subtle color tweak"], {
      FAKE_UI_CALLS: callsFile,
      FAKE_UI_PLAN: JSON.stringify({
        alwaysPick: "A",
        championChecks: { "clear-cta": true, "clean-expand": false },
        candidateChecks: { "clear-cta": true, "clean-expand": false },
      }),
    });
    expect(r3.code).toBe(1);
    expect(r3.stdout).toContain("TIE (order flip)");
    expect(r3.stdout).toContain("score: round 3 tie · physics=0 · jobs=1/2 · pairwise=tie(flip)");

    // Round 4 (--structural): Regression (Champion wins both passes) -> auto-reverts back to Champion round-2!
    write("index.html", cleanPage("Regressed Structural Attempt", { accent: "#b91c1c" }));
    await commit("Bold structural attempt that regressed");
    const r4 = await runUi(["round", "--structural", "-m", "Structural layout experiment"], {
      FAKE_UI_CALLS: callsFile,
      FAKE_UI_PLAN: JSON.stringify({
        winner: "champion",
        championChecks: { "clear-cta": true, "clean-expand": false },
        candidateChecks: { "clear-cta": true, "clean-expand": false },
      }),
    });
    expect(r4.code).toBe(1);
    expect(r4.stdout).toContain("REVERTED: regression vs round 2 was auto-reverted");
    expect(r4.stdout).toContain("structural");
    // Verify working tree was auto-reverted to Champion round-2's index.html while keeping ui-climb.json!
    expect(readFileSync(join(repo, "index.html"), "utf8")).toContain("Improved Candidate V1");
    expect(existsSync(join(repo, "ui-climb.json"))).toBe(true);
    expect(existsSync(join(repo, "ui-brief.md"))).toBe(true);
    expect(await git("log", "-1", "--format=%s")).toBe("Revert to champion (round 2)");

    // Round 5: Candidate wins both passes + 2/2 jobChecks -> PASS (exit 0)!
    write("index.html", cleanPage("Winning Final Design", { accent: "#047857" }));
    await commit("Complete reading hierarchy");
    const r5 = await runUi(["round", "-m", "Complete reading hierarchy"], {
      FAKE_UI_CALLS: callsFile,
      FAKE_UI_PLAN: JSON.stringify({
        winner: "candidate",
        championChecks: { "clear-cta": true, "clean-expand": false },
        candidateChecks: { "clear-cta": true, "clean-expand": true },
      }),
    });
    expect(r5.code, r5.stderr).toBe(0);
    expect(r5.stdout).toContain("score: round 5 pass · physics=0 · jobs=2/2 · pairwise=candidate · new champion");

    // Verify decision.tsv recorded all 5 rounds cleanly
    const status = await runUi(["status", "--json"]);
    expect(status.code).toBe(0);
    const st = JSON.parse(status.stdout);
    expect(st.passed).toBe(true);
    expect(st.champion.round).toBe(5);
    expect(st.decisions).toHaveLength(5);
    expect(st.decisions.map((d) => d.verdict)).toEqual(["physics_fail", "keep", "tie", "revert", "pass"]);
    expect(st.decisions[1].commit).toBe(shaR2.slice(0, 12));

    // Verify ui round automatically refreshed the Climb Observatory hub bundle WITHOUT calling `ui report`!
    const hubRoot = join(state, "agent-factory", "hub");
    const hubRunDir = join(hubRoot, "runs", "demo-e2e", st.run);
    expect(existsSync(join(hubRunDir, "report.html"))).toBe(true);
    expect(existsSync(join(hubRunDir, "run-manifest.json"))).toBe(true);
    expect(existsSync(join(hubRunDir, "decision.tsv"))).toBe(true);
    expect(existsSync(join(hubRoot, "index.html"))).toBe(true);
    const hubReportHtml = readFileSync(join(hubRunDir, "report.html"), "utf8");
    expect(hubReportHtml).toContain("CHAMPION READY");
    expect(hubReportHtml).toContain("Multi-Round Timeline");
    expect(hubReportHtml).toContain("../../../assets/");
    expect(hubReportHtml).not.toContain("data:image/png;base64,");
    const hubManifest = JSON.parse(readFileSync(join(hubRunDir, "run-manifest.json"), "utf8"));
    expect(hubManifest.status).toBe("CHAMPION READY");
    expect(hubManifest.keep_assets.length).toBeGreaterThan(0);
    // keep_assets and intermediate_assets must be strictly disjoint
    for (const a of hubManifest.intermediate_assets) {
      expect(hubManifest.keep_assets).not.toContain(a);
    }
    const hubIndexHtml = readFileSync(join(hubRoot, "index.html"), "utf8");
    expect(hubIndexHtml).toContain("demo-e2e");
    expect(hubIndexHtml).toContain(`runs/demo-e2e/${st.run}/report.html`);

    // Verify `ui capture` refreshes the Observatory asynchronously (non-blocking) AND stays fail-safe when CLIMB_HUB_TARGET is offline!
    const capRes = await runUi(["capture"], {
      CLIMB_HUB_TARGET: "nonexistent-host.invalid:/nonexistent/path",
    });
    expect(capRes.code, capRes.stderr).toBe(0);
    expect(capRes.stdout).toContain("Observatory:");
    expect(capRes.stderr).toContain("Climb hub sync: running in background");
    expect(readFileSync(join(hubRunDir, "report.html"), "utf8")).toContain("Latest $0 Capture Preview");

    // Wait for the detached offline background sync worker to finish before teardown & verify its log/state.
    const bgDeadline = Date.now() + 10_000;
    while (Date.now() < bgDeadline && (!existsSync(join(hubRoot, SYNC_STATE_FILE)) || isSyncLockHeld(hubRoot))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isSyncLockHeld(hubRoot)).toBe(false);
    expect(existsSync(join(hubRoot, SYNC_LOG_FILE))).toBe(true);
    expect(readFileSync(join(hubRoot, SYNC_LOG_FILE), "utf8")).toContain("Climb hub sync warning (continuing offline)");
    expect(JSON.parse(readFileSync(join(hubRoot, SYNC_STATE_FILE), "utf8")).ok).toBe(false);

    // Foreground `climb-publish --sync-only` awaits sync completion and warns offline without failing.
    const fgSyncRes = await runProcess(["bun", CLI, "climb-publish", "--sync-only"], {
      cwd: repo,
      env: { ...env, CLIMB_HUB_TARGET: "nonexistent-host.invalid:/nonexistent/path" },
      timeout: 30_000,
    });
    expect(fgSyncRes.code, fgSyncRes.stderr).toBe(0);
    expect(fgSyncRes.stderr).toContain("Climb hub sync warning (continuing offline)");

    // Verify self-contained HTML report with embedded filmstrip (WebP q=82 when available, PNG fallback)
    const reportPath = join(scratch, "e2e-report.html");
    const rep = await runUi(["report", "--out", reportPath]);
    expect(rep.code).toBe(0);
    const html = readFileSync(reportPath, "utf8");
    expect(html).toContain("UI Hill-Climb v2: demo-e2e");
    expect(html).toContain("expand-flow.desktop-light");
    expect(html).toContain("journey filmstrip");
    expect(html).toContain("Decision Ledger (decision.tsv)");
    expect(html).toContain(detectWebpEncoder() !== "none" ? "data:image/webp;base64," : "data:image/png;base64,");

    // Verify `ui report --champions-only` omits physics_fail (round-1), tie (round-3), and revert (round-4)!
    const champReportPath = join(scratch, "e2e-report-champions.html");
    const champRep = await runUi(["report", "--champions-only", "--out", champReportPath]);
    expect(champRep.code).toBe(0);
    const champHtml = readFileSync(champReportPath, "utf8");
    expect(champHtml).toContain('data-round-key="baseline"');
    expect(champHtml).toContain('data-round-key="round-2"');
    expect(champHtml).toContain('data-round-key="round-5"');
    expect(champHtml).not.toContain('data-round-key="round-1"');
    expect(champHtml).not.toContain('data-round-key="round-3"');
    expect(champHtml).not.toContain('data-round-key="round-4"');
    expect(champHtml).toContain('data-steps-omitted="true"');
    expect(champHtml.length).toBeLessThan(html.length);

    // Verify 100% pixel-identical round short-circuits with 0 judge calls ($0)!
    const identicalCalls = join(scratch, "calls-identical.jsonl");
    write("README.txt", "no visual change\n");
    await commit("No-op visual commit");
    const identicalRound = await runUi(["round", "-m", "No visual change"], {
      FAKE_UI_CALLS: identicalCalls,
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(identicalRound.code).toBe(1);
    expect(identicalRound.stdout).toContain("pixel-identical to Champion — 0 judge calls spent");
    expect(existsSync(identicalCalls)).toBe(false);

    // Verify `ui capture --only` checks only the requested target without touching full-run baseline or Champion state
    const onlyRes = await runUi(["capture", "--only", "home.phone-light"]);
    expect(onlyRes.code, onlyRes.stderr).toBe(0);
    expect(onlyRes.stdout).toContain("home.phone-light.png");
    expect(onlyRes.stdout).not.toContain("modal.desktop-light.png");
    expect(onlyRes.stdout).toContain("Targeted capture (--only home.phone-light)");
    // Unknown --only target fails cleanly with exit 2
    const badOnly = await runUi(["capture", "--only", "does-not-exist"]);
    expect(badOnly.code).toBe(2);
    expect(badOnly.stderr).toContain("unknown --only target");
    // Full-run champion state remains intact at round 5!
    const statusAfterOnly = JSON.parse((await runUi(["status", "--json"])).stdout);
    expect(statusAfterOnly.champion.round).toBe(5);

    // Verify optional verify-judge command prints failing jobCheck details, persists verify-judge.json, and supports --json
    const vj = await runUi(["verify-judge"], {
      FAKE_UI_PLAN: JSON.stringify({
        alwaysPick: "A",
        championChecks: { "clear-cta": true, "clean-expand": false },
        failRegion: "toolbar details drawer",
        failReason: "Expanded panel lacks spacing below toolbar",
        failFix: "Add 16px margin-top on #details",
      }),
    });
    expect(vj.code, vj.stderr).toBe(0);
    expect(vj.stdout).toContain("pairwise=tie(flip)");
    expect(vj.stdout).toContain("jobChecks=1/2");
    expect(vj.stdout).toContain("Binary job checks: 1/2 passed");
    expect(vj.stdout).toContain("  PASS  clear-cta (home)");
    expect(vj.stdout).toContain("  FAIL  clean-expand (expand-flow) [0/2]: toolbar details drawer — Expanded panel lacks spacing below toolbar");
    expect(vj.stdout).toContain("        fix: Add 16px margin-top on #details");
    const vjFile = join(state, "agent-factory", "ui", "demo-e2e", "runs", st.run, "verify-judge.json");
    expect(vj.stdout).toContain(`Result: ${vjFile}`);
    expect(existsSync(vjFile)).toBe(true);
    const persistedVj = JSON.parse(readFileSync(vjFile, "utf8"));
    expect(persistedVj).toMatchObject({
      run: st.run,
      ok: true,
      pairwiseVerdict: "tie",
      orderFlip: true,
      candidatePassed: 1,
      totalChecks: 2,
      resultFile: vjFile,
    });
    expect(persistedVj.passes).toHaveLength(2);
    expect(persistedVj.jobChecks).toEqual([
      expect.objectContaining({ id: "clear-cta", screen: "home", pass: true, candidatePasses: 2 }),
      expect.objectContaining({
        id: "clean-expand",
        screen: "expand-flow",
        pass: false,
        candidatePasses: 0,
        region: "toolbar details drawer",
        reason: "Expanded panel lacks spacing below toolbar",
        fix: "Add 16px margin-top on #details",
      }),
    ]);

    const vjJson = await runUi(["verify-judge", "--json"], {
      FAKE_UI_PLAN: JSON.stringify({
        alwaysPick: "A",
        championChecks: { "clear-cta": false, "clean-expand": true },
        failRegion: "top toolbar",
        failReason: "Primary button blends into header",
        failFix: "Increase contrast on #open-btn",
      }),
    });
    expect(vjJson.code, vjJson.stderr).toBe(0);
    const emittedVj = JSON.parse(vjJson.stdout);
    const persistedVjJson = JSON.parse(readFileSync(vjFile, "utf8"));
    expect(emittedVj).toEqual(persistedVjJson);
    expect(emittedVj).toMatchObject({
      run: st.run,
      ok: true,
      pairwiseVerdict: "tie",
      orderFlip: true,
      candidatePassed: 1,
      totalChecks: 2,
      resultFile: vjFile,
    });
    expect(emittedVj.jobChecks[0]).toMatchObject({
      id: "clear-cta",
      screen: "home",
      pass: false,
      candidatePasses: 0,
      region: "top toolbar",
      reason: "Primary button blends into header",
      fix: "Increase contrast on #open-btn",
    });

    // Verify per-round budget cap refuses before spending when 2 * call > round
    write(
      "ui-climb-tight.json",
      JSON.stringify({
        version: 2,
        name: "demo-e2e-tight",
        brief: "ui-brief.md",
        serve: { command: ["bun", "server.ts", "--port", "{port}"], ready: "/healthz" },
        screens: [{ id: "home", title: "Home", path: "/", views: ["desktop-light"] }],
        jobChecks: [{ id: "clear-cta", screen: "home", assertion: "CTA visible." }],
        judge: { model: "gemini-4-neon", effort: "high" },
        budgetUsd: { call: 3, round: 4, run: 100 },
        baseline: "main",
        settleMs: 50,
      }),
    );
    await commit("Add tight per-round budget fixture");
    const tightCalls = join(scratch, "calls-tight.jsonl");
    const tight = await runUi(["round", "--config", "ui-climb-tight.json"], {
      FAKE_UI_CALLS: tightCalls,
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(tight.code).toBe(3);
    expect(existsSync(tightCalls)).toBe(false);
  }, 120_000);

  test("Layer 1 clippedText flags hard-clipped overflow-x (incl. flex/grid and title) while preserving tooltip exemption for effective ellipsis", async () => {
    // 1. Proper block ellipsis WITH title -> 0 defects (exempt)
    write(
      "index.html",
      cleanPage("Proper Ellipsis", {
        extraCss: `
          .good-ellipsis { display: block; width: 60px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
        `,
        extraBody: `<div class="good-ellipsis" title="Very long properly ellipsized label">Very long properly ellipsized label</div>`,
      }),
    );
    const okCap = await runUi(["capture", "--only", "home.desktop-light"]);
    expect(okCap.code, `${okCap.stderr}\n${okCap.stdout}`).toBe(0);
    expect(okCap.stdout).toContain("UX physics floor: 0 defects");

    // 2. Hard-clipped (no ellipsis) WITH title + flex/grid with ellipsis + title -> ALL 3 flagged!
    write(
      "index.html",
      cleanPage("Hard Clipped Blind Spots", {
        extraCss: `
          .hard-clip { display: block; width: 60px; overflow-x: hidden; white-space: nowrap; }
          .flex-clip { display: flex; width: 60px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
          .grid-clip { display: grid; width: 60px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
        `,
        extraBody: `
          <div class="hard-clip" title="Full hard clipped">Very long hard clipped text with title</div>
          <div class="flex-clip" title="Full flex clipped">Very long flex clipped text with title</div>
          <div class="grid-clip" title="Full grid clipped">Very long grid clipped text with title</div>
        `,
      }),
    );
    const badCap = await runUi(["capture", "--only", "home.desktop-light"]);
    expect(badCap.code).toBe(1);
    expect(badCap.stdout).toContain("clippedText=3");
    expect(badCap.stdout).toContain("div.hard-clip");
    expect(badCap.stdout).toContain("div.flex-clip");
    expect(badCap.stdout).toContain("div.grid-clip");
    expect(badCap.stdout).toContain("flex disables ellipsis");
    expect(badCap.stdout).toContain("grid disables ellipsis");
  }, 60_000);

  test("Layer 1 overlappingSiblings compares getClientRects fragments so wrapped inline links pass while overlapping siblings fail once per pair", async () => {
    const wrappedFixtureCss = `
      a { color: #1d4ed8; }
      a:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
      .wrapped-links { width: 220px; line-height: 1.6; }
    `;
    const wrappedFixtureBody = `
      <p class="wrapped-links">
        Read <a id="wrap-a" href="#first">this deliberately long inline documentation link that wraps onto line two</a> and <a id="wrap-b" href="#second">the following sibling link</a>.
      </p>
      <script>
        const a = document.getElementById("wrap-a");
        const b = document.getElementById("wrap-b");
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const ox = Math.min(ar.right, br.right) - Math.max(ar.left, br.left);
        const oy = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top);
        if (a.getClientRects().length < 2 || !(ox > 2 && oy > 2)) {
          throw new Error(\`wrapped fixture union rects must overlap: rects=\${a.getClientRects().length} ox=\${ox} oy=\${oy}\`);
        }
      </script>
    `;

    // 1. Wrapped inline sibling <a> links whose union bounding rects overlap must NOT trigger overlappingSiblings
    write(
      "index.html",
      cleanPage("Wrapped Inline Links", {
        extraCss: wrappedFixtureCss,
        extraBody: wrappedFixtureBody,
      }),
    );
    const okCap = await runUi(["capture", "--only", "home.desktop-light"]);
    expect(okCap.code, `${okCap.stderr}\n${okCap.stdout}`).toBe(0);
    expect(okCap.stdout).toContain("UX physics floor: 0 defects");

    // 2. Genuinely overlapping sibling controls still fail (at most once per overlapping sibling pair,
    //    even when two multi-line inline links overlap across multiple fragment pairs, and falling back
    //    to getBoundingClientRect() when getClientRects() yields no non-empty rects)
    write(
      "index.html",
      cleanPage("Overlapping Siblings", {
        extraCss: `
          ${wrappedFixtureCss}
          .ov-buttons, .ov-fallback { position: relative; height: 50px; margin-top: 12px; }
          .ov-buttons button, .ov-fallback button { position: absolute; left: 0; top: 0; }
          .ov-inline { width: 220px; line-height: 1.6; }
          #ov-link-b { position: relative; top: -52px; }
        `,
        extraBody: `
          ${wrappedFixtureBody}
          <div class="ov-buttons">
            <button id="ov-btn-a" type="button">Alpha</button>
            <button id="ov-btn-b" type="button">Beta</button>
          </div>
          <div class="ov-fallback">
            <button id="ov-fb-a" type="button">Fallback A</button>
            <button id="ov-fb-b" type="button">Fallback B</button>
          </div>
          <p class="ov-inline">
            <a id="ov-link-a" href="#la">First wrapped inline sibling link spanning across three lines of narrow prose text here</a><br>
            <a id="ov-link-b" href="#lb">Second wrapped inline sibling link shifted upward across two lines of the first</a>
          </p>
          <script>
            document.getElementById("ov-fb-a").getClientRects = () => [new DOMRect(0, 0, 0, 0)];
            const la = document.getElementById("ov-link-a");
            const lb = document.getElementById("ov-link-b");
            let pairs = 0;
            for (const ra of la.getClientRects()) {
              for (const rb of lb.getClientRects()) {
                const ix = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
                const iy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
                if (ix > 2 && iy > 2) pairs++;
              }
            }
            if (pairs < 2) {
              throw new Error(\`overlapping inline fixture must intersect on >=2 fragment pairs, got \${pairs}\`);
            }
          </script>
        `,
      }),
    );
    const badCap = await runUi(["capture", "--only", "home.desktop-light"]);
    expect(badCap.code, `${badCap.stderr}\n${badCap.stdout}`).toBe(1);
    expect(badCap.stdout).not.toContain("page error");
    expect(badCap.stdout).toContain("overlappingSiblings=3");
    expect(badCap.stdout).toContain("button#ov-btn-a overlaps button#ov-btn-b");
    expect(badCap.stdout).toContain("button#ov-fb-a overlaps button#ov-fb-b");
    expect(badCap.stdout).toContain("a#ov-link-a overlaps a#ov-link-b");
    expect(badCap.stdout).not.toContain("a#wrap-a");
    expect(badCap.stdout).not.toContain("a#wrap-b");
  }, 60_000);

  test("WCAG 2.5.8 exempts inline <button> controls inside [data-ui-role=prose] from mobile tap-target checks while flagging regular and non-prose buttons", async () => {
    const chipCss = `
      .cite-chip { display: inline; min-width: 0; min-height: 0; padding: 0 4px; font-size: 12px; line-height: 1.2; background: #1e293b; color: #ffffff; border: 0; border-radius: 3px; }
      .cite-flex { display: inline-flex; align-items: center; justify-content: center; min-width: 0; min-height: 0; padding: 0 4px; height: 18px; font-size: 12px; line-height: 1; background: #1e293b; color: #ffffff; border: 0; border-radius: 3px; }
      .small-regular { min-width: 0; min-height: 0; width: 24px; height: 24px; padding: 0; font-size: 12px; line-height: 1; }
      .small-block { display: block; min-width: 0; min-height: 0; width: 24px; height: 24px; padding: 0; font-size: 12px; line-height: 1; }
      .prose-actions { display: flex; gap: 8px; margin-top: 8px; }
    `;

    // 1. Inline <button> citation chips (display: inline, inline-flex, or nested in <sup>)
    //    inside running text under [data-ui-role="prose"] pass mobile tap-target checks
    write(
      "index.html",
      cleanPage("Inline Prose Buttons Pass", {
        extraCss: chipCss,
        extraBody: `
          <section data-ui-role="prose">
            <p>
              Running prose with an <a id="prose-inline-link" href="#src">inline link</a>,
              an inline citation <button id="prose-inline-btn" type="button" class="cite-chip">[1]</button>,
              a flex citation <button id="prose-inline-flex-chip" type="button" class="cite-flex">[2]</button>,
              and a nested citation <sup><button id="prose-nested-inline-btn" type="button" class="cite-chip">[3]</button></sup>.
            </p>
          </section>
        `,
      }),
    );
    const okCap = await runUi(["capture", "--only", "home.phone-light"]);
    expect(okCap.code, `${okCap.stderr}\n${okCap.stdout}`).toBe(0);
    expect(okCap.stdout).toContain("UX physics floor: 0 defects");

    // 2. Regular buttons inside prose (standalone, flex-toolbar, block-display),
    //    inline buttons outside prose, and a button carrying data-ui-role="prose" on itself
    //    must still fail mobile tap-target checks
    write(
      "index.html",
      cleanPage("Regular And Non-Prose Buttons Flagged", {
        extraCss: chipCss,
        extraBody: `
          <section data-ui-role="prose">
            <p>
              Citation <button id="prose-inline-btn" type="button" class="cite-chip">[1]</button> stays exempt,
              while a block button inside prose fails:
              <button id="prose-block-btn" type="button" class="small-block">Go</button>
            </p>
            <p><button id="prose-solo-btn" type="button" class="small-regular">Ok</button></p>
            <button id="prose-sibling-btn" type="button" class="small-regular">Up</button>
            <div class="prose-actions">
              <button id="prose-toolbar-btn" type="button" class="small-regular">Cp</button>
            </div>
          </section>
          <p>
            Outside prose:
            <button id="outside-inline-btn" type="button" class="cite-chip">[4]</button>
            <button id="self-prose-inline-btn" type="button" data-ui-role="prose" class="cite-chip">[5]</button>
          </p>
        `,
      }),
    );
    const badCap = await runUi(["capture", "--only", "home.phone-light"]);
    expect(badCap.code, `${badCap.stderr}\n${badCap.stdout}`).toBe(1);
    expect(badCap.stdout).toContain("targets=6");
    expect(badCap.stdout).toContain("button#prose-block-btn.small-block");
    expect(badCap.stdout).toContain("button#prose-solo-btn.small-regular");
    expect(badCap.stdout).toContain("button#prose-sibling-btn.small-regular");
    expect(badCap.stdout).toContain("button#prose-toolbar-btn.small-regular");
    expect(badCap.stdout).toContain("button#outside-inline-btn.cite-chip");
    expect(badCap.stdout).toContain("button#self-prose-inline-btn.cite-chip");
    expect(badCap.stdout).not.toContain("button#prose-inline-btn");
  }, 60_000);

  test("--baseline stores override in run.json without mutating ui-climb.json, --skip-baseline skips baseline capture, and 40-char SHA warns", async () => {
    write("index.html", cleanPage("Clean Fixture", { accent: "#047857" }));
    const headSha = await commit("Fixture update commit");
    const beforeConfig = readFileSync(join(repo, "ui-climb.json"), "utf8");

    // 1. --baseline <ref> --new-run stores override in run.json without editing ui-climb.json
    const baseCap = await runUi(["capture", "--new-run", "--baseline", headSha, "--no-sync"]);
    expect(baseCap.code, `${baseCap.stderr}\n${baseCap.stdout}`).toBe(0);
    expect(readFileSync(join(repo, "ui-climb.json"), "utf8")).toBe(beforeConfig);
    const statusJson = JSON.parse((await runUi(["status", "--json"])).stdout);
    expect(statusJson.baseline.sha).toBe(headSha);
    expect(statusJson.baseline.override).toBe(true);

    // Conflicting --baseline without --new-run fails cleanly with exit 2
    const mainSha = await git("rev-parse", "main");
    const conflict = await runUi(["capture", "--baseline", mainSha, "--no-sync"]);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain("differs from --baseline");

    // 2. --skip-baseline --new-run succeeds without capturing baseline directory,
    //    while an invalid --baseline ref with --skip-baseline still fails cleanly (never silently substitutes HEAD)
    const badBaseSkip = await runUi(["capture", "--new-run", "--skip-baseline", "--baseline", "nonexistent-ref-xyz", "--no-sync"]);
    expect(badBaseSkip.code).toBe(2);
    expect(badBaseSkip.stderr).toContain("nonexistent-ref-xyz is not a commit");

    const skipRes = await runUi(["capture", "--new-run", "--skip-baseline", "--no-sync"]);
    expect(skipRes.code, `${skipRes.stderr}\n${skipRes.stdout}`).toBe(0);
    expect(skipRes.stdout).toContain("Baseline: skipped (--skip-baseline)");

    // 3. Raw 40-char commit SHA in ui-climb.json triggers a warning to stderr
    const rawShaCfg = JSON.parse(beforeConfig);
    rawShaCfg.name = "demo-e2e-rawsha";
    rawShaCfg.baseline = mainSha;
    write("ui-climb-rawsha.json", JSON.stringify(rawShaCfg, null, 2));
    const warnRes = await runUi(["capture", "--config", "ui-climb-rawsha.json", "--skip-baseline", "--only", "home.desktop-light"]);
    expect(warnRes.code, warnRes.stderr).toBe(0);
    expect(warnRes.stderr).toContain("pins raw 40-char commit SHA");
    expect(warnRes.stderr).toContain("--baseline <ref>");
  }, 60_000);

  test("ui capture --only succeeds on configs exceeding MAX_IMAGES while full capture, oversized --only, round, and verify-judge still reject", async () => {
    write(
      "index.html",
      cleanPage("Oversized Config Fixture", {
        accent: "#1d4ed8",
        extraCss: "@media (prefers-color-scheme: dark) { h1 { color: #93c5fd; } }",
      }),
    );
    const views = ["desktop-light", "desktop-dark", "phone-light", "phone-dark"];
    const screens = Array.from({ length: 12 }, (_, i) => ({
      id: `s${i}`,
      title: `Screen ${i}`,
      path: "/",
      views,
    }));
    const oversizedCfg = {
      version: 2,
      name: "demo-e2e-oversized",
      brief: "ui-brief.md",
      serve: { command: ["bun", "server.ts", "--port", "{port}"], ready: "/healthz" },
      screens,
      journeys: [],
      jobChecks: [],
      judge: { model: "gemini-4-neon", effort: "high" },
      budgetUsd: { call: 1, round: 5, run: 20 },
      baseline: "main",
      settleMs: 50,
    };
    write("ui-climb-oversized.json", JSON.stringify(oversizedCfg, null, 2));

    // 1. Targeted capture (--only) on a single shot and on a 4-view screen succeeds
    const singleShot = await runUi(["capture", "--config", "ui-climb-oversized.json", "--only", "s0.desktop-light", "--no-sync"]);
    expect(singleShot.code, `${singleShot.stderr}\n${singleShot.stdout}`).toBe(0);
    expect(singleShot.stdout).toContain("s0.desktop-light.png");
    expect(singleShot.stdout).not.toContain("s1.desktop-light.png");
    expect(singleShot.stdout).toContain("Targeted capture (--only s0.desktop-light)");
    expect(singleShot.stdout).toContain("UX physics floor: 0 defects");

    const oneScreen = await runUi(["capture", "--config", "ui-climb-oversized.json", "--only", "s0", "--no-sync"]);
    expect(oneScreen.code, `${oneScreen.stderr}\n${oneScreen.stdout}`).toBe(0);
    for (const v of views) expect(oneScreen.stdout).toContain(`s0.${v}.png`);
    expect(oneScreen.stdout).not.toContain("s1.desktop-light.png");

    // 2. Unfiltered `ui capture` without --only still rejects > MAX_IMAGES
    const fullCap = await runUi(["capture", "--config", "ui-climb-oversized.json", "--no-sync"]);
    expect(fullCap.code).toBe(2);
    expect(fullCap.stderr).toContain("carry 96 images");

    // 3. `ui capture --only` whose selected subset itself exceeds MAX_IMAGES still rejects
    const allIds = screens.map((s) => s.id).join(",");
    const bigOnly = await runUi(["capture", "--config", "ui-climb-oversized.json", "--only", allIds, "--no-sync"]);
    expect(bigOnly.code).toBe(2);
    expect(bigOnly.stderr).toContain("carry 96 images");

    // 4. `ui round` and `ui verify-judge` still enforce MAX_IMAGES with 0 judge calls
    const oversizedCalls = join(scratch, "calls-oversized.jsonl");
    const roundRes = await runUi(["round", "--config", "ui-climb-oversized.json", "--allow-dirty", "--no-sync"], {
      FAKE_UI_CALLS: oversizedCalls,
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(roundRes.code).toBe(2);
    expect(roundRes.stderr).toContain("carry 96 images");

    const vjRes = await runUi(["verify-judge", "--config", "ui-climb-oversized.json"], {
      FAKE_UI_CALLS: oversizedCalls,
      FAKE_UI_PLAN: JSON.stringify({ alwaysPick: "A" }),
    });
    expect(vjRes.code).toBe(2);
    expect(vjRes.stderr).toContain("carry 96 images");
    expect(existsSync(oversizedCalls)).toBe(false);

    // 5. Other config validation errors are still enforced under `ui capture --only`
    write(
      "ui-climb-oversized-invalid.json",
      JSON.stringify({ ...oversizedCfg, budgetUsd: { call: 10, round: 5, run: 20 } }, null, 2),
    );
    const badCfg = await runUi(["capture", "--config", "ui-climb-oversized-invalid.json", "--only", "s0.desktop-light", "--no-sync"]);
    expect(badCfg.code).toBe(2);
    expect(badCfg.stderr).toContain("budgetUsd.call must not exceed budgetUsd.round");
  }, 60_000);
});

describe("Climb Observatory Hub, Multi-Round Viewer, WebP dedup, TSV publisher & auto-sync", () => {
  test("renderReport builds interactive multi-round timeline, status banner, newly-fixed/regressed badges, and compare controls", () => {
    const pBase = join(scratch, "mr-base.png");
    const pR1 = join(scratch, "mr-r1.png");
    const pR2 = join(scratch, "mr-r2.png");
    writeFileSync(pBase, makeSolidPng(8, 8, [10, 10, 10]));
    writeFileSync(pR1, makeSolidPng(8, 8, [20, 100, 200]));
    writeFileSync(pR2, makeSolidPng(8, 8, [30, 180, 90]));

    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    const rounds = [
      {
        round: 1,
        id: "round-1",
        sha: "111111111111",
        hypothesis: "Initial layout pass",
        verdict: "keep",
        pass: false,
        costUSD: 0.04,
        champion: { round: null, sha: "000000000000", promoted: true },
        gates: { ok: true, physicsDefects: 0, runtimeErrors: 0, captureErrors: 0, failures: [], totals: { candidate: checkTotals([]), baseline: checkTotals([]) } },
        pairwise: { pairwiseVerdict: "candidate", orderFlip: false, pass1Winner: "candidate", pass2Winner: "candidate", candidatePassed: 1, championPassed: 0, totalChecks: 2, passes: [{ rationale: "Better CTA" }, { rationale: "Cleaner spacing" }] },
        jobChecks: [
          { id: "cta-clear", screen: "home", assertion: "CTA", pass: true, championPass: false, candidatePasses: 2, region: "", reason: "", fix: "" },
          { id: "flow-smooth", screen: "search-flow", assertion: "Flow", pass: false, championPass: true, candidatePasses: 0, region: "sidebar", reason: "cramped", fix: "widen" },
        ],
      },
      {
        round: 2,
        id: "round-2",
        sha: "222222222222",
        hypothesis: "Fix reading pane width",
        verdict: "pass",
        pass: true,
        costUSD: 0.04,
        champion: { round: 1, sha: "111111111111", promoted: true },
        gates: { ok: true, physicsDefects: 0, runtimeErrors: 0, captureErrors: 0, failures: [], totals: { candidate: checkTotals([]), baseline: checkTotals([]) } },
        pairwise: {
          pairwiseVerdict: "candidate",
          orderFlip: false,
          pass1Winner: "candidate",
          pass2Winner: "candidate",
          candidatePassed: 2,
          championPassed: 1,
          totalChecks: 2,
          passes: [
            { rationale: "Pass 1 win", improvements: [{ screen: "home.desktop-light", region: "hero", detail: "Sharper CTA contrast" }], regressions: [] },
            { rationale: "Pass 2 win", improvements: [], regressions: [{ screen: "home.phone-dark", region: "footer", detail: "Tight bottom gap" }] },
          ],
        },
        jobChecks: [
          { id: "cta-clear", screen: "home", assertion: "CTA", pass: true, championPass: true, candidatePasses: 2, region: "", reason: "", fix: "" },
          { id: "flow-smooth", screen: "search-flow", assertion: "Flow", pass: true, championPass: false, candidatePasses: 2, region: "", reason: "", fix: "" },
        ],
      },
    ];

    expect(deriveUiStatus({ rounds, champion: { round: 2, sha: "222222222222" } }).code).toBe("CHAMPION READY");
    // When multiple rounds pass, status pairs the latest passing Champion round with its own SHA
    const twoPassing = deriveUiStatus({
      rounds: [
        { round: 2, sha: "222222222222", pass: true, dirty: false },
        { round: 3, sha: "333333333333", pass: true, dirty: false },
      ],
      champion: { round: 3, sha: "333333333333" },
    });
    expect(twoPassing.detail).toContain("round 3 (333333333333)");
    expect(
      deriveUiStatus({
        rounds: [
          { round: 1, verdict: "tie", pass: false, pairwise: { pairwiseVerdict: "tie" }, champion: { promoted: false } },
          { round: 2, verdict: "revert", pass: false, pairwise: { pairwiseVerdict: "champion" }, champion: { promoted: false } },
        ],
      }).code,
    ).toBe("PLATEAUED");
    expect(deriveUiStatus({ rounds: [], champion: null }).code).toBe("RUNNING");

    const html = renderReport({
      config,
      run: { id: "run-mr", baseline: { rev: "origin/main", sha: "000000000000" }, council: "abc123" },
      champion: { round: 2, sha: "222222222222" },
      spentUSD: 0.08,
      rounds,
      decisions: [
        { id: "round-1", hypothesis: "Initial layout pass", commit: "111111111111", physics_defects: "0", job_checks_passed: "1/2", pairwise_verdict: "candidate", verdict: "keep", note: "new champion" },
        { id: "round-2", hypothesis: "Fix reading pane width", commit: "222222222222", physics_defects: "0", job_checks_passed: "2/2", pairwise_verdict: "candidate", verdict: "pass", note: "new champion" },
      ],
      versions: {
        baseline: [
          { id: "home.desktop-light", kind: "screen", file: pBase },
          { id: "home.phone-dark", kind: "screen", file: pBase },
        ],
        "round-1": [
          { id: "home.desktop-light", kind: "screen", file: pR1 },
          { id: "home.phone-dark", kind: "screen", file: pR1 },
        ],
        "round-2": [
          { id: "home.desktop-light", kind: "screen", file: pR2 },
          { id: "home.phone-dark", kind: "screen", file: pR2 },
        ],
      },
    });
    expect(html).toContain("CHAMPION READY");
    expect(html).toContain('data-round-key="baseline"');
    expect(html).toContain('data-round-key="round-1"');
    expect(html).toContain('data-round-key="round-2"');
    expect(html).toContain('data-jump-champion="round-2"');
    expect(html).toContain("NEW PASS");
    expect(html).toContain("REGRESSED");
    expect(html).toContain("Before / After Toggle");
    expect(html).toContain("desktop-light");
    expect(html).toContain("phone-dark");
    expect(html).toContain('data-compare-ref="round-2"');
    expect(html).toContain("Sharper CTA contrast");
    expect(html).toContain("Tight bottom gap");
    expect(html).not.toContain("[object Object]");
    // Click-to-zoom lightbox markup, zoom-in trigger, controls, and no empty lb-img src=""
    expect(html).toContain('id="lightbox"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("cursor: zoom-in");
    expect(html).toContain('class="zoom-trigger"');
    expect(html).toContain('data-lb-side-btn="before"');
    expect(html).toContain('data-lb-side-btn="after"');
    expect(html).toContain('data-lb-action="fit"');
    expect(html).toContain('data-lb-action="actual"');
    expect(html).not.toContain('<img id="lb-img" class="lb-img" src=""');
  });

  test("renderReport lightbox attributes escape untrusted shot IDs and step labels in both inline and hub modes", () => {
    const pImg = join(scratch, "xss-lb.png");
    writeFileSync(pImg, makeSolidPng(16, 16, [40, 80, 120]));
    const config = validateConfig(base(), FILE, { briefText: BRIEF });
    const evilShotId = 'home"><img src=x onerror="window.__xss=1">.desktop-light';
    const evilStepLabel = 'Step <script>window.__xss=2</script> "quote"';
    for (const mode of ["inline", "hub"]) {
      const html = renderReport({
        config,
        run: { id: "run-xss", baseline: { rev: "origin/main", sha: "000000000000" }, council: "c1" },
        champion: { round: 1, sha: "111111111111" },
        rounds: [
          {
            round: 1,
            id: "round-1",
            sha: "111111111111",
            hypothesis: 'Hyp <img src=x onerror="window.__xss=3">',
            verdict: "pass",
            pass: true,
            champion: { promoted: true },
            gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } },
          },
        ],
        versions: {
          baseline: [{ id: evilShotId, kind: "journey", view: "desktop-light", file: pImg, steps: [{ id: "s1", label: evilStepLabel, file: pImg, checks: null }] }],
          "round-1": [{ id: evilShotId, kind: "journey", view: "desktop-light", file: pImg, steps: [{ id: "s1", label: evilStepLabel, file: pImg, checks: null }] }],
        },
        mode,
        assetUrl: mode === "hub" ? () => "../../../assets/fake.webp" : null,
        encoder: "none",
      });
      expect(html).toContain('id="lightbox"');
      expect(html).toContain('class="zoom-trigger"');
      expect(html).not.toContain('onerror="window.__xss=1"');
      expect(html).not.toContain("<script>window.__xss=2</script>");
      expect(html).not.toContain('onerror="window.__xss=3"');
      expect(html).toContain("&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;");
    }
  });

  test("ingestAsset deduplicates by SHA-256 into WebP q=82 when available and falls back cleanly to PNG", async () => {
    const dir = mkdtempSync(join(scratch, "asset-dedup-"));
    const assetsDir = join(dir, "assets");
    const png1 = join(dir, "img1.png");
    const png1Copy = join(dir, "img1-copy.png");
    const png2 = join(dir, "img2.png");
    const buf1 = makeSolidPng(16, 16, [40, 120, 220]);
    writeFileSync(png1, buf1);
    writeFileSync(png1Copy, buf1);
    writeFileSync(png2, makeSolidPng(16, 16, [220, 60, 40]));

    // 1. Graceful PNG fallback when encoder is "none"
    const fallbackAssets = join(dir, "assets-png");
    const f1 = await ingestAsset(png1, fallbackAssets, { encoder: "none" });
    const f1b = await ingestAsset(png1Copy, fallbackAssets, { encoder: "none" });
    expect(f1.webp).toBe(false);
    expect(f1.ext).toBe(".png");
    expect(f1.reused).toBe(false);
    expect(f1b.reused).toBe(true);
    expect(f1b.relPath).toBe(f1.relPath);
    expect(readdirSync(fallbackAssets)).toEqual([f1.filename]);

    // 2. Fallback to PNG if encoder fails with non-zero exit code
    const failingAssets = join(dir, "assets-fail");
    const fErr = await ingestAsset(png1, failingAssets, {
      encoder: "cwebp",
      runCmd: async () => ({ code: 1, stdout: "", stderr: "cwebp failed" }),
    });
    expect(fErr.webp).toBe(false);
    expect(fErr.ext).toBe(".png");
    expect(existsSync(join(failingAssets, fErr.filename))).toBe(true);

    // 3. Real WebP encoding (cwebp or ffmpeg if installed on host)
    const hostEncoder = detectWebpEncoder();
    if (hostEncoder !== "none") {
      const w1 = await ingestAsset(png1, assetsDir, { encoder: hostEncoder });
      const w1Copy = await ingestAsset(png1Copy, assetsDir, { encoder: hostEncoder });
      const w2 = await ingestAsset(png2, assetsDir, { encoder: hostEncoder });
      expect(w1.webp).toBe(true);
      expect(w1.ext).toBe(".webp");
      expect(w1.reused).toBe(false);
      expect(w1Copy.reused).toBe(true);
      expect(w1Copy.relPath).toBe(w1.relPath);
      expect(w2.sha).not.toBe(w1.sha);
      expect(readdirSync(assetsDir).sort()).toEqual([w1.filename, w2.filename].sort());
    }
  });

  test("publishUiRun writes deduplicated hub bundle, disjoint keep_assets vs intermediate_assets in run-manifest.json, and index.html", async () => {
    const dir = mkdtempSync(join(scratch, "hub-ui-"));
    const hubRoot = join(dir, "hub");
    const pBase = join(dir, "base.png");
    const pR1 = join(dir, "r1.png");
    const pR2 = join(dir, "r2.png");
    const pBaseCopy = join(dir, "r2-same-as-base.png");
    const baseBuf = makeSolidPng(12, 12, [15, 25, 35]);
    writeFileSync(pBase, baseBuf);
    writeFileSync(pBaseCopy, baseBuf); // identical to baseline!
    writeFileSync(pR1, makeSolidPng(12, 12, [190, 40, 40])); // intermediate (reverted)
    writeFileSync(pR2, makeSolidPng(12, 12, [20, 160, 80])); // champion

    const config = validateConfig(base({ name: "obs-demo" }), FILE, { briefText: BRIEF });
    const res = await publishUiRun({
      config,
      run: { id: "20261215-100000", created: "2026-12-15T10:00:00Z", baseline: { rev: "origin/main", sha: "aaaa11112222" }, council: "c1" },
      champion: { round: 2, sha: "cccc33334444" },
      spentUSD: 0.12,
      decisions: [
        { id: "round-1", hypothesis: "Bad try", commit: "bbbb22223333", physics_defects: "0", job_checks_passed: "0/2", pairwise_verdict: "champion", verdict: "revert", note: "reverted" },
        { id: "round-2", hypothesis: "Winning fix", commit: "cccc33334444", physics_defects: "0", job_checks_passed: "2/2", pairwise_verdict: "candidate", verdict: "pass", note: "new champion" },
      ],
      rounds: [
        { round: 1, id: "round-1", sha: "bbbb22223333", hypothesis: "Bad try", verdict: "revert", pass: false, costUSD: 0.06, champion: { promoted: false }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } } },
        { round: 2, id: "round-2", sha: "cccc33334444", hypothesis: "Winning fix", verdict: "pass", pass: true, costUSD: 0.06, champion: { promoted: true }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } }, pairwise: { pairwiseVerdict: "candidate", orderFlip: false, pass1Winner: "candidate", pass2Winner: "candidate", candidatePassed: 2, championPassed: 0, totalChecks: 2 } },
      ],
      versions: {
        baseline: [{ id: "home.desktop-light", kind: "screen", file: pBase }],
        "round-1": [{ id: "home.desktop-light", kind: "screen", file: pR1 }],
        "round-2": [
          { id: "home.desktop-light", kind: "screen", file: pR2 },
          { id: "home.phone-dark", kind: "screen", file: pBaseCopy },
        ],
      },
      hubRoot,
      sync: false,
    });

    expect(existsSync(res.reportFile)).toBe(true);
    expect(existsSync(res.manifestFile)).toBe(true);
    expect(existsSync(res.indexFile)).toBe(true);
    expect(existsSync(join(res.runHubDir, "decision.tsv"))).toBe(true);

    const html = readFileSync(res.reportFile, "utf8");
    expect(html).toContain("../../../assets/");
    expect(html).toContain("../../../index.html");
    expect(html).not.toContain("data:image/png;base64,");

    const manifest = JSON.parse(readFileSync(res.manifestFile, "utf8"));
    expect(manifest.keep_assets).toHaveLength(2); // baseline + champion (deduped pBaseCopy)
    expect(manifest.intermediate_assets).toHaveLength(1); // only round-1's unique screenshot
    expect(manifest.keep_assets).not.toContain(manifest.intermediate_assets[0]);
    expect(manifest.status).toBe("CHAMPION READY");
    expect(readdirSync(join(hubRoot, "assets"))).toHaveLength(3);

    // When a later round regresses and reverts, manifest summary retains Champion's metric (not the reverted 0/2!)
    const revertedRes = await publishUiRun({
      config,
      run: { id: "20261215-100001", created: "2026-12-15T10:01:00Z", baseline: { rev: "origin/main", sha: "aaaa11112222" }, council: "c1" },
      champion: { round: 1, sha: "cccc33334444" },
      spentUSD: 0.12,
      rounds: [
        { round: 1, id: "round-1", sha: "cccc33334444", hypothesis: "Good", verdict: "keep", pass: false, costUSD: 0.06, champion: { promoted: true }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } }, pairwise: { pairwiseVerdict: "candidate", orderFlip: false, pass1Winner: "candidate", pass2Winner: "candidate", candidatePassed: 2, championPassed: 0, totalChecks: 2 } },
        { round: 2, id: "round-2", sha: "dddd44445555", hypothesis: "Regressed", verdict: "revert", pass: false, costUSD: 0.06, champion: { promoted: false }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } }, pairwise: { pairwiseVerdict: "champion", orderFlip: false, pass1Winner: "champion", pass2Winner: "champion", candidatePassed: 0, championPassed: 2, totalChecks: 2 } },
      ],
      versions: { baseline: [{ id: "home.desktop-light", kind: "screen", file: pBase }], "round-1": [{ id: "home.desktop-light", kind: "screen", file: pR2 }], "round-2": [{ id: "home.desktop-light", kind: "screen", file: pR1 }] },
      hubRoot,
      sync: false,
    });
    expect(revertedRes.manifest.summary.metricValue).toBe("2/2");
    expect(revertedRes.manifest.summary.metricDelta).toBe("R1 champion");
  });

  test("publish-tsv & climb-publish generate interactive kb-eval / kb-bench SVG charts and unified hub/index.html", async () => {
    const dir = mkdtempSync(join(scratch, "hub-tsv-"));
    const hubState = join(dir, "state");
    const evalTsv = join(dir, "eval-decision.tsv");
    const benchTsv = join(dir, "bench-decision.tsv");

    writeFileSync(
      evalTsv,
      [
        "id\thypothesis\tcommit\tndcg@10\tmrr\tcost_usd\tverdict\tnote",
        "r1\tBaseline hybrid search\t1111aaa\t0.712\t0.650\t0.10\tkeep\tinitial",
        "r2\tAdd RRF reranker\t2222bbb\t0.785\t0.710\t0.12\tkeep\t+0.073 ndcg",
        "r3\tOver-aggressive stemmer\t3333ccc\t0.740\t0.680\t0.11\trevert\tregressed",
        "r4\tBM25 field boost <script>x</script>\t4444ddd\t0.818\t0.742\t0.14\tpass\ttarget met",
      ].join("\n") + "\n",
    );
    writeFileSync(
      benchTsv,
      [
        "id\thypothesis\tcommit\tlatency_ms\tpass_rate\tverdict",
        "b1\tBaseline worker pool\taaa111\t240\t90%\tkeep",
        "b2\tPool size 8\tbbb222\t245\t88%\trevert",
        "b3\tPool size 4\tccc333\t242\t89%\ttie",
      ].join("\n") + "\n",
    );

    const parsed = parseTsv(readFileSync(evalTsv, "utf8"));
    const analysis = analyzeTsv(parsed);
    expect(analysis.primaryMetric).toBe("ndcg@10");
    expect(analysis.status).toBe("CHAMPION READY");
    expect(analysis.championCommit).toBe("4444ddd");
    expect(analysis.spentUsd).toBeCloseTo(0.47, 5);

    // Explicit --metric works even for columns excluded from auto-detection (like cost_usd), and unknown column throws HubError
    const costAnalysis = analyzeTsv(parsed, { metricCol: "cost_usd" });
    expect(costAnalysis.primaryMetric).toBe("cost_usd");
    expect(costAnalysis.numericCols).toContain("cost_usd");
    expect(() => analyzeTsv(parsed, { metricCol: "does_not_exist" })).toThrow(HubError);

    // 'passed'/'ready'/'done' count as kept; all-reverted TSV does not promote a reverted row as Champion
    const doneAnalysis = analyzeTsv(parseTsv("id\tcommit\tscore\tverdict\nr1\taaa\t0.5\tkeep\nr2\tbbb\t0.9\tpassed\n"));
    expect(doneAnalysis.championCommit).toBe("bbb");
    expect(doneAnalysis.status).toBe("CHAMPION READY");
    const allReverted = analyzeTsv(parseTsv("id\tcommit\tscore\tverdict\nr1\taaa\t0.5\trevert\nr2\tbbb\t0.4\tfail\n"));
    expect(allReverted.championRow).toBeNull();
    expect(allReverted.championCommit).toBe("");
    expect(allReverted.status).toBe("PLATEAUED");

    const evalRes = await publishTsvRun({
      project: "kb-rag",
      runId: "20261215-eval-1",
      kind: "eval",
      tsvPath: evalTsv,
      title: "KB-RAG Retrieval Climb",
      hubRoot: join(hubState, "claude-factory", "hub"),
      sync: false,
    });
    // Re-publishing in place from the hub's own decision.tsv must remain atomic & intact
    const repubRes = await publishTsvRun({
      project: "kb-rag",
      runId: "20261215-eval-1",
      kind: "eval",
      tsvPath: join(evalRes.runHubDir, "decision.tsv"),
      title: "KB-RAG Retrieval Climb",
      metricCol: "cost_usd",
      hubRoot: join(hubState, "claude-factory", "hub"),
      sync: false,
    });
    expect(readFileSync(join(repubRes.runHubDir, "decision.tsv"), "utf8")).toContain("BM25 field boost");
    expect(readFileSync(repubRes.reportFile, "utf8")).toContain('"primaryMetric":"cost_usd"');
    const evalHtml = readFileSync(evalRes.reportFile, "utf8");
    expect(evalHtml).toContain("KB-RAG Retrieval Climb");
    expect(evalHtml).toContain("CHAMPION READY");
    expect(evalHtml).toContain("ndcg@10");
    expect(evalHtml).toContain("mrr");
    expect(evalHtml).toContain("tsv-chart");
    expect(evalHtml).not.toContain("<script>x</script>");
    expect(evalHtml).toContain("&lt;script&gt;x&lt;/script&gt;");

    // Also test via `factory climb-publish` CLI entry point for bench TSV!
    const prevEnv = {
      CLAUDE_FACTORY_STATE: process.env.CLAUDE_FACTORY_STATE,
      CLIMB_HUB_CONFIG: process.env.CLIMB_HUB_CONFIG,
      CLIMB_HUB_TARGET: process.env.CLIMB_HUB_TARGET,
      CLIMB_HUB_URL: process.env.CLIMB_HUB_URL,
      CLIMB_HUB_SYNC: process.env.CLIMB_HUB_SYNC,
    };
    process.env.CLAUDE_FACTORY_STATE = join(hubState, "claude-factory");
    process.env.CLIMB_HUB_CONFIG = join(dir, "no-climb-hub.json");
    process.env.CLIMB_HUB_TARGET = "";
    process.env.CLIMB_HUB_URL = "";
    process.env.CLIMB_HUB_SYNC = "";
    try {
      const code = await runClimbPublish([
        "--project",
        "kb-bench",
        "--run",
        "20261215-bench-1",
        "--kind",
        "bench",
        "--tsv",
        benchTsv,
        "--no-sync",
      ]);
      expect(code).toBe(0);

      // Partial TSV flags or UI --run without ui-climb.json must fail with exit 2 (not silently sync!)
      expect(await runClimbPublish(["--project", "kb-bench", "--run", "r1", "--no-sync"])).toBe(2);
      expect(await runClimbPublish(["--run", "r1", "--no-sync"])).toBe(2);

      // Invalid kind rejected with exit 2
      expect(await runCli(["publish-tsv", "--project", "p", "--run", "r", "--kind", "bogus", "--tsv", benchTsv, "--no-sync"])).toBe(2);
      // Path traversal rejected with HubError
      await expect(
        publishTsvRun({
          project: "../escape",
          runId: "r1",
          kind: "eval",
          tsvPath: evalTsv,
          hubRoot: join(hubState, "claude-factory", "hub"),
          sync: false,
        }),
      ).rejects.toThrow(HubError);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const hubRoot = join(hubState, "claude-factory", "hub");
    const manifests = scanHubManifests(hubRoot);
    expect(manifests).toHaveLength(2);
    const indexHtml = readFileSync(rebuildHubIndex(hubRoot), "utf8");
    expect(indexHtml).toContain("Climb Observatory");
    expect(indexHtml).toContain("kb-rag");
    expect(indexHtml).toContain("kb-bench");
    expect(indexHtml).toContain("CHAMPION READY");
    expect(indexHtml).toContain("PLATEAUED");
    expect(indexHtml).toContain("runs/kb-rag/20261215-eval-1/report.html");
    expect(indexHtml).toContain("runs/kb-bench/20261215-bench-1/report.html");
  });

  test("loadHubConfig & syncHub read config/env, run two-phase rsync with SSH BatchMode/ConnectTimeout and --skip-compress, and fail-safe offline", async () => {
    const dir = mkdtempSync(join(scratch, "hub-sync-"));
    const srcHub = join(dir, "src-hub");
    const dstHub = join(dir, "dst-hub");
    const cfgFile = join(dir, "climb-hub.json");
    mkdirSync(join(srcHub, "assets"), { recursive: true });
    mkdirSync(join(srcHub, "runs", "demo", "r1"), { recursive: true });
    mkdirSync(dstHub, { recursive: true });
    writeFileSync(join(srcHub, "index.html"), "<h1>Hub v1</h1>");
    writeFileSync(join(srcHub, "assets", "abc.webp"), "fakewebp-v1");
    writeFileSync(join(srcHub, "runs", "demo", "r1", "report.html"), "<h1>Report v1</h1>");
    writeFileSync(join(srcHub, "runs", "demo", "r1", "decision.tsv"), "id\tverdict\nr1\tkeep\n");
    writeFileSync(join(srcHub, "scratch.tmp"), "ignore-me");
    writeFileSync(cfgFile, JSON.stringify({ target: dstHub, url: "https://hub.example.invalid:19485/" }));

    const cfgFromFile = loadHubConfig({ CLIMB_HUB_CONFIG: cfgFile });
    expect(cfgFromFile).toMatchObject({ target: dstHub, url: "https://hub.example.invalid:19485" });

    const cfgOverride = loadHubConfig({ CLIMB_HUB_CONFIG: cfgFile, CLIMB_HUB_TARGET: "hub-host:/var/lib/climb-hub" });
    expect(cfgOverride.target).toBe("hub-host:/var/lib/climb-hub");

    // Remote SSH target detection & timeout resolution
    expect(isRemoteSshTarget("svps:/var/lib/climb-hub")).toBe(true);
    expect(isRemoteSshTarget("user@svps:/var/lib/climb-hub")).toBe(true);
    expect(isRemoteSshTarget("[::1]:/var/lib/climb-hub")).toBe(true);
    expect(isRemoteSshTarget("svps:climb-hub")).toBe(true);
    expect(isRemoteSshTarget("/local/path/hub")).toBe(false);
    expect(isRemoteSshTarget("/tmp/dir:colon/hub")).toBe(false);
    expect(isRemoteSshTarget("rsync://host/module/hub")).toBe(false);
    expect(isRemoteSshTarget("host::module/hub")).toBe(false);

    expect(DEFAULT_SYNC_TIMEOUT_MS).toBeGreaterThan(25_000);
    expect(resolveSyncTimeoutMs({})).toBe(DEFAULT_SYNC_TIMEOUT_MS);
    expect(resolveSyncTimeoutMs({ CLIMB_HUB_SYNC_TIMEOUT_MS: "120000" })).toBe(120_000);
    expect(resolveSyncTimeoutMs({ CLIMB_HUB_SYNC_TIMEOUT_MS: "0" })).toBe(DEFAULT_SYNC_TIMEOUT_MS);
    expect(resolveSyncTimeoutMs({ CLIMB_HUB_SYNC_TIMEOUT_MS: "-10" })).toBe(DEFAULT_SYNC_TIMEOUT_MS);
    expect(resolveSyncTimeoutMs({ CLIMB_HUB_SYNC_TIMEOUT_MS: "not-a-number" })).toBe(DEFAULT_SYNC_TIMEOUT_MS);

    // Capability detection for --skip-compress (GNU rsync vs macOS openrsync)
    expect(
      rsyncSupportsSkipCompress({
        spawnSync: () => ({ stdout: Buffer.from("  --skip-compress=LIST   skip compressing files with suffix in LIST\n"), stderr: Buffer.from("") }),
      }),
    ).toBe(true);
    expect(
      rsyncSupportsSkipCompress({
        spawnSync: () => ({ stdout: Buffer.from("openrsync: protocol version 29\n[--compress] [--timeout=seconds]\n"), stderr: Buffer.from("") }),
      }),
    ).toBe(false);

    // Two-phase argv verification for remote targets (GNU rsync with --skip-compress vs openrsync without it)
    const remoteGnu = buildSyncArgvs(srcHub, "hub-host:/var/lib/climb-hub", { supportsSkipCompress: true });
    expect(remoteGnu.map((p) => p.name)).toEqual(["assets", "metadata"]);
    expect(remoteGnu[0].argv).toContain("-a");
    expect(remoteGnu[0].argv).not.toContain("-az");
    expect(remoteGnu[0].argv).toContain("--ignore-existing");
    expect(remoteGnu[0].argv).toContain("--timeout=15");
    expect(remoteGnu[0].argv).toContain("-e");
    expect(remoteGnu[0].argv).toContain(SYNC_SSH_COMMAND);
    expect(remoteGnu[0].argv).toContain("--");
    expect(remoteGnu[1].argv).toContain("-az");
    expect(remoteGnu[1].argv).toContain(`--skip-compress=${SYNC_SKIP_COMPRESS}`);
    expect(remoteGnu[1].argv).toContain("--exclude=/assets/");
    expect(remoteGnu[1].argv).toContain("--exclude=.climb-hub-sync.*");
    expect(remoteGnu[1].argv).toContain(SYNC_SSH_COMMAND);

    const remoteOpenRsync = buildSyncArgvs(srcHub, "hub-host:/var/lib/climb-hub", { supportsSkipCompress: false });
    expect(remoteOpenRsync[0].argv).not.toContain("-az");
    expect(remoteOpenRsync[1].argv).not.toContain(`--skip-compress=${SYNC_SKIP_COMPRESS}`);

    const localPhases = buildSyncArgvs(srcHub, dstHub, { supportsSkipCompress: true });
    expect(localPhases[0].argv).not.toContain("-e");
    expect(localPhases[1].argv).not.toContain("-e");

    // Disabled when no target configured
    const skipped = await syncHub(srcHub, { env: { CLIMB_HUB_CONFIG: join(dir, "missing.json") } });
    expect(skipped).toMatchObject({ synced: false, skipped: true, ok: true });

    // Stale lock with dead PID is recovered automatically
    writeFileSync(join(srcHub, SYNC_LOCK_FILE), JSON.stringify({ pid: 999_999_999, token: "dead", startedAt: new Date(0).toISOString() }));

    // Real local two-phase rsync sync succeeds and excludes tmp + sync lock/state files
    const synced = await syncHub(srcHub, { env: { CLIMB_HUB_CONFIG: cfgFile } });
    expect(synced).toMatchObject({ synced: true, ok: true, target: dstHub });
    expect(readFileSync(join(dstHub, "index.html"), "utf8")).toBe("<h1>Hub v1</h1>");
    expect(readFileSync(join(dstHub, "assets", "abc.webp"), "utf8")).toBe("fakewebp-v1");
    expect(readFileSync(join(dstHub, "runs", "demo", "r1", "report.html"), "utf8")).toBe("<h1>Report v1</h1>");
    expect(existsSync(join(dstHub, "scratch.tmp"))).toBe(false);
    expect(existsSync(join(dstHub, SYNC_LOCK_FILE))).toBe(false);
    expect(existsSync(join(dstHub, SYNC_STATE_FILE))).toBe(false);

    // Second sync: immutable assets/ use --ignore-existing while runs/ and index.html update cleanly
    writeFileSync(join(srcHub, "assets", "abc.webp"), "mutated-should-be-ignored-by-ignore-existing");
    writeFileSync(join(srcHub, "assets", "def.webp"), "new-asset-v2");
    writeFileSync(join(srcHub, "runs", "demo", "r1", "report.html"), "<h1>Report v2</h1>");
    writeFileSync(join(srcHub, "index.html"), "<h1>Hub v2</h1>");
    const synced2 = await syncHub(srcHub, { env: { CLIMB_HUB_CONFIG: cfgFile } });
    expect(synced2).toMatchObject({ synced: true, ok: true });
    expect(readFileSync(join(dstHub, "assets", "abc.webp"), "utf8")).toBe("fakewebp-v1");
    expect(readFileSync(join(dstHub, "assets", "def.webp"), "utf8")).toBe("new-asset-v2");
    expect(readFileSync(join(dstHub, "runs", "demo", "r1", "report.html"), "utf8")).toBe("<h1>Report v2</h1>");
    expect(readFileSync(join(dstHub, "index.html"), "utf8")).toBe("<h1>Hub v2</h1>");

    // Mocked remote multi-phase sync honors CLIMB_HUB_SYNC_TIMEOUT_MS (> 25s) and runs assets before metadata
    const seenCalls = [];
    const remoteOk = await syncHub(srcHub, {
      env: { CLIMB_HUB_TARGET: "svps:/var/lib/climb-hub", CLIMB_HUB_SYNC_TIMEOUT_MS: "90000" },
      supportsSkipCompress: true,
      runCmd: async (argv, opts) => {
        seenCalls.push({ argv, timeout: opts.timeout });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(remoteOk).toMatchObject({ synced: true, ok: true });
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0].timeout).toBeGreaterThan(25_000);
    expect(seenCalls[0].timeout).toBeLessThanOrEqual(90_000);
    expect(seenCalls[0].argv).toContain("--ignore-existing");
    expect(seenCalls[0].argv).toContain(SYNC_SSH_COMMAND);
    expect(seenCalls[1].argv).toContain(`--skip-compress=${SYNC_SKIP_COMPRESS}`);
    expect(seenCalls[1].argv).toContain("--exclude=/assets/");

    // Offline / failing rsync stops after phase 1, logs a concise warning, excludes atomic temp files, uses '--', and returns ok:false WITHOUT throwing!
    const warnings = [];
    const failedCalls = [];
    const offline = await syncHub(srcHub, {
      env: { CLIMB_HUB_TARGET: "offline-box:/var/lib/climb-hub" },
      log: (msg) => warnings.push(msg),
      runCmd: async (argv) => {
        failedCalls.push(argv);
        return { code: 255, stdout: "", stderr: "ssh: Could not resolve hostname offline-box" };
      },
    });
    expect(offline).toMatchObject({ synced: false, ok: false });
    expect(failedCalls).toHaveLength(1);
    expect(failedCalls[0]).toContain("--exclude=*.tmp");
    expect(failedCalls[0]).toContain("--");
    expect(failedCalls[0]).toContain(SYNC_SSH_COMMAND);
    expect(warnings[0]).toContain("Climb hub sync warning (continuing offline)");
    expect(warnings[0]).toContain("Could not resolve hostname");
  });

  test("background sync is non-blocking, coalesces concurrent publishes under one lock, and foreground syncHub awaits completion", async () => {
    const dir = mkdtempSync(join(scratch, "hub-bg-sync-"));
    const hubRoot = join(dir, "hub");
    const dstHub = join(dir, "dst-hub");
    const binDir = join(dir, "bin");
    const callLog = join(dir, "rsync-calls.log");
    mkdirSync(join(hubRoot, "assets"), { recursive: true });
    mkdirSync(join(hubRoot, "runs", "proj", "run-1"), { recursive: true });
    mkdirSync(dstHub, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(hubRoot, "assets", "asset-1.webp"), "img-1");
    writeFileSync(join(hubRoot, "runs", "proj", "run-1", "report.html"), "<h1>R1</h1>");
    writeFileSync(join(hubRoot, "index.html"), "<h1>Index R1</h1>");

    // Fake rsync wrapper that sleeps 0.6s on the client-side assets phase to simulate a slow remote upload,
    // then delegates to the real system rsync to verify files actually sync cleanly.
    const realRsync = Bun.which("rsync") || "/usr/bin/rsync";
    const fakeRsync = join(binDir, "rsync");
    writeFileSync(
      fakeRsync,
      `#!/bin/sh
echo "$$ $*" >> ${JSON.stringify(callLog)}
case " $* " in
  *" --server "*) ;;
  *" --ignore-existing "*) sleep 0.6 ;;
esac
exec ${JSON.stringify(realRsync)} "$@"
`,
    );
    chmodSync(fakeRsync, 0o755);

    const bgEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      CLIMB_HUB_CONFIG: join(dir, "no-config.json"),
      CLIMB_HUB_TARGET: dstHub,
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
    };

    const logs = [];
    const t0 = Date.now();
    const first = scheduleHubSync(hubRoot, { env: bgEnv, log: (m) => logs.push(m) });
    const elapsedMs = Date.now() - t0;
    expect(first).toMatchObject({ synced: false, skipped: false, background: true, coalesced: false, ok: true });
    // Must return immediately without waiting for the 0.6s simulated upload.
    expect(elapsedMs).toBeLessThan(350);

    // Wait briefly for the worker to acquire the lock while sleeping in phase 1.
    const lockWaitDeadline = Date.now() + 3000;
    while (Date.now() < lockWaitDeadline && !isSyncLockHeld(hubRoot)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(isSyncLockHeld(hubRoot)).toBe(true);

    // Trigger a second update while the first upload is in flight -> must coalesce into the active worker!
    writeFileSync(join(hubRoot, "assets", "asset-2.webp"), "img-2");
    writeFileSync(join(hubRoot, "runs", "proj", "run-1", "report.html"), "<h1>R2</h1>");
    writeFileSync(join(hubRoot, "index.html"), "<h1>Index R2</h1>");
    const t1 = Date.now();
    const second = scheduleHubSync(hubRoot, { env: bgEnv, log: (m) => logs.push(m) });
    expect(Date.now() - t1).toBeLessThan(200);
    expect(second).toMatchObject({ background: true, coalesced: true, ok: true });

    // Foreground syncHub (used by climb-publish) waits for the active worker lock and ensures final state is synced.
    const fg = await syncHub(hubRoot, { env: bgEnv });
    expect(fg).toMatchObject({ synced: true, ok: true });
    expect(isSyncLockHeld(hubRoot)).toBe(false);
    expect(existsSync(join(hubRoot, SYNC_DIRTY_FILE))).toBe(false);

    // Both rounds' assets and the latest report.html + index.html arrived cleanly at dstHub.
    expect(readFileSync(join(dstHub, "assets", "asset-1.webp"), "utf8")).toBe("img-1");
    expect(readFileSync(join(dstHub, "assets", "asset-2.webp"), "utf8")).toBe("img-2");
    expect(readFileSync(join(dstHub, "runs", "proj", "run-1", "report.html"), "utf8")).toBe("<h1>R2</h1>");
    expect(readFileSync(join(dstHub, "index.html"), "utf8")).toBe("<h1>Index R2</h1>");
    expect(existsSync(join(dstHub, SYNC_LOCK_FILE))).toBe(false);
    expect(existsSync(join(dstHub, SYNC_STATE_FILE))).toBe(false);

    // Verify runBackgroundSyncWorker handles re-dirtying directly in-process as well.
    let workerRuns = 0;
    const directRes = await runBackgroundSyncWorker(hubRoot, {
      env: { CLIMB_HUB_TARGET: "remote-box:/var/lib/climb-hub" },
      supportsSkipCompress: true,
      runCmd: async (argv) => {
        if (argv.includes("--ignore-existing")) {
          workerRuns++;
          if (workerRuns === 1) {
            writeFileSync(join(hubRoot, SYNC_DIRTY_FILE), "dirty-during-pass-1");
          }
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(directRes.ok).toBe(true);
    expect(directRes.passes).toBe(2);
    expect(workerRuns).toBe(2);
    expect(isSyncLockHeld(hubRoot)).toBe(false);
  }, 15_000);
});

describe.skipIf(!browsePath)("HTML Report Lightbox interactions in headless Chromium", () => {
  test("supports click/keyboard open, zoom/pan, Fit/1:1, Before/After preserving zoom+pan, nav, Escape focus restore, themes, and XSS safety in inline & hub reports", async () => {
    const dir = mkdtempSync(join(scratch, "lightbox-e2e-"));
    // Use large 2000x1200 images for desktop so Fit (<100%) and 1:1 (100%) are clearly distinct and pannable.
    const pBaseDesk = join(dir, "base-desk.png");
    const pCandDesk = join(dir, "cand-desk.png");
    const pBasePhone = join(dir, "base-phone.png");
    const pCandPhone = join(dir, "cand-phone.png");
    const pStepBase = join(dir, "step-base.png");
    const pStepCand = join(dir, "step-cand.png");
    writeFileSync(pBaseDesk, makeSolidPng(2000, 1200, [30, 50, 90]));
    writeFileSync(pCandDesk, makeSolidPng(2000, 1200, [20, 130, 80]));
    writeFileSync(pBasePhone, makeSolidPng(390, 844, [80, 40, 40]));
    writeFileSync(pCandPhone, makeSolidPng(390, 844, [40, 90, 140]));
    writeFileSync(pStepBase, makeSolidPng(1600, 1000, [110, 70, 20]));
    writeFileSync(pStepCand, makeSolidPng(1600, 1000, [20, 110, 130]));

    const config = validateConfig(base({ name: "lb-demo" }), FILE, { briefText: BRIEF });
    const evilShotId = 'home"><img src=x onerror="window.__xss=1">.desktop-light';
    const evilStepLabel = 'Open <script>window.__xss=2</script> "item"';
    const commonData = {
      config,
      run: { id: "20261217-lb", created: "2026-12-17T08:00:00Z", baseline: { rev: "origin/main", sha: "aaaa11112222" }, council: "c1" },
      champion: { round: 2, sha: "cccc33334444" },
      spentUSD: 0.08,
      decisions: [
        { id: "round-1", hypothesis: "First pass", commit: "bbbb22223333", physics_defects: "0", job_checks_passed: "1/2", pairwise_verdict: "candidate", verdict: "keep", note: "kept" },
        { id: "round-2", hypothesis: "Second pass", commit: "cccc33334444", physics_defects: "0", job_checks_passed: "2/2", pairwise_verdict: "candidate", verdict: "pass", note: "champion" },
      ],
      rounds: [
        { round: 1, id: "round-1", sha: "bbbb22223333", hypothesis: "First pass", verdict: "keep", pass: false, costUSD: 0.04, champion: { promoted: true }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } } },
        { round: 2, id: "round-2", sha: "cccc33334444", hypothesis: "Second pass", verdict: "pass", pass: true, costUSD: 0.04, champion: { promoted: true }, gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } } },
      ],
      versions: {
        baseline: [
          { id: evilShotId, kind: "screen", view: "desktop-light", file: pBaseDesk },
          { id: "home.phone-dark", kind: "screen", view: "phone-dark", file: pBasePhone },
          {
            id: "search-flow.desktop-light",
            kind: "journey",
            view: "desktop-light",
            file: pBaseDesk,
            steps: [{ id: "s1", label: evilStepLabel, file: pStepBase, checks: null }],
          },
        ],
        "round-1": [
          { id: evilShotId, kind: "screen", view: "desktop-light", file: pCandDesk },
          { id: "home.phone-dark", kind: "screen", view: "phone-dark", file: pCandPhone },
          {
            id: "search-flow.desktop-light",
            kind: "journey",
            view: "desktop-light",
            file: pCandDesk,
            steps: [{ id: "s1", label: evilStepLabel, file: pStepCand, checks: null }],
          },
        ],
        "round-2": [
          { id: evilShotId, kind: "screen", view: "desktop-light", file: pCandDesk },
          { id: "home.phone-dark", kind: "screen", view: "phone-dark", file: pCandPhone },
          {
            id: "search-flow.desktop-light",
            kind: "journey",
            view: "desktop-light",
            file: pCandDesk,
            steps: [{ id: "s1", label: evilStepLabel, file: pStepCand, checks: null }],
          },
        ],
      },
    };

    // 1. Standalone inline HTML file
    const inlinePath = join(dir, "standalone-report.html");
    writeFileSync(inlinePath, renderReport({ ...commonData, mode: "inline", encoder: "none" }));

    // 2. Live Observatory hub bundle served over HTTP
    const hubRoot = join(dir, "hub");
    await publishUiRun({ ...commonData, hubRoot, sync: false, encoder: "none" });

    let server = null;
    let browser = null;
    const { launchOptions, cleanup: cleanupLaunch } = chromiumLaunchOptions();
    try {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, "");
          const full = join(hubRoot, rel);
          if (!existsSync(full)) return new Response("not found", { status: 404 });
          const type = full.endsWith(".html") ? "text/html; charset=utf-8" : full.endsWith(".webp") ? "image/webp" : "image/png";
          return new Response(Bun.file(full), { headers: { "content-type": type } });
        },
      });
      const playwright = await loadPlaywright();
      browser = await playwright.chromium.launch(launchOptions);
      // Exercise full interaction flow on standalone report in light theme
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
      const page = await ctx.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      const failedRequests = [];
      page.on("pageerror", (err) => pageErrors.push(String(err)));
      page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("requestfailed", (req) => failedRequests.push(req.url()));

      await page.goto(`file://${inlinePath}`, { waitUntil: "load" });
      expect(await page.evaluate(() => window.__xss)).toBeUndefined();

      // Verify cursor: zoom-in on trigger & image
      const firstAfterTrigger = page.locator('#visual-compare .shot').first().locator('button.zoom-trigger[data-lb-side="after"]');
      const cursors = await firstAfterTrigger.evaluate((btn) => ({
        btn: getComputedStyle(btn).cursor,
        img: getComputedStyle(btn.querySelector("img")).cursor,
      }));
      expect(cursors).toEqual({ btn: "zoom-in", img: "zoom-in" });

      // Click screenshot -> opens full-screen lightbox in Fit mode (<100% for 2000x1200 image in 1280x800 viewport)
      await firstAfterTrigger.click();
      const lb = page.locator("#lightbox");
      await lb.waitFor({ state: "visible" });
      const openState = await page.evaluate(() => {
        const el = document.getElementById("lightbox");
        const img = document.getElementById("lb-img");
        const title = document.getElementById("lb-title");
        return {
          role: el.getAttribute("role"),
          modal: el.getAttribute("aria-modal"),
          overflow: document.body.style.overflow,
          zoomMode: el.getAttribute("data-zoom-mode"),
          scale: Number(el.getAttribute("data-zoom-scale")),
          side: el.getAttribute("data-active-side"),
          counter: document.getElementById("lb-counter").textContent,
          natW: img.naturalWidth,
          natH: img.naturalHeight,
          titleText: title.textContent,
          titleHasChildEl: title.children.length,
          xss: window.__xss,
        };
      });
      expect(openState.role).toBe("dialog");
      expect(openState.modal).toBe("true");
      expect(openState.overflow).toBe("hidden");
      expect(openState.zoomMode).toBe("fit");
      expect(openState.scale).toBeGreaterThan(0.1);
      expect(openState.scale).toBeLessThan(0.95);
      expect(openState.side).toBe("after");
      expect(openState.counter).toBe("1 / 3");
      expect(openState.natW).toBe(2000);
      expect(openState.natH).toBe(1200);
      expect(openState.titleText).toContain('<img src=x onerror="window.__xss=1">');
      expect(openState.titleHasChildEl).toBe(0);
      expect(openState.xss).toBeUndefined();

      // Zoom in (+) and zoom out (-) buttons
      const fitScale = openState.scale;
      await page.locator('[data-lb-action="zoom-in"]').click();
      const afterZoomIn = Number(await lb.getAttribute("data-zoom-scale"));
      expect(afterZoomIn).toBeGreaterThan(fitScale * 1.2);
      await page.locator('[data-lb-action="zoom-out"]').click();
      const afterZoomOut = Number(await lb.getAttribute("data-zoom-scale"));
      expect(Math.abs(afterZoomOut - fitScale)).toBeLessThan(0.02);

      // Mouse wheel zoom over image
      const imgBox = await page.locator("#lb-img").boundingBox();
      await page.mouse.move(imgBox.x + imgBox.width / 2, imgBox.y + imgBox.height / 2);
      await page.mouse.wheel(0, -160);
      const afterWheel = Number(await lb.getAttribute("data-zoom-scale"));
      expect(afterWheel).toBeGreaterThan(afterZoomOut * 1.1);

      // Fit button resets scale and pan
      await page.locator('[data-lb-action="fit"]').click();
      expect(await lb.getAttribute("data-zoom-mode")).toBe("fit");
      expect(Number(await lb.getAttribute("data-pan-x"))).toBe(0);

      // Double-click image toggles Fit -> 1:1 (100%) and back to Fit
      await page.locator("#lb-img").dblclick();
      expect(await lb.getAttribute("data-zoom-mode")).toBe("actual");
      expect(Number(await lb.getAttribute("data-zoom-scale"))).toBeCloseTo(1, 3);
      await page.locator("#lb-img").dblclick();
      expect(await lb.getAttribute("data-zoom-mode")).toBe("fit");
      expect(Number(await lb.getAttribute("data-zoom-scale"))).toBeLessThan(0.95);

      // 1:1 button -> drag-to-pan -> instant Before/After toggle (Space / B / A / button) preserves zoom & pan!
      await page.locator('[data-lb-action="actual"]').click();
      expect(Number(await lb.getAttribute("data-zoom-scale"))).toBeCloseTo(1, 3);
      expect(await page.locator("#lb-stage").evaluate((s) => s.classList.contains("is-pannable"))).toBe(true);

      const stageBox = await page.locator("#lb-stage").boundingBox();
      const cx = stageBox.x + stageBox.width / 2;
      const cy = stageBox.y + stageBox.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 100, cy - 65, { steps: 5 });
      await page.mouse.up();
      const panned = {
        scale: Number(await lb.getAttribute("data-zoom-scale")),
        x: Number(await lb.getAttribute("data-pan-x")),
        y: Number(await lb.getAttribute("data-pan-y")),
        afterSrc: await page.locator("#lb-img").getAttribute("src"),
      };
      expect(panned.x).toBeGreaterThan(70);
      expect(panned.y).toBeLessThan(-45);

      // Space toggles After -> Before while preserving exact scale & pan offset
      await page.keyboard.press("Space");
      const onBefore = {
        side: await lb.getAttribute("data-active-side"),
        scale: Number(await lb.getAttribute("data-zoom-scale")),
        x: Number(await lb.getAttribute("data-pan-x")),
        y: Number(await lb.getAttribute("data-pan-y")),
        beforeSrc: await page.locator("#lb-img").getAttribute("src"),
      };
      expect(onBefore.side).toBe("before");
      expect(onBefore.beforeSrc).not.toBe(panned.afterSrc);
      expect(onBefore.scale).toBeCloseTo(panned.scale, 3);
      expect(onBefore.x).toBeCloseTo(panned.x, 1);
      expect(onBefore.y).toBeCloseTo(panned.y, 1);

      // A switches to After, B switches to Before, button switches to After — all preserving pan & zoom
      await page.keyboard.press("a");
      expect(await lb.getAttribute("data-active-side")).toBe("after");
      expect(Number(await lb.getAttribute("data-pan-x"))).toBeCloseTo(panned.x, 1);
      await page.keyboard.press("b");
      expect(await lb.getAttribute("data-active-side")).toBe("before");
      expect(Number(await lb.getAttribute("data-pan-y"))).toBeCloseTo(panned.y, 1);
      await page.locator('[data-lb-side-btn="after"]').click();
      expect(await lb.getAttribute("data-active-side")).toBe("after");
      expect(Number(await lb.getAttribute("data-pan-x"))).toBeCloseTo(panned.x, 1);

      // Keyboard Left / Right navigation across visible screenshots + modifier guard + modal focus trap
      await page.keyboard.press("Control+0");
      expect(await lb.getAttribute("data-zoom-mode")).toBe("actual");
      await page.keyboard.press("ArrowRight");
      expect(await page.locator("#lb-counter").textContent()).toBe("2 / 3");
      expect(await page.locator("#lb-title").textContent()).toBe("home.phone-dark");
      await page.locator('[data-lb-action="next"]').click();
      expect(await page.locator("#lb-counter").textContent()).toBe("3 / 3");
      expect(await page.locator('[data-lb-action="next"]').isDisabled()).toBe(true);
      // Focus stays inside modal when Next disables itself, and keyboard Space on a focused toolbar button activates that button
      expect(await page.evaluate(() => document.getElementById("lightbox").contains(document.activeElement))).toBe(true);
      await page.locator('[data-lb-action="actual"]').focus();
      await page.keyboard.press("Space");
      expect(await lb.getAttribute("data-zoom-mode")).toBe("actual");
      await page.keyboard.press("ArrowLeft");
      expect(await page.locator("#lb-counter").textContent()).toBe("2 / 3");

      // Escape closes lightbox and restores focus to original triggering element
      await page.keyboard.press("Escape");
      await lb.waitFor({ state: "hidden" });
      expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
      const restoredFocus = await firstAfterTrigger.evaluate((btn) => document.activeElement === btn);
      expect(restoredFocus).toBe(true);

      // Journey step frames: open <details>, press Enter on step trigger, verify Before/After toggle and backdrop dismiss
      const afterStepsDetails = page.locator('details.steps[data-steps-side="after"]');
      await afterStepsDetails.locator("summary").click();
      const stepTrigger = afterStepsDetails.locator("button.zoom-trigger").first();
      await stepTrigger.focus();
      await page.keyboard.press("Enter");
      await lb.waitFor({ state: "visible" });
      expect(await page.locator("#lb-counter").textContent()).toBe("4 / 4");
      expect(await page.locator("#lb-title").textContent()).toContain(evilStepLabel);
      await page.keyboard.press("Space");
      expect(await lb.getAttribute("data-active-side")).toBe("before");
      // Click empty backdrop edge inside #lb-stage to dismiss
      const curStageBox = await page.locator("#lb-stage").boundingBox();
      await page.mouse.click(curStageBox.x + 8, curStageBox.y + 8);
      await lb.waitFor({ state: "hidden" });
      expect(await stepTrigger.evaluate((btn) => document.activeElement === btn)).toBe(true);

      // Existing controls keep working: Before/After Toggle mode + Viewport filter + Round selector
      await page.locator('[data-view-mode="toggle"]').click();
      const toggleTrigger = page.locator(".toggle-frame:not([hidden]) button.zoom-trigger").first();
      await toggleTrigger.focus();
      await page.keyboard.press("Space");
      await lb.waitFor({ state: "visible" });
      expect(await page.locator('[data-lb-side-btn="before"]').isDisabled()).toBe(false);
      expect(await page.locator('[data-lb-side-btn="after"]').isDisabled()).toBe(false);
      await page.locator('[data-lb-action="close"]').click();
      await lb.waitFor({ state: "hidden" });
      expect(await toggleTrigger.evaluate((btn) => document.activeElement === btn)).toBe(true);

      await page.locator('[data-view-filter="phone-dark"]').click();
      await page.locator(".toggle-frame:not([hidden]) button.zoom-trigger").first().click();
      await lb.waitFor({ state: "visible" });
      expect(await page.locator("#lb-counter").textContent()).toBe("1 / 1");
      await page.keyboard.press("Escape");

      await page.locator('[data-round-key="round-1"]').click();
      expect(await page.locator("#compare-heading").textContent()).toContain("Round 1");
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
      await ctx.close();

      // 3. Live Observatory hub report over HTTP in dark theme
      const darkCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
      const darkPage = await darkCtx.newPage();
      const darkErrors = [];
      const darkFailed = [];
      darkPage.on("pageerror", (err) => darkErrors.push(String(err)));
      darkPage.on("console", (msg) => { if (msg.type() === "error") darkErrors.push(msg.text()); });
      darkPage.on("requestfailed", (req) => darkFailed.push(req.url()));

      await darkPage.goto(`http://127.0.0.1:${server.port}/runs/lb-demo/20261217-lb/report.html`, { waitUntil: "networkidle" });
      await darkPage.locator('#visual-compare button.zoom-trigger[data-lb-side="after"]').first().click();
      await darkPage.locator("#lightbox").waitFor({ state: "visible" });
      const darkCheck = await darkPage.evaluate(() => ({
        scheme: getComputedStyle(document.documentElement).colorScheme,
        toolbarBg: getComputedStyle(document.querySelector(".lb-toolbar")).backgroundColor,
        imgSrc: document.getElementById("lb-img").getAttribute("src"),
        natW: document.getElementById("lb-img").naturalWidth,
        xss: window.__xss,
      }));
      expect(darkCheck.scheme).toBe("dark");
      expect(darkCheck.toolbarBg).not.toBe("rgb(252, 252, 251)");
      expect(darkCheck.imgSrc).toContain("../../../assets/");
      expect(darkCheck.natW).toBe(2000);
      expect(darkCheck.xss).toBeUndefined();
      await darkPage.keyboard.press("Escape");
      await darkPage.locator("#lightbox").waitFor({ state: "hidden" });
      expect(darkErrors).toEqual([]);
      expect(darkFailed).toEqual([]);
      await darkCtx.close();
    } finally {
      await browser?.close();
      cleanupLaunch();
      server?.stop(true);
    }
  }, 60_000);
});

describe.skipIf(!browsePath)("Layer 1 focusProbeInit & focusRingCheck in headless Chromium", () => {
  test("records unfocused baselines for 1x1px sr-only skip links, <summary>, and [contenteditable], excludes hidden controls, and fails missing focus rings", async () => {
    const playwright = await loadPlaywright();
    const { launchOptions, cleanup: cleanupLaunch } = chromiumLaunchOptions();
    let browser = null;
    try {
      browser = await playwright.chromium.launch(launchOptions);
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const runProbe = async (html) => {
        await page.setContent(html, { waitUntil: "load" });
        const init = await page.evaluate(focusProbeInitExpression());
        await page.keyboard.press("Tab");
        const check = await page.evaluate(focusRingCheckExpression());
        return { init, check };
      };

      // 1. 1x1px sr-only skip link using a box-shadow focus ring passes focusRingCheck.
      const srPass = await runProbe(`<!doctype html><html><head><style>
        .sr-only {
          position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
          overflow: hidden; clip: rect(0, 0, 0, 0); clip-path: inset(50%);
          white-space: nowrap; border: 0; background: #fff; color: #111;
        }
        .sr-only:focus, .sr-only:focus-visible {
          position: fixed; left: 12px; top: 12px; width: auto; height: auto;
          margin: 0; padding: 8px 12px; overflow: visible; clip: auto; clip-path: none;
          outline: none; box-shadow: 0 0 0 3px #2563eb;
        }
      </style></head><body>
        <a id="skip" class="sr-only" href="#main">Skip to content</a>
        <main id="main"><button type="button">Action</button></main>
      </body></html>`);
      expect(srPass.init.focusableCount).toBe(2);
      expect(srPass.check).toEqual({ tested: true, count: 0, samples: [], focused: "a#skip.sr-only" });

      // 2. <summary> using a box-shadow focus ring passes focusRingCheck.
      const summaryPass = await runProbe(`<!doctype html><html><head><style>
        summary { outline: none; }
        summary:focus, summary:focus-visible { outline: none; box-shadow: 0 0 0 3px #2563eb; }
      </style></head><body>
        <details><summary id="disclosure">More details</summary><p>Body</p></details>
      </body></html>`);
      expect(summaryPass.init.focusableCount).toBe(1);
      expect(summaryPass.check).toEqual({ tested: true, count: 0, samples: [], focused: "summary#disclosure" });

      // 3. [contenteditable] using a box-shadow focus ring passes focusRingCheck.
      const editablePass = await runProbe(`<!doctype html><html><head><style>
        #editor { outline: none; padding: 8px; }
        #editor:focus, #editor:focus-visible { outline: none; box-shadow: 0 0 0 3px #2563eb; }
      </style></head><body>
        <div id="editor" contenteditable="true">Editable note</div>
      </body></html>`);
      expect(editablePass.init.focusableCount).toBe(1);
      expect(editablePass.check).toEqual({ tested: true, count: 0, samples: [], focused: "div#editor" });

      // 4. Hidden-only page (display:none, visibility:hidden, hidden ancestors, closed <details> child,
      //    inert ancestor, contenteditable="false", orphan <summary>, tabindex="-1") stays excluded from focusableCount.
      const hiddenOnly = await runProbe(`<!doctype html><html><body>
        <button style="display: none">Hidden self</button>
        <div style="display: none"><a href="#x">Hidden ancestor display</a></div>
        <button style="visibility: hidden">Visibility hidden self</button>
        <div style="visibility: hidden"><button>Hidden ancestor visibility</button></div>
        <div inert><button>Inert button</button></div>
        <div contenteditable="false">Not editable</div>
        <summary>Orphan summary</summary>
        <a href="#x" tabindex="-1">Negative tabindex link</a>
        <details><summary tabindex="-1">Untabbable summary</summary><button>Inside closed details</button></details>
      </body></html>`);
      expect(hiddenOnly.init.focusableCount).toBe(0);
      expect(hiddenOnly.check).toEqual({ tested: false, count: 0, samples: [] });

      // 5. Controls with NO visible focus ring still fail focusRingCheck.
      const srFail = await runProbe(`<!doctype html><html><head><style>
        .sr-only {
          position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
          overflow: hidden; clip: rect(0, 0, 0, 0); clip-path: inset(50%);
          white-space: nowrap; border: 0; outline: none; box-shadow: none;
        }
        .sr-only:focus, .sr-only:focus-visible { outline: none; box-shadow: none; }
      </style></head><body>
        <a id="skip-bad" class="sr-only" href="#main">Skip without ring</a>
      </body></html>`);
      expect(srFail.init.focusableCount).toBe(1);
      expect(srFail.check.tested).toBe(true);
      expect(srFail.check.count).toBe(1);
      expect(srFail.check.samples[0]).toContain("a#skip-bad.sr-only has no visible keyboard focus ring");

      const summaryFail = await runProbe(`<!doctype html><html><head><style>
        summary, summary:focus, summary:focus-visible { outline: none; box-shadow: none; }
      </style></head><body>
        <details><summary id="summary-bad">No focus ring</summary><p>Body</p></details>
      </body></html>`);
      expect(summaryFail.init.focusableCount).toBe(1);
      expect(summaryFail.check.tested).toBe(true);
      expect(summaryFail.check.count).toBe(1);
      expect(summaryFail.check.samples[0]).toContain("summary#summary-bad has no visible keyboard focus ring");

      const btnFail = await runProbe(`<!doctype html><html><head><style>
        button, button:focus, button:focus-visible { outline: none; box-shadow: none; }
      </style></head><body>
        <button id="btn-bad" type="button">No focus ring</button>
      </body></html>`);
      expect(btnFail.init.focusableCount).toBe(1);
      expect(btnFail.check.tested).toBe(true);
      expect(btnFail.check.count).toBe(1);
      expect(btnFail.check.samples[0]).toContain("button#btn-bad has no visible keyboard focus ring");
    } finally {
      await browser?.close();
      cleanupLaunch();
    }
  }, 60_000);
});

describe("native capture adapter", () => {
  const nativeBase = (extra = {}) => ({
    version: 2,
    name: "native-app",
    capture: {
      command: ["bun", "capture.js", "--request", "{request}", "--manifest", "{manifest}"],
      timeoutMs: 120_000,
      env: { APP_FIXTURE: "deterministic" },
    },
    viewports: { desktop: { width: 1280, height: 800 } },
    screens: [
      { id: "welcome", title: "Welcome", scene: "welcome-stage", params: { locale: "en" }, views: ["desktop-dark", "desktop-light"] },
    ],
    journeys: [
      {
        id: "demo-qa",
        title: "Demo Q&A",
        params: { preset: "legal" },
        views: ["desktop-dark"],
        steps: [
          { id: "opened", label: "Demo ready", params: { step: 1 } },
          { id: "answered", label: "Answer cited", params: { step: 2 }, allowScrollShift: false },
        ],
      },
    ],
    jobChecks: [
      { id: "welcome-clarity", screen: "welcome", assertion: "Welcome view presents clear primary CTA." },
      { id: "citation-jump", screen: "demo-qa", assertion: "Demo answer highlights cited evidence cleanly." },
    ],
    ...extra,
  });

  test("validates native capture configs and rejects invalid combinations", () => {
    const cfg = validateConfig(nativeBase(), FILE, { briefText: BRIEF });
    expect(cfg.driver).toBe("native");
    expect(cfg.serve).toBeNull();
    expect(cfg.capture.command).toEqual(["bun", "capture.js", "--request", "{request}", "--manifest", "{manifest}"]);
    expect(cfg.capture.timeoutMs).toBe(120_000);
    expect(cfg.capture.env).toEqual({ APP_FIXTURE: "deterministic" });
    expect(cfg.capture.maxScale).toBe(1);
    expect(validateConfig(nativeBase({ capture: { command: ["bun", "c.js"], maxScale: 2 } }), FILE, { briefText: BRIEF }).capture.maxScale).toBe(2);
    expect(validateConfig(nativeBase({ capture: { command: ["bun", "c.js"], maxScale: null } }), FILE, { briefText: BRIEF }).capture.maxScale).toBeNull();
    expect(() =>
      validateConfig(nativeBase({ capture: { command: ["bun", "c.js"], maxScale: 0 } }), FILE, { briefText: BRIEF }),
    ).toThrow(/capture\.maxScale/);
    expect(() =>
      validateConfig(nativeBase({ capture: { command: ["bun", "c.js"], maxScale: 5 } }), FILE, { briefText: BRIEF }),
    ).toThrow(/capture\.maxScale/);
    expect(cfg.screens[0].scene).toBe("welcome-stage");
    expect(cfg.screens[0].params).toEqual({ locale: "en" });
    expect(cfg.journeys[0].scene).toBe("demo-qa");
    expect(cfg.journeys[0].steps[0].params).toEqual({ step: 1 });

    // Targets carry scene + params cleanly.
    const targets = captureTargets(cfg);
    expect(targets.map((t) => t.id)).toEqual(["welcome.desktop-dark", "welcome.desktop-light", "demo-qa.desktop-dark"]);
    expect(targets[0].scene).toBe("welcome-stage");
    expect(targets[0].params).toEqual({ locale: "en" });

    // Web config keeps driver="web" and unchanged councilVersion().
    const webCfg = validateConfig(base(), FILE, { briefText: BRIEF });
    expect(webCfg.driver).toBe("web");
    expect(webCfg.capture).toBeNull();
    expect(systemPrompt(webCfg, [], [])).toContain("evaluating two web interface versions");
    expect(systemPrompt(cfg, [], [])).toContain("evaluating two native interface versions");
    expect(councilVersion()).toHaveLength(12);

    // Mutually exclusive serve & capture.
    expect(() =>
      validateConfig({ ...nativeBase(), serve: { command: ["bun", "s.ts", "--port", "{port}"], ready: "/" } }, FILE, { briefText: BRIEF }),
    ).toThrow(/cannot set both serve \(web\) and capture \(native\)/);

    const neither = { ...nativeBase() };
    delete neither.capture;
    expect(() => validateConfig(neither, FILE, { briefText: BRIEF })).toThrow(/must set either serve .* or capture/);

    // Unknown capture field & invalid capture.env.
    expect(() =>
      validateConfig(nativeBase({ capture: { command: ["bun", "c.js"], badKey: true } }), FILE, { briefText: BRIEF }),
    ).toThrow(/capture: unknown field "badKey"/);
    expect(() =>
      validateConfig(nativeBase({ capture: { command: ["bun", "c.js"], env: { NUM: 123 } } }), FILE, { briefText: BRIEF }),
    ).toThrow(/capture\.env\.NUM must be a string/);

    // Web-only fields rejected in native configs.
    expect(() =>
      validateConfig(
        nativeBase({ screens: [{ id: "w", title: "W", path: "/", views: ["desktop-dark"] }], journeys: [], jobChecks: [] }),
        FILE,
        { briefText: BRIEF },
      ),
    ).toThrow(/\.path is for web serve configs/);
    expect(() =>
      validateConfig(
        nativeBase({
          screens: [],
          journeys: [
            {
              id: "j",
              title: "J",
              views: ["desktop-dark"],
              steps: [
                { id: "a", label: "A", actions: [{ wait: 10 }] },
                { id: "b", label: "B" },
              ],
            },
          ],
          jobChecks: [],
        }),
        FILE,
        { briefText: BRIEF },
      ),
    ).toThrow(/\.actions is for web serve configs/);

    // Native-only fields rejected in web configs.
    expect(() =>
      validateConfig(
        base({ screens: [{ id: "home", title: "Home", path: "/", scene: "s", views: ["desktop-light"] }] }),
        FILE,
        { briefText: BRIEF },
      ),
    ).toThrow(/\.scene is only supported with native capture configs/);
  });

  test("normalizes native Layer-1 telemetry, rejects malformed telemetry, and gates runtimeErrors", () => {
    expect(normalizeNativeChecks(null)).toBeNull();
    const norm = normalizeNativeChecks({
      overflowX: false,
      unlabeled: { count: 1, samples: ["button#anon"] },
      clippedOverlays: { samples: [{ selector: "modal#confirm", reason: "clipped right", rect: "900,10,420,200", viewport: "1280x800" }] },
    });
    expect(norm.unlabeled).toEqual({ count: 1, samples: ["button#anon"] });
    expect(norm.clippedOverlays.count).toBe(1);
    expect(norm.cls).toBeUndefined();
    expect(stepTelemetryLine({ overflowX: false })).toBe("0 defects");
    expect(stepTelemetryLine({ overflowX: false, cls: { value: 0, count: 0 } })).toBe("0 defects · CLS 0");

    expect(() => normalizeNativeChecks({ overflowX: "yes" })).toThrow(/overflowX must be a boolean/);
    expect(() => normalizeNativeChecks({ contrast: { count: -1 } })).toThrow(/count must be a non-negative integer/);
    expect(normalizeNativeChecks({ scroll: null }).scroll).toBeUndefined();
    expect(() => normalizeNativeChecks({ scroll: { anchors: {} } })).toThrow(/scroll\.anchors must be a list/);
    expect(() => normalizeNativeChecks({ scroll: { anchors: [null] } })).toThrow(/scroll\.anchors\[0\] must be an object/);

    const gated = evaluateGates({
      candidate: [
        {
          id: "welcome.desktop-dark",
          kind: "screen",
          file: "/tmp/a.png",
          error: null,
          checks: norm,
          runtimeErrors: ["GPUI panic: layout overflow"],
          pageErrors: [],
          consoleErrors: [],
          failedRequests: [],
        },
      ],
    });
    expect(gated.ok).toBe(false);
    expect(gated.runtimeErrors).toBe(1);
    expect(gated.physicsDefects).toBe(3); // unlabeled(1) + clippedOverlays(1) + runtimeErrors(1)
    expect(gated.failures.some((f) => f.includes("runtime error") && f.includes("GPUI panic"))).toBe(true);
  });

  test("captureNative handles manifest, stdout JSON, convention PNGs, filmstrip compositing, scrollAnchor, and errors", async () => {
    const work = mkdtempSync(join(scratch, "native-unit-"));
    const scriptPath = join(work, "fake-native-capture.js");
    const pngHelper = join(import.meta.dir, "filmstrip.js");
    writeFileSync(
      scriptPath,
      `import { readFileSync, writeFileSync } from "node:fs";
import { encodePng } from ${JSON.stringify(pngHelper)};
const reqPath = process.env.UI_CLIMB_REQUEST;
const manifestPath = process.env.UI_CLIMB_MANIFEST;
const mode = process.env.FAKE_MODE || "manifest";
const req = JSON.parse(readFileSync(reqPath, "utf8"));
const makePng = (w, h, rgb) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
};
if (mode === "exit-fail") {
  console.error("simulated native renderer crash");
  process.exit(17);
}
const manifestShots = [];
for (const shot of req.shots) {
  if (shot.kind === "journey") {
    const steps = [];
    shot.steps.forEach((step, idx) => {
      if (mode === "corrupt-png" && idx === 1) {
        writeFileSync(step.out, Buffer.from("not-a-png"));
      } else {
        writeFileSync(step.out, makePng(160, 100, [40 + idx * 40, 80, 160]));
      }
      steps.push({
        id: step.id,
        file: step.out,
        checks: {
          overflowX: false,
          scroll: { windowScrollY: mode === "scroll-jump" && idx === 1 ? 120 : 0, anchors: [] },
        },
      });
    });
    manifestShots.push({ id: shot.id, steps, runtimeErrors: [] });
  } else {
    if (mode === "corrupt-png") {
      writeFileSync(shot.out, Buffer.from([0, 1, 2, 3]));
    } else {
      writeFileSync(shot.out, makePng(160, 100, [30, 120, 200]));
    }
    manifestShots.push({
      id: shot.id,
      file: shot.out,
      checks: { overflowX: false, contrast: { count: 0, checked: 4, unknown: 0, samples: [] } },
      runtimeErrors: mode === "runtime-err" ? ["Metal shader warning"] : [],
    });
  }
}
writeFileSync(join(req.outDir, "seen-env.json"), JSON.stringify({
  sourceRoot: process.env.UI_CLIMB_SOURCE_ROOT,
  root: process.env.UI_CLIMB_ROOT,
  custom: process.env.APP_FIXTURE,
}));
if (mode === "manifest" || mode === "scroll-jump" || mode === "corrupt-png" || mode === "runtime-err") {
  writeFileSync(manifestPath, JSON.stringify({ version: 1, shots: manifestShots }, null, 2));
} else if (mode === "stdout") {
  console.log(JSON.stringify({ version: 1, shots: manifestShots }));
}
function join(a, b) { return a + "/" + b; }
`,
    );

    const makeCfg = (command, env = {}) =>
      validateConfig(
        nativeBase({
          root: work,
          capture: { command, env: { APP_FIXTURE: "deterministic", ...env } },
        }),
        join(work, "ui-climb.json"),
        { briefText: BRIEF },
      );

    // 1. Standard manifest mode + filmstrip compositing + UI_CLIMB_* env propagation.
    const cfg1 = makeCfg(["bun", scriptPath, "--request", "{request}", "--manifest", "{manifest}"]);
    const out1 = join(work, "out-manifest");
    const records1 = await captureNative(cfg1, work, captureTargets(cfg1), { dir: out1, ErrorClass: CaptureError });
    expect(records1).toHaveLength(3);
    expect(records1.every((r) => r.error === null)).toBe(true);
    const journeyRec = records1.find((r) => r.id === "demo-qa.desktop-dark");
    expect(journeyRec.kind).toBe("journey");
    expect(existsSync(journeyRec.file)).toBe(true);
    const filmstrip = decodePng(readFileSync(journeyRec.file));
    expect(filmstrip.width).toBeGreaterThan(320); // 2 x 160px panels + padding/gap
    expect(journeyRec.checks.scrollAnchor.count).toBe(0);
    expect(journeyRec.checks.cls).toBeUndefined();
    const seenEnv = JSON.parse(readFileSync(join(out1, "seen-env.json"), "utf8"));
    expect(seenEnv).toEqual({ sourceRoot: work, root: work, custom: "deterministic" });

    // 2. Scroll-anchor jump caught across native journey steps.
    const cfgScroll = makeCfg(["bun", scriptPath, "--manifest", "{manifest}"], { FAKE_MODE: "scroll-jump" });
    const recordsScroll = await captureNative(cfgScroll, work, captureTargets(cfgScroll), {
      dir: join(work, "out-scroll"),
      ErrorClass: CaptureError,
    });
    const scrollRec = recordsScroll.find((r) => r.id === "demo-qa.desktop-dark");
    expect(scrollRec.checks.scrollAnchor.count).toBe(1);
    expect(scrollRec.checks.scrollAnchor.samples[0].delta).toBe(120);

    // 3. Stdout JSON fallback when {manifest} placeholder is not used.
    const cfgStdout = makeCfg(["bun", scriptPath], { FAKE_MODE: "stdout" });
    const recordsStdout = await captureNative(cfgStdout, work, captureTargets(cfgStdout), {
      dir: join(work, "out-stdout"),
      ErrorClass: CaptureError,
    });
    expect(recordsStdout.every((r) => r.error === null)).toBe(true);

    // 4. Convention PNG fallback (no manifest file and no stdout JSON).
    const cfgConv = makeCfg(["bun", scriptPath], { FAKE_MODE: "convention" });
    const recordsConv = await captureNative(cfgConv, work, captureTargets(cfgConv), {
      dir: join(work, "out-conv"),
      ErrorClass: CaptureError,
    });
    expect(recordsConv.every((r) => r.error === null)).toBe(true);

    // 5. Missing required {manifest} file fails loudly.
    const cfgMissingManifest = makeCfg(["bun", scriptPath, "--manifest", "{manifest}"], { FAKE_MODE: "convention" });
    await expect(
      captureNative(cfgMissingManifest, work, captureTargets(cfgMissingManifest), {
        dir: join(work, "out-missing-manifest"),
        ErrorClass: CaptureError,
      }),
    ).rejects.toThrow(/references \{manifest\}/);

    // 6. Corrupt PNG caught at $0 before judging.
    const cfgCorrupt = makeCfg(["bun", scriptPath, "--manifest", "{manifest}"], { FAKE_MODE: "corrupt-png" });
    const recordsCorrupt = await captureNative(cfgCorrupt, work, captureTargets(cfgCorrupt), {
      dir: join(work, "out-corrupt"),
      ErrorClass: CaptureError,
    });
    expect(recordsCorrupt[0].error).toContain("invalid PNG");
    expect(recordsCorrupt[2].error).toContain("invalid PNG");

    // 7. Non-zero exit throws CaptureError referencing capture.log.
    const cfgFail = makeCfg(["bun", scriptPath, "--manifest", "{manifest}"], { FAKE_MODE: "exit-fail" });
    await expect(
      captureNative(cfgFail, work, captureTargets(cfgFail), {
        dir: join(work, "out-fail"),
        ErrorClass: CaptureError,
      }),
    ).rejects.toThrow(/exited 17.*capture\.log/s);
    expect(readFileSync(join(work, "out-fail", "capture.log"), "utf8")).toContain("simulated native renderer crash");

    // 8. Shot-level focusRing/escRestore on screen shots, per-step focusRing/escRestore/scrollAnchor on journeys,
    //    strict explicit manifest shot/step ID validation, and timeout stderr/stdout preservation in capture.log.
    const edgeScript = join(work, "edge-native-capture.js");
    writeFileSync(
      edgeScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { encodePng } from ${JSON.stringify(pngHelper)};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const mode = process.env.EDGE_MODE;
const png = (() => {
  const data = new Uint8Array(64 * 64 * 4).fill(180);
  return encodePng({ width: 64, height: 64, data });
})();
if (mode === "timeout") {
  console.error("partial renderer progress before hang");
  await new Promise((r) => setTimeout(r, 5000));
}
for (const shot of req.shots) {
  if (shot.kind === "journey") shot.steps.forEach((s) => writeFileSync(s.out, png));
  else writeFileSync(shot.out, png);
}
if (mode === "focus-and-step-checks") {
  const shots = req.shots.map((shot) =>
    shot.kind === "journey"
      ? {
          id: shot.id,
          steps: shot.steps.map((s, idx) => ({
            id: s.id,
            file: s.out,
            checks: idx === 1
              ? {
                  focusRing: { tested: true, count: 1, samples: ["step button missing focus ring"] },
                  escRestore: { tested: true, count: 1, samples: ["drawer stayed open"] },
                  scrollAnchor: { count: 1, samples: [{ target: "chat-list", before: 0, after: 44, delta: 44 }] },
                }
              : { overflowX: false },
          })),
        }
      : {
          id: shot.id,
          file: shot.out,
          focusRing: { tested: true, count: 1, samples: ["welcome primary CTA missing focus ring"] },
          escRestore: { tested: true, count: 1, samples: ["modal did not restore focus"] },
        },
  );
  writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }));
} else if (mode === "bad-shot-id") {
  writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots: [{ id: "welcome", file: req.shots[0].out }] }));
} else if (mode === "bad-step-id") {
  const shots = req.shots.map((shot) =>
    shot.kind === "journey"
      ? { id: shot.id, steps: [{ id: "wrong-step", file: shot.steps[0].out }] }
      : { id: shot.id, file: shot.out },
  );
  writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }));
} else if (mode === "non-array-steps") {
  const shots = req.shots.map((shot) =>
    shot.kind === "journey" ? { id: shot.id, steps: { opened: shot.steps[0].out } } : { id: shot.id, file: shot.out },
  );
  writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }));
}
`,
    );

    const cfgFocus = makeCfg(["bun", edgeScript, "--manifest", "{manifest}"], { EDGE_MODE: "focus-and-step-checks" });
    const recFocus = await captureNative(cfgFocus, work, captureTargets(cfgFocus), {
      dir: join(work, "out-focus"),
      ErrorClass: CaptureError,
    });
    expect(recFocus[0].checks.focusRing.count).toBe(1);
    expect(recFocus[0].checks.escRestore.count).toBe(1);
    const jFocus = recFocus.find((r) => r.id === "demo-qa.desktop-dark");
    expect(jFocus.checks.focusRing.count).toBe(1);
    expect(jFocus.checks.escRestore.count).toBe(1);
    expect(jFocus.checks.scrollAnchor.count).toBe(1);
    expect(evaluateGates({ candidate: recFocus }).ok).toBe(false);

    const cfgBadShot = makeCfg(["bun", edgeScript, "--manifest", "{manifest}"], { EDGE_MODE: "bad-shot-id" });
    await expect(
      captureNative(cfgBadShot, work, captureTargets(cfgBadShot), { dir: join(work, "out-bad-shot"), ErrorClass: CaptureError }),
    ).rejects.toThrow(/unknown shot id "welcome"/);

    const cfgBadStep = makeCfg(["bun", edgeScript, "--manifest", "{manifest}"], { EDGE_MODE: "bad-step-id" });
    await expect(
      captureNative(cfgBadStep, work, captureTargets(cfgBadStep), { dir: join(work, "out-bad-step"), ErrorClass: CaptureError }),
    ).rejects.toThrow(/unknown step id "wrong-step"/);

    const cfgNonArraySteps = makeCfg(["bun", edgeScript, "--manifest", "{manifest}"], { EDGE_MODE: "non-array-steps" });
    await expect(
      captureNative(cfgNonArraySteps, work, captureTargets(cfgNonArraySteps), { dir: join(work, "out-bad-steps"), ErrorClass: CaptureError }),
    ).rejects.toThrow(/\.steps must be a list/);

    const cfgTimeout = validateConfig(
      nativeBase({
        root: work,
        capture: { command: ["bun", edgeScript, "--manifest", "{manifest}"], timeoutMs: 1000, env: { EDGE_MODE: "timeout" } },
      }),
      join(work, "ui-climb.json"),
      { briefText: BRIEF },
    );
    const outTimeout = join(work, "out-timeout");
    await expect(
      captureNative(cfgTimeout, work, captureTargets(cfgTimeout), { dir: outTimeout, ErrorClass: CaptureError }),
    ).rejects.toThrow(/partial renderer progress before hang/);
    expect(readFileSync(join(outTimeout, "capture.log"), "utf8")).toContain("partial renderer progress before hang");

    expect(validatePngFile(join(work, "does-not-exist.png"), "x")).toContain("was not written");
    expect(resolveNativeCommand(["cmd", "{request}", "{outDir}", "{manifest}"], { requestPath: "/r", dir: "/d", manifestPath: "/m" })).toEqual({
      argv: ["cmd", "/r", "/d", "/m"],
      expectsManifestFile: true,
    });
    expect(
      resolveNativeCommand(
        ["bun", "{sourceRoot}/scripts/capture.js", "--src", "{sourceRoot}", "--req", "{request}", "--out", "{outDir}", "--manifest", "{manifest}"],
        { requestPath: "/r", dir: "/d", manifestPath: "/m", sourceRoot: "/repo/worktree" },
      ),
    ).toEqual({
      argv: ["bun", "/repo/worktree/scripts/capture.js", "--src", "/repo/worktree", "--req", "/r", "--out", "/d", "--manifest", "/m"],
      expectsManifestFile: true,
    });
    const built = buildNativeRequest(cfg1, captureTargets(cfg1), { root: work, dir: join(work, "out-req") });
    expect(built.request.version).toBe(1);
    expect(built.request.shots[2].steps).toHaveLength(2);

    // Pre-merge captureNative: script exists only in sourceRoot (config.rootDir), not in extracted root
    const sourceRootDir = join(work, "source-root-only");
    const extractedRootDir = join(work, "extracted-baseline-root");
    mkdirSync(join(sourceRootDir, "scripts"), { recursive: true });
    mkdirSync(extractedRootDir, { recursive: true });
    writeFileSync(join(extractedRootDir, "baseline-marker.txt"), "from-extracted-baseline\n");
    const sourceScript = join(sourceRootDir, "scripts", "capture-from-source.js");
    const sourceTrace = join(work, "native-source-root-trace.json");
    writeFileSync(
      sourceScript,
      `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(join(import.meta.dir, "filmstrip.js"))};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const marker = readFileSync(join(process.cwd(), "baseline-marker.txt"), "utf8").trim();
writeFileSync(${JSON.stringify(sourceTrace)}, JSON.stringify({ cwd: process.cwd(), root: req.root, sourceRoot: req.sourceRoot, marker }));
const png = encodePng({ width: 10, height: 10, data: new Uint8Array(10 * 10 * 4).fill(200) });
const shots = req.shots.map((shot) => {
  if (shot.kind === "journey") {
    for (const s of shot.steps) writeFileSync(s.out, png);
    return { id: shot.id, steps: shot.steps.map((s) => ({ id: s.id, file: s.out })) };
  }
  writeFileSync(shot.out, png);
  return { id: shot.id, file: shot.out };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }));
`,
    );
    const cfgSourceRoot = validateConfig(
      nativeBase({
        root: sourceRootDir,
        capture: {
          command: ["bun", "{sourceRoot}/scripts/capture-from-source.js", "--request", "{request}", "--manifest", "{manifest}"],
        },
      }),
      join(sourceRootDir, "ui-climb.json"),
      { briefText: BRIEF },
    );
    expect(existsSync(join(extractedRootDir, "scripts", "capture-from-source.js"))).toBe(false);
    const recSourceRoot = await captureNative(cfgSourceRoot, extractedRootDir, captureTargets(cfgSourceRoot), {
      dir: join(work, "out-source-root"),
      ErrorClass: CaptureError,
    });
    expect(recSourceRoot.every((r) => r.error === null)).toBe(true);
    const trace = JSON.parse(readFileSync(sourceTrace, "utf8"));
    expect(realpathSync(trace.cwd)).toBe(realpathSync(extractedRootDir));
    expect(realpathSync(trace.root)).toBe(realpathSync(extractedRootDir));
    expect(realpathSync(trace.sourceRoot)).toBe(realpathSync(sourceRootDir));
    expect(trace.marker).toBe("from-extracted-baseline");
  });

  test("end-to-end native ui capture, --only, ui round (physics fail -> pass -> auto-revert), and ui report", async () => {
    const repo = mkdtempSync(join(scratch, "native-e2e-repo-"));
    const xdg = mkdtempSync(join(scratch, "native-e2e-xdg-"));
    const pngHelper = join(import.meta.dir, "filmstrip.js");
    const git = async (args) => {
      const res = await runProcess(["git", "-C", repo, ...args], { cwd: repo, env: process.env });
      expect(res.code).toBe(0);
      return res;
    };

    await git(["init", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await git(["config", "commit.gpgsign", "false"]);

    writeFileSync(join(repo, "ui-brief.md"), "# Native Desktop UI Brief\nNorth Star: crisp, calm local-first native studio.\n");
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [40, 40, 46], defect: false }, null, 2));
    writeFileSync(
      join(repo, "capture-native.js"),
      `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(pngHelper)};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const theme = JSON.parse(readFileSync(join(req.root, "theme.json"), "utf8"));
const makePng = (w, h, rgb) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
};
const shots = req.shots.map((shot) => {
  if (shot.kind === "journey") {
    const steps = shot.steps.map((s, idx) => {
      const rgb = theme.bg.map((c) => Math.min(255, c + idx * 25));
      writeFileSync(s.out, makePng(140, 90, rgb));
      return { id: s.id, file: s.out, checks: { overflowX: false } };
    });
    return { id: shot.id, steps, runtimeErrors: [] };
  }
  writeFileSync(shot.out, makePng(140, 90, theme.bg));
  return {
    id: shot.id,
    file: shot.out,
    checks: theme.defect ? { overflowX: true, overflowDeltaPx: 18 } : { overflowX: false },
    runtimeErrors: [],
  };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }, null, 2));
`,
    );
    writeFileSync(
      join(repo, "ui-climb.json"),
      JSON.stringify(
        {
          version: 2,
          name: "native-e2e-app",
          brief: "ui-brief.md",
          root: ".",
          checks: [["bun", "-e", "process.exit(0)"]],
          capture: {
            command: ["bun", "capture-native.js", "--request", "{request}", "--manifest", "{manifest}"],
          },
          viewports: { desktop: { width: 1280, height: 800 } },
          screens: [{ id: "welcome", title: "Welcome", scene: "welcome", views: ["desktop-dark"] }],
          journeys: [
            {
              id: "flow",
              title: "Ask Flow",
              scene: "demo",
              views: ["desktop-dark"],
              steps: [
                { id: "idle", label: "Idle" },
                { id: "cited", label: "Cited" },
              ],
            },
          ],
          jobChecks: [{ id: "calm-chrome", screen: "all", assertion: "Calm native layout hierarchy." }],
          judge: { model: "gemini-4-neon", effort: "high" },
          budgetUsd: { call: 1, round: 5, run: 20 },
          baseline: "main",
        },
        null,
        2,
      ),
    );
    await git(["add", "."]);
    await git(["commit", "-m", "Baseline native fixture"]);

    const leaksFile = join(xdg, "leaks.txt");
    const env = {
      ...process.env,
      XDG_DATA_HOME: xdg,
      CLAUDE_FACTORY_STATE: "",
      CLIMB_HUB_CONFIG: join(xdg, "no-climb-hub.json"),
      CLIMB_HUB_TARGET: "",
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
      CLAUDE_FACTORY_BIN: FAKE,
      FAKE_CLAUDE_MODE: "script",
      FAKE_CLAUDE_SCRIPT: FAKE_JUDGE,
      FAKE_UI_RUNS: join(xdg, "agent-factory", "ui", "native-e2e-app", "runs"),
      FAKE_UI_LEAKS: leaksFile,
      FAKE_CLAUDE_COST: "0.02",
    };
    const runUi = (args, extraEnv = {}) =>
      runProcess(["bun", CLI, "ui", ...args, "--config", join(repo, "ui-climb.json"), "--no-sync"], {
        cwd: repo,
        env: { ...env, ...extraEnv },
      });

    // 1. $0 capture (baseline + working tree) + --only targeted capture.
    const cap = await runUi(["capture", "--checks"]);
    expect(cap.code).toBe(0);
    expect(cap.stdout).toContain("UX physics floor: 0 defects");

    const only = await runUi(["capture", "--only", "welcome"]);
    expect(only.code).toBe(0);
    expect(only.stdout).toContain("Targeted capture (--only welcome)");

    // 2. Round 1 with Layer-1 physics defect -> refuses LLM judge call ($0).
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [55, 55, 65], defect: true }, null, 2));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Introduce native overflow"]);
    const r1 = await runUi(["round", "-m", "overflow regression"]);
    expect(r1.code).toBe(1);
    expect(r1.stdout).toContain("Layer 1 UX physics floor failed");
    expect(r1.stdout).toContain("$0.00");

    // 3. Round 2 fixes physics and wins pairwise A/B -> promoted to Champion.
    //    Inject FAKE_UI_USAGE to verify per-pass usage & durationMs persist to rounds/round-2.json and ui status.
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [24, 30, 42], defect: false }, null, 2));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Refine native studio surface"]);
    const sampleUsage = {
      input_tokens: 12_000,
      output_tokens: 2_000,
      thinking_tokens: 1_600,
      cache_read_tokens: 3000,
      total_tokens: 14_000,
    };
    const r2 = await runUi(["round", "-m", "refine surface"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
      FAKE_UI_USAGE: JSON.stringify(sampleUsage),
    });
    expect(r2.code).toBe(0);
    expect(r2.stdout).toContain("Champion updated: round-2");
    expect(r2.stdout).toContain("Judge telemetry:");
    expect(r2.stdout).toContain("28.0k tok");
    expect(r2.stdout).toContain("3.2k thinking");

    const runsDir = join(xdg, "agent-factory", "ui", "native-e2e-app", "runs");
    const runId = readdirSync(runsDir).sort().at(-1);
    const round2Json = JSON.parse(readFileSync(join(runsDir, runId, "rounds", "round-2.json"), "utf8"));
    expect(typeof round2Json.pairwise.durationMs).toBe("number");
    expect(round2Json.pairwise.durationMs).toBeGreaterThanOrEqual(0);
    expect(round2Json.pairwise.usage).toEqual({
      input_tokens: 24_000,
      output_tokens: 4_000,
      thinking_tokens: 3_200,
      cache_read_tokens: 6000,
      total_tokens: 28_000,
    });
    expect(round2Json.pairwise.passes).toHaveLength(2);
    for (const pass of round2Json.pairwise.passes) {
      expect(typeof pass.durationMs).toBe("number");
      expect(pass.durationMs).toBeGreaterThanOrEqual(0);
      expect(pass.usage).toEqual(sampleUsage);
    }

    const stText = await runUi(["status"]);
    expect(stText.code).toBe(0);
    expect(stText.stdout).toContain("28.0k tok");
    expect(stText.stdout).toContain("3.2k thinking");
    expect(stText.stdout).toMatch(/judge \d+/);

    const stJsonRes = await runUi(["status", "--json"]);
    expect(stJsonRes.code).toBe(0);
    const stJson = JSON.parse(stJsonRes.stdout);
    expect(typeof stJson.judgeDurationMs).toBe("number");
    expect(stJson.judgeUsage).toEqual({
      input_tokens: 24_000,
      output_tokens: 4_000,
      thinking_tokens: 3_200,
      cache_read_tokens: 6000,
      total_tokens: 28_000,
    });

    // 4. Round 3 regresses -> auto-reverts to round-2 Champion while preserving ui-climb.json.
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [200, 10, 10], defect: false }, null, 2));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Garish red background"]);
    const r3 = await runUi(["round", "-m", "garish red"], { FAKE_UI_PLAN: JSON.stringify({ winner: "champion" }) });
    expect(r3.code).toBe(1);
    expect(r3.stdout).toContain("REVERTED");
    expect(JSON.parse(readFileSync(join(repo, "theme.json"), "utf8")).bg).toEqual([24, 30, 42]);
    expect(existsSync(leaksFile)).toBe(false);

    // 5. Self-contained HTML report renders cleanly with non-DOM telemetry wording and judge telemetry.
    const reportOut = join(repo, "native-report.html");
    const rep = await runUi(["report", "--out", reportOut]);
    expect(rep.code).toBe(0);
    const html = readFileSync(reportOut, "utf8");
    expect(html).toContain("native-e2e-app");
    expect(html).toContain("welcome.desktop-dark");
    expect(html).toContain("flow.desktop-dark");
    expect(html).toContain("layout telemetry");
    expect(html).not.toContain("DOM telemetry");
    expect(html).toContain("Judge telemetry:");
    expect(html).toContain("28.0k tok");
    expect(html).toContain("3.2k thinking");

    // 6. --champions-only omits redundant individual step frames while preserving composited filmstrips and step telemetry.
    const champReportOut = join(repo, "native-report-champions.html");
    const champRep = await runUi(["report", "--champions-only", "--out", champReportOut]);
    expect(champRep.code).toBe(0);
    const champHtml = readFileSync(champReportOut, "utf8");
    expect(champHtml).toContain('data-steps-omitted="true"');
    expect(champHtml).toContain("layout telemetry");
    expect(champHtml).toContain("3.2k thinking");
    expect(champHtml.length).toBeLessThan(html.length);
  }, 60_000);

  test("native Retina downscaling + compact 2x2 filmstrips shrink judge payloads and standalone HTML reports >50%", async () => {
    const work = mkdtempSync(join(scratch, "native-retina-"));
    const scriptPath = join(work, "retina-capture.js");
    const fixturesDir = join(work, "fixtures");
    const externalDir = join(work, "external-src");
    mkdirSync(fixturesDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    const makePattern = (w, h, seed) => {
      const data = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        const band = (y >> 4) & 3;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const cell = ((x >> 5) ^ (y >> 5)) & 7;
          data[i] = (30 + cell * 24 + seed * 19 + (x & 31)) & 255;
          data[i + 1] = (40 + band * 35 + ((x + y) & 63)) & 255;
          data[i + 2] = (55 + ((x * 3 + y * 5 + seed * 41) & 127)) & 255;
          data[i + 3] = 255;
        }
      }
      return encodePng({ width: w, height: h, data });
    };
    // Pre-generate 2x Retina fixtures once (2560x1600 screen, 3 x 3840x2160 journey steps).
    writeFileSync(join(fixturesDir, "home.png"), makePattern(2560, 1600, 7));
    writeFileSync(join(fixturesDir, "s1.png"), makePattern(3840, 2160, 1));
    writeFileSync(join(fixturesDir, "s2.png"), makePattern(3840, 2160, 2));
    writeFileSync(join(fixturesDir, "s3.png"), makePattern(3840, 2160, 3));

    writeFileSync(
      scriptPath,
      `import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const fixtures = ${JSON.stringify(fixturesDir)};
const externalOut = process.env.EXTERNAL_SCREEN || "";
const shots = req.shots.map((shot) => {
  if (shot.kind === "journey") {
    const steps = shot.steps.map((s) => {
      copyFileSync(join(fixtures, s.id + ".png"), s.out);
      return { id: s.id, file: s.out, checks: { overflowX: false } };
    });
    return { id: shot.id, steps };
  }
  const dest = externalOut || shot.out;
  copyFileSync(join(fixtures, "home.png"), dest);
  return { id: shot.id, file: dest, checks: { overflowX: false } };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }));
`,
    );

    const makeWideCfg = (maxScale, extraEnv = {}) =>
      validateConfig(
        {
          version: 2,
          name: "retina-wide-app",
          root: work,
          capture: {
            command: ["bun", scriptPath, "--request", "{request}", "--manifest", "{manifest}"],
            ...(maxScale !== undefined ? { maxScale } : {}),
            env: extraEnv,
          },
          viewports: { desktop: { width: 1280, height: 800 }, wide: { width: 1920, height: 1080 } },
          screens: [{ id: "home", title: "Home", views: ["desktop-dark"] }],
          journeys: [
            {
              id: "three-step",
              title: "Three Step Wide Flow",
              views: ["wide-dark"],
              steps: [
                { id: "s1", label: "Step 1" },
                { id: "s2", label: "Step 2" },
                { id: "s3", label: "Step 3" },
              ],
            },
          ],
          jobChecks: [],
        },
        join(work, "ui-climb.json"),
        { briefText: BRIEF },
      );

    // 1. Default maxScale=1 downscales Retina captures to logical pixels and packs 3-panel 1920x1080 into 2x2.
    const externalFile = join(externalDir, "ext-home.png");
    const cfgLogical = makeWideCfg(undefined, { EXTERNAL_SCREEN: externalFile });
    const logicalDir = join(work, "out-logical");
    const logicalRecords = await captureNative(cfgLogical, work, captureTargets(cfgLogical), {
      dir: logicalDir,
      ErrorClass: CaptureError,
    });
    const logicalHome = logicalRecords.find((r) => r.id === "home.desktop-dark");
    const logicalJourney = logicalRecords.find((r) => r.id === "three-step.wide-dark");
    const decodedHome = decodePng(readFileSync(logicalHome.file));
    expect(decodedHome.width).toBe(1280);
    expect(decodedHome.height).toBe(800);
    // External manifest file was NOT mutated in place (downscaled copy lives inside logicalDir).
    expect(logicalHome.file.startsWith(logicalDir)).toBe(true);
    const decodedExternal = decodePng(readFileSync(externalFile));
    expect(decodedExternal.width).toBe(2560);
    expect(decodedExternal.height).toBe(1600);

    for (const step of logicalJourney.steps) {
      const ds = decodePng(readFileSync(step.file));
      expect(ds.width).toBe(1920);
      expect(ds.height).toBe(1080);
    }
    const decodedStrip = decodePng(readFileSync(logicalJourney.file));
    expect(decodedStrip.width).toBe(3876); // 2x2 grid of 1920x1080 panels + 36px padding/gap
    expect(decodedStrip.height).toBe(2244);

    // 2. Compare against raw 2x Retina + uncapped 3-across filmstrip (old behavior) on both judge payload & standalone HTML.
    const cfgRaw = makeWideCfg(null);
    const rawDir = join(work, "out-raw");
    const rawRecords = await captureNative(cfgRaw, work, captureTargets(cfgRaw), {
      dir: rawDir,
      ErrorClass: CaptureError,
    });
    const rawHome = rawRecords.find((r) => r.id === "home.desktop-dark");
    const rawJourney = rawRecords.find((r) => r.id === "three-step.wide-dark");
    expect(decodePng(readFileSync(rawHome.file)).width).toBe(2560);
    expect(decodePng(readFileSync(rawJourney.steps[0].file)).width).toBe(3840);
    // Re-composite uncapped 3-across Retina strip to represent legacy baseline.
    const legacyStripFile = join(rawDir, "legacy-uncapped.png");
    const legacyStrip = compositeFilmstrip(
      rawJourney.steps.map((s) => s.file),
      legacyStripFile,
      { maxWidth: null },
    );
    expect(legacyStrip.width).toBe(11568);
    expect(legacyStrip.height).toBe(2208);

    const legacyShots = [rawHome, { ...rawJourney, file: legacyStripFile }];
    const legacyEncoded = encodeImages([{ key: "a", shots: legacyShots }]);
    const logicalEncoded = encodeImages([{ key: "a", shots: logicalRecords }]);
    const legacyJudgeBytes = [...legacyEncoded.values()].reduce((sum, img) => sum + img.data.length, 0);
    const logicalJudgeBytes = [...logicalEncoded.values()].reduce((sum, img) => sum + img.data.length, 0);
    expect(logicalJudgeBytes).toBeLessThan(legacyJudgeBytes * 0.5);

    const runMeta = { id: "retina-run", baseline: { rev: "main", sha: "a".repeat(40) } };
    const legacyHtml = renderReport({ config: cfgRaw, run: runMeta, versions: { baseline: legacyShots } });
    const logicalHtml = renderReport({ config: cfgLogical, run: runMeta, versions: { baseline: logicalRecords } });
    expect(logicalHtml.length).toBeLessThan(legacyHtml.length * 0.5);
    expect(logicalHtml).toContain("layout telemetry");
    expect(logicalHtml).not.toContain("DOM telemetry");

    // Web report keeps DOM telemetry wording.
    const webCfg = validateConfig(base(), FILE, { briefText: BRIEF });
    const webHtml = renderReport({ config: webCfg, run: runMeta, versions: { baseline: logicalRecords } });
    expect(webHtml).toContain("DOM telemetry");
  }, 30_000);

  test("clean-HEAD ui round reuses config.rootDir while keeping baseline and --rev isolated, and rejects post-capture tree mutations", async () => {
    const repo = mkdtempSync(join(scratch, "clean-head-repo-"));
    const xdg = mkdtempSync(join(scratch, "clean-head-xdg-"));
    const traceFile = join(xdg, "trace.jsonl");
    const callsFile = join(xdg, "judge-calls.jsonl");
    const pngHelper = join(import.meta.dir, "filmstrip.js");
    const git = async (args) => {
      const res = await runProcess(["git", "-C", repo, ...args], { cwd: repo, env: process.env });
      expect(res.code, res.stderr).toBe(0);
      return res;
    };

    await git(["init", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await git(["config", "commit.gpgsign", "false"]);

    writeFileSync(join(repo, ".gitignore"), "target/\n");
    writeFileSync(join(repo, "ui-brief.md"), "# Native Desktop UI Brief\nNorth Star: crisp studio.\n");
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [32, 36, 44] }, null, 2));
    writeFileSync(
      join(repo, "check.js"),
      `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
appendFileSync(process.env.TRACE_FILE, JSON.stringify({ kind: "check", cwd: process.cwd() }) + "\\n");
if (process.env.WRITE_IGNORED === "1") {
  mkdirSync(join(process.cwd(), "target"), { recursive: true });
  writeFileSync(join(process.cwd(), "target", "fingerprint.stamp"), "cached\\n");
}
`,
    );
    writeFileSync(
      join(repo, "capture-native.js"),
      `import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { encodePng } from ${JSON.stringify(pngHelper)};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const theme = JSON.parse(readFileSync(join(req.root, "theme.json"), "utf8"));
appendFileSync(
  process.env.TRACE_FILE,
  JSON.stringify({
    kind: "capture",
    cwd: process.cwd(),
    root: req.root,
    realRoot: realpathSync(req.root),
    realSourceRoot: realpathSync(req.sourceRoot),
    realEnvRoot: realpathSync(process.env.UI_CLIMB_ROOT),
    outDir: req.outDir,
  }) + "\\n",
);
const isCandidate = !req.outDir.endsWith("/baseline");
if (isCandidate && process.env.MUTATE_MODE === "dirty") {
  writeFileSync(join(req.root, "untracked-leak.txt"), "oops\\n");
}
if (isCandidate && process.env.MUTATE_MODE === "move-head") {
  execFileSync("git", ["-C", req.root, "commit", "--allow-empty", "-m", "Concurrent commit"]);
}
const makePng = (w, h, rgb) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
};
const shots = req.shots.map((shot) => {
  writeFileSync(shot.out, makePng(120, 80, theme.bg));
  return { id: shot.id, file: shot.out, checks: { overflowX: false }, runtimeErrors: [] };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }, null, 2));
`,
    );
    writeFileSync(
      join(repo, "ui-climb.json"),
      JSON.stringify(
        {
          version: 2,
          name: "clean-head-app",
          brief: "ui-brief.md",
          root: ".",
          checks: [["bun", "check.js"]],
          capture: {
            command: ["bun", "capture-native.js", "--request", "{request}", "--manifest", "{manifest}"],
          },
          viewports: { desktop: { width: 1280, height: 800 } },
          screens: [{ id: "welcome", title: "Welcome", scene: "welcome", views: ["desktop-dark"] }],
          journeys: [],
          jobChecks: [{ id: "calm-chrome", screen: "welcome", assertion: "Calm native layout." }],
          judge: { model: "gemini-4-neon", effort: "high" },
          budgetUsd: { call: 1, round: 5, run: 20 },
          baseline: "main",
        },
        null,
        2,
      ),
    );
    await git(["add", "."]);
    await git(["commit", "-m", "Baseline fixture"]);

    // Commit a candidate change on a branch so baseline (main) != HEAD.
    await git(["checkout", "-b", "climb"]);
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [20, 48, 84] }, null, 2));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Candidate theme change"]);

    const env = {
      ...process.env,
      XDG_DATA_HOME: xdg,
      CLAUDE_FACTORY_STATE: "",
      CLIMB_HUB_CONFIG: join(xdg, "no-climb-hub.json"),
      CLIMB_HUB_TARGET: "",
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
      CLAUDE_FACTORY_BIN: FAKE,
      FAKE_CLAUDE_MODE: "script",
      FAKE_CLAUDE_SCRIPT: FAKE_JUDGE,
      FAKE_UI_RUNS: join(xdg, "agent-factory", "ui", "clean-head-app", "runs"),
      FAKE_UI_CALLS: callsFile,
      FAKE_CLAUDE_COST: "0.02",
      TRACE_FILE: traceFile,
    };
    const runUi = (args, extraEnv = {}) =>
      runProcess(["bun", CLI, "ui", ...args, "--config", join(repo, "ui-climb.json"), "--no-sync"], {
        cwd: repo,
        env: { ...env, ...extraEnv },
      });
    const readTrace = () =>
      readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const realRepo = realpathSync(repo);

    // 1. Clean-HEAD round with gitignored build output (target/fingerprint.stamp):
    //    baseline runs in isolated /tmp/claude-factory-ui-*, candidate runs directly in config.rootDir.
    const r1 = await runUi(["round", "-m", "Clean HEAD path reuse"], {
      WRITE_IGNORED: "1",
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(r1.code, `${r1.stderr}\n${r1.stdout}`).toBe(0);
    expect(r1.stdout).toContain("Champion updated: round-1");
    expect(existsSync(join(repo, "target", "fingerprint.stamp"))).toBe(true);

    const trace1 = readTrace();
    const baselineCap = trace1.find((e) => e.kind === "capture" && e.outDir.endsWith("/baseline"));
    const candCheck = trace1.find((e) => e.kind === "check");
    const candCap = trace1.find((e) => e.kind === "capture" && e.outDir.endsWith("/round-1"));
    expect(baselineCap).toBeDefined();
    expect(baselineCap.realRoot).not.toBe(realRepo);
    expect(baselineCap.root).toContain("claude-factory-ui-");
    expect(baselineCap.realSourceRoot).toBe(realRepo);
    expect(candCheck).toBeDefined();
    expect(candCheck.cwd).toBe(realRepo);
    expect(candCap).toBeDefined();
    expect(candCap.cwd).toBe(realRepo);
    expect(candCap.realRoot).toBe(realRepo);
    expect(candCap.realEnvRoot).toBe(realRepo);

    // 2. Non-HEAD `--rev main` capture still extracts into an isolated temp dir via prepareRevision.
    const revCap = await runUi(["capture", "--rev", "main", "--skip-baseline"]);
    expect(revCap.code, `${revCap.stderr}\n${revCap.stdout}`).toBe(0);
    const traceAfterRev = readTrace();
    const revEvent = traceAfterRev.at(-1);
    expect(revEvent.kind).toBe("capture");
    expect(revEvent.realRoot).not.toBe(realRepo);
    expect(revEvent.root).toContain("claude-factory-ui-");

    // 3. Working tree dirtied during clean-HEAD round -> rejected with exit 2, 0 new judge calls, no round logged.
    const callsBeforeMutate = readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length;
    const dirtyRes = await runUi(["round", "-m", "Dirty during capture"], {
      MUTATE_MODE: "dirty",
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(dirtyRes.code).toBe(2);
    expect(dirtyRes.stderr).toContain("working tree became dirty during round checks/capture");
    expect(dirtyRes.stderr).toContain("untracked-leak.txt");
    expect(readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length).toBe(callsBeforeMutate);
    const stAfterDirty = JSON.parse((await runUi(["status", "--json"])).stdout);
    expect(stAfterDirty.rounds).toHaveLength(1);
    rmSync(join(repo, "untracked-leak.txt"), { force: true });

    // 4. HEAD changed during clean-HEAD round -> rejected with exit 2, 0 new judge calls, no round logged.
    const movedRes = await runUi(["round", "-m", "HEAD moved during capture"], {
      MUTATE_MODE: "move-head",
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(movedRes.code).toBe(2);
    expect(movedRes.stderr).toContain("HEAD changed during round checks/capture");
    expect(readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).length).toBe(callsBeforeMutate);
    const stAfterMove = JSON.parse((await runUi(["status", "--json"])).stdout);
    expect(stAfterMove.rounds).toHaveLength(1);

    // 5. --allow-dirty still succeeds directly in config.rootDir even when uncommitted edits exist.
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [28, 72, 96] }, null, 2));
    const allowDirtyRes = await runUi(["round", "--allow-dirty", "-m", "Dirty trial"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(allowDirtyRes.code, `${allowDirtyRes.stderr}\n${allowDirtyRes.stdout}`).toBe(1); // dirty trial is ineligible for pass/promotion
    const traceAfterDirty = readTrace();
    expect(traceAfterDirty.at(-1).realRoot).toBe(realRepo);
  }, 60_000);

  test("per-mode judge effort (structuralEffort + --effort) and single-copy inline report deduplication / --compact (dotfiles-1216)", async () => {
    expect(councilVersion()).toBe("2d6a2519519d");

    // 1. config.js judge.structuralEffort & cli.js resolveRoundJudge().
    const tieredCfg = validateConfig(
      base({ judge: { model: "gemini-4-neon", effort: "medium", structuralEffort: "high" } }),
      FILE,
      { briefText: BRIEF },
    );
    expect(tieredCfg.judge).toEqual({ model: "gemini-4-neon", effort: "medium", structuralEffort: "high" });
    expect(resolveRoundJudge(tieredCfg)).toEqual({ model: "gemini-4-neon", effort: "medium" });
    expect(resolveRoundJudge(tieredCfg, { structural: true })).toEqual({ model: "gemini-4-neon", effort: "high" });
    expect(resolveRoundJudge(tieredCfg, { structural: true, effort: "low" })).toEqual({ model: "gemini-4-neon", effort: "low" });
    expect(() => resolveRoundJudge(tieredCfg, { effort: "turbo" })).toThrow(/--effort must be one of/);
    expect(() =>
      validateConfig(base({ judge: { model: "gemini-4-neon", effort: "medium", structuralEffort: "turbo" } }), FILE, { briefText: BRIEF }),
    ).toThrow(/judge\.structuralEffort must be one of/);
    expect(() =>
      validateConfig(base({ judge: { model: "gemini-4-neon", effort: "medium", bogus: true } }), FILE, { briefText: BRIEF }),
    ).toThrow(/judge: unknown field "bogus"/);

    // 2. report.js single-copy inline base64 deduplication + --compact mode for full multi-round reports.
    const repDir = mkdtempSync(join(scratch, "report-dedup-compact-"));
    const makeRichPng = (w, h, seed) => {
      const data = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          data[i] = ((x * 7 + y * 3 + seed * 53) ^ (y >> 2)) & 255;
          data[i + 1] = ((x * 5 + y * 11 + seed * 29) ^ (x >> 2)) & 255;
          data[i + 2] = ((x * 13 + y * 17 + seed * 71) ^ ((x + y) >> 3)) & 255;
          data[i + 3] = 255;
        }
      }
      return encodePng({ width: w, height: h, data });
    };
    const bSteps = [1, 2, 3].map((n) => {
      const p = join(repDir, `b-s${n}.png`);
      writeFileSync(p, makeRichPng(320, 200, n));
      return p;
    });
    const cSteps = [1, 2, 3].map((n) => {
      const p = join(repDir, `c-s${n}.png`);
      writeFileSync(p, makeRichPng(320, 200, n + 10));
      return p;
    });
    const bStrip = join(repDir, "b-strip.png");
    const cStrip = join(repDir, "c-strip.png");
    compositeFilmstrip(bSteps, bStrip);
    compositeFilmstrip(cSteps, cStrip);

    const repCfg = validateConfig(base(), FILE, { briefText: BRIEF });
    const agyUsage = sumTokenUsage([
      { input_tokens: 20_000, output_tokens: 19_000, thinking_tokens: 15_270, cache_read_tokens: 4000, total_tokens: 39_000 },
      { input_tokens: 21_000, output_tokens: 20_100, thinking_tokens: 16_040, cache_read_tokens: 5000, total_tokens: 41_100 },
    ]);
    const repArgs = {
      config: repCfg,
      run: { id: "r-dedup", baseline: { rev: "origin/main", sha: "000000000000" }, council: "c1" },
      champion: { round: 1, sha: "111111111111" },
      spentUSD: 0,
      rounds: [
        {
          round: 1,
          id: "round-1",
          sha: "111111111111",
          hypothesis: "Polish journey",
          verdict: "pass",
          pass: true,
          champion: { promoted: true },
          gates: { ok: true, physicsDefects: 0, totals: { candidate: checkTotals([]), baseline: checkTotals([]) } },
          pairwise: {
            judge: "gemini-4-neon@medium",
            pairwiseVerdict: "candidate",
            orderFlip: false,
            pass1Winner: "candidate",
            pass2Winner: "candidate",
            candidatePassed: 2,
            championPassed: 1,
            totalChecks: 2,
            durationMs: 42_000,
            usage: agyUsage,
            passes: [],
          },
        },
      ],
      versions: {
        baseline: [
          {
            id: "search-flow.desktop-light",
            kind: "journey",
            file: bStrip,
            steps: bSteps.map((file, idx) => ({ id: `s${idx + 1}`, label: `Base Step ${idx + 1}`, file, checks: { overflowX: false } })),
          },
        ],
        "round-1": [
          {
            id: "search-flow.desktop-light",
            kind: "journey",
            file: cStrip,
            steps: cSteps.map((file, idx) => ({ id: `s${idx + 1}`, label: `Cand Step ${idx + 1}`, file, checks: { overflowX: false } })),
          },
        ],
      },
      encoder: "none",
    };

    const fullHtml = renderReport(repArgs);
    const compactHtml = renderReport({ ...repArgs, compact: true });

    // Single-copy asset embedding in inline mode: each base64 data URI appears once (in #observatory-data), not duplicated in #visual-compare.
    const fullMarkup = fullHtml.split('<script id="observatory-data"')[0];
    expect(fullMarkup).not.toContain("data:image/png;base64,");
    expect(fullMarkup).toContain('data-asset-key="a0"');
    expect((fullHtml.match(/data:image\/png;base64,/g) ?? []).length).toBe(8); // 2 filmstrips + 6 unique steps, embedded once each (not 16!)
    expect((compactHtml.match(/data:image\/png;base64,/g) ?? []).length).toBe(2); // 2 composited filmstrips only; 6 redundant step frames omitted!
    expect(compactHtml.length).toBeLessThan(fullHtml.length * 0.65);

    const compactMarkup = compactHtml.split('<script id="observatory-data"')[0];
    expect(compactMarkup).toContain('data-steps-omitted="true"');
    expect(compactMarkup).toContain("frames in filmstrip above");
    expect(compactMarkup).toContain("Base Step 1");
    expect(compactMarkup).toContain("Cand Step 3");
    expect(compactMarkup).not.toContain('<p class="muted">missing</p>');
    expect(compactMarkup).toContain("gemini-4-neon@medium");
    expect(compactMarkup).toContain("31.3k thinking");

    // 3. End-to-end native CLI test: per-mode effort (medium iterative, high --structural, --effort override),
    //    thinking_tokens in round/status/report, and ui report --compact.
    const repo = mkdtempSync(join(scratch, "e2e-1216-repo-"));
    const xdg = mkdtempSync(join(scratch, "e2e-1216-xdg-"));
    const callsFile = join(xdg, "calls.jsonl");
    const pngHelper = join(import.meta.dir, "filmstrip.js");
    const git = async (args) => {
      const res = await runProcess(["git", "-C", repo, ...args], { cwd: repo, env: process.env });
      expect(res.code, res.stderr).toBe(0);
      return res;
    };

    await git(["init", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test"]);
    await git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repo, "ui-brief.md"), "# Native Brief\nCalm studio.\n");
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [40, 40, 48] }));
    writeFileSync(
      join(repo, "capture-native.js"),
      `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(pngHelper)};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const theme = JSON.parse(readFileSync(join(req.root, "theme.json"), "utf8"));
const makePng = (w, h, rgb) => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
};
const shots = req.shots.map((shot) => {
  if (shot.kind === "journey") {
    const steps = shot.steps.map((s, idx) => {
      writeFileSync(s.out, makePng(160, 100, [theme.bg[0] + idx * 10, theme.bg[1], theme.bg[2]]));
      return { id: s.id, file: s.out, checks: { overflowX: false } };
    });
    return { id: shot.id, steps, runtimeErrors: [] };
  }
  writeFileSync(shot.out, makePng(120, 80, theme.bg));
  return { id: shot.id, file: shot.out, checks: { overflowX: false }, runtimeErrors: [] };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }, null, 2));
`,
    );
    writeFileSync(
      join(repo, "ui-climb.json"),
      JSON.stringify(
        {
          version: 2,
          name: "e2e-1216-app",
          brief: "ui-brief.md",
          root: ".",
          capture: {
            command: ["bun", "capture-native.js", "--request", "{request}", "--manifest", "{manifest}"],
          },
          viewports: { desktop: { width: 1280, height: 800 } },
          screens: [{ id: "home", title: "Home", views: ["desktop-dark"] }],
          journeys: [
            {
              id: "flow",
              title: "Flow",
              views: ["desktop-dark"],
              steps: [
                { id: "s1", label: "Step 1" },
                { id: "s2", label: "Step 2" },
              ],
            },
          ],
          jobChecks: [{ id: "calm", screen: "all", assertion: "Calm hierarchy." }],
          judge: { model: "gemini-4-neon", effort: "medium", structuralEffort: "high" },
          budgetUsd: { call: 1, round: 5, run: 20 },
          baseline: "main",
        },
        null,
        2,
      ),
    );
    await git(["add", "."]);
    await git(["commit", "-m", "Baseline"]);

    await git(["checkout", "-b", "climb"]);
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [24, 34, 52] }));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Iterative polish"]);

    const env = {
      ...process.env,
      XDG_DATA_HOME: xdg,
      CLAUDE_FACTORY_STATE: "",
      CLIMB_HUB_CONFIG: join(xdg, "no-climb-hub.json"),
      CLIMB_HUB_TARGET: "",
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
      CLAUDE_FACTORY_BIN: FAKE,
      FAKE_CLAUDE_MODE: "script",
      FAKE_CLAUDE_SCRIPT: FAKE_JUDGE,
      FAKE_UI_RUNS: join(xdg, "agent-factory", "ui", "e2e-1216-app", "runs"),
      FAKE_UI_CALLS: callsFile,
      FAKE_CLAUDE_COST: "0.02",
    };
    const runUi = (args, extraEnv = {}) =>
      runProcess(["bun", CLI, "ui", ...args, "--config", join(repo, "ui-climb.json"), "--no-sync"], {
        cwd: repo,
        env: { ...env, ...extraEnv },
      });

    const passUsage = { input_tokens: 20_000, output_tokens: 19_550, thinking_tokens: 15_655, cache_read_tokens: 3000, total_tokens: 39_550 };
    // Round 1 (iterative): uses judge.effort ("medium") and preserves thinking_tokens.
    const r1 = await runUi(["round", "-m", "iterative polish"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
      FAKE_UI_USAGE: JSON.stringify(passUsage),
    });
    expect(r1.code, `${r1.stderr}\n${r1.stdout}`).toBe(0);
    expect(r1.stdout).toContain("gemini-4-neon@medium");
    expect(r1.stdout).toContain("31.3k thinking");

    // Round 2 (--structural): automatically uses judge.structuralEffort ("high").
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [18, 42, 68] }));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Structural rethink"]);
    const r2 = await runUi(["round", "--structural", "-m", "structural rethink"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
      FAKE_UI_USAGE: JSON.stringify(passUsage),
    });
    expect(r2.code, `${r2.stderr}\n${r2.stdout}`).toBe(0);
    expect(r2.stdout).toContain("gemini-4-neon@high");

    // Round 3 (--effort low): CLI override takes precedence over both effort & structuralEffort.
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [12, 50, 82] }));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "CLI effort override"]);
    const r3 = await runUi(["round", "--structural", "--effort", "low", "-m", "effort override"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
      FAKE_UI_USAGE: JSON.stringify(passUsage),
    });
    expect(r3.code, `${r3.stderr}\n${r3.stdout}`).toBe(0);
    expect(r3.stdout).toContain("gemini-4-neon@low");

    const callEfforts = readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).effort);
    expect(callEfforts).toEqual(["medium", "medium", "high", "high", "low", "low"]);

    // ui report --compact omits redundant step frames even on full multi-round reports (without --champions-only).
    const fullRepFile = join(xdg, "full.html");
    const compactRepFile = join(xdg, "compact.html");
    expect((await runUi(["report", "--out", fullRepFile])).code).toBe(0);
    expect((await runUi(["report", "--compact", "--out", compactRepFile])).code).toBe(0);
    const fullRepHtml = readFileSync(fullRepFile, "utf8");
    const compactRepHtml = readFileSync(compactRepFile, "utf8");
    expect(compactRepHtml).toContain("31.3k thinking");
    expect(compactRepHtml).toContain('data-steps-omitted="true"');
    expect(compactRepHtml).toContain('data-round-key="round-1"');
    expect(compactRepHtml).toContain('data-round-key="round-3"');
    expect(compactRepHtml.length).toBeLessThan(fullRepHtml.length);

    // Invalid flag combinations exit 2.
    expect((await runUi(["round", "--effort", "turbo"])).code).toBe(2);
    expect((await runUi(["capture", "--effort", "medium"])).code).toBe(2);
    expect((await runUi(["status", "--compact"])).code).toBe(2);
  }, 60_000);

  test("roundCommand refuses auto-revert and prints restoreCommand when tree becomes dirty or HEAD moves during judge wait", async () => {
    const work = mkdtempSync(join(scratch, "e2e-revert-guard-"));
    const repo = join(work, "repo");
    const xdg = join(work, "xdg");
    mkdirSync(repo, { recursive: true });
    mkdirSync(xdg, { recursive: true });

    const git = async (args) => {
      const r = await runProcess(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        env: process.env,
      });
      if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };

    await git(["init", "-b", "main"]);
    await git(["config", "user.name", "t"]);
    await git(["config", "user.email", "t@example.invalid"]);
    await git(["config", "commit.gpgsign", "false"]);

    writeFileSync(join(repo, "ui-brief.md"), "# Auto-Revert Guard Brief\nKeep user edits safe during judge waits.\n");
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [14, 24, 38] }));
    const filmstripModule = join(import.meta.dir, "filmstrip.js");
    writeFileSync(
      join(repo, "capture-native.js"),
      `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(filmstripModule)};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const theme = JSON.parse(readFileSync(join(req.root, "theme.json"), "utf8"));
const data = new Uint8Array(120 * 80 * 4);
for (let i = 0; i < 120 * 80; i++) {
  data[i * 4] = theme.bg[0]; data[i * 4 + 1] = theme.bg[1]; data[i * 4 + 2] = theme.bg[2]; data[i * 4 + 3] = 255;
}
const png = encodePng({ width: 120, height: 80, data });
const shots = req.shots.map((shot) => {
  writeFileSync(shot.out, png);
  return { id: shot.id, file: shot.out, checks: { overflowX: false }, runtimeErrors: [] };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }, null, 2));
`,
    );
    writeFileSync(
      join(repo, "ui-climb.json"),
      JSON.stringify(
        {
          version: 2,
          name: "e2e-revert-guard",
          brief: "ui-brief.md",
          root: ".",
          capture: {
            command: ["bun", "capture-native.js", "--request", "{request}", "--manifest", "{manifest}"],
          },
          viewports: { desktop: { width: 1280, height: 800 } },
          screens: [{ id: "home", title: "Home", views: ["desktop-dark"] }],
          journeys: [],
          jobChecks: [{ id: "calm", screen: "all", assertion: "Calm hierarchy." }],
          judge: { model: "gemini-4-neon", effort: "high" },
          budgetUsd: { call: 1, round: 5, run: 20 },
          baseline: "main",
        },
        null,
        2,
      ),
    );
    await git(["add", "."]);
    await git(["commit", "-m", "Baseline"]);
    const baselineSha = await git(["rev-parse", "HEAD"]);

    await git(["checkout", "-b", "climb"]);

    // Wrapper judge script that mutates the repo once during Layer 3 pairwise judging before returning a regression verdict.
    const judgeWrapper = join(work, "mutating-judge.js");
    writeFileSync(
      judgeWrapper,
      `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fakeJudge from ${JSON.stringify(FAKE_JUDGE)};

export default async function (ctx) {
  const action = process.env.TEST_JUDGE_MUTATE;
  const targetRepo = process.env.TEST_JUDGE_REPO;
  const marker = process.env.TEST_JUDGE_MARKER;
  if (action && targetRepo && marker && !existsSync(marker)) {
    writeFileSync(marker, action);
    if (action === "dirty") {
      writeFileSync(join(targetRepo, "theme.json"), JSON.stringify({ bg: [77, 88, 99], wip: true }));
      writeFileSync(join(targetRepo, "staged-wip.txt"), "staged during judge wait\\n");
      const add = Bun.spawnSync(["git", "-C", targetRepo, "add", "staged-wip.txt"]);
      if (add.exitCode !== 0) throw new Error(add.stderr.toString());
      writeFileSync(join(targetRepo, "untracked-wip.txt"), "untracked during judge wait\\n");
    } else if (action === "move-head") {
      writeFileSync(join(targetRepo, "theme.json"), JSON.stringify({ bg: [40, 180, 90], newer: true }));
      const add = Bun.spawnSync(["git", "-C", targetRepo, "add", "theme.json"]);
      if (add.exitCode !== 0) throw new Error(add.stderr.toString());
      const commit = Bun.spawnSync([
        "git", "-C", targetRepo,
        "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "-m", "Newer work committed during judge wait",
      ]);
      if (commit.exitCode !== 0) throw new Error(commit.stderr.toString());
    }
  }
  return fakeJudge(ctx);
}
`,
    );

    const env = {
      ...process.env,
      XDG_DATA_HOME: xdg,
      CLAUDE_FACTORY_STATE: "",
      CLIMB_HUB_CONFIG: join(xdg, "no-climb-hub.json"),
      CLIMB_HUB_TARGET: "",
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
      CLAUDE_FACTORY_BIN: FAKE,
      FAKE_CLAUDE_MODE: "script",
      FAKE_CLAUDE_SCRIPT: judgeWrapper,
      FAKE_UI_RUNS: join(xdg, "agent-factory", "ui", "e2e-revert-guard", "runs"),
      FAKE_CLAUDE_COST: "0.02",
      TEST_JUDGE_REPO: repo,
    };
    const runUi = (args, extraEnv = {}) =>
      runProcess(["bun", CLI, "ui", ...args, "--config", join(repo, "ui-climb.json"), "--no-sync"], {
        cwd: repo,
        env: { ...env, ...extraEnv },
      });

    // Case 1: working tree becomes dirty during judge wait -> auto-revert refused, edits preserved, restoreCommand printed.
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [200, 10, 10] }));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Regressed red"]);
    const r1Sha = await git(["rev-parse", "HEAD"]);

    const r1 = await runUi(["round", "-m", "regressed red"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "champion" }),
      TEST_JUDGE_MUTATE: "dirty",
      TEST_JUDGE_MARKER: join(work, "mutated-dirty"),
    });
    expect(r1.code, `${r1.stderr}\n${r1.stdout}`).toBe(1);
    expect(r1.stdout).toContain("Auto-revert skipped: working tree is dirty");
    expect(r1.stdout).toContain("REVERT: regression vs baseline (main). Restore Champion with:");
    expect(r1.stdout).toContain(`git restore --source=${baselineSha.slice(0, 12)}`);
    expect(r1.stdout).not.toContain("REVERTED:");

    // HEAD, staged change, unstaged edit, and untracked file must all be completely intact.
    expect(await git(["rev-parse", "HEAD"])).toBe(r1Sha);
    expect(JSON.parse(readFileSync(join(repo, "theme.json"), "utf8"))).toEqual({ bg: [77, 88, 99], wip: true });
    expect(await git(["diff", "--cached", "--name-only"])).toBe("staged-wip.txt");
    expect(readFileSync(join(repo, "staged-wip.txt"), "utf8")).toBe("staged during judge wait\n");
    expect(readFileSync(join(repo, "untracked-wip.txt"), "utf8")).toBe("untracked during judge wait\n");

    const runsDir = join(xdg, "agent-factory", "ui", "e2e-revert-guard", "runs");
    const runId = readdirSync(runsDir).sort().at(-1);
    const round1Json = JSON.parse(readFileSync(join(runsDir, runId, "rounds", "round-1.json"), "utf8"));
    expect(round1Json.verdict).toBe("revert");
    expect(round1Json.reverted).toBeUndefined();
    expect(round1Json.revertError).toContain("working tree is dirty");
    expect(round1Json.restoreCommand).toContain(`git restore --source=${baselineSha.slice(0, 12)}`);
    expect(round1Json.note).toContain("auto-revert failed: working tree is dirty");

    // Clean repo back to committed state before Case 2.
    await git(["reset", "--hard", r1Sha]);
    rmSync(join(repo, "untracked-wip.txt"));

    // Case 2: HEAD advances to a newer commit during judge wait -> auto-revert refused, newer commit preserved, restoreCommand printed.
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [180, 30, 30] }));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Regressed crimson"]);
    const r2Sha = await git(["rev-parse", "HEAD"]);

    const r2 = await runUi(["round", "-m", "regressed crimson"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "champion" }),
      TEST_JUDGE_MUTATE: "move-head",
      TEST_JUDGE_MARKER: join(work, "mutated-head"),
    });
    expect(r2.code, `${r2.stderr}\n${r2.stdout}`).toBe(1);
    const newerSha = await git(["rev-parse", "HEAD"]);
    expect(newerSha).not.toBe(r2Sha);
    expect(await git(["log", "-1", "--format=%s"])).toBe("Newer work committed during judge wait");
    expect(JSON.parse(readFileSync(join(repo, "theme.json"), "utf8"))).toEqual({ bg: [40, 180, 90], newer: true });
    expect(await git(["status", "--porcelain"])).toBe("");

    expect(r2.stdout).toContain(`Auto-revert skipped: HEAD moved (${r2Sha.slice(0, 12)} -> ${newerSha.slice(0, 12)})`);
    expect(r2.stdout).toContain("REVERT: regression vs baseline (main). Restore Champion with:");
    expect(r2.stdout).toContain(`git restore --source=${baselineSha.slice(0, 12)}`);
    expect(r2.stdout).not.toContain("REVERTED:");

    const round2Json = JSON.parse(readFileSync(join(runsDir, runId, "rounds", "round-2.json"), "utf8"));
    expect(round2Json.verdict).toBe("revert");
    expect(round2Json.reverted).toBeUndefined();
    expect(round2Json.revertError).toContain("HEAD moved");
    expect(round2Json.revertError).toContain(r2Sha.slice(0, 12));
    expect(round2Json.revertError).toContain(newerSha.slice(0, 12));
    expect(round2Json.restoreCommand).toContain(`git restore --source=${baselineSha.slice(0, 12)}`);
    expect(round2Json.note).toContain("auto-revert failed: HEAD moved");
  }, 60_000);
});
