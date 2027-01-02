import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectName } from "../../tests/lib/cleanup.js";
import { main } from "../cli.js";
import { AGY_TIMEOUT_EXIT_CODE } from "../../../gemini/bin/agy-run.js";
import { AGY_RUN, ClaudeCallError, claudeBin, judge, runTask, useAntigravity } from "./claude.js";
import { hostId, sanitizeHost } from "./host.js";
import { fromLitellm, litellmFetchedAt, LITELLM_FILE, LITELLM_URL, MAX_AGE_MS, refreshLitellm } from "./litellm.js";
import { normalizeUsage, PRICES, priceSource, requestCost } from "./pricing.js";
import { buildHostSnapshot, mergeRemoteScores, publishHostSnapshot, SNAPSHOT_VERSION, validateSnapshot } from "./snapshots.js";
import { latestBySession } from "../evolve/evaluate.js";
import {
  appendJsonl,
  legacyStateDir,
  legacyStateEnvNotice,
  readJsonl,
  readJson,
  resetLegacyStateWarning,
  seedLegacyStateFile,
  stateDir,
  statePath,
  stateReadPath,
  writeJsonAtomic,
} from "./state.js";
import { antigravityBrainRoots, antigravityTranscriptFiles, antigravityTurns, conversationWorkspaces, extractAntigravityBranch, extractAntigravityCwd, extractAntigravityEntrypoint, extractAntigravityPrLinks, isAntigravityToolError, loadAntigravitySessions, unwrapUserRequest } from "./antigravity.js";
import { sessionPrs } from "../metrics/prs.js";
import { Transcript, usage, writeProjects } from "./testing/transcripts.js";
import * as transcripts from "./transcripts.js";
import { isAgentBrief, isAutomation, isHostPrompt, loadSessions, loadSessionsParallel, parseSession, readRecords, sessionFiles } from "./transcripts.js";

