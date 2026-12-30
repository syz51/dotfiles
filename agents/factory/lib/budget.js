// Shared quota-aware budget enforcement across all factory commands (score, propose,
// friction, review, bench, and climb). Under quota-billed $0 agy-run sessions, USD caps
// are inert, so every automated loop enforces call, uncached-input token (input +
// cacheWrite, explicitly excluding cacheRead), output token, and wall-clock ceilings
// alongside optional USD limits.
import { resultEvent } from "../../tests/lib/stream.js";

const finiteNonNegative = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

function usageFromRaw(raw) {
  if (!raw || typeof raw !== "object") return null;
  let inputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let seen = false;

  if (raw.input_tokens !== undefined || raw.inputTokens !== undefined || raw.input !== undefined) {
    inputTokens = finiteNonNegative(raw.input_tokens ?? raw.inputTokens ?? raw.input);
    seen = true;
  } else if (raw.promptTokenCount !== undefined) {
    const prompt = finiteNonNegative(raw.promptTokenCount);
    const cached = finiteNonNegative(raw.cachedContentTokenCount ?? 0);
    inputTokens = Math.max(0, prompt - cached);
    cacheReadTokens = cached;
    seen = true;
  }

  if (raw.cache_creation_input_tokens !== undefined || raw.cacheWriteTokens !== undefined || raw.cacheWrite !== undefined) {
    cacheWriteTokens = finiteNonNegative(raw.cache_creation_input_tokens ?? raw.cacheWriteTokens ?? raw.cacheWrite);
    seen = true;
  } else if (raw.cacheWrite5m !== undefined || raw.cacheWrite1h !== undefined) {
    cacheWriteTokens = finiteNonNegative(raw.cacheWrite5m ?? 0) + finiteNonNegative(raw.cacheWrite1h ?? 0);
    seen = true;
  }

  if (raw.cache_read_input_tokens !== undefined || raw.cacheReadTokens !== undefined || raw.cacheRead !== undefined) {
    cacheReadTokens = finiteNonNegative(raw.cache_read_input_tokens ?? raw.cacheReadTokens ?? raw.cacheRead);
    seen = true;
  } else if (raw.cachedContentTokenCount !== undefined && !seen) {
    cacheReadTokens = finiteNonNegative(raw.cachedContentTokenCount);
    seen = true;
  }

  if (raw.output_tokens !== undefined || raw.outputTokens !== undefined || raw.output !== undefined || raw.candidatesTokenCount !== undefined) {
    outputTokens = finiteNonNegative(raw.output_tokens ?? raw.outputTokens ?? raw.output ?? raw.candidatesTokenCount);
    seen = true;
  }

  if (!seen) return null;
  return {
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    uncachedInputTokens: inputTokens + cacheWriteTokens,
    outputTokens,
  };
}

function usageFromEvents(events) {
  if (!Array.isArray(events) || !events.length) return null;
  const results = events.filter((event) => event?.type === "result" && event.usage);
  if (results.length) {
    const total = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 0 };
    for (const event of results) {
      const part = usageFromRaw(event.usage);
      if (!part) continue;
      total.inputTokens += part.inputTokens;
      total.cacheWriteTokens += part.cacheWriteTokens;
      total.cacheReadTokens += part.cacheReadTokens;
      total.uncachedInputTokens += part.uncachedInputTokens;
      total.outputTokens += part.outputTokens;
    }
    return total;
  }
  const byMessage = new Map();
  let unnamed = 0;
  for (const event of events) {
    if (event?.type !== "assistant" || !event.message?.usage) continue;
    const id = event.message.id ?? event.uuid ?? `msg:${unnamed++}`;
    byMessage.set(id, event.message.usage);
  }
  if (!byMessage.size) {
    const final = resultEvent(events);
    return final?.usage ? usageFromRaw(final.usage) : null;
  }
  const total = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 0 };
  for (const raw of byMessage.values()) {
    const part = usageFromRaw(raw);
    if (!part) continue;
    total.inputTokens += part.inputTokens;
    total.cacheWriteTokens += part.cacheWriteTokens;
    total.cacheReadTokens += part.cacheReadTokens;
    total.uncachedInputTokens += part.uncachedInputTokens;
    total.outputTokens += part.outputTokens;
  }
  return total;
}

