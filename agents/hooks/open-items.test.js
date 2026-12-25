import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ask,
  checkOpenItems,
  extractTaskRefs,
  isAgySubagentTranscript,
  isAwaitingUserItem,
  openItems,
  openItemsSection,
  turnUsedTools,
  unfiledItems,
  unparkedAwaitingItems,
} from "./open-items.js";

const config = JSON.parse(readFileSync(join(import.meta.dir, "open-items.json"), "utf8"));
const HOOK = join(import.meta.dir, "open-items.js");
const SLUGS = ["dotfiles", "agent-board"];
const check = (reply) => unfiledItems(openItems(reply, config), SLUGS);

const CLAUDE_TOOL_TURN = [
  JSON.stringify({ type: "user", message: { role: "user", content: "Fix the bug" } }),
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] } }),
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }),
].join("\n") + "\n";

const CLAUDE_TEXT_ONLY_AFTER_TOOLS = [
  CLAUDE_TOOL_TURN.trimEnd(),
  JSON.stringify({ type: "user", message: { role: "user", content: "What does that flag mean?" } }),
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "It enables strict mode." }] } }),
].join("\n") + "\n";

const AGY_TOOL_TURN = [
  JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Fix the bug" }),
  JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] }),
  JSON.stringify({ type: "GENERIC", content: "ok" }),
  JSON.stringify({ type: "PLANNER_RESPONSE", content: "Done." }),
].join("\n") + "\n";

const AGY_TEXT_ONLY_AFTER_TOOLS = [
  AGY_TOOL_TURN.trimEnd(),
  JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "What does that flag mean?" }),
  JSON.stringify({ type: "PLANNER_RESPONSE", content: "It enables strict mode." }),
].join("\n") + "\n";

const UNFILED_REPLY = [
  "## Result",
  "Found 70 machines.",
  "",
  "Open items:",
  "- Board server alert logic not read in full.",
  "- The live suite on the Pro was not run.",
].join("\n");

test("entries under Open items without an id or exemption are reported", () => {
  expect(check(UNFILED_REPLY)).toHaveLength(2);
  expect(check("Done.\n\nOpen items: follow up on deploy.")).toEqual(["follow up on deploy."]);
  expect(check("Done.\n\n**Open items:** follow up on deploy.")).toEqual(["follow up on deploy."]);
  expect(check("Done.\n\n## Open items\n\nThe helper has no tests.")).toEqual(["The helper has no tests."]);
});

test("a task of a known board, an ask or an explicit exempt phrase passes an entry", () => {
  const reply = [
    "Open items:",
    "- The races are code readings (dotfiles-426).",
    "- The client half is agent-board-477.",
    "- The merge waits on your answer to ask #31.",
    "- The Pro was asleep. No action: the hourly job retries.",
    "- The old path needs no work, it is gone.",
    "- Nothing else.",
  ].join("\n");
  expect(check(reply)).toEqual([]);
  expect(openItemsSection(reply, config)).toMatchObject({ present: true, empty: false });
});

test("inline Open items forms pass with ids, none or no action", () => {
  for (const line of [
    "Open items: none",
    "Open items: none.",
    "**Open items:** none.",
    "**Open items**: none",
    "**Open items: none**",
    "Open items: dotfiles-426",
    "Open items: dotfiles-426, agent-board-477",
    "Open items: ask #31",
    "Open items: no action: all checks passed.",
    "## Open items: none",
    "## Open items (no action: everything merged)",
  ]) {
    const reply = `Done.\n\n${line}`;
    const section = openItemsSection(reply, config);
    expect(section.present, line).toBe(true);
    expect(section.empty, line).toBe(false);
    expect(unfiledItems(section.items, SLUGS), line).toEqual([]);
  }
});

test("words that only look like ids or exemptions do not pass an entry", () => {
  const reply = [
    "Open items:",
    "- the utf-8 path",
    "- sha-256 sums and claude-opus-5-5",
    "- ask 3 reviewers",
    "- Nothing was verified on Linux.",
    "- None of the live suites ran.",
  ].join("\n");
  expect(check(reply)).toHaveLength(5);
  // An empty board slug list must never treat hyphenated tokens like utf-8 as a task id.
  expect(unfiledItems(["the utf-8 path"], [])).toEqual(["the utf-8 path"]);
});

test("heading scan and lead-label paths are dropped (board-feedback-848, 868, 967 / dotfiles-786)", () => {
  // board-feedback-848: fact lists under Follow-ups, Limits, and bold **Limits:** pass.
  const feedback848 = [
    "## Follow-ups",
    "- Merge: you delegated it; I merged PR 12.",
    "",
    "## Limits",
    "- The hook runs only on the Air.",
    "",
    "**Limits:**",
    "- Trade-off of uncached reads.",
    "",
    "Open items: none.",
  ].join("\n");
  expect(openItemsSection(feedback848, config)).toEqual({ present: true, empty: false, items: [] });

  // board-feedback-868: Unknown, not tested list and plain description of child's next step pass.
  const feedback868 = [
    "## Unknown, not tested",
    "- Live deploy on the Pro.",
    "- The child will merge its PR next.",
    "",
    "Open items: none.",
  ].join("\n");
  expect(openItemsSection(feedback868, config)).toEqual({ present: true, empty: false, items: [] });

  // board-feedback-967 / dotfiles-786: bold "did not" lead label and bold "Not run:" label under (no action) pass.
  const feedback967 = [
    "## Root cause (no action)",
    "",
    "5. **The global instructions did not say** that an agent's cut is not your decision.",
    "",
    "**Not run:**",
    "- the live suite on the Pro",
    "",
    "**Not verified:** the live suite on the Pro.",
    "",
    "Open items: none.",
  ].join("\n");
  expect(openItemsSection(feedback967, config)).toEqual({ present: true, empty: false, items: [] });
});

