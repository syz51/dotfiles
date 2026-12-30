// Runs the Claude Code CLI for the factory: restricted judge calls with structured output,
// and task sessions for benchmarks and proposals. CLAUDE_FACTORY_BIN replaces `claude`
// (tests point it at a fake). Every call is bounded by a budget and a deadline and is
// not saved as a session, or its transcript is deleted when the call ends, so the
// factory's own calls never get scored or captured.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildAgyPolicy } from "../../../gemini/bin/agy-run-policy.js";
import { AGY_TIMEOUT_EXIT_CODE } from "../../../gemini/bin/agy-run.js";
import { projectName } from "../../tests/lib/cleanup.js";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { completed, cost, parseStream, partialEvents, resultEvent, retryRefused } from "../../tests/lib/stream.js";
import { projectsRoot, readRecords } from "./transcripts.js";

export const STRUCTURED_TOOL = "StructuredOutput";
// By default the standalone Antigravity CLI runner (agy-run via ~/.local/bin/agy with Gemini 4 Neon).
// Falls back to CLAUDE_FACTORY_BIN only when explicitly overridden (e.g. unit tests).
export const AGY_RUN = join(import.meta.dir, "..", "..", "..", "gemini", "bin", "agy-run");
export const agyBin = () => process.env.CLAUDE_FACTORY_AGY_BIN || AGY_RUN;
export const claudeBin = () => process.env.CLAUDE_FACTORY_BIN || "claude";
export const useAntigravity = () =>
  !process.env.CLAUDE_FACTORY_BIN && process.env.CLAUDE_FACTORY_PROVIDER !== "claude" && existsSync(agyBin());

function agyEffortFor(model, effort) {
  if (typeof model === "string" && /haiku/i.test(model) && (!effort || effort === "medium")) return "low";
  return effort || "low";
}

const quietEnv = (overrides = {}) => childEnv(process.env, {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  ...overrides,
});

// A failed call. costUSD is what its stream reported, an explicit override (e.g. 0 for
// $0 Antigravity runs), or null when it never reported a result on a billed CLI.
export class ClaudeCallError extends Error {
  constructor(message, { events = [], stderr = "", code = null, costUSD, provider = null, usage } = {}) {
    super(message);
    this.name = "ClaudeCallError";
    const final = resultEvent(events);
    const resolvedCost = costUSD !== undefined ? costUSD : (final?.total_cost_usd ?? null);
    const resolvedUsage = usage !== undefined ? usage : (final?.usage ?? null);
    Object.assign(this, {
      events,
      stderr,
      code,
      costUSD: resolvedCost,
      ...(resolvedUsage ? { usage: resolvedUsage } : {}),
      ...(provider ? { provider } : {}),
    });
  }
}

// Events of a run's stdout; a run with no parseable stream fails with its exit status.
function eventsOf(result, what, { costUSD, provider } = {}) {
  try {
    return parseStream(result.stdout);
  } catch (error) {
    throw new ClaudeCallError(`${what}: ${error.message} (exit ${result.code})`, {
      stderr: result.stderr.slice(-2000),
      code: result.code,
      ...(costUSD !== undefined ? { costUSD } : {}),
      ...(provider ? { provider } : {}),
    });
  }
}

function assertJudgeClean(events, { costUSD, provider } = {}) {
  for (const event of events) {
    if (event.type === "system" && event.subtype === "init"
      && ((event.tools ?? []).some((tool) => tool !== STRUCTURED_TOOL) || (event.mcp_servers ?? []).length))
      throw new ClaudeCallError("Judge session exposed tools or MCP servers", {
        events,
        ...(costUSD !== undefined ? { costUSD } : {}),
        ...(provider ? { provider } : {}),
      });
    if (event.type === "assistant" && (event.message?.content ?? []).some((block) => block.type === "tool_use" && block.name !== STRUCTURED_TOOL))
      throw new ClaudeCallError("Judge session used a tool", {
        events,
        ...(costUSD !== undefined ? { costUSD } : {}),
        ...(provider ? { provider } : {}),
      });
  }
}