/**
 * Extracts normalized token usage from a raw usage object, a `{ usage, events }` call
 * result/error, or an events array. `uncachedInputTokens` is strictly
 * `inputTokens + cacheWriteTokens` (excluding `cacheReadTokens`).
 */
export function extractUsage(source) {
  const zero = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, uncachedInputTokens: 0, outputTokens: 0 };
  if (!source) return zero;
  if (Array.isArray(source)) return usageFromEvents(source) ?? zero;
  if (typeof source !== "object") return zero;
  if (source.usage) {
    const parsed = usageFromRaw(source.usage);
    if (parsed) return parsed;
  }
  if (Array.isArray(source.events)) {
    const fromEvents = usageFromEvents(source.events);
    if (fromEvents) return fromEvents;
  }
  return usageFromRaw(source) ?? zero;
}

function normalizeLimit(value, name, { integer = false } = {}) {
  if (value === undefined || value === null || value === "" || value === Infinity) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isInteger(parsed))) {
    throw new Error(`${name} must be a non-negative ${integer ? "whole " : ""}number, got ${value}`);
  }
  return parsed;
}

export function normalizeBudgetLimits(limits = {}) {
  return {
    maxCalls: normalizeLimit(limits.maxCalls, "maxCalls", { integer: true }),
    maxUncachedInputTokens: normalizeLimit(limits.maxUncachedInputTokens, "maxUncachedInputTokens", { integer: true }),
    maxOutputTokens: normalizeLimit(limits.maxOutputTokens, "maxOutputTokens", { integer: true }),
    maxWallMs: normalizeLimit(limits.maxWallMs, "maxWallMs", { integer: true }),
    maxUsd: normalizeLimit(limits.maxUsd ?? limits.maxTotalUsd, "maxUsd"),
  };
}

export const BUDGET_OPTION_DEFS = {
  "max-calls": { type: "string" },
  "max-uncached-input-tokens": { type: "string" },
  "max-output-tokens": { type: "string" },
  "max-wall-ms": { type: "string" },
};

export function parseBudgetOptions(values, defaults = {}) {
  const pick = (flag, key) => (values[flag] !== undefined ? values[flag] : defaults[key]);
  return normalizeBudgetLimits({
    maxCalls: pick("max-calls", "maxCalls"),
    maxUncachedInputTokens: pick("max-uncached-input-tokens", "maxUncachedInputTokens"),
    maxOutputTokens: pick("max-output-tokens", "maxOutputTokens"),
    maxWallMs: pick("max-wall-ms", "maxWallMs"),
    maxUsd: defaults.maxUsd ?? defaults.maxTotalUsd,
  });
}

export function formatBudgetSummary(snapshot) {
  const parts = [
    `${snapshot.calls} call${snapshot.calls === 1 ? "" : "s"}`,
    `${snapshot.uncachedInputTokens} uncached in`,
  ];
  if (snapshot.cacheReadTokens > 0) parts.push(`${snapshot.cacheReadTokens} cached in`);
  parts.push(`${snapshot.outputTokens} out`);
  parts.push(`${(snapshot.elapsedMs / 1000).toFixed(1)}s`);
  if (typeof snapshot.usd === "number" && snapshot.usd > 0) parts.push(`$${snapshot.usd.toFixed(2)}`);
  return parts.join(", ");
}

/**
 * Tracks call count, uncached input tokens (input + cacheWrite, excluding cacheRead),
 * output tokens, elapsed wall time, and USD spend against configurable ceilings.
 */