test("closing lines after an Open items list or entry are not read as entries", () => {
  for (const closing of [
    "I settled this thread.",
    "The thread is settled.",
    "This thread is settled.",
    "No repository file changed and no check ran in this turn.",
  ]) {
    // After a bullet list with a blank line
    for (const header of ["## Open items", "**Open items:**", "**Open items**", "Open items:"]) {
      const withBlank = `${header}\n- Recheck after deploy: dotfiles-1.\n\n${closing}`;
      expect(openItems(withBlank, config), `${header} blank ${closing}`).toEqual(["Recheck after deploy: dotfiles-1."]);
      expect(check(withBlank), `${header} blank ${closing}`).toEqual([]);

      // Without a blank line directly after the bullet
      const adjacent = `${header}\n- Recheck after deploy: dotfiles-1.\n${closing}`;
      expect(openItems(adjacent, config), `${header} adj ${closing}`).toEqual(["Recheck after deploy: dotfiles-1."]);
      expect(check(adjacent), `${header} adj ${closing}`).toEqual([]);
    }

    // After an inline Open items: none.
    expect(check(`Done.\n\nOpen items: none.\n${closing}`), `inline adj ${closing}`).toEqual([]);
    expect(check(`Done.\n\nOpen items: none.\n\n${closing}`), `inline blank ${closing}`).toEqual([]);

    // After a plain paragraph directly under ## Open items
    expect(check(`## Open items\n\nNone.\n\n${closing}`), `para exempt ${closing}`).toEqual([]);
    expect(check(`## Open items\n\nThe helper has no tests.\n\n${closing}`), `para unfiled ${closing}`).toEqual(["The helper has no tests."]);
  }

  // Any plain paragraph after a bullet list and blank line closes the Open items section.
  const trailingNote = "Open items:\n- Recheck after deploy: dotfiles-1.\n\nAll local tests passed.";
  expect(openItems(trailingNote, config)).toEqual(["Recheck after deploy: dotfiles-1."]);
  expect(check(trailingNote)).toEqual([]);

  // board-feedback-775 / 841 (dotfiles-462): multi-sentence cleanup/settle paragraphs after a list or exempt entry.
  const feedback775 = [
    "## Open items",
    "",
    "- Recheck after deploy: dotfiles-1.",
    "",
    "The scripts are at cloud:archive/x. I removed the scratch files.",
    "",
    "I settled this thread.",
  ].join("\n");
  expect(openItems(feedback775, config)).toEqual(["Recheck after deploy: dotfiles-1."]);
  expect(check(feedback775)).toEqual([]);

  const feedback775Limits = [
    "## Limits and open items",
    "",
    "- Recheck after deploy: dotfiles-1.",
    "",
    "The scripts are at cloud:archive/x. I removed the scratch files.",
    "",
    "I settled this thread.",
    "",
    "Open items: none.",
  ].join("\n");
  expect(openItemsSection(feedback775Limits, config)).toEqual({ present: true, empty: false, items: [] });

  const feedback841 = [
    "## Open items",
    "",
    "- Recheck after deploy: dotfiles-1.",
    "",
    "Both worktrees and the scratch files are removed. This thread is settled.",
  ].join("\n");
  expect(openItems(feedback841, config)).toEqual(["Recheck after deploy: dotfiles-1."]);
  expect(check(feedback841)).toEqual([]);

  // Plain closing paragraphs after an exempt paragraph and blank line also close the section.
  expect(openItemsSection(
    "## Open items\n\nNone.\n\nBoth worktrees and the scratch files are removed. This thread is settled.",
    config,
  )).toEqual({ present: true, empty: false, items: [] });
  expect(openItemsSection(
    "Open items:\n\nNo action: all checks passed.\n\nThe scripts are at cloud:archive/x. I removed the scratch files.\n\nI settled this thread.",
    config,
  )).toEqual({ present: true, empty: false, items: [] });

  // No regression: unfiled plain paragraphs directly under ## Open items (and bullets after None.) stay reported.
  expect(check("## Open items\n\nThe helper has no tests.\n\nThe live suite did not run.")).toEqual([
    "The helper has no tests.",
    "The live suite did not run.",
  ]);
  expect(check("## Open items\n\nNone.\n\n- The helper has no tests.")).toEqual(["The helper has no tests."]);
});

test("intro lines, nested bullets, wrapped lines and section boundaries work inside Open items", () => {
  const nested = "Open items:\nTwo limits remain:\n- A (dotfiles-1)\n  - detail of A\n- B (dotfiles-2)";
  expect(check(nested)).toEqual([]);

  const inlineIntro = "Open items: two follow-ups:\n- A (dotfiles-1)\n- B (dotfiles-2)";
  expect(check(inlineIntro)).toEqual([]);

  const wrapped = "## Open items\n- The lock steal is reproduced and\n  filed as dotfiles-342.\n- The helper has no tests.";
  expect(check(wrapped)).toEqual(["The helper has no tests."]);

  const inlineWrapped = "Open items: The lock steal is reproduced and\n  filed as dotfiles-342.";
  expect(check(inlineWrapped)).toEqual([]);

  const nextHeading = "Open items:\n- A (dotfiles-1)\n## Changes\n- Edited the hook.";
  expect(check(nextHeading)).toEqual([]);
});

test("code fences, blockquotes, tables, topic headings and bullets do not count as an Open items label", () => {
  const reply = [
    "## Open items hook",
    "- Open items: updated parser",
    "| col | val |",
    "| --- | --- |",
    "> Open items: none",
    "```markdown",
    "Open items: none",
    "```",
  ].join("\n");
  expect(openItemsSection(reply, config)).toEqual({ present: false, empty: false, items: [] });
});