// A tool-less call that must answer with JSON matching schema. No settings, CLAUDE.md,
// MCP servers, skills or slash commands load; a session that exposes or uses any tool
// other than the structured-output one fails closed. system holds instructions that stay
// the same from call to call. They replace Claude Code's default system prompt, which is
// written for coding sessions with tools, and keep its short identity line, which
// appending would turn into "You are Claude Code". Passed from a file, so their size is
// not bound by argv limits, they fall inside the prefix Claude Code caches, and a run of
// judge calls reads them from the cache. prompt, the part that changes per call, goes on
// stdin. content replaces prompt when the call needs images: Messages API content blocks
// (text, and image with a base64 source), sent as one stream-json user message.
export async function judge({ prompt, content, system, schema, model, effort = "medium", budgetUsd = 0.5, timeoutMs = 240_000 }) {
  const cwd = mkdtempSync(join(tmpdir(), "claude-factory-judge-"));
  try {
    if (useAntigravity()) {
      const argv = [
        agyBin(),
        "--no-tools",
        "--no-session-persistence",
        "--model", model || "gemini-4-neon",
        "--effort", agyEffortFor(model, effort),
        "--output-format", "stream-json",
        "--json-schema", JSON.stringify(schema),
        "--timeout", String(timeoutMs),
      ];
      if (system) {
        const file = join(cwd, "judge-system.md");
        writeFileSync(file, system);
        argv.push("--system-file", file);
      }
      if (content) argv.push("--content-json", "-");
      const input = content ? JSON.stringify(content) : prompt;
      let result;
      try {
        result = await runProcess(argv, { cwd, env: quietEnv(), timeout: timeoutMs + 15_000, input });
      } catch (error) {
        const events = partialEvents(error.stdout);
        throw new ClaudeCallError(`Judge call did not finish: ${error.message}`, {
          events,
          stderr: (error.stderr ?? "").slice(-2000),
          costUSD: resultEvent(events)?.total_cost_usd ?? 0,
          provider: "antigravity",
        });
      }
      if (result.code === AGY_TIMEOUT_EXIT_CODE) {
        const events = partialEvents(result.stdout);
        throw new ClaudeCallError(`Judge call did not finish: agy-run timed out after ${timeoutMs} ms`, {
          events,
          stderr: result.stderr.slice(-2000),
          code: result.code,
          costUSD: resultEvent(events)?.total_cost_usd ?? 0,
          provider: "antigravity",
        });
      }
      const events = eventsOf(result, "Judge call", { costUSD: 0, provider: "antigravity" });
      assertJudgeClean(events, { costUSD: 0, provider: "antigravity" });
      const final = resultEvent(events);
      if (!completed(events) || !final.structured_output || typeof final.structured_output !== "object")
        throw new ClaudeCallError(`Judge call failed: ${final?.subtype ?? "no result"}`, {
          events,
          stderr: result.stderr.slice(-2000),
          code: result.code,
          costUSD: final?.total_cost_usd ?? 0,
          provider: "antigravity",
        });
      return { output: final.structured_output, costUSD: final?.total_cost_usd ?? 0, events, ...(final?.usage ? { usage: final.usage } : {}) };
    }
    const argv = [claudeBin(), "--print", "--setting-sources", "", "--tools", "", "--strict-mcp-config",
      "--disable-slash-commands", "--no-session-persistence", "--model", model, "--effort", effort,
      "--max-budget-usd", String(budgetUsd), "--output-format", "stream-json", "--verbose",
      "--json-schema", JSON.stringify(schema)];
    if (content) argv.push("--input-format", "stream-json");
    const input = content ? `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n` : prompt;
    if (system) {
      const file = join(cwd, "judge-system.md");
      writeFileSync(file, system);
      argv.push("--system-prompt-file", file);
    }
    // A call the API refused for credit or the key before it did anything runs once more,
    // on the subscription.
    const { result, events, refused } = await retryRefused(async (timeout, { subscription }) => {
      const env = quietEnv(subscription ? { API_FIRST_SUBSCRIPTION: "1" } : {});
      let result;
      try {
        result = await runProcess(argv, { cwd, env, timeout, input });
      } catch (error) {
        // A deadline, the output bound or a spawn failure: one failed call, not a crash of
        // the caller's loop. The partial stream may still say what it cost.
        const events = partialEvents(error.stdout);
        throw new ClaudeCallError(`Judge call did not finish: ${error.message}`, { events, stderr: (error.stderr ?? "").slice(-2000) });
      }
      const events = eventsOf(result, "Judge call");
      return { result, events };
    }, timeoutMs);
    const spentUSD = refused ? cost(refused.events) : 0;
    assertJudgeClean(events);
    const final = resultEvent(events);
    const costUSD = spentUSD + (final?.total_cost_usd ?? 0);
    if (!completed(events) || !final.structured_output || typeof final.structured_output !== "object")
      throw new ClaudeCallError(`Judge call failed: ${final?.subtype ?? "no result"}${final?.api_error_status ? ` (HTTP ${final.api_error_status})` : ""}`, { events, code: result.code });
    return { output: final.structured_output, costUSD, events, ...(final?.usage ? { usage: final.usage } : {}) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Messages per effort in a transcript's main thread; Claude Code writes one record per
// content block, so each message counts once.
function transcriptEfforts(file) {
  const byMessage = new Map();
  for (const record of readRecords(file).records)
    if (record.type === "assistant" && !record.isSidechain && typeof record.effort === "string")
      byMessage.set(record.message?.id ?? record.uuid, record.effort);
  const counts = {};
  for (const effort of byMessage.values()) counts[effort] = (counts[effort] ?? 0) + 1;
  return counts;
}

const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max)$/i;

function sanitizeEfforts(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const counts = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== "string" || !key.trim()) continue;
    const count = Number(value);
    if (Number.isInteger(count) && count > 0) {
      const name = key.trim().toLowerCase();
      counts[name] = (counts[name] ?? 0) + count;
    }
  }
  return Object.keys(counts).length ? counts : null;
}

