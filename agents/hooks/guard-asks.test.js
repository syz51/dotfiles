import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askViolation, findBoardAskViolation, parseBoardAskCommand } from "./guard-asks.js";

const HOOK = join(import.meta.dir, "guard-asks.js");
const POLICY = JSON.parse(readFileSync(join(import.meta.dir, "ask-policy.json"), "utf8"));
const verdict = (input, policy = POLICY) => askViolation(input, policy);

describe("the policy file", () => {
  test("names the same reasons as GEMINI.md's Autonomy section and work-board-reference.md, and only-me for actions", () => {
    const autonomy = readFileSync(join(import.meta.dir, "..", "..", "gemini", "GEMINI.md"), "utf8").match(/\n## Autonomy\n((?:(?!\n## )[\s\S])*)/)[1];
    const inlineList = autonomy.match(/^- Ask only for `~\/\.config\/agents\/hooks\/ask-policy\.json` \(([^)]+)\)/m)[1];
    const listed = [...inlineList.matchAll(/`([a-z-]+)`/g)].map((match) => match[1]);
    expect(Object.keys(POLICY.reasons)).toEqual(listed);
    expect(listed).toContain("only-me");
    expect(POLICY.action_reasons).toEqual(["only-me"]);

    const boardRef = readFileSync(join(import.meta.dir, "..", "..", "gemini", "docs", "work-board-reference.md"), "utf8");
    const detailedBlock = boardRef.match(/- Ask \(`ask_user` or chat\) only for reasons[^\n]*\n((?: {2}- [^\n]*\n)+)/)[1];
    const detailedListed = [...detailedBlock.matchAll(/^ {2}- `([a-z-]+)`: /gm)].map((match) => match[1]);
    expect(Object.keys(POLICY.reasons)).toEqual(detailedListed);

    const neverLine = autonomy.match(/^- Never ask for:\s*(.+)$/m)[1];
    const neverItems = neverLine.replace(/\([^)]*\)/g, "").split(";").map((item) => item.trim()).filter(Boolean);
    expect(POLICY.never).toHaveLength(neverItems.length);
  });
});

describe("it lets through", () => {
  test.each([
    [{ question: "What: pick a J-Quants plan.\nWhy it waits on you: Reason: cost. It is a paid plan." }],
    [{ question: "Why it waits on you (Reason: design): the layout is a taste call." }],
    [{ question: "reason: `outside` — posting upstream", kind: "decision" }],
    [{ question: "Why it waits on you: Reason: only-me. The screen must be unlocked.", kind: "action" }],
    [{ question: "Reason: IRREVERSIBLE. Delete ~/.t3-fork for good?" }],
    // Markup, quotes, a copied placeholder and a space for the hyphen.
    [{ question: "**Reason:** cost" }],
    [{ question: 'Reason: "design"' }],
    [{ question: "Reason: <design>" }],
    [{ question: "Reason: only me, the screen is locked", kind: "action" }],
    [{ question: "Reason: cost because the plan is paid" }],
    // An earlier "reason:" in the text does not hide the labelled one.
    [{ question: "What: CI fails; the reason: missing secret. Why it waits on you: Reason: only-me.", kind: "action" }],
  ])("%j", (input) => expect(verdict(input)).toBeUndefined());

  test("a reason the user adds with capitals, digits or underscores", () => {
    const policy = { ...POLICY, reasons: { ...POLICY.reasons, legal_review: "legal", API2: "api" } };
    expect(verdict({ question: "Reason: legal_review" }, policy)).toBeUndefined();
    expect(verdict({ question: "Reason: API2" }, policy)).toBeUndefined();
  });
});