export function createBudget(rawLimits = {}, { now = Date.now, startedAt } = {}) {
  const limits = normalizeBudgetLimits(rawLimits);
  const startMs = startedAt ?? now();
  const totals = {
    calls: 0,
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    usd: 0,
  };
  const reserved = { calls: 0, usd: 0 };

  const elapsedMs = (at = now()) => Math.max(0, at - startMs);

  const check = ({ nextCalls = 1, nextUsd = 0, at = now() } = {}) => {
    const exceeded = [];
    if (limits.maxCalls !== null && totals.calls + reserved.calls + nextCalls > limits.maxCalls) {
      exceeded.push({
        kind: "maxCalls",
        current: totals.calls + reserved.calls,
        projected: totals.calls + reserved.calls + nextCalls,
        limit: limits.maxCalls,
        message: `maxCalls (${totals.calls + reserved.calls} + ${nextCalls} > ${limits.maxCalls})`,
      });
    }
    if (limits.maxUncachedInputTokens !== null && totals.uncachedInputTokens >= limits.maxUncachedInputTokens) {
      exceeded.push({
        kind: "maxUncachedInputTokens",
        current: totals.uncachedInputTokens,
        projected: totals.uncachedInputTokens,
        limit: limits.maxUncachedInputTokens,
        message: `maxUncachedInputTokens (${totals.uncachedInputTokens}/${limits.maxUncachedInputTokens})`,
      });
    }
    if (limits.maxOutputTokens !== null && totals.outputTokens >= limits.maxOutputTokens) {
      exceeded.push({
        kind: "maxOutputTokens",
        current: totals.outputTokens,
        projected: totals.outputTokens,
        limit: limits.maxOutputTokens,
        message: `maxOutputTokens (${totals.outputTokens}/${limits.maxOutputTokens})`,
      });
    }
    const elapsed = elapsedMs(at);
    if (limits.maxWallMs !== null && elapsed >= limits.maxWallMs) {
      exceeded.push({
        kind: "maxWallMs",
        current: elapsed,
        projected: elapsed,
        limit: limits.maxWallMs,
        message: `maxWallMs (${elapsed}ms/${limits.maxWallMs}ms)`,
      });
    }
    if (limits.maxUsd !== null && totals.usd + reserved.usd + nextUsd > limits.maxUsd + 1e-9) {
      exceeded.push({
        kind: "maxUsd",
        current: totals.usd + reserved.usd,
        projected: totals.usd + reserved.usd + nextUsd,
        limit: limits.maxUsd,
        message: `maxUsd ($${(totals.usd + reserved.usd + nextUsd).toFixed(2)} > $${limits.maxUsd.toFixed(2)})`,
      });
    }
    return {
      ok: exceeded.length === 0,
      exceeded,
      reason: exceeded.length ? exceeded.map((item) => item.message).join("; ") : null,
    };
  };

  const reserve = ({ calls = 1, usd = 0 } = {}) => {
    reserved.calls += finiteNonNegative(calls);
    reserved.usd += finiteNonNegative(usd);
  };

  const release = ({ calls = 1, usd = 0 } = {}) => {
    reserved.calls = Math.max(0, reserved.calls - finiteNonNegative(calls));
    reserved.usd = Math.max(0, reserved.usd - finiteNonNegative(usd));
  };

  const record = ({ calls = 1, usage = null, events = null, usd = 0 } = {}) => {
    const parsed = extractUsage(usage ? { usage } : events ? { events } : null);
    totals.calls += finiteNonNegative(calls);
    totals.inputTokens += parsed.inputTokens;
    totals.cacheWriteTokens += parsed.cacheWriteTokens;
    totals.cacheReadTokens += parsed.cacheReadTokens;
    totals.uncachedInputTokens += parsed.uncachedInputTokens;
    totals.outputTokens += parsed.outputTokens;
    totals.usd += finiteNonNegative(usd);
    return parsed;
  };

  const snapshot = (at = now()) => ({
    ...totals,
    reservedCalls: reserved.calls,
    reservedUsd: reserved.usd,
    elapsedMs: elapsedMs(at),
    limits: { ...limits },
  });

  const format = (at = now()) => formatBudgetSummary(snapshot(at));

  return { limits, totals, reserved, elapsedMs, check, reserve, release, record, snapshot, format };
}