test("an empty Open items label is reported as empty", () => {
  expect(openItemsSection("Done.\n\nOpen items:", config)).toEqual({ present: true, empty: true, items: [] });
  expect(openItemsSection("Done.\n\nOpen items:\n\nI settled this thread.", config)).toEqual({ present: true, empty: true, items: [] });
});

test("turnUsedTools detects tool use in the latest turn for Claude Code and Antigravity transcripts", () => {
  const dir = mkdtempSync(join(tmpdir(), "open-items-tr-"));
  try {
    const write = (name, text) => {
      const p = join(dir, name);
      writeFileSync(p, text);
      return p;
    };
    expect(turnUsedTools(write("claude-tools.jsonl", CLAUDE_TOOL_TURN))).toBe(true);
    expect(turnUsedTools(write("claude-text.jsonl", CLAUDE_TEXT_ONLY_AFTER_TOOLS))).toBe(false);
    expect(turnUsedTools(write("agy-tools.jsonl", AGY_TOOL_TURN))).toBe(true);
    expect(turnUsedTools(write("agy-text.jsonl", AGY_TEXT_ONLY_AFTER_TOOLS))).toBe(false);

    // Mid-turn system reminders (Claude) and SYSTEM_MESSAGE (Antigravity) do not mask earlier tool calls.
    const claudeInjected = [
      CLAUDE_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "user", message: { role: "user", content: "<system-reminder>keep going</system-reminder>" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("claude-injected.jsonl", claudeInjected))).toBe(true);

    const agySystem = [
      AGY_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "reminder" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Done." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-system.jsonl", agySystem))).toBe(true);

    expect(turnUsedTools(join(dir, "missing.jsonl"))).toBe(false);
    expect(turnUsedTools("")).toBe(false);
    expect(turnUsedTools(undefined)).toBe(false);

    // Antigravity reactive wakeup ([Message] ... sender=) after a prior turn's final PLANNER_RESPONSE
    // starts a new turn, so tools from the earlier turn do not bleed into text-only or failed wakeups.
    const agyWakeupTextOnly = [
      AGY_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Done" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Noted." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-wakeup-text.jsonl", agyWakeupTextOnly))).toBe(false);

    const agyWakeupEmpty429 = [
      AGY_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "PreInvocation hook" }),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Done" }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-wakeup-empty.jsonl", agyWakeupEmpty429))).toBe(false);

    const agyWakeupWithTools = [
      AGY_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Done" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }] }),
      JSON.stringify({ type: "GENERIC", content: "clean" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Merged." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-wakeup-tools.jsonl", agyWakeupWithTools))).toBe(true);

    // A [Message] arriving mid-turn (right after GENERIC, before a final PLANNER_RESPONSE) does not erase this turn's tools.
    const agyMidTurnMsg = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Fix the bug" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] }),
      JSON.stringify({ type: "GENERIC", content: "ok" }),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Update" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Done." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-midturn-msg.jsonl", agyMidTurnMsg))).toBe(true);

    // PreInvocation ERROR_MESSAGE (SYSTEM_SDK) ends the earlier turn so tools before it do not bleed.
    const agyAfterError = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Fix the bug" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] }),
      JSON.stringify({ type: "GENERIC", content: "ok" }),
      JSON.stringify({ type: "ERROR_MESSAGE", source: "SYSTEM_SDK", error: "usage limit" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Stopped." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-after-error.jsonl", agyAfterError))).toBe(false);

    // Transient mid-turn API retry (PLANNER_RESPONSE status: ERROR + ERROR_MESSAGE source: SYSTEM)
    // does NOT erase earlier tool calls in the same turn, even if a mid-turn [Message] also arrived.
    const agyMidTurnApiRetry = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Fix the bug" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] }),
      JSON.stringify({ type: "GENERIC", content: "ok" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "ERROR", content: "" }),
      JSON.stringify({ type: "ERROR_MESSAGE", source: "SYSTEM", error: "API error (attempt 1): stream reading error" }),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Update" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Done." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-midturn-retry.jsonl", agyMidTurnApiRetry))).toBe(true);

    // A SYSTEM_SDK hook message quoting [Message] sender= is not a wakeup boundary.
    const agySdkQuoted = [
      AGY_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "[Message] sender=fake" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Done." }),
    ].join("\n") + "\n";
    expect(turnUsedTools(write("agy-sdk-quoted.jsonl", agySdkQuoted))).toBe(true);

    // Progressive 64KB tail-read fallback: >80KB of non-boundary SYSTEM_SDK noise after a tool
    // turn or text-only turn still finds the true turn boundary accurately.
    const fillerLine = JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "x".repeat(4000) });
    const bigNoise = Array.from({ length: 24 }, () => fillerLine).join("\n");
    expect(
      turnUsedTools(
        write(
          "agy-big-tools.jsonl",
          [AGY_TOOL_TURN.trimEnd(), bigNoise, JSON.stringify({ type: "PLANNER_RESPONSE", content: "Done." })].join("\n") + "\n",
        ),
      ),
    ).toBe(true);
    expect(
      turnUsedTools(
        write(
          "agy-big-text.jsonl",
          [AGY_TEXT_ONLY_AFTER_TOOLS.trimEnd(), bigNoise, JSON.stringify({ type: "PLANNER_RESPONSE", content: "Still text." })].join("\n") + "\n",
        ),
      ),
    ).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isAgySubagentTranscript identifies native Antigravity invoke_subagent transcripts without matching top-level or Claude sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "open-items-sub-"));
  try {
    const write = (name, text) => {
      const p = join(dir, name);
      writeFileSync(p, text);
      return p;
    };

    const agySubagent = [
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T08:24:23Z sender=a995bce2-0d55-469b-bea1-ba4a194021a0 priority=MESSAGE_PRIORITY_HIGH content=Review diff" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "git diff" } }] }),
      JSON.stringify({ type: "GENERIC", content: "diff" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "send_message", args: { Recipient: "a995bce2-0d55-469b-bea1-ba4a194021a0", Message: "[]" } }] }),
      JSON.stringify({ type: "GENERIC", content: 'Message sent to "a995bce2-0d55-469b-bea1-ba4a194021a0"' }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Sent diff-review JSON to parent via send_message." }),
    ].join("\n") + "\n";
    expect(isAgySubagentTranscript(write("subagent.jsonl", agySubagent))).toBe(true);

    // Preceded by SessionStart SYSTEM_SDK injection still counts as a subagent.
    const agySubagentWithSdk = [
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "SessionStart" }),
      agySubagent.trimEnd(),
    ].join("\n") + "\n";
    expect(isAgySubagentTranscript(write("subagent-sdk.jsonl", agySubagentWithSdk))).toBe(true);

    // Top-level Antigravity coordinator with USER_INPUT and later [Message] wakeups is NOT a subagent.
    const agyCoordinator = [
      AGY_TOOL_TURN.trimEnd(),
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Done" }),
    ].join("\n") + "\n";
    expect(isAgySubagentTranscript(write("coordinator.jsonl", agyCoordinator))).toBe(false);

    // Claude Code transcript is never an Antigravity subagent.
    expect(isAgySubagentTranscript(write("claude.jsonl", CLAUDE_TOOL_TURN))).toBe(false);

    // SYSTEM_SDK quoting [Message] sender= without a real SYSTEM delivery does not count.
    const sdkOnly = JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "[Message] sender=fake" }) + "\n";
    expect(isAgySubagentTranscript(write("sdk-only.jsonl", sdkOnly))).toBe(false);

    expect(isAgySubagentTranscript(join(dir, "missing.jsonl"))).toBe(false);
    expect(isAgySubagentTranscript("")).toBe(false);
    expect(isAgySubagentTranscript(undefined)).toBe(false);

    // >80KB transcripts: head fast-path finds USER_INPUT in first 64KB, and large subagent falls back accurately.
    const filler = Array.from({ length: 24 }, () => JSON.stringify({ type: "GENERIC", content: "y".repeat(4000) })).join("\n");
    expect(isAgySubagentTranscript(write("big-coord.jsonl", `${AGY_TOOL_TURN}${filler}\n`))).toBe(false);
    expect(isAgySubagentTranscript(write("big-subagent.jsonl", `${agySubagent}${filler}\n`))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const STATUS = '{"board":{"slug":"dotfiles"}}';
const BOARDS = '[{"slug":"dotfiles"},{"slug":"agent-board"}]';

function run(input, { status = STATUS, boards = BOARDS, exit = 0, enabled = true, bin, env = {}, policy, transcript } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "open-items-"));
  try {
    const board = bin ?? join(dir, "board");
    writeFileSync(join(dir, "board"),
      `#!/bin/sh\nif [ "$1" = boards ]; then cat <<'JSON'\n${boards}\nJSON\nelse cat <<'JSON'\n${status}\nJSON\nfi\nexit ${exit}\n`);
    chmodSync(join(dir, "board"), 0o755);
    const file = join(dir, "open-items.json");
    writeFileSync(file, JSON.stringify({ ...config, enabled }));
    let transcript_path = input.transcript_path;
    if (transcript !== undefined) {
      transcript_path = join(dir, "transcript.jsonl");
      writeFileSync(transcript_path, transcript);
    }
    const result = Bun.spawnSync([process.execPath, HOOK], {
      stdin: Buffer.from(JSON.stringify({ cwd: dir, ...input, ...(transcript_path ? { transcript_path } : {}) })),
      env: { ...process.env, AGENT_BOARD_HOOKS: "", BOARD_BIN: board, OPEN_ITEMS: policy ?? file, ...env },
    });
    return { code: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the hook blocks once for a tool-using reply without an Open items label", () => {
  const claudeBlock = run({ last_assistant_message: "All tests passed." }, { transcript: CLAUDE_TOOL_TURN });
  expect(claudeBlock.code).toBe(2);
  expect(claudeBlock.stderr).toContain("Open items:");
  expect(claudeBlock.stderr).toContain("short follow-up");
  expect(claudeBlock.stderr).toContain("do not repeat your previous reply");
  expect(claudeBlock.stderr).toContain("ask #<n>");
  expect(claudeBlock.stderr).toContain("no action: <reason>");
  expect(claudeBlock.stderr).not.toContain("Then give the reply again.");

  const agyBlock = run({ last_assistant_message: "All tests passed." }, { transcript: AGY_TOOL_TURN });
  expect(agyBlock.code).toBe(2);
  expect(agyBlock.stderr).toContain("Open items:");
  expect(agyBlock.stderr).toContain("do not repeat your previous reply");
  expect(agyBlock.stderr).not.toContain("Then give the reply again.");

  // Empty Open items label also blocks.
  const emptyBlock = run({ last_assistant_message: "All tests passed.\n\nOpen items:" }, { transcript: CLAUDE_TOOL_TURN });
  expect(emptyBlock.code).toBe(2);
  expect(emptyBlock.stderr).toContain("empty `Open items:` label");
  expect(emptyBlock.stderr).toContain("do not repeat your previous reply");
  expect(emptyBlock.stderr).not.toContain("Then give the reply again.");
});

