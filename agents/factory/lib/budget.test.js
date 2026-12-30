import { describe, expect, test } from "bun:test";
import { createBudget, extractUsage, formatBudgetSummary, normalizeBudgetLimits, parseBudgetOptions } from "./budget.js";

describe("extractUsage", () => {
  test("computes uncachedInputTokens = input + cacheWrite and excludes cacheRead", () => {
    const usage = extractUsage({
      input_tokens: 1200,
      cache_creation_input_tokens: 800,
      cache_read_input_tokens: 500_000,
      output_tokens: 350,
    });
    expect(usage).toEqual({
      inputTokens: 1200,
      cacheWriteTokens: 800,
      cacheReadTokens: 500_000,
      uncachedInputTokens: 2000,
      outputTokens: 350,
    });
  });

  test("handles Gemini promptTokenCount minus cachedContentTokenCount", () => {
    const usage = extractUsage({
      promptTokenCount: 100_000,
      cachedContentTokenCount: 95_000,
      candidatesTokenCount: 400,
    });
    expect(usage).toEqual({
      inputTokens: 5_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 95_000,
      uncachedInputTokens: 5_000,
      outputTokens: 400,
    });
  });

  test("extracts usage from stream-json result and assistant events", () => {
    const fromResult = extractUsage({
      events: [
        { type: "result", subtype: "success", usage: { input_tokens: 50, cache_creation_input_tokens: 25, cache_read_input_tokens: 9000, output_tokens: 10 } },
      ],
    });
    expect(fromResult).toEqual({
      inputTokens: 50,
      cacheWriteTokens: 25,
      cacheReadTokens: 9000,
      uncachedInputTokens: 75,
      outputTokens: 10,
    });

    const fromAssistants = extractUsage([
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 30, cache_creation_input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 5 } } },
      // Duplicate message id is deduplicated
      { type: "assistant", message: { id: "m1", usage: { input_tokens: 30, cache_creation_input_tokens: 10, cache_read_input_tokens: 200, output_tokens: 5 } } },
      { type: "assistant", message: { id: "m2", usage: { input_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 300, output_tokens: 15 } } },
    ]);
    expect(fromAssistants).toEqual({
      inputTokens: 70,
      cacheWriteTokens: 10,
      cacheReadTokens: 500,
      uncachedInputTokens: 80,
      outputTokens: 20,
    });
  });
});

describe("createBudget", () => {
  test("enforces maxCalls, maxUncachedInputTokens (excluding cacheRead), maxOutputTokens, maxWallMs, and maxUsd", () => {
    let clock = 1_000_000;
    const budget = createBudget(
      { maxCalls: 3, maxUncachedInputTokens: 5000, maxOutputTokens: 1000, maxWallMs: 60_000, maxUsd: 1 },
      { now: () => clock },
    );

    expect(budget.check().ok).toBe(true);

    // Massive cacheRead must NOT trip maxUncachedInputTokens!
    budget.record({
      calls: 1,
      usd: 0,
      usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 10_000_000, output_tokens: 200 },
    });
    expect(budget.totals.uncachedInputTokens).toBe(1500);
    expect(budget.totals.cacheReadTokens).toBe(10_000_000);
    expect(budget.check().ok).toBe(true);

    // Second call pushes uncachedInputTokens to 5000 -> trips maxUncachedInputTokens
    budget.record({
      calls: 1,
      usd: 0,
      usage: { input_tokens: 2500, cache_creation_input_tokens: 1000, cache_read_input_tokens: 50_000, output_tokens: 200 },
    });
    const uncachedCheck = budget.check();
    expect(uncachedCheck.ok).toBe(false);
    expect(uncachedCheck.exceeded.map((e) => e.kind)).toEqual(["maxUncachedInputTokens"]);

    // Output token limit check
    const outBudget = createBudget({ maxOutputTokens: 500 }, { now: () => clock });
    outBudget.record({ calls: 1, usage: { input_tokens: 10, output_tokens: 500 } });
    expect(outBudget.check().exceeded.map((e) => e.kind)).toEqual(["maxOutputTokens"]);

    // Wall time limit check
    const wallBudget = createBudget({ maxWallMs: 5_000 }, { now: () => clock });
    expect(wallBudget.check().ok).toBe(true);
    clock += 5_000;
    expect(wallBudget.check().exceeded.map((e) => e.kind)).toEqual(["maxWallMs"]);

    // Call limit with reservation (for parallel matrix)
    const callBudget = createBudget({ maxCalls: 2 }, { now: () => clock });
    callBudget.reserve({ calls: 1 });
    expect(callBudget.check({ nextCalls: 1 }).ok).toBe(true);
    callBudget.reserve({ calls: 1 });
    expect(callBudget.check({ nextCalls: 1 }).exceeded.map((e) => e.kind)).toEqual(["maxCalls"]);
    callBudget.release({ calls: 1 });
    expect(callBudget.check({ nextCalls: 1 }).ok).toBe(true);
  });

  test("rejects negative or non-integer quota limits", () => {
    expect(() => normalizeBudgetLimits({ maxCalls: -1 })).toThrow(/maxCalls/);
    expect(() => normalizeBudgetLimits({ maxCalls: 1.5 })).toThrow(/maxCalls/);
    expect(() => normalizeBudgetLimits({ maxWallMs: "nope" })).toThrow(/maxWallMs/);
  });

  test("parseBudgetOptions merges CLI flags over defaults and formats summaries", () => {
    const limits = parseBudgetOptions({ "max-calls": "4", "max-wall-ms": "30000" }, { maxCalls: 10, maxOutputTokens: 50_000 });
    expect(limits).toEqual({
      maxCalls: 4,
      maxUncachedInputTokens: null,
      maxOutputTokens: 50_000,
      maxWallMs: 30_000,
      maxUsd: null,
    });
    const text = formatBudgetSummary({
      calls: 2, uncachedInputTokens: 3000, cacheReadTokens: 12000, outputTokens: 400, elapsedMs: 2500, usd: 0,
    });
    expect(text).toBe("2 calls, 3000 uncached in, 12000 cached in, 400 out, 2.5s");
  });
});