describe("it blocks", () => {
  test("an ask with no reason, and lists the reasons and what to do instead", () => {
    const reason = verdict({ question: "Should I fast-forward the trading checkout?" });
    expect(reason).toMatch(/names no reason/);
    for (const name of Object.keys(POLICY.reasons)) expect(reason).toContain(`- ${name}: `);
    expect(reason).toContain("a hook, guard or instruction blocks a safe step");
  });

  test("an unlisted reason", () => {
    expect(verdict({ question: "Reason: hook. The guard refused git switch." })).toMatch(/`Reason: hook\.?[^`]*` is not a listed reason/);
  });

  test("an action ask for anything but only-me", () => {
    expect(verdict({ question: "Reason: design. Please merge PR #105.", kind: "action" })).toMatch(/an action ask hands the user a step/);
  });

  test("a missing question", () => {
    expect(verdict({})).toMatch(/names no reason/);
    expect(verdict(undefined)).toMatch(/names no reason/);
  });
});

describe("as a hook", () => {
  const run = (toolInput, env = {}) => spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: "mcp__board__ask_user", tool_input: toolInput }),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

  test("exits 2 with the reason on stderr for a blocked ask", () => {
    const result = run({ question: "Can you run git pull in trading?", kind: "action" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^Blocked by the guard-asks hook: the ask names no reason/);
  });

  test("exits 0 for an allowed ask", () => {
    const result = run({ question: "Reason: cost. Subscribe to the Light plan?" });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("fails open with a non-blocking error when the policy cannot be read", () => {
    const result = run({ question: "no reason" }, { ASK_POLICY: "/nonexistent/ask-policy.json" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/ENOENT|no such file/i);
  });

  test("checks Bash `board ask` commands when invoked with tool_name Bash", () => {
    const blocked = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", cwd: "/tmp", tool_input: { command: 'board ask "No reason here"' } }),
      encoding: "utf8",
    });
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toMatch(/^Blocked by the guard-asks hook: the ask names no reason/);

    const allowed = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", cwd: "/tmp", tool_input: { command: 'board ask "Reason: design. Pick A or B?"' } }),
      encoding: "utf8",
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stderr).toBe("");

    // Unrelated Bash commands skip loading ASK_POLICY altogether
    const unrelated = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", cwd: "/tmp", tool_input: { command: "ls -la" } }),
      encoding: "utf8",
      env: { ...process.env, ASK_POLICY: "/nonexistent/ask-policy.json" },
    });
    expect(unrelated.status).toBe(0);
    expect(unrelated.stderr).toBe("");
  });
});

describe("board ask CLI parsing", () => {
  test("parses flags and positional question accurately", () => {
    expect(parseBoardAskCommand(["board", "ask", "Reason: design. Pick A?"])).toEqual({
      question: "Reason: design. Pick A?",
      kind: "decision",
    });
    expect(parseBoardAskCommand([
      "/Users/me/.cargo/bin/board",
      "--agent",
      "t3:11a1",
      "--register",
      "ask",
      "--board",
      "dotfiles",
      "--task",
      "dotfiles-822",
      "--kind",
      "action",
      "--option",
      "Done",
      "--",
      "Reason: only-me. Unlock screen",
    ])).toEqual({
      question: "Reason: only-me. Unlock screen",
      kind: "action",
    });
    expect(parseBoardAskCommand(["board", "ask", "--kind=action", "--question=Reason: only-me. Approve"])).toEqual({
      question: "Reason: only-me. Approve",
      kind: "action",
    });
    expect(parseBoardAskCommand(["board", "ask", "Reason: design. Merge?", "--action"])).toEqual({
      question: "Reason: design. Merge?",
      kind: "action",
    });
    expect(parseBoardAskCommand([
      "board",
      "ask",
      "--board",
      "dotfiles",
      "--set-reserve-exempt",
      "true",
      "Allow? Reason: design",
    ])).toEqual({
      question: "Allow? Reason: design",
      kind: "decision",
    });
    expect(parseBoardAskCommand([
      "board",
      "ask",
      "--board",
      "dotfiles",
      "--set-reserve-exempt=false",
      "Allow? Reason: design",
    ])).toEqual({
      question: "Allow? Reason: design",
      kind: "decision",
    });
  });

  test("ignores non-ask commands, board asks, and help invocations", () => {
    expect(parseBoardAskCommand(["echo", "board", "ask", "no reason"])).toBeUndefined();
    expect(parseBoardAskCommand(["board", "asks", "--status", "open"])).toBeUndefined();
    expect(parseBoardAskCommand(["board", "help", "ask"])).toBeUndefined();
    expect(parseBoardAskCommand(["board", "--help"])).toBeUndefined();
    expect(parseBoardAskCommand(["board", "ask", "--help"])).toBeUndefined();
    expect(parseBoardAskCommand(["board", "ask", "-h"])).toBeUndefined();
  });

  test("findBoardAskViolation checks board ask inside shell pipelines, wrappers, and chains", () => {
    expect(findBoardAskViolation('board ask "Should I pick A?"', "/tmp", POLICY)).toMatch(/names no reason/);
    expect(findBoardAskViolation('board ask --option "Reason: design" "Should I pick A?"', "/tmp", POLICY)).toMatch(/names no reason/);
    expect(findBoardAskViolation('board ask --kind action "Reason: design. Merge PR"', "/tmp", POLICY)).toMatch(/an action ask hands the user a step/);
    expect(findBoardAskViolation('board status && sh -c \'board ask "No reason"\'', "/tmp", POLICY)).toMatch(/names no reason/);
    // env -S word separator (\_) and xargs smuggling cannot bypass the guard
    expect(findBoardAskViolation(`env -S 'board\\_ask\\_"No reason"'`, "/tmp", POLICY)).toMatch(/names no reason/);
    expect(findBoardAskViolation(`echo 'ask "No reason"' | xargs board`, "/tmp", POLICY)).toMatch(/xargs supplies arguments to `board`/);
    expect(findBoardAskViolation(`echo '--kind action' | xargs board ask "Reason: design. Merge?"`, "/tmp", POLICY)).toMatch(/xargs supplies arguments to `board ask`/);
    expect(findBoardAskViolation(`echo 'board ask "No reason"' | xargs sh -c`, "/tmp", POLICY)).toMatch(/xargs runs a command the guard cannot inspect/);
    // Dynamic subcommand via xargs -I{}, shell expansion, brace expansion, or glob cannot bypass the guard
    expect(findBoardAskViolation(`printf "ask\\n" | xargs -I{} board {} --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in the `board` subcommand/);
    expect(findBoardAskViolation(`printf "ask\\n" | xargs -I{} board --agent a {} --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in the `board` subcommand/);
    expect(findBoardAskViolation(`SUB=ask; board "$SUB" --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in the `board` subcommand/);
    expect(findBoardAskViolation(`board a* --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in the `board` subcommand/);
    expect(findBoardAskViolation(`board [a]sk --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in the `board` subcommand/);
    expect(findBoardAskViolation(`board {ask,ls} --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in the `board` subcommand/);
    expect(findBoardAskViolation(`OPT=agent; board --"$OPT" a ask --board dotfiles "No reason"`, "/tmp", POLICY)).toMatch(/fills in a `board` option/);
    // Dynamic --kind or option name cannot bypass the action_reasons check
    expect(findBoardAskViolation(`K=action; board ask --board dotfiles --kind "$K" "Pick. Reason: design"`, "/tmp", POLICY)).toMatch(/fills in `--kind`/);
    expect(findBoardAskViolation(`K=action; board ask --board dotfiles --kind="$K" "Pick. Reason: design"`, "/tmp", POLICY)).toMatch(/fills in `--kind`/);
    expect(findBoardAskViolation(`board ask --board dotfiles --kind a* "Pick. Reason: design"`, "/tmp", POLICY)).toMatch(/fills in `--kind`/);
    expect(findBoardAskViolation(`FLAG=action; board ask --board dotfiles --"$FLAG" "Pick. Reason: design"`, "/tmp", POLICY)).toMatch(/fills in a `board ask` option/);
    expect(findBoardAskViolation(`OPT=option; board ask --"$OPT" --help "No reason"`, "/tmp", POLICY)).toMatch(/fills in a `board ask` option/);
    // --set-reserve-exempt value does not leak into question text
    expect(findBoardAskViolation(`board ask --board dotfiles --set-reserve-exempt "Reason: design" "No reason here"`, "/tmp", POLICY)).toMatch(/names no reason/);
    expect(findBoardAskViolation(`board ask --board dotfiles --set-reserve-exempt true "Allow? Reason: design"`, "/tmp", POLICY)).toBeUndefined();
    // Literal non-ask board subcommands with xargs -I{} and variables inside quoted question text stay allowed
    expect(findBoardAskViolation("echo dotfiles-822 | xargs board show", "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation("printf 'dotfiles\\n' | xargs -I{} board show --board {}", "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation(`board --agent "$AGENT" show dotfiles-822`, "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation(`board --agent="$AGENT" show dotfiles-822`, "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation(`board ask --board "$B" --kind decision "Pick $OPT? Reason: design"`, "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation('board ask --kind action "Reason: only-me. Unlock screen"', "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation("board ask --help", "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation("board asks --status all", "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation('echo "board ask no reason"', "/tmp", POLICY)).toBeUndefined();
    expect(findBoardAskViolation('git commit -m "wire board ask CLI"', "/tmp", POLICY)).toBeUndefined();
  });
});