// Observed main-thread efforts reported in a stream-json event sequence (e.g. emitted
// by agy-run from Antigravity's transcript before cleanup). Returns null when no effort
// was observed so failed, timed-out-before-turn, or unverified runs never fabricate effort.
function streamEfforts(events) {
  const final = resultEvent(events);
  const fromFinal = sanitizeEfforts(final?.efforts);
  if (fromFinal) return fromFinal;

  for (const event of events) {
    if (event?.type === "system" && event.subtype === "init") {
      const fromInit = sanitizeEfforts(event.efforts);
      if (fromInit) return fromInit;
    }
  }

  const byMessage = new Map();
  let unnamed = 0;
  for (const event of events) {
    if (event?.type !== "assistant" || event.parent_tool_use_id) continue;
    const explicit = typeof event.effort === "string" && event.effort.trim()
      ? event.effort.trim().toLowerCase()
      : null;
    const fromModel = !explicit && typeof event.message?.model === "string"
      ? EFFORT_SUFFIX.exec(event.message.model.trim())?.[1]?.toLowerCase() ?? null
      : null;
    const effort = explicit ?? fromModel;
    if (!effort) continue;
    const id = event.message?.id ?? event.uuid ?? `idx:${unnamed++}`;
    byMessage.set(id, effort);
  }
  if (byMessage.size) {
    const counts = {};
    for (const effort of byMessage.values()) counts[effort] = (counts[effort] ?? 0) + 1;
    return counts;
  }

  return null;
}

