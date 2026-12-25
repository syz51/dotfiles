import { describe, expect, test } from "bun:test";
import { countCorrections, isCorrection } from "./corrections.js";
import { reverts } from "./github.js";
import { isHostPrompt } from "../lib/transcripts.js";
import { prUrls, sessionPrs, sessionPushes } from "./prs.js";
import { quantile } from "./stats.js";

describe("correction heuristic", () => {
  test.each([
    "no, that's the wrong file",
    "No i meant the comments",
    "nope",
    "not with bun. with rust",
    "That's not what I asked for",
    "I said to keep the colors",
    "you forgot the tests",
    "why did you ask for permission again?",
    "it still doesn't work",
    "the build is still failing",
    "Actions failed again",
    "instead of localhost, use the tailscale URL",
    "stop, revert that",
    "**Status:** All done.\nno, the tests never ran",
    "it's still running after ten minutes",
    "that is still showing the old title",
    "this worker is still running at high effort. did you set that?",
  ])("counts %p", (text) => expect(isCorrection(text)).toBe(true));

  test.each([
    "no problem, thanks",
    "No worries, go ahead",
    "no need to hurry",
    "yes, do that",
    "Looks good, commit it",
    "is it pushed?",
    "why is my default not the latest version?",
    "Notes on the design: keep it simple",
    "Update on pull request #3 (https://github.com/o/r/pull/3), which T3 Code is watching for you:\n- Checks failed, still failing",
    "<command-name>/compact</command-name>",
    "Could you also add a dark mode?",
    // "Still running/using" that describes or asks, as the judge read these (dotfiles-4).
    "also, move all the jobs still running the old tool over to the new one",
    "The scripts that start are still using the shared key, right?",
    "is it still running?",
  ])("does not count %p", (text) => expect(isCorrection(text)).toBe(false));

  test("never counts the first prompt", () => {
    const prompts = ["no, that's wrong", "thanks", "you forgot the tests"].map((text) => ({ text }));
    expect(countCorrections(prompts)).toEqual({ followUps: 2, corrections: 1 });
    expect(countCorrections(prompts.slice(0, 1))).toEqual({ followUps: 0, corrections: 0 });
    expect(countCorrections([])).toEqual({ followUps: 0, corrections: 0 });
  });
});

describe("actually", () => {
  test("a leading 'actually' that redirects counts; one that adds work does not", () => {
    expect(isCorrection("Actually use bun")).toBe(true);
    expect(isCorrection("actually, that should be the other file")).toBe(true);
    expect(isCorrection("Actually, can you also add a test?")).toBe(false);
  });
});

describe("Chinese corrections", () => {
  test("rejections, why-did-you and still-broken count; neutral uses of the same words do not", () => {
    for (const text of ["不对，应该用另一个文件", "错了，回滚", "为什么你删掉了测试？", "还是不行"]) expect(isCorrection(text)).toBe(true);
    for (const text of ["还是用 Rust 写吧", "为什么这个库更快？", "不错，继续", "不是很急，慢慢来"]) expect(isCorrection(text)).toBe(false);
  });
});

describe("prompts", () => {
  test("host notices are not the person's prompts", () => {
    for (const text of [
      "Update on pull request #13 (https://github.com/o/r/pull/13), which T3 Code is watching for you:\n- All checks passed.",
      "Pull request #9 (https://github.com/o/r/pull/9) was closed, so T3 Code stopped watching it.",
      "Delegated task node:delegated-task:command%3Amcp%3Ax (Build) [completed]",
      "Continue where you left off.",
      "<command-name>/compact</command-name>\n<command-message>compact</command-message>",
    ]) expect(isHostPrompt(text)).toBe(true);
    expect(isHostPrompt("Continue where you left off, but use Rust")).toBe(false);
  });
});