test("the hook passes a non-tool-using reply without an Open items label", () => {
  expect(run({ last_assistant_message: "It enables strict mode." }, { transcript: CLAUDE_TEXT_ONLY_AFTER_TOOLS }).code).toBe(0);
  expect(run({ last_assistant_message: "It enables strict mode." }, { transcript: AGY_TEXT_ONLY_AFTER_TOOLS }).code).toBe(0);
});

test("the hook blocks once for an Open items entry with no id and no exemption", () => {
  const { code, stderr } = run({ last_assistant_message: UNFILED_REPLY }, { transcript: CLAUDE_TOOL_TURN });
  expect(code).toBe(2);
  expect(stderr).toContain("The live suite on the Pro was not run.");
  expect(stderr).toContain("ask #<n>");
  expect(stderr).toContain("no action: <reason>");
  expect(stderr).toContain("short follow-up");
  expect(stderr).toContain("do not repeat your previous reply");
  expect(stderr).not.toContain("Then give the reply again.");
});

test("the hook passes a stop that continues from a Stop hook, or with board hooks off", () => {
  expect(run({ last_assistant_message: "All tests passed.", stop_hook_active: true }, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
  expect(run({ last_assistant_message: UNFILED_REPLY, stop_hook_active: true }, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
  expect(run({ last_assistant_message: "All tests passed." }, { transcript: CLAUDE_TOOL_TURN, env: { AGENT_BOARD_HOOKS: "off" } }).code).toBe(0);
  expect(run({ last_assistant_message: UNFILED_REPLY }, { env: { AGENT_BOARD_HOOKS: "off" } }).code).toBe(0);
});

test("the hook fails open without a board, a binary or a JSON answer, and when off or without a reply", () => {
  for (const opts of [
    { status: '{"boards":[]}' },
    { exit: 1 },
    { status: "not json" },
    { bin: "/nonexistent/board" },
    { enabled: false },
  ]) {
    expect(run({ last_assistant_message: "All tests passed." }, { transcript: CLAUDE_TOOL_TURN, ...opts }).code).toBe(0);
    expect(run({ last_assistant_message: UNFILED_REPLY }, opts).code).toBe(0);
  }
  expect(run({ last_assistant_message: UNFILED_REPLY }, { boards: "not json" })).toEqual({ code: 0, stderr: "" });
  expect(run({}, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
});

test("the hook fails open when spawning board throws (missing cwd, non-directory cwd, or unusable binary)", () => {
  const dir = mkdtempSync(join(tmpdir(), "open-items-spawn-"));
  try {
    const missingCwd = join(dir, "gone-worktree");
    const fileCwd = join(dir, "not-a-dir");
    writeFileSync(fileCwd, "file");
    const nonExecBoard = join(dir, "board-noexec");
    writeFileSync(nonExecBoard, "#!/bin/sh\necho ok\n");
    chmodSync(nonExecBoard, 0o644);
    const okBoard = join(dir, "board-ok");
    writeFileSync(okBoard, `#!/bin/sh\nprintf '${STATUS}\\n'\n`);
    chmodSync(okBoard, 0o755);
    const transcriptPath = join(dir, "t.jsonl");
    writeFileSync(transcriptPath, AGY_TOOL_TURN);

    // Direct ask() catches ENOENT (missing cwd or missing binary), ENOTDIR, and EACCES.
    expect(ask(okBoard, ["status"], missingCwd)).toBeUndefined();
    expect(ask(okBoard, ["status"], fileCwd)).toBeUndefined();
    expect(ask(nonExecBoard, ["status"], dir)).toBeUndefined();
    expect(ask(join(dir, "missing-board"), ["status"], dir)).toBeUndefined();

    // Standalone CLI fails open with exit 0 and empty stderr (no stack trace).
    expect(run({ cwd: missingCwd, last_assistant_message: "All tests passed." }, { transcript: CLAUDE_TOOL_TURN })).toEqual({
      code: 0,
      stderr: "",
    });
    expect(run({ cwd: missingCwd, last_assistant_message: UNFILED_REPLY })).toEqual({
      code: 0,
      stderr: "",
    });
    expect(run({ cwd: fileCwd, last_assistant_message: UNFILED_REPLY })).toEqual({
      code: 0,
      stderr: "",
    });
    expect(run({ last_assistant_message: UNFILED_REPLY }, { bin: nonExecBoard })).toEqual({
      code: 0,
      stderr: "",
    });

    // In-process checkOpenItems (used by gemini/hooks/run-hook.js) also fails open without throwing.
    expect(
      checkOpenItems(
        { cwd: missingCwd, transcript_path: transcriptPath, last_assistant_message: "All tests passed." },
        { boardBin: okBoard, env: { ...process.env, AGENT_BOARD_HOOKS: "" } },
      ),
    ).toEqual({ block: false });
    expect(
      checkOpenItems(
        { cwd: dir, transcript_path: transcriptPath, last_assistant_message: UNFILED_REPLY },
        { boardBin: nonExecBoard, env: { ...process.env, AGENT_BOARD_HOOKS: "" } },
      ),
    ).toEqual({ block: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable config is a hook error, never a block", () => {
  expect(run({ last_assistant_message: UNFILED_REPLY }, { policy: "/nonexistent/open-items.json" }).code).toBe(1);
});

test("the hook passes a tool-using reply whose Open items label is complete", () => {
  expect(run({ last_assistant_message: "Done.\n\nOpen items: none." }, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
  expect(run({ last_assistant_message: "Done.\n\nOpen items: no action: all checks passed." }, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
  expect(run({ last_assistant_message: "Done.\n\nOpen items:\n- The races are code readings (dotfiles-426).\n\nI settled this thread." }, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
});

test("the hook passes empty/whitespace replies and native Antigravity invoke_subagent transcripts (board-feedback-1418)", () => {
  // Empty / whitespace replies (e.g., failed 429 turns with no assistant response) must never block.
  expect(run({ last_assistant_message: "" }, { transcript: CLAUDE_TOOL_TURN }).code).toBe(0);
  expect(run({ last_assistant_message: "   \n\t  " }, { transcript: AGY_TOOL_TURN }).code).toBe(0);

  // Native Antigravity invoke_subagent transcripts report to their parent via send_message and pass.
  const agySubagent = [
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T08:24:23Z sender=a995bce2-0d55-469b-bea1-ba4a194021a0 priority=MESSAGE_PRIORITY_HIGH content=Review diff" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "git diff" } }] }),
    JSON.stringify({ type: "GENERIC", content: "diff" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "send_message", args: { Recipient: "a995bce2-0d55-469b-bea1-ba4a194021a0", Message: "[]" } }] }),
    JSON.stringify({ type: "GENERIC", content: 'Message sent to "a995bce2-0d55-469b-bea1-ba4a194021a0"' }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "Sent the `diff-review` JSON array (9 findings) to the parent agent via `send_message`." }),
  ].join("\n") + "\n";
  expect(
    run({ last_assistant_message: "Sent the `diff-review` JSON array (9 findings) to the parent agent via `send_message`." }, { transcript: agySubagent }).code,
  ).toBe(0);
  // Even if a subagent mentions Open items for its parent to file, it does not file on the board itself.
  expect(run({ last_assistant_message: UNFILED_REPLY }, { transcript: agySubagent }).code).toBe(0);

  // Non-regression: top-level Antigravity coordinator after reactive wakeup + new tools still blocks.
  const agyCoordinatorWakeupTools = [
    AGY_TOOL_TURN.trimEnd(),
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Done" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }] }),
    JSON.stringify({ type: "GENERIC", content: "clean" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "Merged." }),
  ].join("\n") + "\n";
  expect(run({ last_assistant_message: "Merged." }, { transcript: agyCoordinatorWakeupTools }).code).toBe(2);

  // Text-only reply after reactive wakeup (no tools in the wakeup turn) passes.
  const agyCoordinatorWakeupTextOnly = [
    AGY_TOOL_TURN.trimEnd(),
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[Message] timestamp=2026-11-30T06:07:05Z sender=sub-1 content=Done" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "Noted, waiting on the next track." }),
  ].join("\n") + "\n";
  expect(run({ last_assistant_message: "Noted, waiting on the next track." }, { transcript: agyCoordinatorWakeupTextOnly }).code).toBe(0);
});

test("checkOpenItems runs in-process with identical block and pass decisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "open-items-inproc-"));
  try {
    const board = join(dir, "board");
    writeFileSync(board, `#!/bin/sh\nif [ "$1" = boards ]; then printf '${BOARDS}\\n'; else printf '${STATUS}\\n'; fi\n`);
    chmodSync(board, 0o755);
    const transcript_path = join(dir, "t.jsonl");
    writeFileSync(transcript_path, AGY_TOOL_TURN);

    const missing = checkOpenItems(
      { cwd: dir, transcript_path, last_assistant_message: "Done." },
      { boardBin: board, env: { ...process.env, AGENT_BOARD_HOOKS: "" } },
    );
    expect(missing.block).toBe(true);
    expect(missing.reason).toContain("Open items:");
    expect(missing.reason).toContain("do not repeat your previous reply");
    expect(missing.reason).not.toContain("Then give the reply again.");

    const unfiled = checkOpenItems(
      { cwd: dir, transcript_path, last_assistant_message: UNFILED_REPLY },
      { boardBin: board, env: { ...process.env, AGENT_BOARD_HOOKS: "" } },
    );
    expect(unfiled.block).toBe(true);
    expect(unfiled.reason).toContain("do not repeat your previous reply");
    expect(unfiled.reason).not.toContain("Then give the reply again.");

    const okRes = checkOpenItems(
      { cwd: dir, transcript_path, last_assistant_message: "Done.\n\nOpen items: none." },
      { boardBin: board, env: { ...process.env, AGENT_BOARD_HOOKS: "" } },
    );
    expect(okRes).toEqual({ block: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isAwaitingUserItem detects user sign-off/input phrases without matching routine non-user waits", () => {
  for (const item of [
    "hilbert-polya-34 (awaiting your sign-off on the design)",
    "hilbert-polya-34 (awaiting sign-off)",
    "dotfiles-1 (awaiting **your sign-off**)",
    "dotfiles-1 — waiting on your input",
    "dotfiles-1 — waiting for user confirmation",
    "dotfiles-1 (pending your approval)",
    "dotfiles-1 (pending your final review)",
    "dotfiles-1 (blocked on your decision)",
    "dotfiles-1 (paused for your go-ahead)",
    "dotfiles-1 (needs your feedback)",
    "dotfiles-1 (needs sign-off)",
    "dotfiles-1 (waiting on you to confirm)",
    "dotfiles-1 (needs you to approve)",
    "dotfiles-1 (awaiting user's reply)",
    "dotfiles-1 (waiting for confirmation)",
    "dotfiles-1 (on hold pending your ok)",
  ]) {
    expect(isAwaitingUserItem(item), item).toBe(true);
  }

  for (const item of [
    "dotfiles-1",
    "dotfiles-1 (pending review)",
    "dotfiles-1 (awaiting review judge)",
    "dotfiles-1 (waiting on CI)",
    "dotfiles-1 (waiting for PR merge)",
    "dotfiles-1 (waiting on subagent reply)",
    "dotfiles-1 (blocked on dotfiles-2)",
    "dotfiles-1 (needs tests)",
    "dotfiles-1 (needs user-facing docs)",
    "dotfiles-1 (not awaiting your sign-off)",
    "dotfiles-1 (does not need your input)",
  ]) {
    expect(isAwaitingUserItem(item), item).toBe(false);
  }
});

test("extractTaskRefs matches canonical longest-first board slugs with identifier boundaries", () => {
  expect(extractTaskRefs("agent-board-477 (awaiting your sign-off)", ["board", "agent-board"])).toEqual([
    { id: "agent-board-477", slug: "agent-board" },
  ]);
  expect(extractTaskRefs("hilbert-polya-34 (awaiting your sign-off)", ["hilbert-polya"])).toEqual([
    { id: "hilbert-polya-34", slug: "hilbert-polya" },
  ]);
  expect(extractTaskRefs("DOTFILES-10 and dotfiles-10 (awaiting your sign-off)", ["dotfiles"])).toEqual([
    { id: "dotfiles-10", slug: "dotfiles" },
  ]);
  expect(extractTaskRefs("my-dotfiles-10 (awaiting your sign-off)", ["dotfiles"])).toEqual([]);
});

test("unparkedAwaitingItems checks doing tasks with no open ask, caches asks per board, and makes zero queries on normal items", () => {
  const calls = [];
  const query = (responses) => (args) => {
    calls.push(args.join(" "));
    return responses[args.join(" ")];
  };

  // Normal items trigger zero board calls.
  expect(unparkedAwaitingItems(["dotfiles-1", "dotfiles-2 (pending review)"], ["dotfiles"], query({}))).toEqual([]);
  expect(calls).toEqual([]);

  // Doing task with no open ask is reported.
  calls.length = 0;
  const doingNoAsk = unparkedAwaitingItems(
    ["hilbert-polya-34 (awaiting your sign-off)"],
    ["hilbert-polya"],
    query({
      "show hilbert-polya-34": { task: { id: "hilbert-polya-34", status: "doing" } },
      "asks --board hilbert-polya": [],
    }),
  );
  expect(doingNoAsk).toEqual([{ id: "hilbert-polya-34", item: "hilbert-polya-34 (awaiting your sign-off)" }]);
  expect(calls).toEqual(["show hilbert-polya-34", "asks --board hilbert-polya"]);

  // Blocked, review, open, or done tasks pass without calling `board asks`.
  for (const status of ["blocked", "review", "open", "done"]) {
    calls.length = 0;
    expect(
      unparkedAwaitingItems(
        ["dotfiles-10 (awaiting your sign-off)"],
        ["dotfiles"],
        query({ "show dotfiles-10": { task: { id: "dotfiles-10", status } } }),
      ),
      status,
    ).toEqual([]);
    expect(calls, status).toEqual(["show dotfiles-10"]);
  }

  // Doing task whose `show` already includes an open ask passes without calling `board asks`.
  calls.length = 0;
  expect(
    unparkedAwaitingItems(
      ["dotfiles-11 (awaiting your sign-off)"],
      ["dotfiles"],
      query({
        "show dotfiles-11": {
          task: { id: "dotfiles-11", status: "doing" },
          asks: [{ id: 7, status: "open", task: "dotfiles-11" }],
        },
      }),
    ),
  ).toEqual([]);
  expect(calls).toEqual(["show dotfiles-11"]);

  // Doing task with an open ask in `board asks --board <slug>` passes; answered/other-task asks do not.
  calls.length = 0;
  expect(
    unparkedAwaitingItems(
      ["dotfiles-12 (awaiting your input)"],
      ["dotfiles"],
      query({
        "show dotfiles-12": { task: { id: "dotfiles-12", status: "doing" } },
        "asks --board dotfiles": [{ id: 8, status: "open", task: "dotfiles-12" }],
      }),
    ),
  ).toEqual([]);
  expect(calls).toEqual(["show dotfiles-12", "asks --board dotfiles"]);

  calls.length = 0;
  expect(
    unparkedAwaitingItems(
      ["dotfiles-13 (awaiting your input)", "dotfiles-14 (waiting on user approval)"],
      ["dotfiles"],
      query({
        "show dotfiles-13": { task: { id: "dotfiles-13", status: "doing" }, asks: [{ id: 9, status: "answered", task: "dotfiles-13" }] },
        "show dotfiles-14": { task: { id: "dotfiles-14", status: "doing" } },
        "asks --board dotfiles": [{ id: 10, status: "open", task: "dotfiles-999" }],
      }),
    ),
  ).toEqual([
    { id: "dotfiles-13", item: "dotfiles-13 (awaiting your input)" },
    { id: "dotfiles-14", item: "dotfiles-14 (waiting on user approval)" },
  ]);
  // `board asks --board dotfiles` is cached and called only once for both tasks.
  expect(calls).toEqual(["show dotfiles-13", "asks --board dotfiles", "show dotfiles-14"]);

  // Cited board-level open ask (`ask #31` with `task: null`) satisfies the check.
  calls.length = 0;
  expect(
    unparkedAwaitingItems(
      ["dotfiles-15 (awaiting your answer to ask #31)"],
      ["dotfiles"],
      query({
        "show dotfiles-15": { task: { id: "dotfiles-15", status: "doing" } },
        "asks --board dotfiles": [{ id: 31, status: "open", task: null }],
      }),
    ),
  ).toEqual([]);

  // Fail open when `board show` or `board asks` returns undefined or malformed data.
  expect(
    unparkedAwaitingItems(
      ["dotfiles-16 (awaiting your sign-off)"],
      ["dotfiles"],
      query({ "show dotfiles-16": undefined }),
    ),
  ).toEqual([]);
  expect(
    unparkedAwaitingItems(
      ["dotfiles-16 (awaiting your sign-off)"],
      ["dotfiles"],
      query({
        "show dotfiles-16": { task: { id: "dotfiles-16", status: "doing" } },
        "asks --board dotfiles": undefined,
      }),
    ),
  ).toEqual([]);
});

test("the hook warns once when an Open items entry awaits user sign-off on an unparked doing task (dotfiles-965)", () => {
  const dir = mkdtempSync(join(tmpdir(), "open-items-awaiting-"));
  try {
    const logPath = join(dir, "board-calls.log");
    const board = join(dir, "board");
    writeFileSync(
      board,
      `#!/bin/sh
echo "$*" >> "${logPath}"
case "$1" in
  status)
    printf '{"board":{"slug":"hilbert-polya"}}\\n'
    ;;
  boards)
    printf '[{"slug":"hilbert-polya"},{"slug":"dotfiles"}]\\n'
    ;;
  show)
    case "$2" in
      hilbert-polya-34) printf '{"task":{"id":"hilbert-polya-34","status":"doing"}}\\n' ;;
      hilbert-polya-35) printf '{"task":{"id":"hilbert-polya-35","status":"blocked"}}\\n' ;;
      hilbert-polya-36) printf '{"task":{"id":"hilbert-polya-36","status":"doing"}}\\n' ;;
      hilbert-polya-37) exit 1 ;;
      *) printf 'not json\\n' ;;
    esac
    ;;
  asks)
    if [ "\${FAKE_ASKS_FAIL:-}" = 1 ]; then exit 1; fi
    printf '[{"id":42,"status":"open","task":"hilbert-polya-36"}]\\n'
    ;;
esac
`,
    );
    chmodSync(board, 0o755);
    const transcript_path = join(dir, "t.jsonl");
    writeFileSync(transcript_path, AGY_TOOL_TURN);

    const invoke = (payload, extraEnv = {}) => {
      writeFileSync(logPath, "");
      const res = checkOpenItems(
        { cwd: dir, transcript_path, ...payload },
        { boardBin: board, env: { ...process.env, AGENT_BOARD_HOOKS: "", ...extraEnv } },
      );
      const calls = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
      return { res, calls };
    };

    // Unparked doing task with no open ask blocks once.
    const blocked = invoke({
      last_assistant_message: "Ready for your decision.\n\nOpen items: hilbert-polya-34 (awaiting your sign-off on approach A vs B)",
    });
    expect(blocked.res.block).toBe(true);
    expect(blocked.res.reason).toContain("hilbert-polya-34");
    expect(blocked.res.reason).toContain("blocked");
    expect(blocked.res.reason).toContain("idle_doing");
    expect(blocked.res.reason).toContain("(open-items hook)");
    expect(blocked.calls).toEqual([
      "status --json",
      "boards --json",
      "show hilbert-polya-34 --json",
      "asks --board hilbert-polya --json",
    ]);

    // Once-only reminder: stop_hook_active passes with zero board calls.
    const secondStop = invoke({
      last_assistant_message: "Open items: hilbert-polya-34 (awaiting your sign-off on approach A vs B)",
      stop_hook_active: true,
    });
    expect(secondStop.res).toEqual({ block: false });
    expect(secondStop.calls).toEqual([]);

    // Parked blocked task passes (no asks call needed).
    const parked = invoke({
      last_assistant_message: "Open items: hilbert-polya-35 (awaiting your sign-off)",
    });
    expect(parked.res).toEqual({ block: false });
    expect(parked.calls).toEqual(["status --json", "boards --json", "show hilbert-polya-35 --json"]);

    // Doing task with an open ask passes.
    const withAsk = invoke({
      last_assistant_message: "Open items: hilbert-polya-36 (awaiting your sign-off)",
    });
    expect(withAsk.res).toEqual({ block: false });

    // Reply prose outside `Open items:` is NEVER scanned and causes zero extra board spawns.
    const proseOnly = invoke({
      last_assistant_message: "Awaiting your sign-off on hilbert-polya-34 before continuing.\n\nOpen items: hilbert-polya-34",
    });
    expect(proseOnly.res).toEqual({ block: false });
    expect(proseOnly.calls).toEqual(["status --json", "boards --json"]);

    // Normal `Open items: none.` causes zero board spawns at all.
    const noneReply = invoke({
      last_assistant_message: "Awaiting your sign-off on hilbert-polya-34.\n\nOpen items: none.",
    });
    expect(noneReply.res).toEqual({ block: false });
    expect(noneReply.calls).toEqual([]);

    // Fail open when `board show` or `board asks` fails.
    expect(
      invoke({ last_assistant_message: "Open items: hilbert-polya-37 (awaiting your sign-off)" }).res,
    ).toEqual({ block: false });
    expect(
      invoke(
        { last_assistant_message: "Open items: hilbert-polya-34 (awaiting your sign-off)" },
        { FAKE_ASKS_FAIL: "1" },
      ).res,
    ).toEqual({ block: false });

    // Standalone CLI path exits 2 with stderr warning.
    const cliRes = Bun.spawnSync([process.execPath, HOOK], {
      stdin: Buffer.from(
        JSON.stringify({
          cwd: dir,
          transcript_path,
          last_assistant_message: "Open items: hilbert-polya-34 (awaiting your sign-off)",
        }),
      ),
      env: { ...process.env, AGENT_BOARD_HOOKS: "", BOARD_BIN: board },
    });
    expect(cliRes.exitCode).toBe(2);
    expect(cliRes.stderr.toString()).toContain("hilbert-polya-34");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