// A task session in cwd with the user's configuration. agent runs the session as that
// agent; settings is a path or JSON string passed to --settings; tools limits the
// built-in tools; strictMcp loads no MCP servers (--strict-mcp-config with no
// --mcp-config), as the user's servers would add tools that --tools does not limit.
// readEffort lets the session save its transcript, the only place Claude Code records
// the effort each request ran at (the stream does not), reads it and deletes it;
// efforts then counts the main thread's messages per effort, or is null when no
// transcript was found. schema makes the session end with JSON matching it, returned as
// output (null when the session gave none). Returns the stream whether or not the task
// succeeded; a session past timeoutMs is killed and returns what it streamed, with timedOut set.
export async function runTask({
  prompt, system, cwd, model, effort, agent, settings, tools, schema, budgetUsd = 2, timeoutMs = 900_000,
  permissionMode = "bypassPermissions", env = {}, addDirs = [], strictMcp = false, readEffort = false,
}) {
  const systemDir = system ? mkdtempSync(join(tmpdir(), "claude-factory-system-")) : null;
  const systemFile = systemDir ? join(systemDir, "system.md") : null;
  if (systemFile) writeFileSync(systemFile, system);
  try {
    if (useAntigravity()) {
      if (agent) {
        throw new ClaudeCallError(`Antigravity runner does not support agent "${agent}"`);
      }
      const noTools = Array.isArray(tools) && tools.length === 0;
      try {
        buildAgyPolicy({
          cwd,
          noTools,
          fullAccess: permissionMode === "bypassPermissions" && !noTools,
          permissionMode,
          tools,
          settings,
          strictMcp,
          addDirs,
        });
      } catch (error) {
        throw new ClaudeCallError(`Antigravity runner cannot enforce requested restrictions: ${error.message}`);
      }
      const argv = [
        agyBin(),
        "--cwd", cwd,
        "--no-session-persistence",
        "--model", model || "gemini-4-neon",
        "--effort", agyEffortFor(model, effort || "high"),
        "--output-format", "stream-json",
        "--timeout", String(timeoutMs),
      ];
      if (systemFile) argv.push("--system-file", systemFile);
      if (noTools) {
        argv.push("--no-tools", "--tools", "");
      } else {
        if (permissionMode === "bypassPermissions") argv.push("--full-access");
        else argv.push("--permission-mode", permissionMode);
        if (Array.isArray(tools)) argv.push("--tools", tools.join(","));
      }
      if (strictMcp) argv.push("--strict-mcp-config");
      if (settings) argv.push("--settings", settings);
      for (const dir of addDirs) argv.push("--add-dir", dir);
      if (schema) argv.push("--json-schema", JSON.stringify(schema));
      let result;
      let timedOut = false;
      try {
        result = await runProcess(argv, { cwd, env: quietEnv(env), timeout: timeoutMs + 15_000, input: prompt });
      } catch (error) {
        if (!/^Process timeout/.test(error.message ?? "")) throw error;
        timedOut = true;
        result = { code: null, stdout: error.stdout ?? "", stderr: error.stderr ?? "", durationMs: timeoutMs };
      }
      if (result.code === AGY_TIMEOUT_EXIT_CODE) timedOut = true;
      const events = timedOut ? partialEvents(result.stdout) : eventsOf(result, "Task run", { costUSD: 0, provider: "antigravity" });
      const final = resultEvent(events);
      return {
        events,
        ...(readEffort ? { efforts: streamEfforts(events) } : {}),
        ok: !timedOut && completed(events),
        timedOut,
        finalText: typeof final?.result === "string" ? final.result : "",
        ...(schema ? { output: final?.structured_output && typeof final.structured_output === "object" ? final.structured_output : null } : {}),
        costUSD: final?.total_cost_usd ?? 0,
        ...(final?.usage ? { usage: final.usage } : {}),
        turns: final?.num_turns ?? (timedOut ? null : 1),
        durationMs: result.durationMs ?? 0,
        code: result.code,
        stderr: result.stderr.slice(-2000),
      };
    }
    const argv = [claudeBin(), "--print", ...(readEffort ? [] : ["--no-session-persistence"]), "--output-format", "stream-json", "--verbose",
      "--permission-mode", permissionMode, "--max-budget-usd", String(budgetUsd)];
    if (systemFile) argv.push("--append-system-prompt-file", systemFile);
    if (schema) argv.push("--json-schema", JSON.stringify(schema));
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    if (agent) argv.push("--agent", agent);
    if (settings) argv.push("--settings", settings);
    if (tools) argv.push("--tools", tools.join(","));
    if (strictMcp) argv.push("--strict-mcp-config");
    // Extra folders the file tools may use; a sandbox profile's allowWrite covers Bash only.
    for (const dir of addDirs) argv.push("--add-dir", dir);
    // Each attempt's transcript, known before it starts, so a failed or killed session's
    // is removed too.
    const transcripts = [];
    let run;
    let efforts = null;
    try {
      run = await retryRefused(async (timeout, { subscription }) => {
        const attemptEnv = quietEnv(subscription ? { ...env, API_FIRST_SUBSCRIPTION: "1" } : env);
        const attemptArgv = [...argv];
        if (readEffort) {
          const id = randomUUID();
          attemptArgv.push("--session-id", id);
          transcripts.push(join(projectsRoot(attemptEnv), projectName(realpathSync(cwd)), id));
        }
        let result;
        try {
          result = await runProcess(attemptArgv, { cwd, env: attemptEnv, timeout, input: prompt });
        } catch (error) {
          // Running out of time is the task's outcome, not a failed call: the stream so far.
          if (!/^Process timeout/.test(error.message ?? "")) throw error;
          const stdout = error.stdout ?? "";
          const events = partialEvents(stdout);
          return { result: { code: null, stdout, stderr: error.stderr ?? "", durationMs: timeout }, events, timedOut: true };
        }
        const events = eventsOf(result, "Task run");
        return { result, events };
      }, timeoutMs);
    } finally {
      try {
        const last = transcripts.at(-1);
        if (last && existsSync(`${last}.jsonl`)) efforts = transcriptEfforts(`${last}.jsonl`);
      } finally {
        // The transcript, the folder of its subagents, and the project folder when no other
        // session is in it.
        for (const base of transcripts) {
          rmSync(`${base}.jsonl`, { force: true });
          rmSync(base, { recursive: true, force: true });
          try {
            rmdirSync(dirname(base));
          } catch (error) {
            if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
          }
        }
      }
    }
    const { result, events, refused, timedOut = false } = run;
    const final = resultEvent(events);
    return {
      events,
      ...(readEffort ? { efforts } : {}),
      ok: !timedOut && completed(events),
      timedOut,
      finalText: typeof final?.result === "string" ? final.result : "",
      ...(schema ? { output: final?.structured_output && typeof final.structured_output === "object" ? final.structured_output : null } : {}),
      costUSD: (refused ? cost(refused.events) : 0) + (final?.total_cost_usd ?? 0),
      ...(final?.usage ? { usage: final.usage } : {}),
      turns: final?.num_turns ?? null,
      durationMs: result.durationMs + (refused?.result.durationMs ?? 0),
      code: result.code,
      stderr: result.stderr.slice(-2000),
    };
  } finally {
    if (systemDir) rmSync(systemDir, { recursive: true, force: true });
  }
}