describe("pull request links", () => {
  test("parses PR URLs and ignores other GitHub links", () => {
    const text = "https://github.com/o/r/pull/12\nhttps://github.com/o/r/pull/new/branch https://github.com/o/r.js/pull/3/files https://github.com/o/r/issues/4";
    expect(prUrls(text).map((pr) => [pr.url, pr.repository, pr.number])).toEqual([
      ["https://github.com/o/r/pull/12", "o/r", 12],
      ["https://github.com/o/r.js/pull/3", "o/r.js", 3],
    ]);
  });

  test("a session links pr-link records and URLs printed by gh pr create, once each", () => {
    const session = {
      prLinks: [{ url: "https://github.com/O/R/pull/1" }],
      toolCalls: [
        { name: "Bash", input: { command: "git push && gh pr create --fill" }, output: "https://github.com/o/r/pull/2\n" },
        { name: "Bash", input: { command: "gh pr create --draft" }, output: "https://github.com/o/r/pull/1" },
        { name: "Bash", input: { command: "gh pr view 3" }, output: "https://github.com/o/r/pull/3" },
        { name: "Read", input: { command: "gh pr create" }, output: "https://github.com/o/r/pull/4" },
      ],
    };
    expect(sessionPrs(session).map((pr) => pr.key)).toEqual(["o/r#1", "o/r#2"]);
  });

  test("detects Antigravity run_command gh pr create and MCP PR creation calls, once each", () => {
    const session = {
      prLinks: [],
      toolCalls: [
        // Antigravity run_command shell calls.
        { name: "run_command", input: { CommandLine: "git push && gh pr create --draft --fill" }, output: "Command exited with code 0.\n\nhttps://github.com/o/r/pull/10\n" },
        { name: "run_command", input: { CommandLine: "gh -R o/r pr create --title x" }, output: "https://github.com/o/r/pull/11" },
        { name: "run_command", input: { CommandLine: "gh pr new --draft" }, output: "https://github.com/o/r/pull/12" },
        // Duplicate with different owner case is ignored.
        { name: "run_command", input: { CommandLine: "gh pr create --fill" }, output: "https://github.com/O/R/pull/10" },
        // Non-create run_command and non-shell tools are ignored.
        { name: "run_command", input: { CommandLine: "gh pr view 13" }, output: "https://github.com/o/r/pull/13" },
        { name: "read_file", input: { CommandLine: "gh pr create" }, output: "https://github.com/o/r/pull/14" },
        // Lazy Antigravity call_mcp_tool wrappers (direct tool and nested t3-code tool_call proxy).
        { name: "call_mcp_tool", input: { ServerName: "t3-code", ToolName: "pull_request_create", Arguments: { draft: true } }, output: '{"url":"https://github.com/o/r/pull/15"}' },
        { name: "call_mcp_tool", input: { ServerName: "github", ToolName: "create_pull_request", Arguments: {} }, output: '{"html_url":"https://github.com/o/r/pull/16"}' },
        { name: "call_mcp_tool", input: { ServerName: "t3-code", ToolName: "tool_call", Arguments: { name: "pull_request_create", arguments: {} } }, output: '{"url":"https://github.com/o/r/pull/17"}' },
        { name: "call_mcp_tool", input: { ServerName: "t3-code", ToolName: "tool_call", Arguments: '{"name":"pull_request_create","arguments":{}}' }, output: '{"url":"https://github.com/o/r/pull/18"}' },
        // Deferred T3 Code tool_call proxies.
        { name: "mcp_t3-code_tool_call", input: { name: "pull_request_create", arguments: { draft: true } }, output: 'Created At: 2026-12-25T16:21:23+09:00\n{"url":"https://github.com/o/r/pull/19"}' },
        { name: "mcp__t3-code__tool_call", input: { name: "pull_request_create", arguments: {} }, output: '{"url":"https://github.com/o/r/pull/20"}' },
        // Direct MCP PR creation tools.
        { name: "pull_request_create", input: {}, output: '{"url":"https://github.com/o/r/pull/21"}' },
        { name: "mcp_t3-code_pull_request_create", input: {}, output: '{"url":"https://github.com/o/r/pull/22"}' },
        { name: "mcp__t3-code__pull_request_create", input: {}, output: '{"url":"https://github.com/o/r/pull/23"}' },
        { name: "mcp__github__create_pull_request", input: {}, output: '{"html_url":"https://github.com/o/r/pull/24"}' },
        // Non-create MCP PR tools and malformed inputs are ignored.
        { name: "call_mcp_tool", input: { ServerName: "t3-code", ToolName: "pull_request_read" }, output: '{"url":"https://github.com/o/r/pull/25"}' },
        { name: "mcp_t3-code_tool_call", input: { name: "pull_request_merge", arguments: {} }, output: '{"url":"https://github.com/o/r/pull/26"}' },
        { name: "mcp_t3-code_tool_call", input: { name: "watch_pull_request", arguments: {} }, output: '{"url":"https://github.com/o/r/pull/27"}' },
        { name: "mcp_t3-code_pull_request_read", input: {}, output: '{"url":"https://github.com/o/r/pull/28"}' },
        { name: "call_mcp_tool", input: null, output: "https://github.com/o/r/pull/29" },
      ],
    };
    expect(sessionPrs(session).map((pr) => pr.key)).toEqual([
      "o/r#10", "o/r#11", "o/r#12",
      "o/r#15", "o/r#16", "o/r#17", "o/r#18",
      "o/r#19", "o/r#20",
      "o/r#21", "o/r#22", "o/r#23", "o/r#24",
    ]);
  });

  test("a PR link a git server prints on push counts; the new-PR hint does not", () => {
    const output = "To https://github.com/o/r.git\n   abc1234..def5678  b -> b\nremote: View pull request for b => https://github.com/o/r/pull/9\nremote: https://github.com/o/r/pull/new/c\n";
    const session = { prLinks: [], toolCalls: [{ name: "exec", input: "tools.exec_command({cmd: 'git push'})", output }] };
    expect(sessionPrs(session).map((pr) => pr.key)).toEqual(["o/r#9"]);
  });

  test("pushed branches come from git push output, once each", () => {
    const session = {
      toolCalls: [
        // A new branch over ssh, with GitHub's hint; an update, a forced update and an
        // explicit ref over https; rejected, up-to-date, deleted and tag refs do not count.
        { name: "Bash", input: { command: "git push -u origin feature" }, output: "remote: \nremote: Create a pull request for 'feature' on GitHub by visiting:\nremote:      https://github.com/O/R/pull/new/feature\nremote: \nTo github.com:O/R.git\n * [new branch]      feature -> feature\nbranch 'feature' set up to track 'origin/feature'.\n" },
        { name: "Bash", input: { command: "git push" }, output: "To https://github.com/o/r.git\r\n   abc1234..def5678  feature -> feature\r\n + 1111111...2222222 fix -> fix (forced update)\r\n   3333333..4444444  HEAD -> refs/heads/topic\n" },
        { name: "Bash", input: { command: "git push --all" }, output: "To https://github.com/o/r\n ! [rejected]        main -> main (fetch first)\n = [up to date]      old -> old\n - [deleted]         gone\n * [new tag]         v1 -> v1\nerror: failed to push some refs\n" },
        // Output that only mentions a ref line outside a push block, and a quiet push.
        { name: "Bash", input: { command: "cat notes.txt" }, output: "   abc1234..def5678  x -> x\n" },
        { name: "Bash", input: { command: "git push -q" }, output: "" },
        { name: "Bash", input: { command: "git push other" }, output: "To https://gitlab.com/g/p.git\n * [new branch]      mr -> mr\n" },
      ],
    };
    expect(sessionPushes(session).map(({ repository, branch, created }) => [repository, branch, created])).toEqual([
      ["O/R", "feature", true],
      ["o/r", "fix", false],
      ["o/r", "topic", false],
      ["https://gitlab.com/g/p.git", "mr", true],
    ]);
  });
});