const FAKE = join(import.meta.dir, "testing", "fake-claude.js");
let scratch;
const saved = {};
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-lib-"));
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("pricing", () => {
  test("normalizes cache writes by duration, defaulting to five minutes", () => {
    expect(normalizeUsage(usage(1, 2, { cacheRead: 3, cacheWrite: 10, oneHour: 4 })))
      .toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite5m: 6, cacheWrite1h: 4 });
    expect(normalizeUsage({ input_tokens: 1, cache_creation_input_tokens: 7 }).cacheWrite5m).toBe(7);
  });

  test("prices each token type, and Haiku's long prompts at the higher tier", () => {
    const tokens = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6 };
    expect(requestCost("claude-opus-5-5", tokens)).toBeCloseTo(4 + 20 + 0.2 + 5 + 8);
    expect(requestCost("claude-haiku-5-5", { ...tokens, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo(0.5 + 2.5);
    expect(requestCost("claude-haiku-5-5", { input: 1000, output: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo((100 + 500) / 1e6);
    expect(requestCost("unknown-model", tokens)).toBeNull();
  });

  test("Opus 5.5 cache reads cost 0.05x input, per Anthropic's pricing page", () => {
    expect(requestCost("claude-opus-5-5", { input: 0, output: 0, cacheRead: 1e6, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo(0.2);
  });

  // Pricing page, checked 2026-11-12: $8 input, $10 and $16 cache writes, $0.20 cache hits, $40 output.
  test("Fable 5.2 is priced from the table, with cache reads at 0.025x input", () => {
    const tokens = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6 };
    expect(priceSource("claude-fable-5-2")).toBe("table");
    expect(requestCost("claude-fable-5-2", tokens)).toBeCloseTo(8 + 40 + 0.2 + 10 + 16);
  });

  test("resolves effort-suffixed PRICES models via base-model fallback while preserving exact-match precedence", () => {
    setEnv({ CLAUDE_FACTORY_STATE: scratch });
    const tokens = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6 };
    expect(priceSource("claude-opus-5-5-high")).toBe("table");
    expect(requestCost("claude-opus-5-5-high", tokens)).toBeCloseTo(requestCost("claude-opus-5-5", tokens));
    expect(priceSource("claude-fable-5-2-medium")).toBe("table");
    expect(requestCost("claude-fable-5-2-medium", tokens)).toBeCloseTo(requestCost("claude-fable-5-2", tokens));
    expect(priceSource("gemini-4-neon-xhigh")).toBe("table");
    expect(requestCost("gemini-4-neon-xhigh", tokens)).toBeCloseTo(requestCost("gemini-4-neon", tokens));
    expect(priceSource("claude-haiku-5-5-low")).toBe("table");
    expect(requestCost("claude-haiku-5-5-low", { ...tokens, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo(0.5 + 2.5);

    // An exact PRICES entry takes precedence over base-model fallback.
    PRICES["claude-opus-5-5-xhigh"] = { input: 12, output: 60, cacheRead: 0.6 };
    try {
      expect(priceSource("claude-opus-5-5-xhigh")).toBe("table");
      expect(requestCost("claude-opus-5-5-xhigh", { input: 1e6, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo(12);
    } finally {
      delete PRICES["claude-opus-5-5-xhigh"];
    }

    // Unknown models, non-effort or repeated suffixes, empty/non-strings, and prototype keys stay unpriced.
    for (const model of [
      "unknown-model-high",
      "gemini-helium-high",
      "claude-opus-5-5-ultra",
      "claude-opus-5-5-high-high",
      "-high",
      "",
      null,
      undefined,
      "toString",
      "toString-high",
      "constructor-low",
      "__proto__-medium",
      "hasOwnProperty-xhigh",
    ]) {
      expect(priceSource(model)).toBeNull();
      expect(requestCost(model, tokens)).toBeNull();
    }
  });
});

describe("LiteLLM fallback prices", () => {
  const perToken = (perMillion) => perMillion / 1e6;
  const entries = {
    "gpt-test": {
      input_cost_per_token: perToken(2), output_cost_per_token: perToken(10), cache_read_input_token_cost: perToken(0.1), cache_creation_input_token_cost: perToken(2.5),
      input_cost_per_token_above_272k_tokens: perToken(4), output_cost_per_token_above_272k_tokens: perToken(15), cache_read_input_token_cost_above_272k_tokens: perToken(0.2),
      input_cost_per_token_above_1000k_tokens: perToken(8),
    },
    "bare-test": { input_cost_per_token: perToken(1), output_cost_per_token: perToken(3) },
    "claude-opus-5-5": { input_cost_per_token: perToken(99), output_cost_per_token: perToken(99) },
    "embedding-test": { input_cost_per_token: perToken(1), mode: "embedding" },
  };
  const tokens = (fields) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, ...fields });
  const writeCache = (dir, fetchedAt) => writeJsonAtomic(join(dir, LITELLM_FILE), { fetchedAt, source: LITELLM_URL, prices: entries });

  test("converts entries to prices per million tokens, with cache and long-prompt defaults", () => {
    expect(fromLitellm(entries["bare-test"])).toEqual({ input: 1, output: 3, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 });
    const price = fromLitellm(entries["gpt-test"]);
    expect(price).toMatchObject({ input: 2, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 2.5 });
    expect(price.cacheRead).toBeCloseTo(0.1);
    // The lowest tier is the long-prompt price; fields it lacks keep the base price.
    expect(price.long).toMatchObject({ above: 272_000, input: 4, output: 15, cacheWrite5m: 2.5, cacheWrite1h: 2.5 });
    expect(fromLitellm(entries["embedding-test"])).toBeNull();
    expect(fromLitellm({ input_cost_per_token: -1, output_cost_per_token: 1 })).toBeNull();
  });

  test("models missing from the table take the cached price; the table wins; others stay unpriced", () => {
    setEnv({ CLAUDE_FACTORY_STATE: scratch });
    expect(requestCost("gpt-test", tokens({ input: 1e6 }))).toBeNull();
    // The list is read once per state folder.
    writeCache(join(scratch, "cached"), "2026-11-07T00:00:00.000Z");
    setEnv({ CLAUDE_FACTORY_STATE: join(scratch, "cached") });
    expect(requestCost("gpt-test", tokens({ input: 50_000, output: 50_000, cacheRead: 50_000, cacheWrite5m: 50_000 }))).toBeCloseTo(0.05 * (2 + 10 + 0.1 + 2.5));
    // A prompt over 272K tokens, cache reads included, takes the long-prompt price.
    expect(requestCost("gpt-test", tokens({ input: 100_000, cacheRead: 200_000, output: 100_000 }))).toBeCloseTo(0.1 * 4 + 0.2 * 0.2 + 0.1 * 15);
    expect(requestCost("claude-opus-5-5", tokens({ input: 1e6 }))).toBeCloseTo(4);
    expect([priceSource("gpt-test"), priceSource("claude-opus-5-5"), priceSource("embedding-test"), priceSource("toString")]).toEqual(["litellm", "table", null, null]);
    expect(litellmFetchedAt()).toBe("2026-11-07T00:00:00.000Z");
  });

  test("resolves effort-suffixed LiteLLM models via base-model fallback with exact-match precedence", () => {
    const dir = join(scratch, "effort-litellm");
    writeJsonAtomic(join(dir, LITELLM_FILE), {
      fetchedAt: "2026-11-07T00:00:00.000Z",
      source: LITELLM_URL,
      prices: {
        ...entries,
        "gpt-test-low": { input_cost_per_token: perToken(6), output_cost_per_token: perToken(30) },
        "claude-opus-5-5-low": { input_cost_per_token: perToken(11), output_cost_per_token: perToken(22) },
      },
    });
    setEnv({ CLAUDE_FACTORY_STATE: dir });

    // Effort-suffixed LiteLLM fallback hits (including long-prompt tier).
    expect(priceSource("gpt-test-high")).toBe("litellm");
    expect(requestCost("gpt-test-high", tokens({ input: 50_000, output: 50_000, cacheRead: 50_000, cacheWrite5m: 50_000 }))).toBeCloseTo(0.05 * (2 + 10 + 0.1 + 2.5));
    expect(requestCost("gpt-test-medium", tokens({ input: 100_000, cacheRead: 200_000, output: 100_000 }))).toBeCloseTo(0.1 * 4 + 0.2 * 0.2 + 0.1 * 15);
    expect(priceSource("bare-test-xhigh")).toBe("litellm");
    expect(requestCost("bare-test-xhigh", tokens({ input: 1e6, output: 1e6 }))).toBeCloseTo(4);

    // Exact LiteLLM match beats both base LiteLLM and base PRICES fallback.
    expect(priceSource("gpt-test-low")).toBe("litellm");
    expect(requestCost("gpt-test-low", tokens({ input: 1e6, output: 1e6 }))).toBeCloseTo(36);
    expect(priceSource("claude-opus-5-5-low")).toBe("litellm");
    expect(requestCost("claude-opus-5-5-low", tokens({ input: 1e6, output: 1e6 }))).toBeCloseTo(33);

    // On base-model fallback, PRICES still beats LiteLLM.
    expect(priceSource("claude-opus-5-5-high")).toBe("table");
    expect(requestCost("claude-opus-5-5-high", tokens({ input: 1e6 }))).toBeCloseTo(4);

    // Unpriced / prototype-property names with effort suffixes stay null.
    for (const model of ["embedding-test-high", "unknown-model-low", "toString-high", "constructor-xhigh"]) {
      expect(priceSource(model)).toBeNull();
      expect(requestCost(model, tokens({ input: 1e6 }))).toBeNull();
    }
  });

  test("refreshes a missing or week-old list, keeps a fresh one, and notes a failed fetch", async () => {
    setEnv({ CLAUDE_FACTORY_STATE: scratch });
    const now = Date.parse("2026-11-07T00:00:00Z");
    const calls = [];
    const ok = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({ "bare-test": entries["bare-test"] }));
    };
    expect(await refreshLitellm({ fetch: ok, now })).toBe(true);
    expect(calls).toEqual([LITELLM_URL]);
    expect(readJson(join(scratch, LITELLM_FILE))).toEqual({ fetchedAt: "2026-11-07T00:00:00.000Z", source: LITELLM_URL, prices: { "bare-test": entries["bare-test"] } });
    expect(priceSource("bare-test")).toBe("litellm");
    expect(await refreshLitellm({ fetch: ok, now: now + MAX_AGE_MS - 1 })).toBe(false);
    expect(calls).toHaveLength(1);

    const notes = [];
    expect(await refreshLitellm({ fetch: async () => new Response("down", { status: 503 }), now: now + MAX_AGE_MS, notes })).toBe(false);
    expect(await refreshLitellm({ fetch: async () => new Response("[]"), now: now + MAX_AGE_MS, notes })).toBe(false);
    expect(notes).toEqual([
      "LiteLLM's price list could not be refreshed (HTTP 503); using the copy fetched 2026-11-07.",
      "LiteLLM's price list could not be refreshed (not a JSON object); using the copy fetched 2026-11-07.",
    ]);
    expect(priceSource("bare-test")).toBe("litellm");

    setEnv({ CLAUDE_FACTORY_STATE: join(scratch, "empty") });
    const none = [];
    await refreshLitellm({ fetch: async () => { throw new Error("offline"); }, notes: none });
    expect(none).toEqual(["LiteLLM's price list could not be refreshed (offline); models missing from the price table stay unpriced."]);
  });

  test("reuses legacy claude-factory litellm-prices.json under XDG_DATA_HOME without refetching", async () => {
    const xdg = join(scratch, "xdg-litellm");
    const legacyDir = join(xdg, "claude-factory");
    mkdirSync(legacyDir, { recursive: true });
    writeCache(legacyDir, "2026-11-07T00:00:00.000Z");
    setEnv({ AGENT_FACTORY_STATE: undefined, CLAUDE_FACTORY_STATE: undefined, XDG_DATA_HOME: xdg });
    expect(litellmFetchedAt()).toBe("2026-11-07T00:00:00.000Z");
    expect(priceSource("gpt-test")).toBe("litellm");
    let fetched = 0;
    const now = Date.parse("2026-11-07T00:00:00Z");
    expect(await refreshLitellm({ fetch: async () => { fetched++; return new Response("{}"); }, now: now + MAX_AGE_MS - 1 })).toBe(false);
    expect(fetched).toBe(0);
    expect(existsSync(join(xdg, "agent-factory", LITELLM_FILE))).toBe(false);
  });
});

describe("state", () => {
  test("lives under AGENT_FACTORY_STATE, else CLAUDE_FACTORY_STATE (deprecated), else XDG_DATA_HOME/agent-factory with legacy fallback", () => {
    resetLegacyStateWarning();
    expect(stateDir({ AGENT_FACTORY_STATE: "/new", CLAUDE_FACTORY_STATE: "/old" })).toBe("/new");
    const warnings = [];
    expect(stateDir({ CLAUDE_FACTORY_STATE: "/x" }, { warn: true, log: (m) => warnings.push(m) })).toBe("/x");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("CLAUDE_FACTORY_STATE");
    expect(warnings[0]).toContain("AGENT_FACTORY_STATE");
    expect(legacyStateEnvNotice({ CLAUDE_FACTORY_STATE: "/x" })).toContain("deprecated");
    expect(legacyStateEnvNotice({ AGENT_FACTORY_STATE: "/new", CLAUDE_FACTORY_STATE: "/x" })).toBeNull();
    expect(stateDir({ XDG_DATA_HOME: "/data" })).toBe("/data/agent-factory");
    expect(legacyStateDir({ XDG_DATA_HOME: "/data" })).toBe("/data/claude-factory");
    expect(legacyStateDir({ AGENT_FACTORY_STATE: "/new" })).toBeNull();

    const xdg = join(scratch, "xdg");
    const legacyFile = join(xdg, "claude-factory", "ui", "demo", "run.json");
    mkdirSync(join(xdg, "claude-factory", "ui", "demo"), { recursive: true });
    writeFileSync(legacyFile, '{"legacy":true}\n');
    expect(stateReadPath(["ui", "demo", "run.json"], { XDG_DATA_HOME: xdg })).toBe(legacyFile);
    const primaryFile = join(xdg, "agent-factory", "ui", "demo", "run.json");
    mkdirSync(join(xdg, "agent-factory", "ui", "demo"), { recursive: true });
    writeFileSync(primaryFile, '{"primary":true}\n');
    expect(stateReadPath(["ui", "demo", "run.json"], { XDG_DATA_HOME: xdg })).toBe(primaryFile);
  });

  test("JSON Lines and atomic JSON round-trip; damage fails with its location", () => {
    setEnv({ CLAUDE_FACTORY_STATE: scratch });
    const lines = statePath("a", "b.jsonl");
    expect(readJsonl(lines)).toEqual([]);
    appendJsonl(lines, { n: 1 });
    appendJsonl(lines, { n: 2 });
    expect(readJsonl(lines)).toEqual([{ n: 1 }, { n: 2 }]);
    writeFileSync(lines, '{"n":1}\n{bad\n');
    expect(() => readJsonl(lines)).toThrow(":2: malformed");
    const json = statePath("c.json");
    expect(readJson(json, "none")).toBe("none");
    writeJsonAtomic(json, { ok: true, nested: { a: 1 } });
    expect(readJson(json)).toEqual({ ok: true, nested: { a: 1 } });
    expect(readFileSync(json, "utf8")).toBe('{\n  "ok": true,\n  "nested": {\n    "a": 1\n  }\n}\n');
    writeJsonAtomic(json, { ok: true, nested: { a: 1 } }, { compact: true });
    expect(readFileSync(json, "utf8")).toBe('{"ok":true,"nested":{"a":1}}\n');
    expect(readJson(json)).toEqual({ ok: true, nested: { a: 1 } });
    expect(readdirSync(scratch).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("statePath transparently seeds missing primary files from legacy claude-factory without clobbering existing primary, lock files, or directories", () => {
    const xdg = join(scratch, "xdg-seed");
    const legacyDir = join(xdg, "claude-factory");
    const primaryDir = join(xdg, "agent-factory");
    mkdirSync(join(legacyDir, "bench"), { recursive: true });
    mkdirSync(join(legacyDir, "cargo-target", "agent-board"), { recursive: true });

    writeFileSync(join(legacyDir, "scores.jsonl"), '{"sessionId":"s1","rubricVersion":1}\n');
    writeFileSync(join(legacyDir, "proposals.jsonl"), '{"dimension":"d1","status":"pr-opened"}\n');
    writeFileSync(join(legacyDir, "metrics-history.jsonl"), '{"at":"2026-11-01T00:00:00.000Z","sessions":4}\n');
    writeFileSync(join(legacyDir, "gh-cache.json"), '{"prs":{"o/r#1":{"fetchedAt":1,"pr":{"state":"MERGED"}}}}\n');
    writeFileSync(join(legacyDir, "weekly-last.json"), '{"startedAt":"2026-11-01T00:00:00.000Z","steps":[]}\n');
    writeFileSync(join(legacyDir, "bench", "results.jsonl"), '{"case":"c1","pass":true}\n');
    writeFileSync(join(legacyDir, "friction.lock"), "99999\n");
    writeFileSync(join(legacyDir, "cargo-target", "agent-board", "artifact"), "bin\n");

    setEnv({ AGENT_FACTORY_STATE: undefined, CLAUDE_FACTORY_STATE: undefined, XDG_DATA_HOME: xdg });

    // Seeding preserves legacy JSONL records across appendJsonl and leaves legacy untouched.
    const scores = statePath("scores.jsonl");
    expect(scores).toBe(join(primaryDir, "scores.jsonl"));
    expect(readJsonl(scores)).toEqual([{ sessionId: "s1", rubricVersion: 1 }]);
    appendJsonl(scores, { sessionId: "s2", rubricVersion: 1 });
    expect(readJsonl(scores)).toEqual([{ sessionId: "s1", rubricVersion: 1 }, { sessionId: "s2", rubricVersion: 1 }]);
    expect(readJsonl(join(legacyDir, "scores.jsonl"))).toEqual([{ sessionId: "s1", rubricVersion: 1 }]);

    // Other statePath consumers (flat and nested) preserve legacy contents.
    expect(readJsonl(statePath("proposals.jsonl"))).toEqual([{ dimension: "d1", status: "pr-opened" }]);
    expect(readJsonl(statePath("metrics-history.jsonl"))).toEqual([{ at: "2026-11-01T00:00:00.000Z", sessions: 4 }]);
    expect(readJson(statePath("gh-cache.json"))).toEqual({ prs: { "o/r#1": { fetchedAt: 1, pr: { state: "MERGED" } } } });
    expect(readJson(statePath("weekly-last.json"))).toEqual({ startedAt: "2026-11-01T00:00:00.000Z", steps: [] });
    expect(readJsonl(statePath("bench", "results.jsonl"))).toEqual([{ case: "c1", pass: true }]);

    // Existing primary files are never overwritten by legacy copies.
    writeFileSync(join(primaryDir, "weekly-last.json"), '{"startedAt":"2026-12-01T00:00:00.000Z","steps":[]}\n');
    expect(readJson(seedLegacyStateFile(["weekly-last.json"]))).toEqual({ startedAt: "2026-12-01T00:00:00.000Z", steps: [] });

    // Lock files and directories are never migrated.
    const lock = statePath("friction.lock");
    expect(existsSync(lock)).toBe(false);
    const cargoTarget = statePath("cargo-target", "agent-board");
    expect(existsSync(cargoTarget)).toBe(false);

    // No temp files left behind.
    expect(readdirSync(primaryDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Explicit AGENT_FACTORY_STATE disables legacy seeding.
    const custom = join(scratch, "custom-agent-state");
    expect(seedLegacyStateFile(["scores.jsonl"], { XDG_DATA_HOME: xdg, AGENT_FACTORY_STATE: custom })).toBe(join(custom, "scores.jsonl"));
    expect(existsSync(join(custom, "scores.jsonl"))).toBe(false);
  });
});

describe("transcripts", () => {
  test("parses prompts, deduplicated usage, tools, errors and metadata", () => {
    const t = new Transcript({ cwd: "/Users/test/app" })
      .prompt("Fix the login bug")
      .prompt("Context handoff (full_thread_summary): ...", { source: "system" })
      .prompt("meta", { isMeta: true })
      .prompt("<local-command-stdout>ok</local-command-stdout>")
      .assistant([{ type: "thinking", thinking: "" }, { type: "text", text: "Looking" }], { use: usage(10, 100) })
      .tool("Bash", { command: "bun test" }, "1 fail", { isError: true })
      .tool("Read", { file_path: "/a" }, "x")
      .interrupt()
      .apiError(429)
      .apiError(429)
      .compact()
      .prompt("no, that's the wrong file")
      .text("Fixed", { model: "claude-haiku-5-5", use: usage(1, 10, { cacheRead: 0, cacheWrite: 0 }) })
      .title("Fix login")
      .prLink("https://github.com/o/r/pull/7")
      .prLink("https://github.com/o/r/pull/7")
      .costState(1.25);
    const root = writeProjects([{ transcript: t, tail: '{"partial' }]);
    try {
      const [{ file }] = sessionFiles(root);
      const session = parseSession(file);
      expect(session.id).toBe(t.sessionId);
      expect(session.cwd).toBe("/Users/test/app");
      expect(session.entrypoint).toBe("t3-code");
      expect(session.title).toBe("Fix login");
      expect(session.prompts.map((prompt) => prompt.text)).toEqual(["Fix the login bug", "no, that's the wrong file"]);
      // The two-block message counts once; so does each tool-use message.
      expect(session.assistantMessages).toBe(4);
      expect(session.models).toEqual({ "claude-opus-5-5": 3, "claude-haiku-5-5": 1 });
      expect(session.usage["claude-opus-5-5"].output).toBe(300);
      expect(session.toolCalls.map((call) => [call.name, call.ok, call.output])).toEqual([["Bash", false, "1 fail"], ["Read", true, "x"]]);
      expect(session.interrupts).toBe(1);
      expect(session.apiErrors).toEqual({ 429: 2 });
      expect(session.compactions).toBe(1);
      expect(session.prLinks).toEqual([{ url: "https://github.com/o/r/pull/7", number: 7, repository: "o/r", at: expect.any(String) }]);
      expect([session.costUSD, session.costSource, session.linesAdded]).toEqual([1.25, "cost-state", 5]);
      expect(session.estimatedCostUSD).toBeGreaterThan(0);
      expect(session.malformedLines).toBe(1);
      expect(session.automation).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cost by model is priced per request, so Haiku's long-prompt tier applies only where a request hit it", () => {
    // Two Haiku requests of 60K prompt tokens each: neither passes 100K, though their sum does.
    const t = new Transcript().prompt("go")
      .text("a", { model: "claude-haiku-5-5", use: usage(60_000, 0, { cacheRead: 0, cacheWrite: 0 }) })
      .text("b", { model: "claude-haiku-5-5", use: usage(60_000, 0, { cacheRead: 0, cacheWrite: 0 }) });
    const root = writeProjects([{ transcript: t }]);
    try {
      expect(loadSessions({ root })[0].costByModel["claude-haiku-5-5"]).toBeCloseTo((120_000 * 0.1) / 1e6);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("estimates cost with subagents when there is no cost-state", () => {
    const main = new Transcript().prompt("go").text("ok", { use: usage(0, 1e6, { cacheRead: 0, cacheWrite: 0 }) });
    const agent = new Transcript({ sessionId: main.sessionId })
      .tool("Skill", { skill: "work-stages" }, "loaded", { model: "claude-haiku-5-5", effort: "xhigh", use: usage(0, 0, { cacheRead: 0, cacheWrite: 0 }) })
      .tool("Skill", { skill: "cheat-sheets" }, "denied", { isError: true, model: "claude-haiku-5-5", effort: "xhigh", use: usage(0, 0, { cacheRead: 0, cacheWrite: 0 }) })
      .text("found", { model: "claude-haiku-5-5", effort: "xhigh", use: usage(0, 1e6, { cacheRead: 0, cacheWrite: 0 }) });
    const root = writeProjects([{ transcript: main, subagents: [{ id: "agent-a1", meta: { agentType: "explorer", description: "look" }, transcript: agent }] }]);
    try {
      const [session] = loadSessions({ root });
      expect(session.costSource).toBe("estimated");
      expect(session.costUSD).toBeCloseTo(20 + 0.5);
      expect(session.subagents).toEqual([expect.objectContaining({
        id: "agent-a1", agentType: "explorer", model: "claude-haiku-5-5", effort: "xhigh", costUSD: 0.5, assistantMessages: 3, toolCalls: 2,
        skillCalls: [{ at: expect.any(String), skill: "work-stages" }],
      })]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("loadAntigravitySessions extracts PLANNER_RESPONSE tool calls, pairs GENERIC results and classifies agent briefs", () => {
    const brain = join(scratch, "brain");
    const logs = join(brain, "conv-a", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:00:00Z", content: "<user_request>Hello</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:05Z",
        model: "gemini-4-neon-high",
        input_tokens: 10,
        output_tokens: 5,
        cache_read_tokens: 0,
        tool_calls: [
          { name: "read_file", args: { Path: "\"/Users/u/.gemini/config/skills/diff-review/SKILL.md\"", StartLine: "1" } },
          { name: "read_file", args: { Path: "\"/Users/u/missing.md\"" } },
          { name: "run_command", args: { CommandLine: "\"python3 -c 1\"" } },
          { name: "read_file", args: { Path: "\"/Users/u/antigravity.js\"" } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:00:06Z", content: "Showing lines 1-70 of 70" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:06Z", content: "Encountered error in tool execution: file does not exist" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:07Z", status: "ERROR", error: "tool call denied by pre-tool hook", content: "Created At: ...\nEncountered error in step execution: tool call denied by pre-tool hook" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:08Z", status: "DONE", content: "Showing lines 1-2 of 2\n1: const RE = /Command exited with code [1-9]/;" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const agentLogs = join(brain, "conv-b", ".system_generated", "logs");
    mkdirSync(agentLogs, { recursive: true });
    writeFileSync(join(agentLogs, "transcript.jsonl"), [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:05:00Z", content: "<user_request>Delegated task: fix it</user_request>" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
    expect(byId["conv-a"].origin).toBe("person");
    expect(byId["conv-b"].origin).toBe("agent");
    expect(byId["conv-a"].toolCalls).toEqual([
      {
        id: null,
        name: "read_file",
        input: { Path: "/Users/u/.gemini/config/skills/diff-review/SKILL.md", StartLine: 1 },
        at: "2026-11-24T10:00:05Z",
        ok: true,
        output: "Showing lines 1-70 of 70",
      },
      {
        id: null,
        name: "read_file",
        input: { Path: "/Users/u/missing.md" },
        at: "2026-11-24T10:00:05Z",
        ok: false,
        output: "Encountered error in tool execution: file does not exist",
      },
      {
        id: null,
        name: "run_command",
        input: { CommandLine: "python3 -c 1" },
        at: "2026-11-24T10:00:05Z",
        ok: false,
        output: "Created At: ...\nEncountered error in step execution: tool call denied by pre-tool hook",
      },
      {
        id: null,
        name: "read_file",
        input: { Path: "/Users/u/antigravity.js" },
        at: "2026-11-24T10:00:05Z",
        ok: true,
        output: "Showing lines 1-2 of 2\n1: const RE = /Command exited with code [1-9]/;",
      },
    ]);
  });

  test("a fork counts only its own records and names its parent", () => {
    const parent = new Transcript();
    const copied = { forkedFrom: { sessionId: parent.sessionId, messageUuid: "m" } };
    const fork = new Transcript()
      .prompt("Original task", copied)
      .text("old answer", { ...copied, use: usage(0, 1e6, { cacheRead: 0, cacheWrite: 0 }) })
      .prompt("Follow-up in the fork")
      .text("new answer", { use: usage(0, 1e6, { cacheRead: 0, cacheWrite: 0 }) });
    const root = writeProjects([{ transcript: fork }]);
    try {
      const [session] = loadSessions({ root });
      expect(session.forkedFrom).toBe(parent.sessionId);
      expect(session.prompts.map((prompt) => prompt.text)).toEqual(["Follow-up in the fork"]);
      expect(session.inheritedPrompts.map((prompt) => prompt.text)).toEqual(["Original task"]);
      expect([session.assistantMessages, session.estimatedCostUSD]).toEqual([1, 20]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a fork's inherited prompts pass the same filters as its own", () => {
    const copied = { forkedFrom: { sessionId: "parent", messageUuid: "m" } };
    const fork = new Transcript()
      .prompt("Original task", copied)
      .prompt("Summary: run an ultra review", { ...copied, isCompactSummary: true })
      .prompt("Injected ultra review notice", { ...copied, source: "system" })
      .prompt("Continue where you left off.", copied)
      .prompt("<system-reminder>ultra</system-reminder>", copied);
    const root = writeProjects([{ transcript: fork }]);
    try {
      expect(loadSessions({ root })[0].inheritedPrompts.map((prompt) => prompt.text)).toEqual(["Original task"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a subagent on an unpriced model marks the session unpriced; bad meta counts as unreadable", () => {
    const main = new Transcript().prompt("go").text("ok");
    const agent = new Transcript({ sessionId: main.sessionId }).text("x", { model: "claude-future-9" });
    const root = writeProjects([{ transcript: main, subagents: [{ id: "agent-z", transcript: agent }] }]);
    try {
      writeFileSync(join(root, "-Users-test-project", main.sessionId, "subagents", "agent-z.meta.json"), "{bad");
      const [session] = loadSessions({ root });
      expect(session.unpriced).toBe(true);
      expect([session.subagents[0].unpriced, session.subagents[0].malformedLines, session.subagents[0].agentType]).toEqual([true, 1, null]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("host notices are not prompts; a delegation brief marks an agent-launched session", () => {
    const delegated = new Transcript()
      .prompt("Act as the implementation sub-agent for this task.")
      .prompt("Update on pull request #3 (https://github.com/o/r/pull/3), which T3 Code is watching:")
      .prompt("Context handoff (full_thread_summary):\nProvider context handoff.")
      .prompt("<command-name>/compact</command-name>")
      .prompt("<command-message>review</command-message>\n<command-name>/review</command-name>")
      .prompt("Continue where you left off.");
    const personal = new Transcript().prompt("Continue where you left off, but in Rust");
    const empty = new Transcript().prompt("Delegated task node:delegated-task:x [completed]");
    const root = writeProjects([{ transcript: delegated }, { transcript: personal }, { transcript: empty }]);
    try {
      const byId = Object.fromEntries(loadSessions({ root }).map((s) => [s.id, s]));
      expect([byId[delegated.sessionId].prompts.length, byId[delegated.sessionId].hostPrompts, byId[delegated.sessionId].origin]).toEqual([1, 5, "agent"]);
      expect([byId[personal.sessionId].prompts.length, byId[personal.sessionId].origin]).toEqual([1, "person"]);
      expect([byId[empty.sessionId].prompts.length, byId[empty.sessionId].origin]).toEqual([0, null]);
      expect(isHostPrompt("Delegated task node:delegated-task:abc")).toBe(true);
      expect(isAgentBrief("Act as the research subagent")).toBe(true);
      expect(isAgentBrief("Please act as the reviewer")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("isAgentBrief and loadAntigravitySessions classify daemon # Worker/# Judge and scheduled openers as agent without marking them automation", () => {
    // Positive AGENT_BRIEF openers (legacy + daemon + scheduled jobs).
    for (const brief of [
      "Act as the research subagent",
      "Act as the implementation sub-agent for this task.",
      "Delegated task: fix it",
      "# Worker\n\nDo one task in your worktree on a task branch.",
      "  \n# Judge\n\nCoordinator on the assigned board for one judgment.",
      "Native macOS LaunchAgent scheduled run: label=com.syz.weekly, job_id=j1, model=gemini-4-neon, effort=high, board_agent=cron, cwd=/Users/u/work.",
      "This session was started by the disk space monitor (`~/.config/disk-alert/disk_space_alert.py`, LaunchAgent `com.syz.disk-alert`).",
    ]) {
      expect(isAgentBrief(brief)).toBe(true);
    }

    // Negative cases: normal human prompts, mid-sentence mentions, and non-boundary prefixes.
    for (const prompt of [
      "Fix the login bug",
      "Please act as the reviewer",
      "How does # Worker work?",
      "Explain the # Judge verdict on dotfiles-1310",
      "# Workers in the queue are stuck",
      "# Judgement call on metrics",
      "Why did Native macOS LaunchAgent scheduled run: fail overnight?",
      "Check why This session was started by the disk space monitor fired",
      "",
      null,
      undefined,
    ]) {
      expect(isAgentBrief(prompt)).toBe(false);
    }

    // End-to-end loadAntigravitySessions check with non-temp daemon worktree CWDs.
    const brain = join(scratch, "brain-origin");
    const worktreeCwd = "/Users/u/.local/share/agent-board/worktrees/github.com-syz51-dotfiles/run-1";
    const cases = [
      ["conv-worker", "<USER_REQUEST>\n# Worker\n\nDo one task in your worktree.\n</USER_REQUEST>", "agent"],
      ["conv-judge", "<USER_REQUEST>\n# Judge\n\nReview the open PRs.\n</USER_REQUEST>", "agent"],
      ["conv-launchagent", "<USER_REQUEST>\nNative macOS LaunchAgent scheduled run: label=com.syz.nightly, job_id=n1.\n</USER_REQUEST>", "agent"],
      ["conv-disk-alert", "<USER_REQUEST>\nThis session was started by the disk space monitor (`~/.config/disk-alert/disk_space_alert.py`).\n</USER_REQUEST>", "agent"],
      ["conv-human-mention", "<USER_REQUEST>\nHow does # Worker work?\n</USER_REQUEST>", "person"],
      ["conv-human-normal", "<USER_REQUEST>\nFix the factory metrics origin split.\n</USER_REQUEST>", "person"],
    ];
    for (const [id, content] of cases) {
      const logs = join(brain, id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(
        join(logs, "transcript.jsonl"),
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: "2027-01-01T10:00:00Z",
          cwd: worktreeCwd,
          content,
        }) + "\n",
      );
    }

    const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
    for (const [id, , expectedOrigin] of cases) {
      expect(byId[id].cwd).toBe(worktreeCwd);
      expect(byId[id].origin).toBe(expectedOrigin);
      expect(byId[id].automation).toBe(false);
    }
  });

  test("long tool output keeps its start and end", () => {
    const long = `${"a".repeat(3000)}https://github.com/o/r/pull/9`;
    const root = writeProjects([{ transcript: new Transcript().tool("Bash", { command: "gh pr create" }, [{ type: "text", text: long }]) }]);
    try {
      const [{ toolCalls: [call] }] = loadSessions({ root });
      expect(call.output.length).toBeLessThan(2100);
      expect(call.output.startsWith("aaa")).toBe(true);
      expect(call.output).toContain("characters omitted");
      expect(call.output.endsWith("https://github.com/o/r/pull/9")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a stale cost-state yields to a clearly larger estimate", () => {
    const big = usage(0, 1e6, { cacheRead: 0, cacheWrite: 0 }); // $20 on Opus 5.5
    const stale = new Transcript().costState(1).prompt("more").text("x", { use: big });
    const current = new Transcript().prompt("go").text("x", { use: big }).costState(19.5);
    const root = writeProjects([{ transcript: stale }, { transcript: current }]);
    try {
      const byId = Object.fromEntries(loadSessions({ root }).map((s) => [s.id, s]));
      expect([byId[stale.sessionId].costSource, byId[stale.sessionId].costUSD]).toEqual(["estimated", 20]);
      expect([byId[current.sessionId].costSource, byId[current.sessionId].costUSD]).toEqual(["cost-state", 19.5]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("loadSessions filters by time; readRecords counts unreadable lines", () => {
    const old = new Transcript({ start: Date.parse("2026-01-01T00:00:00Z") }).prompt("old");
    const recent = new Transcript({ start: Date.parse("2026-11-01T00:00:00Z") }).prompt("new");
    const root = writeProjects([{ transcript: old }, { transcript: recent }]);
    try {
      expect(loadSessions({ root, since: 0 }).length).toBe(2);
      expect(loadSessions({ root, since: Date.parse("2026-10-01T00:00:00Z") }).map((s) => s.prompts[0].text)).toEqual(["new"]);
      const file = join(scratch, "x.jsonl");
      writeFileSync(file, '{"a":1}\n[1]\n"s"\nnope\n');
      expect(readRecords(file)).toEqual({ records: [{ a: 1 }, [1]], malformed: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("loadSessionsParallel gives loadSessions's sessions in its order, and fails on an unreadable transcript", async () => {
    const day = Date.parse("2026-11-01T00:00:00Z");
    const sessions = Array.from({ length: 12 }, (_, index) => ({
      project: `-Users-test-project-${index % 3}`,
      transcript: new Transcript({ start: day + index * 3_600_000 }).prompt(`task ${index}`).assistant([{ type: "text", text: `answer ${index}` }]),
      subagents: index % 4 === 0 ? [{ id: "agent-a1", transcript: new Transcript({ start: day }).prompt("sub").assistant([{ type: "text", text: "done" }]), meta: { agentType: "explorer" } }] : [],
      tail: index === 5 ? "not json\n" : "",
    }));
    const root = writeProjects(sessions);
    try {
      const expected = loadSessions({ root });
      expect(expected.length).toBe(12);
      // Three threads for twelve files: every thread parses, and the order must be restored.
      expect(await loadSessionsParallel({ root, workers: 3, minFiles: 2 })).toEqual(expected);
      const since = day + 6 * 3_600_000;
      expect(await loadSessionsParallel({ root, since, workers: 3, minFiles: 2 })).toEqual(loadSessions({ root, since }));
      // Below the file floor it parses on this thread.
      expect(await loadSessionsParallel({ root, workers: 3, minFiles: 100 })).toEqual(expected);
      const unreadable = join(root, "-Users-test-project-0", `${sessions[0].transcript.sessionId}.jsonl`);
      chmodSync(unreadable, 0o000);
      expect(() => loadSessions({ root })).toThrow();
      await expect(loadSessionsParallel({ root, workers: 3, minFiles: 2 })).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("loadSessionsParallel skips a transcript removed after listing, and fails when a thread ends without an answer", async () => {
    const day = Date.parse("2026-11-01T00:00:00Z");
    const root = writeProjects(Array.from({ length: 6 }, (_, index) => ({ transcript: new Transcript({ start: day + index * 3_600_000 }).prompt(`task ${index}`) })));
    const list = transcripts.sessionFiles;
    try {
      const silent = join(root, "silent-worker.js");
      writeFileSync(silent, "self.onmessage = () => process.exit(0);\n");
      await expect(loadSessionsParallel({ root, workers: 2, minFiles: 2, workerUrl: pathToFileURL(silent).href })).rejects.toThrow("ended without an answer");
      const target = list(root).find(({ file }) => readFileSync(file, "utf8").includes("task 3")).file;
      spyOn(transcripts, "sessionFiles").mockImplementation((...args) => {
        const files = list(...args);
        rmSync(target, { force: true });
        return files;
      });
      const prompts = (await loadSessionsParallel({ root, workers: 2, minFiles: 2 })).map((s) => s.prompts[0].text);
      expect(prompts.toSorted()).toEqual(["task 0", "task 1", "task 2", "task 4", "task 5"]);
    } finally {
      mock.restore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("loadSessions skips a transcript removed after listing; other read errors stay fatal", () => {
    const kept = new Transcript({ start: Date.parse("2026-11-01T00:00:00Z") }).prompt("kept");
    const gone = new Transcript({ start: Date.parse("2026-11-02T00:00:00Z") }).prompt("gone");
    const root = writeProjects([{ transcript: kept }, { transcript: gone }]);
    const list = transcripts.sessionFiles;
    try {
      const target = list(root).find(({ file }) => readFileSync(file, "utf8").includes('"gone"')).file;
      spyOn(transcripts, "sessionFiles").mockImplementation((...args) => {
        const files = list(...args);
        rmSync(target);
        return files;
      });
      expect(loadSessions({ root }).map((s) => s.prompts[0].text)).toEqual(["kept"]);
      mock.restore();
      spyOn(transcripts, "readRecords").mockImplementation(() => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      });
      expect(() => loadSessions({ root })).toThrow("permission denied");
    } finally {
      mock.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("automation sessions are recognized by their folder", () => {
    expect(isAutomation("/Users/u/.local/share/agent-skills/investigations/attempts/x/work")).toBe(true);
    // Transcripts from before the workflow's rename keep its old folder name.
    expect(isAutomation("/Users/u/.local/share/codex-skills/investigations/attempts/x/work")).toBe(true);
    expect(isAutomation("/Users/u/work/other-skills/investigations")).toBe(false);
    expect(isAutomation("/private/tmp/fixture", { temp: ["/private/tmp"] })).toBe(true);
    expect(isAutomation("/Users/u/project", { temp: ["/private/tmp"] })).toBe(false);
    expect(isAutomation(null)).toBe(false);
  });
});

describe("claude runner", () => {
  const RUNNER_TIMEOUT = 30_000;
  const schema = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
  const fake = (mode, extra = {}) => setEnv({ CLAUDE_FACTORY_BIN: FAKE, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: join(scratch, "log.jsonl"), ...extra });
  const calls = () => readFileSync(join(scratch, "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

  test("judge sends the prompt on stdin in a restricted, unsaved session", async () => {
    fake("structured", { FAKE_CLAUDE_OUTPUT: '{"verdict":"pass"}', FAKE_CLAUDE_COST: "0.02" });
    const { output, costUSD } = await judge({ prompt: "Grade this 中文", schema, model: "claude-haiku-5-5", budgetUsd: 0.3 });
    expect(output).toEqual({ verdict: "pass" });
    expect(costUSD).toBe(0.02);
    const [call] = calls();
    expect(call.stdin).toBe("Grade this 中文");
    for (const flag of ["--setting-sources", "--tools", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) expect(call.args).toContain(flag);
    expect(call.args[call.args.indexOf("--tools") + 1]).toBe("");
    expect(call.args[call.args.indexOf("--max-budget-usd") + 1]).toBe("0.3");
    expect(JSON.parse(call.args[call.args.indexOf("--json-schema") + 1])).toEqual(schema);
    expect(call.args).not.toContain("--system-prompt-file");
    expect(call.args).not.toContain("--append-system-prompt-file");
    expect(call.args).not.toContain("--input-format");
    expect(existsSync(call.cwd)).toBe(false);
  }, RUNNER_TIMEOUT);

  test("judge sends content blocks, such as images, as one stream-json user message", async () => {
    fake("structured", { FAKE_CLAUDE_OUTPUT: '{"verdict":"pass"}' });
    const content = [{ type: "text", text: "Design 1" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }];
    expect((await judge({ content, schema, model: "m" })).output).toEqual({ verdict: "pass" });
    const [call] = calls();
    expect(call.args[call.args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(call.stdin.endsWith("\n")).toBe(true);
    expect(call.stdin.trim().split("\n").map((line) => JSON.parse(line))).toEqual([{ type: "user", message: { role: "user", content } }]);
  }, RUNNER_TIMEOUT);

  test("judge's shared instructions replace the default system prompt, where Claude Code caches them", async () => {
    fake("structured", { FAKE_CLAUDE_OUTPUT: '{"verdict":"pass"}' });
    await judge({ prompt: "one session", system: "the rubric", schema, model: "m" });
    const [call] = calls();
    expect(call.system).toBe("the rubric");
    // The file lives in the judge's own folder, removed with it.
    expect(call.args[call.args.indexOf("--system-prompt-file") + 1].endsWith("/judge-system.md")).toBe(true);
    expect(call.args).not.toContain("--append-system-prompt-file");
    expect(call.args).not.toContain("--input-format");
    expect(call.stdin).toBe("one session");
    expect(existsSync(call.cwd)).toBe(false);
  }, RUNNER_TIMEOUT);

  test.each(["tool", "mcp", "error", "malformed"])("judge fails closed on %s", async (mode) => {
    fake(mode);
    await expect(judge({ prompt: "x", schema, model: "m" })).rejects.toBeInstanceOf(ClaudeCallError);
  }, RUNNER_TIMEOUT);

  test("a judge call that times out fails as a ClaudeCallError with its partial cost", async () => {
    // A shell stand-in prints immediately without waiting for a child Bun VM to boot,
    // so startup under load cannot race timeoutMs, and sleeps well past the deadline.
    const bin = join(scratch, "slow-claude");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '{"type":"system","subtype":"init","tools":[]}'\nprintf '%s' '{"type":"assist'\nexec sleep 30\n`);
    chmodSync(bin, 0o755);
    setEnv({ CLAUDE_FACTORY_BIN: bin });
    const error = await judge({ prompt: "x", schema, model: "m", timeoutMs: 1000 }).catch((e) => e);
    expect(error).toBeInstanceOf(ClaudeCallError);
    expect(error.message).toContain("did not finish");
    expect(error.events.map((event) => event.subtype)).toEqual(["init"]);
    expect(error.costUSD).toBeNull();
  }, RUNNER_TIMEOUT);

  test("judge reports the HTTP status of a failed call", async () => {
    fake("error");
    await expect(judge({ prompt: "x", schema, model: "m" })).rejects.toThrow("HTTP 429");
  }, RUNNER_TIMEOUT);

  test("a call the API refused before it did anything runs once more, and only once", async () => {
    fake("refused", { FAKE_CLAUDE_OUTPUT: '{"verdict":"pass"}', FAKE_CLAUDE_COST: "0.02" });
    // The cost includes the refused try's; the second try asks claude-api for the subscription.
    expect(await judge({ prompt: "x", schema, model: "m" })).toMatchObject({ output: { verdict: "pass" }, costUSD: 0.04 });
    expect(calls().map((call) => call.subscription)).toEqual([undefined, "1"]);
    rmSync(join(scratch, "log.jsonl"));
    fake("refused", { FAKE_CLAUDE_REFUSALS: "2" });
    await expect(judge({ prompt: "x", schema, model: "m" })).rejects.toThrow("HTTP 400");
    expect(calls()).toHaveLength(2);
    rmSync(join(scratch, "log.jsonl"));
    fake("refused", { FAKE_CLAUDE_REFUSALS: "1", FAKE_CLAUDE_THEN: "task", FAKE_CLAUDE_TEXT: "done", FAKE_CLAUDE_REFUSAL_MS: "300" });
    const run = await runTask({ prompt: "x", cwd: scratch, env: { KEEP: "1" } });
    expect([run.ok, run.finalText, run.costUSD, calls().map((call) => call.subscription)]).toEqual([true, "done", 0.04, [undefined, "1"]]);
    // The duration includes the refused try's.
    expect(run.durationMs).toBeGreaterThanOrEqual(300);
    rmSync(join(scratch, "log.jsonl"));
    // Any other failure is not retried.
    fake("error");
    await expect(judge({ prompt: "x", schema, model: "m" })).rejects.toThrow("HTTP 429");
    expect(calls()).toHaveLength(1);
  }, RUNNER_TIMEOUT);

  test("runTask passes the session options and returns the outcome", async () => {
    fake("task", { FAKE_CLAUDE_TEXT: "all done", FAKE_CLAUDE_WRITE: "out/answer.txt=42", FAKE_CLAUDE_COST: "0.5" });
    const cwd = mkdtempSync(join(scratch, "task-"));
    const run = await runTask({ prompt: "do it", cwd, model: "claude-haiku-5-5", effort: "low", agent: "explorer", settings: '{"a":1}', tools: ["Read", "Edit"], budgetUsd: 1, addDirs: ["/x", "/y"] });
    expect([run.ok, run.finalText, run.costUSD, run.turns]).toEqual([true, "all done", 0.5, 1]);
    expect(readFileSync(join(cwd, "out", "answer.txt"), "utf8")).toBe("42");
    const [call] = calls();
    expect(call.args).toEqual(expect.arrayContaining(["--agent", "explorer", "--settings", '{"a":1}', "--tools", "Read,Edit", "--effort", "low", "--no-session-persistence"]));
    expect(call.args.join(" ")).toContain("--add-dir /x --add-dir /y");
    // The user's MCP servers load unless strictMcp says otherwise.
    expect(call.args).not.toContain("--strict-mcp-config");
    await runTask({ prompt: "do it", cwd, strictMcp: true });
    expect(calls()[1].args).toContain("--strict-mcp-config");
    expect(calls()[1].args).not.toContain("--mcp-config");
    // Without a schema there is no structured output to return.
    expect(run.output).toBeUndefined();
    expect(call.args).not.toContain("--json-schema");
  }, RUNNER_TIMEOUT);

  test("runTask with a schema passes it and returns the structured output, or null without one", async () => {
    const schema = { type: "object", properties: { n: { type: "number" } } };
    fake("structured", { FAKE_CLAUDE_OUTPUT: '{"n":3}' });
    const cwd = mkdtempSync(join(scratch, "task-"));
    const run = await runTask({ prompt: "check", cwd, tools: ["Read"], schema });
    expect([run.ok, run.output]).toEqual([true, { n: 3 }]);
    expect(JSON.parse(calls()[0].args[calls()[0].args.indexOf("--json-schema") + 1])).toEqual(schema);
    fake("task");
    expect((await runTask({ prompt: "check", cwd, schema })).output).toBeNull();
  }, RUNNER_TIMEOUT);

  test("runTask with readEffort reads the effort from the transcript, then deletes it", async () => {
    const config = join(scratch, "config");
    fake("task");
    const cwd = mkdtempSync(join(scratch, "task-"));
    // Session variables such as CLAUDE_CONFIG_DIR do not reach the session unless passed in env.
    const run = await runTask({ prompt: "do it", cwd, effort: "low", readEffort: true, env: { CLAUDE_CONFIG_DIR: config } });
    const [call] = calls();
    expect(call.args).not.toContain("--no-session-persistence");
    expect(call.args[call.args.indexOf("--session-id") + 1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(run.efforts).toEqual({ low: 1 });
    // The fake wrote the transcript and a subagent folder in the project folder; all are gone.
    expect(readdirSync(join(config, "projects"))).toEqual([]);
    // Without readEffort the session is not saved and no efforts are returned.
    const plain = await runTask({ prompt: "do it", cwd, effort: "low" });
    expect(calls()[1].args).toContain("--no-session-persistence");
    expect(calls()[1].args).not.toContain("--session-id");
    expect(plain.efforts).toBeUndefined();
  }, RUNNER_TIMEOUT);

  test("runTask with readEffort counts each message once and skips subagents", async () => {
    const config = join(scratch, "config");
    const script = join(scratch, "efforts.js");
    // Two records of one message, a second message and a subagent message.
    writeFileSync(script, `export default ({ emit }) => {
      emit({ type: "system", subtype: "init", tools: [] });
      for (const [id, parent] of [["m1", null], ["m1", null], ["m2", null], ["s1", "toolu_1"]])
        emit({ type: "assistant", parent_tool_use_id: parent, message: { id, model: "m", content: [] } });
      emit({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0, num_turns: 2, result: "ok" });
    };`);
    fake("script", { FAKE_CLAUDE_SCRIPT: script, FAKE_CLAUDE_EFFORT: "xhigh" });
    const cwd = mkdtempSync(join(scratch, "task-"));
    expect((await runTask({ prompt: "x", cwd, effort: "low", readEffort: true, env: { CLAUDE_CONFIG_DIR: config } })).efforts).toEqual({ xhigh: 2 });
  }, RUNNER_TIMEOUT);

  test("runTask with readEffort deletes the transcript of a failed session and of a refused try", async () => {
    const config = join(scratch, "config");
    const cwd = mkdtempSync(join(scratch, "task-"));
    const project = join(config, "projects", projectName(realpathSync(cwd)));
    // A session that saved its transcript and a subagent folder, then crashed.
    const script = join(scratch, "crash.js");
    writeFileSync(script, `import { mkdirSync, writeFileSync } from "node:fs";
      export default ({ option }) => {
        mkdirSync(${JSON.stringify(project)} + "/" + option("--session-id") + "/subagents", { recursive: true });
        writeFileSync(${JSON.stringify(project)} + "/" + option("--session-id") + ".jsonl", "{}\\n");
        process.exit(3);
      };`);
    fake("script", { FAKE_CLAUDE_SCRIPT: script });
    const env = { CLAUDE_CONFIG_DIR: config };
    // Another session in the same project stays, and so does the project folder.
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "other.jsonl"), "{}\n");
    await expect(runTask({ prompt: "x", cwd, readEffort: true, env })).rejects.toThrow("exit 3");
    expect(readdirSync(project)).toEqual(["other.jsonl"]);
    rmSync(join(project, "other.jsonl"));
    // A refused try and its retry use separate sessions; the efforts are the retry's.
    rmSync(join(scratch, "log.jsonl"));
    fake("refused", { FAKE_CLAUDE_THEN: "task", FAKE_CLAUDE_EFFORT: "medium" });
    const run = await runTask({ prompt: "x", cwd, readEffort: true, env });
    const ids = calls().map((call) => call.args[call.args.indexOf("--session-id") + 1]);
    expect(new Set(ids).size).toBe(2);
    expect(run.efforts).toEqual({ medium: 1 });
    expect(existsSync(project)).toBe(false);
  }, RUNNER_TIMEOUT);

  test("runTask with readEffort returns null efforts when no transcript was saved", async () => {
    const cwd = mkdtempSync(join(scratch, "task-"));
    // Exiting before the fake saves leaves no transcript, as a CLI that ignored
    // --session-id would.
    const script = join(scratch, "nosave.js");
    writeFileSync(script, `export default ({ emit }) => { emit({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0, num_turns: 1, result: "ok" }); process.exit(0); };`);
    fake("script", { FAKE_CLAUDE_SCRIPT: script });
    const run = await runTask({ prompt: "x", cwd, readEffort: true, env: { CLAUDE_CONFIG_DIR: join(scratch, "config") } });
    expect([run.ok, run.efforts]).toEqual([true, null]);
  }, RUNNER_TIMEOUT);

  test("runTask returns what a session streamed before its deadline, flagged timedOut", async () => {
    const config = join(scratch, "config");
    const cwd = mkdtempSync(join(scratch, "task-"));
    const project = join(config, "projects", projectName(realpathSync(cwd)));
    // A session that saved its transcript, streamed its start and a message, then hung.
    const bin = join(scratch, "hang-claude");
    writeFileSync(bin, [
      "#!/bin/sh",
      'sid=""',
      "while [ $# -gt 0 ]; do",
      '  if [ "$1" = "--session-id" ]; then sid="$2"; shift 2; else shift; fi',
      "done",
      `mkdir -p ${JSON.stringify(project)}`,
      `printf '%s\\n' '{"type":"assistant","effort":"low","message":{"id":"m1"}}' > ${JSON.stringify(project)}"/$sid.jsonl"`,
      `printf '%s\\n' '{"type":"system","subtype":"init","model":"m","tools":[]}'`,
      `printf '%s\\n' '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","model":"m","content":[]}}'`,
      "exec sleep 30",
      "",
    ].join("\n"));
    chmodSync(bin, 0o755);
    setEnv({ CLAUDE_FACTORY_BIN: bin });
    const run = await runTask({ prompt: "x", cwd, timeoutMs: 1000, readEffort: true, env: { CLAUDE_CONFIG_DIR: config } });
    expect(run).toMatchObject({ timedOut: true, ok: false, code: null, costUSD: 0, finalText: "", efforts: { low: 1 } });
    expect(run.events.map((event) => event.type)).toEqual(["system", "assistant"]);
    expect(run.durationMs).toBe(1000);
    expect(existsSync(project)).toBe(false);
    // A session that finishes is not timedOut.
    fake("task");
    expect((await runTask({ prompt: "x", cwd })).timedOut).toBe(false);
  }, RUNNER_TIMEOUT);

  test("runTask fails with the exit status when there is no stream", async () => {
    fake("exit", { FAKE_CLAUDE_EXIT: "5" });
    await expect(runTask({ prompt: "x", cwd: scratch })).rejects.toThrow("exit 5");
  }, RUNNER_TIMEOUT);

  test("useAntigravity never falls back to Claude CLI via CLAUDE_FACTORY_PROVIDER or missing agyBin, and claudeBin requires CLAUDE_FACTORY_BIN", () => {
    setEnv({ CLAUDE_FACTORY_BIN: undefined, CLAUDE_FACTORY_PROVIDER: "claude", CLAUDE_FACTORY_AGY_BIN: join(scratch, "missing-agy-run") });
    expect(useAntigravity()).toBe(true);
    expect(() => claudeBin()).toThrow(/Claude CLI is retired/);

    setEnv({ CLAUDE_FACTORY_BIN: FAKE });
    expect(useAntigravity()).toBe(false);
    expect(claudeBin()).toBe(FAKE);
  });

  test("under useAntigravity(), runTask forwards restrictions instead of --full-access and fails closed on unsupported ones", async () => {
    const logPath = join(scratch, "agy.jsonl");
    const fakeAgy = join(scratch, "fake-agy-run");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = await Bun.stdin.text();
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n");
const tools = process.env.FAKE_AGY_TOOLS ? JSON.parse(process.env.FAKE_AGY_TOOLS) : ["Read", "Edit", "Write"];
const structured = process.env.FAKE_AGY_STRUCTURED ? JSON.parse(process.env.FAKE_AGY_STRUCTURED) : undefined;
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "gemini-4-neon", tools, mcp_servers: [] }));
console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 5,
  result: "ok",
  ...(structured !== undefined ? { structured_output: structured } : {}),
  ...(process.env.FAKE_AGY_USAGE ? { usage: JSON.parse(process.env.FAKE_AGY_USAGE) } : {}),
  total_cost_usd: 0,
  session_id: "s1",
}));
`,
    );
    chmodSync(fakeAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_BIN: undefined, CLAUDE_FACTORY_PROVIDER: undefined, CLAUDE_FACTORY_AGY_BIN: fakeAgy, FAKE_AGY_TOOLS: undefined, FAKE_AGY_STRUCTURED: undefined });

    const cwd = mkdtempSync(join(scratch, "agy-task-"));
    const settings = JSON.stringify({ permissions: { deny: ["Read(~/.ssh/**)"] } });
    const restricted = await runTask({
      prompt: "edit rule",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      tools: ["Read", "Edit", "Write", "Glob", "Grep"],
      strictMcp: true,
      settings,
      permissionMode: "acceptEdits",
      addDirs: [scratch],
    });
    expect(restricted.ok).toBe(true);
    const agyCalls = () => readJsonl(logPath);
    const [first] = agyCalls();
    expect(first.args).not.toContain("--full-access");
    expect(first.args).toEqual(
      expect.arrayContaining([
        "--no-session-persistence",
        "--permission-mode", "acceptEdits",
        "--tools", "Read,Edit,Write,Glob,Grep",
        "--strict-mcp-config",
        "--settings", settings,
        "--add-dir", scratch,
      ]),
    );

    // tools: [] maps to --no-tools without --full-access, still passing --no-session-persistence;
    // system passes --system-file and usage is returned on runTask()
    setEnv({ FAKE_AGY_USAGE: JSON.stringify({ input_tokens: 4000, cache_creation_input_tokens: 500, cache_read_input_tokens: 50000, output_tokens: 150 }) });
    const withSystem = await runTask({ prompt: "report", system: "System rule override", cwd, tools: [], strictMcp: true });
    const second = agyCalls()[1];
    expect(second.args).not.toContain("--full-access");
    expect(second.args).toEqual(
      expect.arrayContaining(["--no-session-persistence", "--no-tools", "--tools", "", "--strict-mcp-config", "--system-file"]),
    );
    expect(withSystem.usage).toEqual({ input_tokens: 4000, cache_creation_input_tokens: 500, cache_read_input_tokens: 50000, output_tokens: 150 });
    setEnv({ FAKE_AGY_USAGE: undefined });

    // judge() under useAntigravity() passes --no-tools and --no-session-persistence and returns usage when present
    setEnv({
      FAKE_AGY_TOOLS: JSON.stringify([]),
      FAKE_AGY_STRUCTURED: JSON.stringify({ verdict: "pass" }),
      FAKE_AGY_USAGE: JSON.stringify({ input_tokens: 12000, output_tokens: 200, cache_read_tokens: 0, total_tokens: 12200 }),
    });
    const judged = await judge({ prompt: "grade", schema, model: "gemini-4-neon" });
    expect(judged.output).toEqual({ verdict: "pass" });
    expect(judged.costUSD).toBe(0);
    expect(judged.usage).toEqual({ input_tokens: 12000, output_tokens: 200, cache_read_tokens: 0, total_tokens: 12200 });
    const judgeCall = agyCalls().at(-1);
    expect(judgeCall.args).toEqual(expect.arrayContaining(["--no-tools", "--no-session-persistence"]));
    setEnv({ FAKE_AGY_TOOLS: undefined, FAKE_AGY_STRUCTURED: undefined, FAKE_AGY_USAGE: undefined });

    // Unsupported restrictions fail closed before spawning agy-run
    const beforeCount = agyCalls().length;
    await expect(runTask({ prompt: "x", cwd, agent: "explorer" })).rejects.toThrow(/does not support agent/);
    await expect(runTask({ prompt: "x", cwd, settings: JSON.stringify({ sandbox: { enabled: true } }) })).rejects.toThrow(/sandbox/);
    await expect(runTask({ prompt: "x", cwd, permissionMode: "plan" })).rejects.toThrow(/permission-mode/);
    await expect(runTask({ prompt: "x", cwd, tools: ["UnknownTool"] })).rejects.toThrow(/Unsupported tool/);
    expect(agyCalls()).toHaveLength(beforeCount);

    // judge() under useAntigravity() also fails closed if init exposes a non-structured tool
    setEnv({ FAKE_AGY_TOOLS: JSON.stringify(["Bash"]) });
    const exposedErr = await judge({ prompt: "grade", schema, model: "gemini-4-neon" }).catch((e) => e);
    expect(exposedErr).toBeInstanceOf(ClaudeCallError);
    expect(exposedErr.costUSD).toBe(0);
    expect(exposedErr.provider).toBe("antigravity");

    // Failed $0 Antigravity judge call exiting 1 with empty stream records costUSD: 0 (never null -> phantom budgetUsd)
    const emptyAgy = join(scratch, "empty-agy-run");
    writeFileSync(emptyAgy, "#!/bin/sh\necho 'transient error' >&2\nexit 1\n");
    chmodSync(emptyAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_AGY_BIN: emptyAgy });
    const emptyErr = await judge({ prompt: "grade", schema, model: "gemini-4-neon", budgetUsd: 3 }).catch((e) => e);
    expect(emptyErr).toBeInstanceOf(ClaudeCallError);
    expect(emptyErr.message).toContain("Empty stream");
    expect(emptyErr.costUSD).toBe(0);
    expect(emptyErr.provider).toBe("antigravity");
  }, RUNNER_TIMEOUT);

  test("under useAntigravity(), runTask returns timedOut on agy-run timeout exits (empty or partial stream) while non-timeout exit 1 throws ClaudeCallError", async () => {
    const cwd = mkdtempSync(join(scratch, "agy-timeout-"));

    // 1. agy-run internal timeout with empty stdout (exit 124) -> { ok: false, timedOut: true, events: [] }
    const emptyTimeoutAgy = join(scratch, "empty-timeout-agy");
    writeFileSync(emptyTimeoutAgy, `#!/bin/sh\necho 'agy-run error: agy-run timed out after 500ms' >&2\nexit ${AGY_TIMEOUT_EXIT_CODE}\n`);
    chmodSync(emptyTimeoutAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_BIN: undefined, CLAUDE_FACTORY_PROVIDER: undefined, CLAUDE_FACTORY_AGY_BIN: emptyTimeoutAgy });
    const emptyTimeout = await runTask({ prompt: "slow", cwd, timeoutMs: 500 });
    expect(emptyTimeout).toMatchObject({
      ok: false,
      timedOut: true,
      events: [],
      finalText: "",
      costUSD: 0,
      turns: null,
      code: AGY_TIMEOUT_EXIT_CODE,
    });
    expect(emptyTimeout.stderr).toContain("timed out");

    // 2. agy-run internal timeout with partial stream-json (and a truncated trailing line) -> keeps parsed partial events
    const partialTimeoutAgy = join(scratch, "partial-timeout-agy");
    writeFileSync(
      partialTimeoutAgy,
      [
        "#!/bin/sh",
        `printf '%s\\n' '{"type":"system","subtype":"init","session_id":"s-part","model":"gemini-4-neon","tools":["Read"],"mcp_servers":[]}'`,
        `printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'`,
        `printf '%s' '{"type":"trunc'`,
        `echo 'agy-run error: agy-run timed out after 500ms' >&2`,
        `exit ${AGY_TIMEOUT_EXIT_CODE}`,
        "",
      ].join("\n"),
    );
    chmodSync(partialTimeoutAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_AGY_BIN: partialTimeoutAgy });
    const partialTimeout = await runTask({ prompt: "slow", cwd, timeoutMs: 500, schema: { type: "object" } });
    expect(partialTimeout).toMatchObject({
      ok: false,
      timedOut: true,
      finalText: "",
      output: null,
      costUSD: 0,
      turns: null,
      code: AGY_TIMEOUT_EXIT_CODE,
    });
    expect(partialTimeout.events.map((event) => event.type)).toEqual(["system", "assistant"]);

    // 3. judge() on agy-run timeout exit 124 still throws ClaudeCallError ("did not finish") with partial events and $0 cost
    const judgeTimeoutErr = await judge({ prompt: "grade", schema, model: "gemini-4-neon", timeoutMs: 500 }).catch((e) => e);
    expect(judgeTimeoutErr).toBeInstanceOf(ClaudeCallError);
    expect(judgeTimeoutErr.message).toContain("did not finish");
    expect(judgeTimeoutErr.code).toBe(AGY_TIMEOUT_EXIT_CODE);
    expect(judgeTimeoutErr.costUSD).toBe(0);
    expect(judgeTimeoutErr.provider).toBe("antigravity");
    expect(judgeTimeoutErr.events.map((event) => event.type)).toEqual(["system", "assistant"]);

    // 4. Non-timeout agy-run exit 1 with empty stdout still throws ClaudeCallError
    const failingAgy = join(scratch, "fail-agy");
    writeFileSync(failingAgy, "#!/bin/sh\necho 'agy-run error: upstream 503' >&2\nexit 1\n");
    chmodSync(failingAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_AGY_BIN: failingAgy });
    const failErr = await runTask({ prompt: "boom", cwd, timeoutMs: 500 }).catch((e) => e);
    expect(failErr).toBeInstanceOf(ClaudeCallError);
    expect(failErr.message).toContain("Empty stream");
    expect(failErr.code).toBe(1);
    expect(failErr.costUSD).toBe(0);
    expect(failErr.provider).toBe("antigravity");

    // 5. End-to-end against real gemini/bin/agy-run with a hanging fake `agy` binary:
    // agy-run's internal --timeout fires well before runProcess's timeoutMs + 15_000 and returns { ok: false, timedOut: true }
    const fakeHome = join(scratch, "agy-e2e-home");
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
    mkdirSync(join(fakeHome, ".bun", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(fakeHome, ".bun", "bin", "bun"));
    // Shell stand-in avoids two nested Bun cold starts (login --status + stream run) racing timeoutMs under CPU load.
    const hangingAgy = join(scratch, "fake-agy-cli");
    writeFileSync(
      hangingAgy,
      [
        "#!/bin/sh",
        'if [ "${1:-}" = "login" ] && [ "${2:-}" = "--status" ]; then',
        "  printf 'Signed in\\n'",
        "  exit 0",
        "fi",
        "while IFS= read -r _; do :; done",
        `printf '%s\\n' '{"event":"init","conversation_id":"conv-e2e-timeout","init":{"model":"gemini-4-neon"}}'`,
        `printf '%s\\n' '{"event":"step_update","step_update":{"conversation_id":"conv-e2e-timeout","step_type":"agent_response","text_delta":"in progress"}}'`,
        "exec sleep 15",
        "",
      ].join("\n"),
    );
    chmodSync(hangingAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_AGY_BIN: AGY_RUN });
    const e2e = await runTask({
      prompt: "hang",
      cwd,
      timeoutMs: 1000,
      env: { HOME: fakeHome, AGY_RUN_BIN: hangingAgy },
    });
    expect(e2e).toMatchObject({
      ok: false,
      timedOut: true,
      finalText: "",
      costUSD: 0,
      turns: null,
      code: AGY_TIMEOUT_EXIT_CODE,
    });
    expect(e2e.events).toEqual([
      expect.objectContaining({ type: "system", subtype: "init", session_id: "conv-e2e-timeout" }),
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "in progress" }] } },
    ]);
    expect(e2e.durationMs).toBeLessThan(10_000);
  }, RUNNER_TIMEOUT);

  test("under useAntigravity(), runTask(..., { readEffort: true }) reports observed efforts without fabricating on missing, failed, or timed-out runs", async () => {
    const cwd = mkdtempSync(join(scratch, "agy-effort-"));
    const fakeHome = join(scratch, "agy-effort-home");
    const brainRoot = join(fakeHome, ".gemini", "antigravity-cli", "brain");
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
    mkdirSync(brainRoot, { recursive: true });
    mkdirSync(join(fakeHome, ".bun", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(fakeHome, ".bun", "bin", "bun"));

    // Shell stand-in avoids nested Bun cold starts racing timeoutMs under CPU load.
    const txJsonl = (records) => records.map((r) => JSON.stringify(r)).join("\n");
    const fakeAgyCli = join(scratch, "fake-agy-effort-cli");
    writeFileSync(
      fakeAgyCli,
      [
        "#!/bin/sh",
        'if [ "${1:-}" = "login" ] && [ "${2:-}" = "--status" ]; then',
        "  printf 'Signed in\\n'",
        "  exit 0",
        "fi",
        "while IFS= read -r _; do :; done",
        'conv_id="${FAKE_CONV_ID:-conv-effort-1}"',
        'if [ -n "${FAKE_TX_JSONL:-}" ]; then',
        '  logs="$HOME/.gemini/antigravity-cli/brain/$conv_id/.system_generated/logs"',
        '  mkdir -p "$logs"',
        `  printf '%s\\n' "$FAKE_TX_JSONL" > "$logs/transcript.jsonl"`,
        "fi",
        `printf '{"event":"init","conversation_id":"%s","init":{"model":"gemini-4-neon"}}\\n' "$conv_id"`,
        'if [ -n "${FAKE_HANG_SECS:-}" ]; then',
        '  if [ -n "${FAKE_PARTIAL_TEXT:-}" ]; then',
        `    printf '{"event":"step_update","step_update":{"conversation_id":"%s","step_type":"agent_response","text_delta":"%s"}}\\n' "$conv_id" "$FAKE_PARTIAL_TEXT"`,
        "  fi",
        '  exec sleep "$FAKE_HANG_SECS"',
        "fi",
        `printf '{"event":"step_update","step_update":{"conversation_id":"%s","step_type":"agent_response","text_delta":"done"}}\\n' "$conv_id"`,
        `printf '{"event":"result","result":{"conversation_id":"%s","status":"SUCCESS","response":"done","num_turns":2}}\\n' "$conv_id"`,
        "",
      ].join("\n"),
    );
    chmodSync(fakeAgyCli, 0o755);
    setEnv({ CLAUDE_FACTORY_BIN: undefined, CLAUDE_FACTORY_PROVIDER: undefined, CLAUDE_FACTORY_AGY_BIN: AGY_RUN });

    // 1. Matching observed effort from transcript (and --no-session-persistence cleans up brain/<id>)
    const matched = await runTask({
      prompt: "work",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      readEffort: true,
      env: {
        HOME: fakeHome,
        AGY_RUN_BIN: fakeAgyCli,
        FAKE_CONV_ID: "conv-match",
        FAKE_TX_JSONL: txJsonl([
          { step_index: 0, type: "USER_INPUT", content: "work" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high" },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high" },
        ]),
      },
    });
    expect(matched).toMatchObject({ ok: true, timedOut: false, efforts: { high: 2 } });
    expect(existsSync(join(brainRoot, "conv-match"))).toBe(false);

    // 2. Without readEffort, efforts is omitted
    const plain = await runTask({
      prompt: "work",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      env: {
        HOME: fakeHome,
        AGY_RUN_BIN: fakeAgyCli,
        FAKE_CONV_ID: "conv-plain",
        FAKE_TX_JSONL: txJsonl([{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high" }]),
      },
    });
    expect(plain.efforts).toBeUndefined();

    // 3. Mismatched observed effort is reported verbatim
    const mismatched = await runTask({
      prompt: "work",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      readEffort: true,
      env: {
        HOME: fakeHome,
        AGY_RUN_BIN: fakeAgyCli,
        FAKE_CONV_ID: "conv-mismatch",
        FAKE_TX_JSONL: txJsonl([{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-low" }]),
      },
    });
    expect(mismatched).toMatchObject({ ok: true, efforts: { low: 1 } });

    // 4. Missing transcript / no effort recorded -> efforts: null (never fabricated)
    const missing = await runTask({
      prompt: "work",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      readEffort: true,
      env: { HOME: fakeHome, AGY_RUN_BIN: fakeAgyCli, FAKE_CONV_ID: "conv-missing" },
    });
    expect(missing).toMatchObject({ ok: true, efforts: null });

    // 5. Timeout before any assistant turn -> efforts: null; timeout after a turn -> preserves observed efforts
    const timedOutEarly = await runTask({
      prompt: "hang",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      timeoutMs: 1000,
      readEffort: true,
      env: { HOME: fakeHome, AGY_RUN_BIN: fakeAgyCli, FAKE_CONV_ID: "conv-to-early", FAKE_HANG_SECS: "15" },
    });
    expect(timedOutEarly).toMatchObject({ ok: false, timedOut: true, efforts: null });

    const timedOutAfterTurn = await runTask({
      prompt: "hang",
      cwd,
      model: "gemini-4-neon",
      effort: "high",
      timeoutMs: 1000,
      readEffort: true,
      env: {
        HOME: fakeHome,
        AGY_RUN_BIN: fakeAgyCli,
        FAKE_CONV_ID: "conv-to-after",
        FAKE_HANG_SECS: "15",
        FAKE_PARTIAL_TEXT: "working",
        FAKE_TX_JSONL: txJsonl([{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-low" }]),
      },
    });
    expect(timedOutAfterTurn).toMatchObject({ ok: false, timedOut: true, efforts: { low: 1 } });
    expect(existsSync(join(brainRoot, "conv-to-after"))).toBe(false);

    // 6. Failed stream with no assistant turn returns efforts: null; per-assistant fallback skips subagents
    const fakeStreamAgy = join(scratch, "fake-stream-agy");
    writeFileSync(
      fakeStreamAgy,
      `#!/usr/bin/env bun
const mode = process.env.FAKE_STREAM_MODE;
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "gemini-4-neon", tools: [], mcp_servers: [] }));
if (mode === "error-no-turn") {
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom", total_cost_usd: 0, session_id: "s1" }));
} else if (mode === "assistant-fallback") {
  console.log(JSON.stringify({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", role: "assistant", model: "gemini-4-neon-medium", content: [{ type: "text", text: "ok" }] } }));
  console.log(JSON.stringify({ type: "assistant", parent_tool_use_id: "toolu_sub", message: { id: "s1", role: "assistant", model: "gemini-4-neon-low", content: [] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0, session_id: "s1" }));
}
`,
    );
    chmodSync(fakeStreamAgy, 0o755);
    setEnv({ CLAUDE_FACTORY_AGY_BIN: fakeStreamAgy });
    const failedNoTurn = await runTask({ prompt: "x", cwd, effort: "high", readEffort: true, env: { FAKE_STREAM_MODE: "error-no-turn" } });
    expect(failedNoTurn).toMatchObject({ ok: false, efforts: null });
    const fallback = await runTask({ prompt: "x", cwd, effort: "medium", readEffort: true, env: { FAKE_STREAM_MODE: "assistant-fallback" } });
    expect(fallback).toMatchObject({ ok: true, efforts: { medium: 1 } });
  }, RUNNER_TIMEOUT);
});

describe("default binary", () => {
  test("is agy-run, which exists and is executable", () => {
    expect(AGY_RUN.endsWith("gemini/bin/agy-run")).toBe(true);
    expect(statSync(AGY_RUN).mode & 0o111).toBeGreaterThan(0);
  });
});

describe("antigravity brain roots and deduplication", () => {
  test("includes ~/.gemini/antigravity-cli/brain alongside T3 brain roots without duplicates and respects AGY_BRAIN_ROOT", () => {
    const fakeHome = join(scratch, "home");
    const t3BrainA = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "hash-a", "antigravity-acp", "brain");
    const t3BrainB = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "hash-b", "antigravity-acp", "brain");
    const acpBrain = join(fakeHome, ".gemini", "antigravity-cli", "brain");
    mkdirSync(t3BrainA, { recursive: true });
    mkdirSync(acpBrain, { recursive: true });
    mkdirSync(join(fakeHome, ".t3", "userdata", "providers", "antigravity", "hash-b", "antigravity-acp"), { recursive: true });
    // Symlinked duplicate pointing to the same physical brain dir as hash-a.
    symlinkSync(t3BrainA, t3BrainB);

    // Default registry has t3 disabled, so only ~/.gemini/antigravity-cli/brain is returned.
    expect(antigravityBrainRoots({ HOME: fakeHome })).toEqual([acpBrain]);

    // When t3 is opted in via cockpit-paths.local.toml, T3 brain roots are included without duplicates.
    const t3Overlay = join(scratch, "t3-on.local.toml");
    writeFileSync(t3Overlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
    const roots = antigravityBrainRoots({ HOME: fakeHome, COCKPIT_PATHS_LOCAL: t3Overlay });
    expect(roots).toEqual([t3BrainA, acpBrain]);

    // When AGY_BRAIN_ROOT is set, only that root is returned.
    expect(antigravityBrainRoots({ HOME: fakeHome, COCKPIT_PATHS_LOCAL: t3Overlay, AGY_BRAIN_ROOT: "/custom/brain" })).toEqual(["/custom/brain"]);

    // When ~/.gemini/antigravity-cli/brain is absent, only existing opted-in T3 roots are returned.
    rmSync(acpBrain, { recursive: true });
    expect(antigravityBrainRoots({ HOME: fakeHome, COCKPIT_PATHS_LOCAL: t3Overlay })).toEqual([t3BrainA]);
  });

  test("antigravityTranscriptFiles deduplicates across roots by conversation id (keeping newest mtime) and canonical path", () => {
    const root1 = join(scratch, "root1");
    const root2 = join(scratch, "root2");
    const root1Link = join(scratch, "root1-link");
    const writeTx = (root, id, text, mtimeSec) => {
      const dir = join(root, id, ".system_generated", "logs");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "transcript.jsonl");
      writeFileSync(file, JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:00:00Z", content: `<user_request>${text}</user_request>` }) + "\n");
      utimesSync(file, mtimeSec, mtimeSec);
      return file;
    };
    const oldShared = writeTx(root1, "conv-shared", "old copy", 1_700_000_000);
    const newShared = writeTx(root2, "conv-shared", "new copy", 1_700_001_000);
    const uniqueA = writeTx(root1, "conv-a", "only in root1", 1_700_000_500);
    const uniqueB = writeTx(root2, "conv-b", "only in root2", 1_700_002_000);
    // Symlinked directory pointing to conv-a under a different id name -> same canonical file path.
    symlinkSync(join(root1, "conv-a"), join(root2, "conv-a-alias"));
    symlinkSync(root1, root1Link);

    const files = antigravityTranscriptFiles([root1, root2, root1Link, root1]);
    expect(files.map((entry) => entry.id)).toEqual(["conv-b", "conv-shared", "conv-a"]);
    expect(files.find((entry) => entry.id === "conv-shared").file).toBe(newShared);
    expect(files.find((entry) => entry.id === "conv-shared").file).not.toBe(oldShared);
    expect(files.find((entry) => entry.id === "conv-a").file).toBe(uniqueA);
    expect(files.find((entry) => entry.id === "conv-b").file).toBe(uniqueB);

    const sessions = loadAntigravitySessions({ roots: [root1, root2, root1Link] });
    expect(sessions.map((s) => s.id).sort()).toEqual(["conv-a", "conv-b", "conv-shared"]);
    expect(sessions.find((s) => s.id === "conv-shared").prompts[0].text).toBe("new copy");
  });

  test("extracts Antigravity cwd from conversation_summaries.db and falls back to transcript signals", () => {
    const appDir = join(scratch, "antigravity-acp");
    const brain = join(appDir, "brain");
    mkdirSync(appDir, { recursive: true });
    const writeTx = (id, records, fullRecords = null) => {
      const logs = join(brain, id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const file = join(logs, "transcript.jsonl");
      writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      if (fullRecords) writeFileSync(join(logs, "transcript_full.jsonl"), fullRecords.map((r) => JSON.stringify(r)).join("\n") + "\n");
      return file;
    };

    const db = new Database(join(appDir, "conversation_summaries.db"));
    db.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
    db.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["conv-db", JSON.stringify(["file:///Users/test/My%20Repo", "file:///tmp/attachments"])]);
    db.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["conv-auto", JSON.stringify(["file:///private/var/folders/x/T/agy-run-1/empty-work"])]);
    db.close();

    const realRepo = join(scratch, "real-git-repo");
    mkdirSync(join(realRepo, ".git"), { recursive: true });
    mkdirSync(join(realRepo, "src"), { recursive: true });

    const dbFile = writeTx("conv-db", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:00:00Z", content: "<user_request>Hello</user_request>" },
      { type: "SYSTEM_MESSAGE", created_at: "2026-11-24T10:00:01Z", content: '<board agent="t3:ab12" board="dotfiles">\nyou: t3:ab12 antigravity · github.com/syz51/dotfiles · task/dotfiles-826 · doing none (limit 1)\n</board>' },
      { type: "PLANNER_RESPONSE", created_at: "2026-11-24T10:00:02Z", model: "gemini-4-neon-high", content: "Done." },
    ]);
    writeTx("conv-auto", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:01:00Z", content: "<user_request>Judge</user_request>" },
    ]);
    const wtFile = writeTx("conv-worktree", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:02:00Z", content: "<user_request>Check</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:02:01Z",
        model: "gemini-4-neon-high",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/Users/test/.gemini/config/skills/diff-review/SKILL.md") } },
          { name: "read_file", args: { Path: JSON.stringify("/Users/test/.t3/worktrees/.config/task-dotfiles-826-abc/agents/factory/lib/antigravity.js") } },
          { name: "edit_file", args: { Path: JSON.stringify("/Users/test/.t3/worktrees/.config/task-dotfiles-826-abc/SETUP.md"), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:02:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:02:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:02:02Z", content: "ok" },
      { type: "PLANNER_RESPONSE", created_at: "2026-11-24T10:02:03Z", model: "gemini-4-neon-high", content: "Done." },
    ]);
    writeTx("conv-git", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:03:00Z", content: "<user_request>Read</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:03:01Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(join(realRepo, "src", "index.js")) } }],
      },
    ]);
    writeTx("conv-rule", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:04:00Z", content: "<RULE[/Users/test/projects/app/AGENTS.md]>\n<user_request>Hi</user_request>" },
    ]);
    writeTx("conv-none", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:05:00Z", content: "<user_request>Just chat</user_request>" },
    ]);

    const t3Overlay = join(scratch, "t3-on-cwd.local.toml");
    writeFileSync(t3Overlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
    const prevLocal = process.env.COCKPIT_PATHS_LOCAL;
    process.env.COCKPIT_PATHS_LOCAL = t3Overlay;
    try {
      const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
      expect(byId["conv-db"].cwd).toBe("/Users/test/My Repo");
      expect(byId["conv-db"].project).toBe("-Users-test-My-Repo");
      expect(byId["conv-db"].branch).toBe("task/dotfiles-826");
      expect(byId["conv-db"].automation).toBe(false);
      expect(byId["conv-auto"].cwd).toBe("/private/var/folders/x/T/agy-run-1/empty-work");
      expect(byId["conv-auto"].automation).toBe(true);
      expect(byId["conv-worktree"].cwd).toBe("/Users/test/.t3/worktrees/.config/task-dotfiles-826-abc");
      expect(byId["conv-git"].cwd).toBe(realRepo);
      expect(byId["conv-rule"].cwd).toBe("/Users/test/projects/app");
      expect(byId["conv-none"].cwd).toBeNull();
      expect(byId["conv-none"].project).toBe("antigravity");

      // antigravityTurns also extracts cwd from conversation_summaries.db and transcript fallback.
      expect(antigravityTurns(dbFile).cwd).toBe("/Users/test/My Repo");
      expect(antigravityTurns(wtFile).cwd).toBe("/Users/test/.t3/worktrees/.config/task-dotfiles-826-abc");
    } finally {
      if (prevLocal === undefined) delete process.env.COCKPIT_PATHS_LOCAL;
      else process.env.COCKPIT_PATHS_LOCAL = prevLocal;
    }

    // Direct helper edge cases: Command Working Directory, explicit Cwd arg, board worktree, exit_code error.
    expect(extractAntigravityCwd([{ type: "USER_INPUT", content: "Command Working Directory:\n/Users/test/cli-repo\n" }])).toBe("/Users/test/cli-repo");
    expect(extractAntigravityCwd([{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: '"ls"', Cwd: '"/Users/test/explicit"' } }] }])).toBe("/Users/test/explicit");
    expect(extractAntigravityCwd([{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: '"/Users/test/.local/share/agent-board/worktrees/github.com-syz51-vps/run-123/infra/a.yml"' } }] }])).toBe("/Users/test/.local/share/agent-board/worktrees/github.com-syz51-vps/run-123");
    // CWD inference from sed_file, view_file_outline, and view_code_item (including path and target_file keys, skipping noise paths).
    const sedFilePath = join(realRepo, "src", "app.js");
    for (const [tool, key] of [
      ["sed_file", "Path"],
      ["sed_file", "path"],
      ["sed_file", "target_file"],
      ["view_file_outline", "AbsolutePath"],
      ["view_file_outline", "path"],
      ["view_code_item", "AbsolutePath"],
      ["view_code_item", "target_file"],
    ]) {
      expect(
        extractAntigravityCwd([{
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: tool, args: { [key]: JSON.stringify("/Users/test/.gemini/config/skills/diff-review/SKILL.md") } },
            { name: tool, args: { [key]: JSON.stringify(sedFilePath) } },
          ],
        }]),
        `${tool}:${key}`,
      ).toBe(realRepo);
    }
    expect(extractAntigravityCwd([{
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "sed_file", args: { target_file: '"/Users/test/.local/share/agent-board/worktrees/github.com-syz51-dotfiles/run-99/agents/x.js"' } }],
    }])).toBe("/Users/test/.local/share/agent-board/worktrees/github.com-syz51-dotfiles/run-99");
    expect(extractAntigravityBranch([{ type: "SYSTEM_MESSAGE", content: '<board>\nyou: t3:1 antigravity · github.com/o/r · main · doing none\n</board>' }])).toBe("main");
    expect(isAntigravityToolError({ type: "GENERIC", status: "DONE", exit_code: 1, content: "" })).toBe(true);
    expect(isAntigravityToolError({ type: "GENERIC", status: "DONE", exit_code: 0, content: "ok" })).toBe(false);
  });

  test("conversationWorkspaces waits out a concurrent write lock and does not cache degraded or failed fallback reads", async () => {
    // 1. Concurrent exclusive write lock (~250ms in a sibling process): primary open waits via
    // PRAGMA busy_timeout = 5000 and sees the newly committed row instead of falling back to immutable=1.
    const lockAppDir = join(scratch, "antigravity-lock");
    const lockBrain = join(lockAppDir, "brain");
    mkdirSync(lockBrain, { recursive: true });
    const lockDbPath = join(lockAppDir, "conversation_summaries.db");

    const seed = new Database(lockDbPath);
    seed.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
    seed.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["c1", JSON.stringify(["file:///w/initial"])]);
    seed.close();

    const lockScript = [
      'import { Database } from "bun:sqlite";',
      "const db = new Database(process.env.LOCK_DB_PATH);",
      'db.run("BEGIN EXCLUSIVE");',
      `db.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["c2", JSON.stringify(["file:///w/locked"])]);`,
      'process.stdout.write("LOCKED\\n");',
      "Bun.sleepSync(250);",
      'db.run("COMMIT");',
      "db.close();",
    ].join(" ");
    const holder = Bun.spawn([process.execPath, "-e", lockScript], {
      env: { ...process.env, LOCK_DB_PATH: lockDbPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = holder.stdout.getReader();
      const decoder = new TextDecoder();
      let ready = "";
      while (!ready.includes("LOCKED\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        ready += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      expect(ready).toContain("LOCKED\n");

      const workspaces = conversationWorkspaces(lockBrain);
      expect([...workspaces.entries()].sort()).toEqual([
        ["c1", "/w/initial"],
        ["c2", "/w/locked"],
      ]);
      expect(await holder.exited).toBe(0);
    } finally {
      if (holder.exitCode === null) {
        holder.kill();
        await holder.exited;
      }
    }

    // 2. Degraded immutable=1 fallback read (WAL DB in a read-only directory without -shm):
    // primary open cannot create -shm so it falls back to immutable=1 (ignoring -wal); the degraded
    // map must not be cached once the directory becomes writable with unchanged db/-wal stat keys.
    const srcWalDir = join(scratch, "antigravity-wal-src");
    mkdirSync(srcWalDir, { recursive: true });
    const srcWalDb = join(srcWalDir, "conversation_summaries.db");
    const walAppDir = join(scratch, "antigravity-wal-fallback");
    const walBrain = join(walAppDir, "brain");
    mkdirSync(walBrain, { recursive: true });
    const walDbPath = join(walAppDir, "conversation_summaries.db");

    const walWriter = new Database(srcWalDb);
    try {
      walWriter.run("PRAGMA journal_mode = WAL");
      walWriter.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
      walWriter.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["c1", JSON.stringify(["file:///w/checkpointed"])]);
      walWriter.run("PRAGMA wal_checkpoint(TRUNCATE)");
      walWriter.run("PRAGMA wal_autocheckpoint = 0");
      walWriter.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["c2", JSON.stringify(["file:///w/in-wal"])]);
      copyFileSync(srcWalDb, walDbPath);
      copyFileSync(`${srcWalDb}-wal`, `${walDbPath}-wal`);
    } finally {
      walWriter.close();
    }

    chmodSync(walAppDir, 0o555);
    let degraded;
    try {
      degraded = conversationWorkspaces(walBrain);
    } finally {
      chmodSync(walAppDir, 0o755);
    }
    expect([...degraded.entries()]).toEqual([["c1", "/w/checkpointed"]]);

    const recoveredWal = conversationWorkspaces(walBrain);
    expect([...recoveredWal.entries()].sort()).toEqual([
      ["c1", "/w/checkpointed"],
      ["c2", "/w/in-wal"],
    ]);

    // 3. Complete read failure (both primary and immutable=1 fail -> empty map):
    // must not poison workspaceDbCache when the DB becomes readable with unchanged stat key.
    const errAppDir = join(scratch, "antigravity-read-fail");
    const errBrain = join(errAppDir, "brain");
    mkdirSync(errBrain, { recursive: true });
    const errDbPath = join(errAppDir, "conversation_summaries.db");
    const errSeed = new Database(errDbPath);
    errSeed.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
    errSeed.run("INSERT INTO conversation_summaries VALUES (?, ?)", ["c1", JSON.stringify(["file:///w/recovered"])]);
    errSeed.close();

    chmodSync(errDbPath, 0o000);
    let failed;
    try {
      failed = conversationWorkspaces(errBrain);
    } finally {
      chmodSync(errDbPath, 0o644);
    }
    expect([...failed.entries()]).toEqual([]);
    expect([...conversationWorkspaces(errBrain).entries()]).toEqual([["c1", "/w/recovered"]]);

    // Healthy primary reads are still cached while the db/-wal stat keys are unchanged.
    chmodSync(errDbPath, 0o000);
    try {
      expect([...conversationWorkspaces(errBrain).entries()]).toEqual([["c1", "/w/recovered"]]);
    } finally {
      chmodSync(errDbPath, 0o644);
    }
  });

  test("hydrates truncated USER_INPUT and PLANNER_RESPONSE.tool_calls from sibling transcript_full.jsonl without double-parsing JSON strings", () => {
    const brain = join(scratch, "brain-full");
    const logs = join(brain, "conv-trunc", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const compact = [
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-24T10:00:00Z",
        content: "<USER_REQUEST>\n<t3_code_instructions>\n<truncated 500 bytes>\n</USER_SETTINGS_CHANGE>",
        truncated_fields: ["content"],
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:05Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "write_file", args: { Path: '"/repo/settings.json"', Content: '"{\\"fastMode\\": true\n<truncated 50 bytes>' } }],
        truncated_fields: ["tool_calls"],
      },
      { step_index: 2, type: "GENERIC", created_at: "2026-11-24T10:00:06Z", content: "ok" },
    ];
    const full = [
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-24T10:00:00Z",
        content: "<USER_REQUEST>\n<t3_code_instructions>...</t3_code_instructions>\n<user_request>Full untruncated prompt</user_request>\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:05Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "write_file", args: { Path: "/repo/settings.json", Content: '{"fastMode": true}' } }],
      },
      { step_index: 2, type: "GENERIC", created_at: "2026-11-24T10:00:06Z", content: "ok" },
    ];
    writeFileSync(join(logs, "transcript.jsonl"), compact.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(logs, "transcript_full.jsonl"), full.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const [session] = loadAntigravitySessions({ roots: [brain] });
    expect(session.prompts[0].text).toBe("Full untruncated prompt");
    expect(session.cwd).toBe("/repo");
    // Native string content in transcript_full.jsonl stays a string, not JSON.parse'd into an object.
    expect(session.toolCalls[0].input).toEqual({ Path: "/repo/settings.json", Content: '{"fastMode": true}' });
    expect(antigravityTurns(join(logs, "transcript.jsonl")).turns[0].prompt).toBe("Full untruncated prompt");
  });

  test("loadAntigravitySessions extracts non-unlink link_pull_request and link_pull_requests calls into session.prLinks", () => {
    const brain = join(scratch, "brain-pr-links");
    const logs = join(brain, "conv-pr", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-25T09:00:00Z", content: "<user_request>Link PRs</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-25T09:01:00Z",
        model: "gemini-4-neon-high",
        tool_calls: [
          // 1. Deferred T3 proxy: link_pull_request with url in input and output.
          {
            name: "mcp_t3-code_tool_call",
            args: {
              name: JSON.stringify("link_pull_request"),
              arguments: JSON.stringify({ url: "https://github.com/syz51/dotfiles/pull/470" }),
            },
          },
          // 2. Deferred T3 proxy: link_pull_request by repository + number (URL only in long output > OUTPUT_EXCERPT).
          {
            name: "mcp_t3-code_tool_call",
            args: {
              name: JSON.stringify("link_pull_request"),
              arguments: JSON.stringify({ repository: "syz51/dotfiles", number: 471 }),
            },
          },
          // 3. Lazy call_mcp_tool nested tool_call: link_pull_requests (plural; output has repo+numbers, input has urls).
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("t3-code"),
              ToolName: JSON.stringify("tool_call"),
              Arguments: JSON.stringify({
                name: "link_pull_requests",
                arguments: {
                  urls: [
                    "https://github.com/o/r-a/pull/38",
                    "https://github.com/o/r-b/pull/7",
                  ],
                },
              }),
            },
          },
          // 4. Lazy call_mcp_tool direct ToolName: link_pull_request (JSON-stringified Arguments).
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("t3-code"),
              ToolName: JSON.stringify("link_pull_request"),
              Arguments: JSON.stringify(JSON.stringify({ url: "https://github.com/o/r-c/pull/9" })),
            },
          },
          // 5. Direct MCP tool name: link_pull_request and prefixed link_pull_requests.
          {
            name: "link_pull_request",
            args: { url: JSON.stringify("https://github.com/o/r-d/pull/10") },
          },
          {
            name: "mcp_t3-code_link_pull_requests",
            args: { urls: JSON.stringify(["https://github.com/O/R-D/pull/10", "https://github.com/o/r-d/pull/11"]) },
          },
          // 6. Unlink calls (direct, proxy, call_mcp_tool) must be ignored.
          {
            name: "unlink_pull_request",
            args: { url: JSON.stringify("https://github.com/o/r/pull/91") },
          },
          {
            name: "mcp_t3-code_tool_call",
            args: {
              name: JSON.stringify("unlink_pull_request"),
              arguments: JSON.stringify({ url: "https://github.com/o/r/pull/92" }),
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("t3-code"),
              ToolName: JSON.stringify("tool_call"),
              Arguments: JSON.stringify({ name: "unlink_pull_requests", arguments: { urls: ["https://github.com/o/r/pull/93"] } }),
            },
          },
          // 7. Non-link tools mentioning link_pull_request or PR URLs must be ignored.
          {
            name: "mcp_t3-code_tool_search",
            args: { query: JSON.stringify("link_pull_request") },
          },
          {
            name: "run_command",
            args: { CommandLine: JSON.stringify("echo link_pull_request https://github.com/o/r/pull/94") },
          },
          {
            name: "mcp_t3-code_tool_call",
            args: {
              name: JSON.stringify("watch_pull_request"),
              arguments: JSON.stringify({ url: "https://github.com/o/r/pull/95" }),
            },
          },
        ],
      },
      { type: "GENERIC", created_at: "2026-12-25T09:01:01Z", content: 'Created At: ...\n{"host":"github.com","repository":"syz51/dotfiles","number":470,"url":"https://github.com/syz51/dotfiles/pull/470","alreadyLinked":true}' },
      { type: "GENERIC", created_at: "2026-12-25T09:01:02Z", content: `${"a".repeat(1200)}{"host":"github.com","repository":"syz51/dotfiles","number":471,"url":"https://github.com/syz51/dotfiles/pull/471","alreadyLinked":false}${"b".repeat(1200)}` },
      { type: "GENERIC", created_at: "2026-12-25T09:01:03Z", content: 'Created At: ...\n{"linked":[],"alreadyLinked":[{"host":"github.com","repository":"o/r-a","numbers":[38]},{"host":"github.com","repository":"o/r-b","numbers":[7]}],"linkedCount":2}' },
      { type: "GENERIC", created_at: "2026-12-25T09:01:04Z", content: "Encountered error in step execution: MCP tool call timed out" },
      { type: "GENERIC", created_at: "2026-12-25T09:01:05Z", content: "{}" },
      { type: "GENERIC", created_at: "2026-12-25T09:01:06Z", content: "{}" },
      { type: "GENERIC", created_at: "2026-12-25T09:01:07Z", content: '{"url":"https://github.com/o/r/pull/91"}' },
      { type: "GENERIC", created_at: "2026-12-25T09:01:08Z", content: '{"url":"https://github.com/o/r/pull/92"}' },
      { type: "GENERIC", created_at: "2026-12-25T09:01:09Z", content: '{"url":"https://github.com/o/r/pull/93"}' },
      { type: "GENERIC", created_at: "2026-12-25T09:01:10Z", content: '{"tools":[{"name":"link_pull_request"}],"example":"https://github.com/o/r/pull/96"}' },
      { type: "GENERIC", created_at: "2026-12-25T09:01:11Z", content: "https://github.com/o/r/pull/94" },
      { type: "GENERIC", created_at: "2026-12-25T09:01:12Z", content: '{"url":"https://github.com/o/r/pull/95"}' },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");

    const [session] = loadAntigravitySessions({ roots: [brain] });
    expect(session.prLinks).toEqual([
      { url: "https://github.com/syz51/dotfiles/pull/470", number: 470, repository: "syz51/dotfiles", at: "2026-12-25T09:01:00Z" },
      { url: "https://github.com/syz51/dotfiles/pull/471", number: 471, repository: "syz51/dotfiles", at: "2026-12-25T09:01:00Z" },
      { url: "https://github.com/o/r-a/pull/38", number: 38, repository: "o/r-a", at: "2026-12-25T09:01:00Z" },
      { url: "https://github.com/o/r-b/pull/7", number: 7, repository: "o/r-b", at: "2026-12-25T09:01:00Z" },
      { url: "https://github.com/o/r-c/pull/9", number: 9, repository: "o/r-c", at: "2026-12-25T09:01:00Z" },
      { url: "https://github.com/o/r-d/pull/10", number: 10, repository: "o/r-d", at: "2026-12-25T09:01:00Z" },
      { url: "https://github.com/o/r-d/pull/11", number: 11, repository: "o/r-d", at: "2026-12-25T09:01:00Z" },
    ]);
    // Long tool output is still excerpted on session.toolCalls after prLinks extraction.
    expect(session.toolCalls[1].output).toContain("characters omitted");
    // Downstream sessionPrs() picks up every extracted prLink without duplicates.
    expect(sessionPrs(session).map((pr) => pr.key)).toEqual([
      "syz51/dotfiles#470",
      "syz51/dotfiles#471",
      "o/r-a#38",
      "o/r-b#7",
      "o/r-c#9",
      "o/r-d#10",
      "o/r-d#11",
    ]);

    // Direct helper handles long output (> OUTPUT_EXCERPT) and double-underscore proxy names.
    const longOutput = `${"x".repeat(1500)}https://github.com/o/r/pull/500${"y".repeat(1500)}`;
    expect(extractAntigravityPrLinks([
      { name: "mcp__t3-code__tool_call", input: { name: "link_pull_request", arguments: { repository: "o/r", number: 500 } }, output: longOutput, at: "2026-12-25T09:02:00Z" },
      { name: "mcp__t3-code__link_pull_request", input: { url: "https://github.com/O/R/pull/500" }, output: "", at: "2026-12-25T09:03:00Z" },
      { name: "call_mcp_tool", input: { ToolName: "link_pull_requests", Arguments: '{"urls":["https:\\/\\/github.com\\/o\\/r\\/pull\\/501"]}' }, output: "", at: "2026-12-25T09:04:00Z" },
    ])).toEqual([
      { url: "https://github.com/o/r/pull/500", number: 500, repository: "o/r", at: "2026-12-25T09:02:00Z" },
      { url: "https://github.com/o/r/pull/501", number: 501, repository: "o/r", at: "2026-12-25T09:04:00Z" },
    ]);
  });

  test("unwrapUserRequest keeps full prompt when <USER_REQUEST> quotes <user_request> mid-body while unwrapping top-level and T3 envelopes", () => {
    // 1. Managed worker prompt inside <USER_REQUEST> quoting <user_request>...</user_request> and <USER_REQUEST>...</USER_REQUEST>.
    const workerPrompt = [
      "# Worker",
      "",
      "You do one assigned task in your own worktree on a task branch.",
      "Body mentions before <user_request>...</user_request> and <USER_REQUEST>sample</USER_REQUEST> inline.",
    ].join("\n");
    const wrappedWorker = [
      "<USER_REQUEST>",
      workerPrompt,
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-31T22:17:02+08:00.",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "Model changed.",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");
    expect(unwrapUserRequest(wrappedWorker)).toBe(workerPrompt);

    // 2. Top-level <user_request> (bare and nested directly inside <USER_REQUEST>).
    expect(unwrapUserRequest("<user_request>Hello</user_request>")).toBe("Hello");
    expect(unwrapUserRequest("<USER_REQUEST>\n<user_request>\nFix the factory scorer\n</user_request>\n</USER_REQUEST>")).toBe("Fix the factory scorer");

    // 3. T3 <t3_code_instructions> (+ multiple leading instruction blocks, quoted <user_request> inside instructions and body, trailing <runtime_info>).
    const t3Envelope = [
      "<USER_REQUEST>",
      "<t3_code_instructions>",
      "User prompts are wrapped in <user_request>...</user_request>.",
      "</t3_code_instructions>",
      "<t3_code_orchestration_instructions>",
      "Coordinate carefully.",
      "</t3_code_orchestration_instructions>",
      "",
      "<user_request>",
      "Fix how unwrapUserRequest handles <user_request>quoted</user_request> tags",
      "</user_request><runtime_info>Running in T3 Code.</runtime_info>",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "now",
      "</ADDITIONAL_METADATA>",
    ].join("\n");
    expect(unwrapUserRequest(t3Envelope)).toBe("Fix how unwrapUserRequest handles <user_request>quoted</user_request> tags");

    // 4. Leading <RULE[...]> + <user_request> and standalone <instructions> + <user_request>.
    expect(unwrapUserRequest("<RULE[/Users/test/projects/app/AGENTS.md]>\n<user_request>Hi</user_request>")).toBe("Hi");
    expect(unwrapUserRequest("<instructions>Rules</instructions>\n<user_request>Do work</user_request>")).toBe("Do work");

    // 5. Inline or prose-followed <user_request> mentions are not unwrapped.
    expect(unwrapUserRequest("Check why <user_request>foo</user_request> breaks")).toBe("Check why <user_request>foo</user_request> breaks");
    expect(unwrapUserRequest("<USER_REQUEST>\n<user_request>foo</user_request> is how T3 wraps prompts\n</USER_REQUEST>")).toBe(
      "<user_request>foo</user_request> is how T3 wraps prompts",
    );

    // 6. End-to-end through loadAntigravitySessions and antigravityTurns.
    const brain = join(scratch, "brain-unwrap");
    const logs = join(brain, "conv-worker", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const txFile = join(logs, "transcript.jsonl");
    writeFileSync(
      txFile,
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-31T10:00:00Z", content: wrappedWorker }) + "\n",
    );
    const [session] = loadAntigravitySessions({ roots: [brain] });
    expect(session.prompts[0].text).toBe(workerPrompt);
    expect(antigravityTurns(txFile).turns[0].prompt).toBe(workerPrompt);
  });

  test("loadAntigravitySessions reports accurate entrypoints for T3, standalone antigravity-cli, non-T3 ACP, and custom roots", () => {
    const fakeHome = join(scratch, "ep-home");
    const t3Brain = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "hash-1", "antigravity-acp", "brain");
    const customT3Home = join(scratch, "custom-t3");
    const customT3Brain = join(customT3Home, "userdata", "providers", "antigravity", "hash-2", "antigravity-acp", "brain");
    const cliBrain = join(fakeHome, ".gemini", "antigravity-cli", "brain");
    const acpBrain = join(scratch, "standalone-host", "antigravity-acp", "brain");
    const genericBrain = join(scratch, "custom-brain");

    const writeSession = (brainRoot, id, records) => {
      const logs = join(brainRoot, id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    };

    const plainPrompt = { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-25T10:00:00Z", content: "<USER_REQUEST>\nHello\n</USER_REQUEST>" };
    const t3Prompt = { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-25T10:00:00Z", content: "<USER_REQUEST>\n<t3_code_instructions>...</t3_code_instructions>\n<user_request>Hello</user_request>\n</USER_REQUEST>" };

    writeSession(t3Brain, "conv-t3-path", [plainPrompt]);
    writeSession(customT3Brain, "conv-t3-custom-home", [plainPrompt]);
    writeSession(cliBrain, "conv-cli", [plainPrompt]);
    writeSession(cliBrain, "conv-cli-t3-tag", [t3Prompt]);
    writeSession(acpBrain, "conv-acp", [plainPrompt]);
    writeSession(genericBrain, "conv-generic", [plainPrompt]);
    writeSession(genericBrain, "conv-explicit", [{ ...plainPrompt, entrypoint: "orca-acp" }]);

    const t3Overlay = join(scratch, "t3-on-ep.local.toml");
    writeFileSync(t3Overlay, 'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = true\n');
    const sessions = loadAntigravitySessions({
      roots: [t3Brain, customT3Brain, cliBrain, acpBrain, genericBrain],
      env: { T3CODE_HOME: customT3Home, COCKPIT_PATHS_LOCAL: t3Overlay },
    });
    const epById = Object.fromEntries(sessions.map((s) => [s.id, s.entrypoint]));
    expect(epById).toEqual({
      "conv-t3-path": "t3-code",
      "conv-t3-custom-home": "t3-code",
      "conv-cli": "antigravity-cli",
      "conv-cli-t3-tag": "t3-code",
      "conv-acp": "antigravity-acp",
      "conv-generic": "antigravity",
      "conv-explicit": "orca-acp",
    });

    expect(extractAntigravityEntrypoint([plainPrompt], { file: "/Users/me/.gemini/antigravity-cli/brain/c1/.system_generated/logs/transcript.jsonl" })).toBe("antigravity-cli");
    expect(extractAntigravityEntrypoint([plainPrompt], { file: "/opt/host/antigravity-acp/brain/c2/.system_generated/logs/transcript.jsonl" })).toBe("antigravity-acp");
    expect(extractAntigravityEntrypoint([plainPrompt], { file: "/Users/me/.t3/userdata/providers/antigravity/abc/antigravity-acp/brain/c3/.system_generated/logs/transcript.jsonl", env: { COCKPIT_PATHS_LOCAL: t3Overlay } })).toBe("t3-code");
  });

  test("antigravity discovery, CWD inference, noise filtering, and entrypoint derive from cockpit-paths.toml overlay (T3 off, Orca on)", () => {
    const fakeHome = join(scratch, "orca-home");
    const cfgDir = join(fakeHome, ".config", "agents");
    const localDir = join(fakeHome, ".local", "state", "agents");
    const orcaAgyBrain = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "trial-1", "brain");
    const t3Brain = join(fakeHome, ".t3", "userdata", "providers", "antigravity", "h2", "antigravity-acp", "brain");
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(localDir, { recursive: true });
    mkdirSync(orcaAgyBrain, { recursive: true });
    mkdirSync(t3Brain, { recursive: true });

    writeFileSync(
      join(localDir, "cockpit-paths.local.toml"),
      'schema_version = 1\n[[cockpits]]\nid = "t3"\nenabled = false\n[[cockpits]]\nid = "orca"\nenabled = true\n',
    );
    const env = { HOME: fakeHome };
    // T3 is disabled by host overlay, so only real macOS Orca agy-sessions brain roots are discovered.
    expect(antigravityBrainRoots(env)).toEqual([orcaAgyBrain]);

    const agyConvLogs = join(orcaAgyBrain, "conv-orca-agy-1", ".system_generated", "logs");
    mkdirSync(agyConvLogs, { recursive: true });
    const agyRecords = [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-25T10:00:00Z", content: "<user_request>Check Orca agy-sessions</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-25T10:00:05Z",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(join(fakeHome, "Library", "Application Support", "orca", "profiles", "local-default", "active-view.json")) } },
          { name: "read_file", args: { Path: JSON.stringify(join(fakeHome, "orca", "workspaces", "dotfiles", "task-1", "agents", "x.js")) } },
        ],
      },
    ];
    writeFileSync(join(agyConvLogs, "transcript.jsonl"), agyRecords.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const sessions = loadAntigravitySessions({ env });
    expect(sessions).toHaveLength(1);
    const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
    expect(byId["conv-orca-agy-1"].entrypoint).toBe("orca");
    expect(byId["conv-orca-agy-1"].cwd).toBe(join(fakeHome, "orca", "workspaces", "dotfiles", "task-1"));
  });
});

describe("hostId", () => {
  test("prefers explicit env, then board config device, then sanitized hostname", () => {
    const boardHome = join(scratch, "board-home");
    mkdirSync(boardHome, { recursive: true });
    writeFileSync(join(boardHome, "config.toml"), 'server = "https://board"\ndevice = "Workstation-Pro"\n');
    expect(hostId({ CLAUDE_FACTORY_HOST: "Custom_Host.local", BOARD_HOME: boardHome })).toBe("custom-host");
    expect(hostId({ BOARD_HOME: boardHome })).toBe("workstation-pro");
    expect(sanitizeHost("Dev-Laptop.local")).toBe("dev-laptop");
    expect(sanitizeHost("   ")).toBe("local");
  });

  test("resolves BOARD_HOME via expandCockpitPath for blank/whitespace fallback and tilde expansion", () => {
    const fakeHome = join(scratch, "host-home");
    const defaultBoard = join(fakeHome, ".local", "share", "agent-board");
    const customBoard = join(fakeHome, "custom-board");
    mkdirSync(defaultBoard, { recursive: true });
    mkdirSync(customBoard, { recursive: true });
    writeFileSync(join(defaultBoard, "config.toml"), 'device = "Default-Mac"\n');
    writeFileSync(join(customBoard, "config.toml"), 'device = "Custom-Mac"\n');
    writeFileSync(join(fakeHome, "config.toml"), 'device = "Home-Root-Mac"\n');

    expect(hostId({ HOME: fakeHome })).toBe("default-mac");
    expect(hostId({ HOME: fakeHome, BOARD_HOME: "" })).toBe("default-mac");
    expect(hostId({ HOME: fakeHome, BOARD_HOME: "   " })).toBe("default-mac");
    expect(hostId({ HOME: fakeHome, BOARD_HOME: "~/custom-board" })).toBe("custom-mac");
    expect(hostId({ HOME: fakeHome, BOARD_HOME: "  ~/custom-board/  " })).toBe("custom-mac");
    expect(hostId({ HOME: fakeHome, BOARD_HOME: "~" })).toBe("home-root-mac");
  });
});

describe("host snapshots", () => {
  const emptyLoaders = {
    loadClaude: async () => [],
    loadCodex: () => [],
    loadAntigravity: () => [],
  };

  test("buildHostSnapshot deduplicates scores per sessionId keeping latest and latest judged non-error, compatible with mergeRemoteScores", async () => {
    const now = Date.parse("2026-12-30T12:00:00.000Z");
    const scoresPath = join(scratch, "scores.jsonl");
    const rows = [
      // s-det-only: 4 duplicate detector-only rows across rubric bumps and mid-session hash updates -> keeps only latest.
      { sessionId: "s-det-only", transcriptSha: "sha-1", rubricVersion: 14, scoredAt: "2026-12-28T09:00:00.000Z", endedAt: "2026-12-28T08:00:00.000Z", detectors: { r: { verdict: "fail" } }, model: null, dimensions: null, error: null },
      { sessionId: "s-det-only", transcriptSha: "sha-2", rubricVersion: 15, scoredAt: "2026-12-29T09:00:00.000Z", endedAt: "2026-12-29T08:53:18.000Z", detectors: { r: { verdict: "fail" } }, model: null, dimensions: null, error: null },
      { sessionId: "s-det-only", transcriptSha: "sha-2", rubricVersion: 16, scoredAt: "2026-12-29T10:00:00.000Z", endedAt: "2026-12-29T08:53:18.000Z", detectors: { r: { verdict: "pass" } }, model: null, dimensions: null, error: null },
      // Out-of-order older row appended later must not beat newer scoredAt.
      { sessionId: "s-det-only", transcriptSha: "sha-1", rubricVersion: 14, scoredAt: "2026-12-27T09:00:00.000Z", endedAt: "2026-12-27T08:00:00.000Z", detectors: { r: { verdict: "fail" } }, model: null, dimensions: null, error: null },

      // s-upgraded: detector-only then judged upgrade -> keeps only the judged latest record.
      { sessionId: "s-upgraded", transcriptSha: "sha-u1", rubricVersion: 15, scoredAt: "2026-12-28T10:00:00.000Z", endedAt: "2026-12-28T09:30:00.000Z", detectors: {}, model: null, dimensions: null, error: null },
      { sessionId: "s-upgraded", transcriptSha: "sha-u1", rubricVersion: 15, scoredAt: "2026-12-28T11:00:00.000Z", endedAt: "2026-12-28T09:30:00.000Z", detectors: {}, model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "pass", evidence: "ok" } }, error: null },

      // s-judged-then-bumped: older judged (r14), newer judged (r15), intermediate detector-only (r16a), newest detector-only (r16b) -> keeps r15 judged + r16b latest.
      { sessionId: "s-judged-then-bumped", transcriptSha: "sha-b1", rubricVersion: 14, scoredAt: "2026-12-26T10:00:00.000Z", endedAt: "2026-12-26T09:00:00.000Z", detectors: {}, model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "fail", evidence: "old" } }, error: null },
      { sessionId: "s-judged-then-bumped", transcriptSha: "sha-b1", rubricVersion: 15, scoredAt: "2026-12-27T10:00:00.000Z", endedAt: "2026-12-26T09:00:00.000Z", detectors: {}, model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "pass", evidence: "new" } }, error: null },
      { sessionId: "s-judged-then-bumped", transcriptSha: "sha-b1", rubricVersion: 16, scoredAt: "2026-12-28T10:00:00.000Z", endedAt: "2026-12-26T09:00:00.000Z", detectors: { r: { verdict: "fail" } }, model: null, dimensions: null, error: null },
      { sessionId: "s-judged-then-bumped", transcriptSha: "sha-b2", rubricVersion: 16, scoredAt: "2026-12-29T10:00:00.000Z", endedAt: "2026-12-29T09:00:00.000Z", detectors: { r: { verdict: "pass" } }, model: null, dimensions: null, error: null },

      // s-judged-then-errored: valid judged record followed by errored judge attempt (even if dimensions is non-null) -> keeps valid judged + latest errored.
      { sessionId: "s-judged-then-errored", transcriptSha: "sha-e1", rubricVersion: 15, scoredAt: "2026-12-28T12:00:00.000Z", endedAt: "2026-12-28T11:00:00.000Z", detectors: {}, model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "pass", evidence: "ok" } }, error: null },
      { sessionId: "s-judged-then-errored", transcriptSha: "sha-e2", rubricVersion: 16, scoredAt: "2026-12-29T12:00:00.000Z", endedAt: "2026-12-29T11:00:00.000Z", detectors: {}, model: "gemini-4-neon", dimensions: { "scope-creep": { verdict: "fail", evidence: "partial" } }, error: "HTTP 429" },

      // Foreign host and expired (>30d) records stay excluded.
      { sessionId: "s-foreign", host: "other-mac", transcriptSha: "sha-f", rubricVersion: 16, scoredAt: "2026-12-29T10:00:00.000Z", endedAt: "2026-12-29T09:00:00.000Z", detectors: {} },
      { sessionId: "s-old", transcriptSha: "sha-o", rubricVersion: 14, scoredAt: "2026-11-01T10:00:00.000Z", endedAt: "2026-11-01T09:00:00.000Z", detectors: {} },
    ];
    writeFileSync(scoresPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const snapshot = await buildHostSnapshot({
      host: "sunmacbook-air",
      now,
      scoresPath,
      ...emptyLoaders,
    });

    expect(validateSnapshot(snapshot)).toBeNull();
    expect(snapshot.scores.map((r) => [r.sessionId, r.transcriptSha, r.rubricVersion, Boolean(r.dimensions && !r.error), r.error, r.host])).toEqual([
      ["s-det-only", "sha-2", 16, false, null, "sunmacbook-air"],
      ["s-upgraded", "sha-u1", 15, true, null, "sunmacbook-air"],
      ["s-judged-then-bumped", "sha-b1", 15, true, null, "sunmacbook-air"],
      ["s-judged-then-bumped", "sha-b2", 16, false, null, "sunmacbook-air"],
      ["s-judged-then-errored", "sha-e1", 15, true, null, "sunmacbook-air"],
      ["s-judged-then-errored", "sha-e2", 16, false, "HTTP 429", "sunmacbook-air"],
    ]);

    // Compatible with mergeRemoteScores: upgrades an existing detector-only record on the receiver,
    // merges all deduplicated rows cleanly, and skips everything on a repeat merge.
    const remoteScoresPath = join(scratch, "remote-scores.jsonl");
    appendJsonl(remoteScoresPath, {
      sessionId: "s-upgraded",
      host: "sunmacbook-air",
      transcriptSha: "sha-u1",
      rubricVersion: 15,
      scoredAt: "2026-12-28T10:00:00.000Z",
      endedAt: "2026-12-28T09:30:00.000Z",
      detectors: {},
      model: null,
      dimensions: null,
      error: null,
    });
    expect(mergeRemoteScores([snapshot], { localHost: "host-pro", scoresPath: remoteScoresPath })).toEqual({
      added: 6,
      skipped: 0,
      hosts: ["sunmacbook-air"],
    });
    expect(mergeRemoteScores([snapshot], { localHost: "host-pro", scoresPath: remoteScoresPath })).toEqual({
      added: 0,
      skipped: 6,
      hosts: [],
    });

    // Downstream latestBySession on merged remote scores matches latestBySession on the local window.
    const mergedBySession = latestBySession(readJsonl(remoteScoresPath));
    expect(mergedBySession.get("s-upgraded").latestJudged.dimensions["scope-creep"].verdict).toBe("pass");
    expect(mergedBySession.get("s-judged-then-bumped").latest.rubricVersion).toBe(16);
    expect(mergedBySession.get("s-judged-then-bumped").latestJudged.rubricVersion).toBe(15);
    expect(mergedBySession.get("s-judged-then-errored").latest.error).toBe("HTTP 429");
    expect(mergedBySession.get("s-judged-then-errored").latestJudged.transcriptSha).toBe("sha-e1");
  });

  test("publishHostSnapshot writes compact single-line JSON valid under validateSnapshot", async () => {
    const now = Date.parse("2026-12-30T12:00:00.000Z");
    const scoresPath = join(scratch, "compact-scores.jsonl");
    appendJsonl(scoresPath, {
      sessionId: "s1",
      transcriptSha: "sha-1",
      rubricVersion: 16,
      scoredAt: "2026-12-29T10:00:00.000Z",
      endedAt: "2026-12-29T09:00:00.000Z",
      detectors: { "package-runner": { verdict: "pass", hits: [] } },
      model: null,
      dimensions: null,
      error: null,
    });
    const out = join(scratch, "sunmacbook-air.json");
    const { file, target, snapshot } = await publishHostSnapshot({
      host: "sunmacbook-air",
      now,
      upload: false,
      out,
      scoresPath,
      env: { ...process.env, AGENT_FACTORY_STATE: join(scratch, "state") },
      ...emptyLoaders,
    });

    expect(file).toBe(out);
    expect(target).toBeNull();
    const raw = readFileSync(out, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.slice(0, -1)).not.toContain("\n");
    expect(raw).not.toContain("\n  ");
    const parsed = JSON.parse(raw);
    expect(validateSnapshot(parsed)).toBeNull();
    expect(parsed.version).toBe(SNAPSHOT_VERSION);
    expect(parsed).toEqual(snapshot);
  });
});

describe("cli", () => {
  test("prints usage, rejects unknown commands", async () => {
    expect(await main(["--help"])).toBe(0);
    expect(await main([])).toBe(2);
    expect(await main(["nope"])).toBe(2);
  });
});