describe("revert matching", () => {
  const pr = { number: 7, url: "https://github.com/o/r/pull/7", title: "Add the widget", mergedAt: "2026-11-02T00:00:00Z" };
  const revert = (fields) => ({ number: 9, title: "Revert something", body: "", mergedAt: "2026-11-03T00:00:00Z", ...fields });

  test("names the PR by number, URL or exact title", () => {
    expect(reverts(revert({ body: "Reverts o/r#7" }), pr)).toBe(true);
    expect(reverts(revert({ body: "Reverts #7." }), pr)).toBe(true);
    expect(reverts(revert({ body: "See https://github.com/O/R/pull/7" }), pr)).toBe(true);
    expect(reverts(revert({ title: 'Revert "Add the widget"' }), pr)).toBe(true);
    expect(reverts(revert({ body: 'This reverts "Add the widget".' }), pr)).toBe(true);
  });

  test("ignores other numbers, itself and earlier reverts", () => {
    expect(reverts(revert({ body: "Reverts #70 and #17" }), pr)).toBe(false);
    expect(reverts(revert({ body: "https://github.com/o/r/pull/77" }), pr)).toBe(false);
    expect(reverts(revert({ title: 'Revert "Add the widget twice"' }), pr)).toBe(false);
    expect(reverts(revert({ number: 7, body: "#7" }), pr)).toBe(false);
    expect(reverts(revert({ body: "#7", mergedAt: "2026-11-01T00:00:00Z" }), pr)).toBe(false);
  });
});

test("quantile interpolates between ranks", () => {
  expect(quantile([], 0.5)).toBeNull();
  expect(quantile([3, 1, 2], 0.5)).toBe(2);
  expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
  expect(quantile([0, 10], 0.9)).toBe(9);
});
