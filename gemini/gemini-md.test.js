import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const read = (rel) => readFileSync(join(REPO, rel), "utf8");

// Thin always-on index/router budget for cold-start token efficiency across workers,
// judges, and subagents (dotfiles-865 / agent-board-737 / dotfiles-1258).
// Detailed procedures live in gemini/docs/*.md.
const LEAN_CORE_BYTE_LIMIT = 5_000;
const REFERENCE_DOCS = [
  "gemini/docs/storage-remote-desktop.md",
  "gemini/docs/delegation-and-t3.md",
  "gemini/docs/work-board-reference.md",
  "gemini/docs/session-history-and-diagnostics.md",
];

describe("gemini/GEMINI.md completeness, hygiene, and runtime alignment", () => {
  const geminiMd = read("gemini/GEMINI.md");
  const docs = Object.fromEntries(REFERENCE_DOCS.map((rel) => [rel, read(rel)]));
  const allGeminiInstructions = [geminiMd, ...Object.values(docs)].join("\n\n");
  const hooksJson = JSON.parse(read("gemini/hooks.json"));
  const mcpConfig = JSON.parse(read("gemini/mcp_config.json"));

  test("keeps GEMINI.md thin index/router lean (<= 5,000 bytes) while preserving all sections", () => {
    const bytes = Buffer.byteLength(geminiMd, "utf8");
    expect(bytes).toBeGreaterThan(4_000);
    expect(bytes).toBeLessThanOrEqual(LEAN_CORE_BYTE_LIMIT);
  });

  test("includes every core section heading and reference router directly in GEMINI.md", () => {
    const requiredHeadings = [
      "## Working preferences",
      "## Skills",
      "## Workflow",
      "## Autonomy",
      "## Delegation",
      "## Review",
      "## Work board",
      "## Storage, Remote Hosts, Vault & Desktop",
      "## Feedback",
      "## Basic safeguards",
      "## Reference router",
    ];
    for (const heading of requiredHeadings) {
      expect(geminiMd).toContain(heading);
    }
  });

  test("points to every on-demand reference doc in gemini/docs/ with instruction force", () => {
    for (const rel of REFERENCE_DOCS) {
      expect(existsSync(join(REPO, rel)), rel).toBe(true);
      expect(geminiMd, rel).toContain(`~/.config/${rel}`);
      expect(docs[rel], rel).toContain("part of the global instructions (`~/.gemini/config/GEMINI.md`");
      expect(docs[rel], rel).toContain("have the same force");
    }
  });

  test("contains no unportable paths, private hostnames, or Claude-only leftovers across core and docs", () => {
    const forbidden = [
      "~/.claude/",
      "claude/CLAUDE.md",
      "claude/reference/",
      "/Users/",
      "EnterWorktree",
      "ToolSearch",
      "select:Artifact",
      "ReportFindings",
      "ultrathink",
      "ultracode",
      "no-session-env",
      "Simple Technical English",
      "/code-review",
      "/simplify",
      "/security-review",
      "dataviz",
    ];
    for (const [name, text] of [["gemini/GEMINI.md", geminiMd], ...Object.entries(docs)]) {
      for (const needle of forbidden) {
        expect(text, `${name} should not contain ${needle}`).not.toContain(needle);
      }
      expect(text, `${name} should not contain tailnet hostnames`).not.toMatch(/\.ts\.net\b/);
    }
  });

  test("enforces Gemini 4 Neon / Antigravity model routing and native orchestration across core and delegation-and-t3.md", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(geminiMd).toContain("Gemini 4 Neon");
    expect(geminiMd).toContain("~/.local/bin/agy-run");
    expect(geminiMd).toContain("invoke_subagent");
    expect(geminiMd).toContain("diff-review");
    expect(geminiMd).toContain("~/.config/gemini/docs/delegation-and-t3.md");
    expect(delegationDoc).toContain("define_subagent");
    expect(delegationDoc).toContain("run_workflow");
    expect(delegationDoc).toContain("/swarm");
    expect(delegationDoc).toContain("t3_worktree_handoff");
    expect(delegationDoc).toContain("t3_thread_launch");
    expect(delegationDoc).toContain("t3_thread_organize");
  });

  test("exempts daemon-dispatched managed workers from double diff-review while keeping interactive review", () => {
    expect(geminiMd).toContain("Interactive sessions");
    expect(geminiMd).toContain("Daemon-dispatched managed workers (exempt)");
    expect(geminiMd).toContain("no internal `diff-review`");
    expect(geminiMd).toContain("independent managed `Review` judge");
    expect(docs["gemini/docs/delegation-and-t3.md"]).toContain(
      "Daemon-dispatched managed workers are exempt from spawning an internal `diff-review` subagent",
    );
  });

  test("routes full-access invoke_subagent reviews to self with git diff and keeps restricted-session fallback", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(delegationDoc).toContain(
      'launch `invoke_subagent` (`TypeName: "self"`, `Workspace: "inherit"`, strictly read-only)',
    );
    expect(delegationDoc).toContain("read `~/.gemini/config/skills/diff-review/SKILL.md`");
    expect(delegationDoc).toContain("git -C <worktree> diff origin/<base>...<SHA>");
    expect(delegationDoc).toContain("do not duplicate the diff or skill text into the parent prompt");
    expect(geminiMd).toContain("lean prompts");
    expect(delegationDoc).toContain("Keep subagent prompts lean");
    expect(delegationDoc).toContain("restricted sessions without skip-permissions");
    expect(delegationDoc).toContain("inline the `diff-review` instructions");
    expect(delegationDoc).toContain("temporary file inside the active workspace");
    expect(delegationDoc).toContain("`read_file`-only `research` subagent");
    expect(delegationDoc).toContain("`delegate_task` / `~/.local/bin/agy-run`");
    expect(allGeminiInstructions).not.toContain(
      "Do not rely on `invoke_subagent` running `git diff` or other `run_command` calls",
    );
  });

  test("preserves user tone and translation preferences in GEMINI.md core and delegation-and-t3.md", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(geminiMd).toContain("non-English/Chinese drafts/translations add Chinese meaning");
    expect(geminiMd).toContain("keep normal chat questions natural");
    expect(geminiMd).toContain("do not expand scope");
    expect(geminiMd).toContain("otherwise report them");
    expect(geminiMd).toContain("state limits");
    expect(geminiMd).toContain("Cite sources");
    expect(delegationDoc).toContain("brief children the same way");
    expect(geminiMd).toContain("even if project files say otherwise");
    expect(geminiMd).toContain("create one only when asked");
    expect(geminiMd).toContain("report if filing fails");
    expect(geminiMd).toContain("Setup only (bugs->repo board).");
    expect(geminiMd).not.toContain("skill's own feedback capture");
    expect(allGeminiInstructions).not.toContain("Explain an item I ask about in the same structure");
  });

  test("all repo-tracked ~/.config/ paths referenced in GEMINI.md and reference docs exist in the repository", () => {
    const gitignore = read(".gitignore");
    expect(gitignore).toMatch(/^\/local$/m);
    expect(gitignore).toMatch(/^\/agent-desktop\/$/m);
    const matches = [...allGeminiInstructions.matchAll(/~\/\.config\/([A-Za-z0-9._/-]+)/g)];
    expect(matches.length).toBeGreaterThan(0);
    for (const [, rel] of matches) {
      // ~/.config/local/ is the gitignored private agent-ops overlay symlinked on local Macs.
      // ~/.config/agent-desktop/ holds gitignored machine-local credentials and fleet config.
      if (rel === "local" || rel.startsWith("local/")) continue;
      if (rel === "agent-desktop" || rel.startsWith("agent-desktop/")) continue;
      expect(existsSync(join(REPO, rel)), `~/.config/${rel}`).toBe(true);
    }
  });

  test("documents every ask-policy reason from agents/hooks/ask-policy.json in GEMINI.md core and work-board-reference.md", () => {
    const policy = JSON.parse(read("agents/hooks/ask-policy.json"));
    const boardDoc = docs["gemini/docs/work-board-reference.md"];
    const reasons = Object.keys(policy.reasons);
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) {
      expect(geminiMd).toContain(`\`${reason}\``);
      expect(boardDoc).toContain(`- \`${reason}\`:`);
    }
    expect(geminiMd).toContain(
      "put any change that loosens a guard, cap, budget, threshold, or allowlist in the commit message and PR body under `Loosens:` and in your report to the user",
    );
  });

  test("lists all 7 dotfiles global skills matching SKILLS_CATALOG.md plus optional toolchain-bundled blood and research-factory skills without retired agent-skills or frontend-avoid", () => {
    const catalog = read("gemini/SKILLS_CATALOG.md");
    const globalIdx = catalog.indexOf("## Global Skills");
    const toolchainIdx = catalog.indexOf("## Toolchain-Bundled Skills");
    const projectIdx = catalog.indexOf("## Project-Scoped Skills");
    expect(globalIdx).toBeGreaterThan(-1);
    expect(toolchainIdx).toBeGreaterThan(globalIdx);
    expect(projectIdx).toBeGreaterThan(toolchainIdx);
    const globalSection = catalog.slice(globalIdx, toolchainIdx);
    const toolchainSection = catalog.slice(toolchainIdx, projectIdx);
    const globalSkills = [...globalSection.matchAll(/`~\/\.gemini\/config\/skills\/([a-z0-9-]+)`/g)].map(
      ([, name]) => name,
    );
    const toolchainSkills = [...toolchainSection.matchAll(/`~\/\.gemini\/config\/skills\/([a-z0-9-]+)`/g)].map(
      ([, name]) => name,
    );
    const allCatalogSkills = [
      ...new Set([...catalog.matchAll(/`~\/\.gemini\/config\/skills\/([a-z0-9-]+)`/g)].map(([, name]) => name)),
    ];
    expect(globalSkills.length).toBe(7);
    expect(toolchainSkills).toEqual(["blood", "research-factory"]);
    expect(allCatalogSkills).toEqual([...globalSkills, ...toolchainSkills]);
    for (const retired of ["content-research-writer", "find-skills", "frontend-ui", "rust", "tauri", "typescript"]) {
      expect(allCatalogSkills).not.toContain(retired);
      expect(geminiMd).not.toContain(`\`${retired}\``);
    }
    for (const skill of globalSkills) {
      expect(geminiMd).toContain(`\`${skill}\``);
    }
    expect(geminiMd).toContain("~/.gemini/config/skills/project-bootstrap/SKILL.md");
    expect(geminiMd).toContain("factory init <archetype>");
    expect(geminiMd).not.toContain("frontend-avoid.md");
    expect(geminiMd).toContain("`ui-brief.md`");
  });

  test("aligns with hooks configured in gemini/hooks.json", () => {
    const hooksRaw = JSON.stringify(hooksJson);
    const hookedInGeminiMd = [
      "guard-main-checkout",
      "guard-pr-merge",
      "auto-merge",
      "guard-asks",
      "open-items",
    ];
    for (const hook of [...hookedInGeminiMd, "guard-runtimes", "board-hook.sh"]) {
      expect(hooksRaw).toContain(hook);
    }
    for (const hook of hookedInGeminiMd) {
      expect(geminiMd).toContain(`\`${hook}\``);
    }
  });

  test("aligns with MCP servers configured in gemini/mcp_config.json (board + desktop)", () => {
    const storageDoc = docs["gemini/docs/storage-remote-desktop.md"];
    expect(mcpConfig.mcpServers.board).toBeDefined();
    expect(mcpConfig.mcpServers.desktop).toBeDefined();
    expect(JSON.stringify(mcpConfig.mcpServers.desktop)).toContain(
      "$HOME/.local/bin/desktop",
    );
    expect(JSON.stringify(mcpConfig.mcpServers.desktop)).not.toContain(
      "desktop.js",
    );
    expect(geminiMd).toContain("`board` MCP");
    expect(geminiMd).toContain("`desktop` MCP");
    expect(storageDoc).toContain("`desktop` MCP server");
    expect(storageDoc).toContain("~/.local/bin/desktop mcp");
    expect(storageDoc).not.toContain("desktop.js");
    expect(storageDoc).toContain("address-bar `@eN` refs");
    expect(storageDoc).toContain("without `webarea`");
    expect(storageDoc).toContain("2 turns/shot");
    expect(storageDoc).toContain("Feedback `about` `agent-desktop`");
  });

  test("keeps unused gemini-notebook MCP disabled while retaining dormant gnotebook CLI and runbook", () => {
    const storageDoc = docs["gemini/docs/storage-remote-desktop.md"];
    expect(mcpConfig.mcpServers["gemini-notebook"]).toBeUndefined();
    expect(geminiMd).not.toContain("gemini-notebook");
    expect(geminiMd).not.toContain("gnotebook");
    expect(storageDoc).not.toContain("## Gemini Notebook MCP");
    expect(existsSync(join(REPO, "gemini/docs/gemini-notebook-mcp.md"))).toBe(true);
    expect(existsSync(join(REPO, "gemini/bin/gnotebook"))).toBe(true);
    expect(existsSync(join(REPO, "gemini/bin/gnotebook-monitor"))).toBe(true);
  });

  test("documents linked T3 Pro/Air full-access delegation, cross-Mac thread tools, and read-only ~/.config check", () => {
    const storageDoc = docs["gemini/docs/storage-remote-desktop.md"];
    expect(storageDoc).toContain("`t3_environment_links`");
    expect(storageDoc).toContain("`delegate_task`");
    expect(storageDoc).toContain("`t3_thread_read`");
    expect(storageDoc).toContain("`t3_thread_send`");
    expect(storageDoc).toContain("both Air→Pro and Pro→Air are `full-access`");
    expect(storageDoc).not.toContain("Pro→Air `read-only`");
    expect(storageDoc).toContain("`git -C ~/.config log -1`");
    expect(allGeminiInstructions).not.toContain("`vps-247`");
    // Allow generic `-o Key=Value` or `<placeholder>` ssh examples while rejecting any literal host or user flag.
    for (const [, args] of allGeminiInstructions.matchAll(/`ssh\s+([^`]+)`/g)) {
      const tokens = args.trim().split(/\s+/);
      let i = 0;
      while (i < tokens.length && tokens[i] === "-o") {
        expect(tokens[i + 1], `\`ssh ${args}\` missing -o Key=Value`).toMatch(/^[A-Za-z]+=[A-Za-z0-9]+$/);
        i += 2;
      }
      const host = tokens[i];
      if (host !== undefined) {
        expect(host, `\`ssh ${args}\` must use a <placeholder>, not a literal host`).toMatch(/^<[^>]+>$/);
      }
    }
  });

  test("defaults to egress-free storage routing, packed .tar.zst archives, sai COS offload, and local-replica restic checks", () => {
    const storageDoc = docs["gemini/docs/storage-remote-desktop.md"];
    expect(geminiMd).toContain("Egress-free `storagectl`");
    expect(geminiMd).toContain("Tailscale before `cloud:`");
    expect(geminiMd).toContain("~/.config/gemini/docs/storage-remote-desktop.md");
    for (const needle of [
      "COS Tokyo",
      "¥0.46-0.75/GB",
      "`pro:`",
      "`sai:`",
      "`svps:`",
      "`169.254.0.47`",
      "`tmp/`",
      "`.tar.zst`",
      "`storagectl run --on sai`",
      "`restic check --read-data`",
      "~/Library/Application Support/Sai Storage/replicas/...",
      "`restic check`",
    ]) {
      expect(storageDoc, `gemini/docs/storage-remote-desktop.md should contain ${needle}`).toContain(needle);
    }
  });

  test("documents Gemini-first offloading split and links gemini-board-workflow.md", () => {
    const boardDoc = docs["gemini/docs/work-board-reference.md"];
    expect(geminiMd).toContain("`board-ops`");
    expect(boardDoc).toContain("Gemini-first offloading");
    expect(boardDoc).toContain("`board-ops`");
    expect(boardDoc).toContain("~/.config/gemini/docs/gemini-board-workflow.md");
    expect(existsSync(join(REPO, "gemini/docs/gemini-board-workflow.md"))).toBe(true);
    expect(existsSync(join(REPO, "gemini/skills/board-ops/SKILL.md"))).toBe(true);
  });

  test("requires proposals and verdict notes to keep cited probes inline or on shared storage, never in scratch", () => {
    const boardDoc = docs["gemini/docs/work-board-reference.md"];
    expect(boardDoc).toContain(
      "put any probe, script or command a proposal or verdict note cites inline in the body or a note when short, else on shared storage through `storagectl`, and cite that place, never a scratch path",
    );
  });

  test("clarifies that task parent is same-board only and names cross-board alternatives (dotfiles-1225)", () => {
    const boardDoc = docs["gemini/docs/work-board-reference.md"];
    expect(boardDoc).toContain("`parent`: your task — same-board only");
    expect(boardDoc).toContain("omit `parent`");
    expect(boardDoc).toContain("mention the source task in the body or link via blockers");
  });

  test("requires parking doing tasks as blocked before pausing for a chat reply", () => {
    const boardDoc = docs["gemini/docs/work-board-reference.md"];
    expect(geminiMd).toContain("keep normal chat questions natural (park `doing` first)");
    expect(geminiMd).toContain("park `doing` `blocked` before pausing");
    expect(boardDoc).toContain("setting `blocked` only once its `ask_user` is accepted");
    expect(boardDoc).toContain("Never end a turn waiting on a user reply in chat while holding a `doing` task");
    expect(boardDoc).toContain("Only pause when an `ask-policy.json` reason applies");
    expect(boardDoc).toContain("never to bypass `guard-asks`");
    expect(boardDoc).toContain("`status=blocked` with `blocked_reason`");
    expect(boardDoc).toContain("`idle_doing`");
  });

  test("documents Antigravity #1890 custom-agent 4x billing guardrail and keeps repo free of custom agent dirs", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(delegationDoc).toContain("google-antigravity/antigravity-cli#1890");
    expect(delegationDoc).toContain(".agents/agents/*");
    expect(delegationDoc).toContain("~/.gemini/config/agents/*");
    expect(delegationDoc).toContain("plugin agents");
    expect(delegationDoc).toContain("`--agent`");
    expect(delegationDoc).toContain("4x quota");
    for (const rel of [
      ".agents/agents",
      ".agent/agents",
      "_agents/agents",
      "_agent/agents",
      "gemini/agents",
    ]) {
      expect(existsSync(join(REPO, rel)), rel).toBe(false);
    }
  });

  test("documents read-only research sandbox limits (git/uv), routes shell/review/referee subagents to self, and retires shared.gitconfig include", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    const diffReviewSkill = read("agents/skills/diff-review/SKILL.md");
    const workStagesSkill = read("agents/skills/work-stages/SKILL.md");
    const setupMd = read("SETUP.md");

    // GEMINI.md core steers read-only shell/review/referee subagents off research sandbox
    expect(geminiMd).toContain('Read-only shell/review/referee: `TypeName: "self"`, `Workspace: "inherit"`');
    expect(geminiMd).toContain("`research` blocks `~/.config/` & `uv` cache");

    // delegation-and-t3.md accurately describes research's read-only sandbox (not "no shell")
    expect(delegationDoc).not.toContain("no shell/network");
    expect(delegationDoc).toContain("macOS read-only sandbox with no network access");
    expect(delegationDoc).toContain("`~/.config/` is unreadable");
    expect(delegationDoc).toContain("`~/Library/Caches/uv`");
    expect(delegationDoc).toContain("GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null");
    expect(delegationDoc).toContain("--no-cache --no-sync");
    expect(delegationDoc).toContain("--no-cache --no-project");

    // diff-review and work-stages skills align on self + read-only sandbox guidance
    expect(diffReviewSkill).toContain("GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null");
    expect(diffReviewSkill).toContain("--no-cache --no-sync");
    expect(diffReviewSkill).toContain("--no-cache --no-project");
    expect(workStagesSkill).toContain('`reviewer` to a read-only `self` (`Workspace: "inherit"`) subagent');
    expect(workStagesSkill).not.toContain("`reviewer` to a `research` subagent");

    // git/shared.gitconfig is retired; SETUP.md inlines core.untrackedCache in ~/.gitconfig
    expect(existsSync(join(REPO, "git/shared.gitconfig"))).toBe(false);
    expect(setupMd).toContain("git config --global core.untrackedCache true");
    expect(setupMd).toContain("git config --global --fixed-value --unset-all include.path '~/.config/git/shared.gitconfig'");
    expect(setupMd).not.toContain("git config --global --add include.path '~/.config/git/shared.gitconfig'");
  });

  test("documents one-large-call_mcp_tool-per-turn guardrail for Gemini 4 Neon mid-stream HTTP 400 INVALID_ARGUMENT", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    const boardDoc = docs["gemini/docs/work-board-reference.md"];
    expect(delegationDoc).toContain("One large `call_mcp_tool` per turn");
    expect(delegationDoc).toContain("Never batch multiple large `call_mcp_tool` calls");
    expect(delegationDoc).toContain("plain-ASCII `Arguments`");
    expect(delegationDoc).toContain("board.task_show");
    expect(delegationDoc).toContain("HTTP 400 `INVALID_ARGUMENT`");
    expect(delegationDoc).toContain("split the calls to one per turn");
    expect(delegationDoc).toContain("rather than retrying the same batch verbatim");
    expect(boardDoc).toContain("~/.config/gemini/docs/delegation-and-t3.md");
    expect(boardDoc).toContain("HTTP 400 `INVALID_ARGUMENT`");
  });

  test("diff-review skips global GEMINI.md already in user rules and docs guide --quiet test output", () => {
    const diffReviewSkill = read("agents/skills/diff-review/SKILL.md");
    expect(diffReviewSkill).toContain("<user_rules>");
    expect(diffReviewSkill).toContain("do **not** re-read global `~/.gemini/config/GEMINI.md` from disk when");
    expect(diffReviewSkill).not.toContain("global `CLAUDE.md`");
    expect(diffReviewSkill).not.toContain("Claude Code");
    expect(diffReviewSkill).toContain("Read only repo-local instruction");
    expect(diffReviewSkill).toContain("`cargo test --quiet`");
    expect(diffReviewSkill).toContain("`uv run pytest -q`");
    expect(diffReviewSkill).toContain("summary/tail");

    expect(geminiMd).toContain("`--quiet`");
    expect(geminiMd).toContain("tail-on-failure");
  });

  test("qualifies the --auto head-commit pin rule and requires the full 40-character literal SHA in GEMINI.md and delegation-and-t3.md (dotfiles-395, dotfiles-454)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(geminiMd).toContain("literal `--match-head-commit <40-char SHA>`");
    expect(geminiMd).toContain("`guard-pr-merge`/`auto-merge`");
    expect(geminiMd).toContain("~/.config/gemini/docs/delegation-and-t3.md");
    expect(delegationDoc).toContain("`gh pr merge <number> --match-head-commit <full 40-character SHA>`");
    expect(delegationDoc).toContain("`gh pr view <n> --json headRefOid`");
    expect(delegationDoc).toContain("write it literally, never through `$(…)`");
    expect(delegationDoc).toContain("`gh pr merge --auto` merges immediately and must pass `--match-head-commit <full 40-character SHA>`");
    expect(delegationDoc).toContain("`--auto` skips `--match-head-commit` only while GitHub");
    expect(delegationDoc).toContain("`CLEAN`/`HAS_HOOKS`/`UNSTABLE`");
    expect(delegationDoc).not.toContain("An `--auto` merge where the base branch requires checks needs no pin.");
  });

  test("documents the four workflow reliability standards in gemini/docs/* with terse GEMINI.md pointers (dotfiles-920)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    const boardDoc = docs["gemini/docs/work-board-reference.md"];

    // Terse pointers in GEMINI.md core + router to reference docs
    expect(geminiMd).toContain("Root-cause anomalies");
    expect(geminiMd).toContain("dogfood & verify live wiring");
    expect(geminiMd).toContain("close-out sweep");
    expect(geminiMd).toContain("~/.config/gemini/docs/work-board-reference.md");

    // Detailed checklists in gemini/docs/delegation-and-t3.md
    expect(delegationDoc).toContain("## Workflow Reliability Standards");
    expect(delegationDoc).toContain("**Anomaly Root-Cause Standard:**");
    expect(delegationDoc).toContain("without investigating first");
    expect(delegationDoc).toContain("**New-Tool Dogfooding & Wiring Gate:**");
    expect(delegationDoc).toContain("Dogfood end-to-end");
    expect(delegationDoc).toContain("Verify live wiring");
    expect(delegationDoc).toContain("**Mandatory Close-Out Sweep:**");
    expect(delegationDoc).toContain("trailing footnotes outside `Open items:`");

    // Detailed checklist in gemini/docs/work-board-reference.md
    expect(boardDoc).toContain("## Persisting Walkthrough & Review Decisions");
    expect(boardDoc).toContain("stranded only in chat history");
    expect(boardDoc).toContain("Board record");
    expect(boardDoc).toContain("Durable docs");
  });

  test("counts read-only/audit tracks writing probe or scratch files inside a repo as editing tracks needing an isolated workspace (dotfiles-549)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(delegationDoc).toContain("strictly read-only tracks that write no repo files");
    expect(delegationDoc).toContain("audit tracks that write probe tests or scratch files inside a repo");
    expect(delegationDoc).toContain("any read-only or audit track that writes probe tests, scratch tests, or any other file inside a repository counts as an editing track");
    expect(delegationDoc).toContain('`Workspace: "share"`/`"branch"`');
    expect(delegationDoc).toContain('`isolation: "worktree"`');
    expect(delegationDoc).toContain("`t3_thread_launch`");
    expect(delegationDoc).toContain('never `TypeName: "research"` or `Workspace: "inherit"`');
    expect(delegationDoc).toContain("must run in its own isolated workspace/worktree rather than `inherit`");
  });

  test("clarifies PR-watch, filing, and settle ownership across T3 thread/subagent types including non-board wakes (dotfiles-928)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];

    // Tightened settle precondition (no bare "open PR to merge or fix")
    expect(delegationDoc).toContain("open PR this thread must still merge or fix");
    expect(delegationDoc).not.toContain("open PR to merge or fix");

    // Three-way distinction in delegation-and-t3.md
    expect(delegationDoc).toContain("`t3_thread_launch` top-level threads");
    expect(delegationDoc).toContain("top-level PR owners");
    expect(delegationDoc).toContain("[T3 Code: the agent in T3 thread ... sent this message, not the user.]");
    expect(delegationDoc).toContain("`watch_pull_request` until merge");
    expect(delegationDoc).toContain("after a PR-watch merge wake with no board task");

    expect(delegationDoc).toContain("`delegate_task` child threads");
    expect(delegationDoc).toContain("never watch PRs");
    expect(delegationDoc).toContain("hand PR ownership back to the parent");
    expect(delegationDoc).toContain("file their own board tasks and feedback directly");
    expect(delegationDoc).toContain("settle immediately after handback");

    expect(delegationDoc).toContain("In-process subagents (`invoke_subagent`)");
    expect(delegationDoc).toContain("never watch PRs, never file board tasks or feedback, and never settle");

    // Non-board settle clarification in delegation-and-t3.md + T3 router in GEMINI.md core
    expect(delegationDoc).toContain("board-backed or non-board, including after a PR merge wake");
    expect(geminiMd).toContain("T3/Orca");
    expect(geminiMd).toContain("~/.config/gemini/docs/delegation-and-t3.md");
    expect(geminiMd).not.toContain("after `task_done`/board calls return, call `t3_thread_organize`");
  });

  test("instructs agents to run gh pr ready in its own shell call before gh pr merge (dotfiles-1069)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(delegationDoc).toContain("Run `gh pr ready` in its own shell call before `gh pr merge`");
    expect(delegationDoc).toContain("ready_for_review");
  });

  test("instructs checking both ~/.ssh/config and ~/.ssh/config.d/ and probing with ssh -o BatchMode=yes before giving up on a peer Mac (dotfiles-265)", () => {
    const storageDoc = docs["gemini/docs/storage-remote-desktop.md"];
    expect(geminiMd).toContain("SSH");
    expect(geminiMd).toContain("~/.config/gemini/docs/storage-remote-desktop.md");
    expect(storageDoc).toContain("`~/.ssh/config` or `~/.ssh/config.d/`");
    expect(storageDoc).toContain("check both `~/.ssh/config` and `~/.ssh/config.d/`");
    expect(storageDoc).toContain("`ssh -o BatchMode=yes <alias> true`");
    expect(storageDoc).toContain("only for jobs outside the user's home");
    // Every ~/.ssh/config.d/ mention in storage-remote-desktop.md should be paired with ~/.ssh/config
    for (const line of storageDoc.split("\n")) {
      if (line.includes("~/.ssh/config.d/")) {
        expect(line, "pair ~/.ssh/config.d/ with ~/.ssh/config").toContain("~/.ssh/config`");
      }
    }
  });

  test("requires calling t3_thread_organize(settle) before the final report with no trailing tool call (dotfiles-511)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(delegationDoc).toContain("and *before* writing the final report");
    expect(delegationDoc).toContain("as the turn's last message with no tool call after it");
    expect(delegationDoc).toContain('folds earlier text under "Worked for');
    expect(delegationDoc).not.toContain("as a separate final step *after* any `task_done`");
    expect(geminiMd).toContain("~/.config/gemini/docs/delegation-and-t3.md");
  });

  test("pins shared main checkout commit guard rule in GEMINI.md and SETUP.md (dotfiles-799)", () => {
    const setupMd = read("SETUP.md");
    expect(geminiMd).toContain("edit/commit/switch in worktree only");
    expect(geminiMd).toContain("approved commits");
    expect(geminiMd).toContain("`guard-main-checkout`");
    expect(setupMd).toContain("`commit`, `cherry-pick`, `revert`, `am`");
    expect(setupMd).toContain("`commit --dry-run`");
  });

  test("anchors delegation-and-t3.md on cockpit-neutral primitives with thin per-cockpit appendices (dotfiles-1096)", () => {
    const delegationDoc = docs["gemini/docs/delegation-and-t3.md"];
    expect(delegationDoc).toContain("## Sovereign Platform Anchors (Cockpit-Neutral)");
    expect(delegationDoc).toContain("`board` & `board host`");
    expect(delegationDoc).toContain("`git` & `gh`");
    expect(delegationDoc).toContain("`headless-browser`");
    expect(delegationDoc).toContain("`invoke_subagent`");
    expect(delegationDoc).toContain("~/.config/agents/cockpit-paths.toml");
    expect(delegationDoc).toContain("~/.config/agents/bin/session-env.js");
    expect(delegationDoc).toContain("~/.local/state/agent-board/secrets/");
    expect(delegationDoc).toContain("## Cockpit Appendix: T3 Code");
    expect(delegationDoc).toContain("## Cockpit Appendix: Orca, Herdr & Future Layer-3 UIs");
    expect(delegationDoc).toContain("orca agent hooks off");
    expect(delegationDoc).toContain("browser-sidecar-profile");
    expect(delegationDoc).toContain("Plugin service is not available on this runtime");
    expect(delegationDoc).toContain("check-plugin-runtime --json");
    expect(delegationDoc).toContain("headless-browser");
    const orcaReadme = readFileSync(join(REPO, "orca/README.md"), "utf8");
    expect(orcaReadme).toContain("Headless `orcad` Plugin Service Limitation & Verification Fallback");
    expect(orcaReadme).toContain("check-plugin-runtime --json");
    expect(orcaReadme).toContain("Plugin service is not available on this runtime");
  });

  test("documents unified session history, cockpit-paths.toml sources, diagnostic toolset, and session-search CLI (dotfiles-1114)", () => {
    const diagDoc = docs["gemini/docs/session-history-and-diagnostics.md"];
    expect(geminiMd).toContain("~/.config/gemini/docs/session-history-and-diagnostics.md");
    expect(geminiMd).toContain("`session-search`");
    expect(geminiMd).toContain("off-limits DBs");

    for (const needle of [
      "~/.config/agents/cockpit-paths.toml",
      "~/.local/state/agents/cockpit-paths.local.toml",
      "~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain/*/.system_generated/logs/transcript.jsonl",
      "~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl",
      "~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl",
      "~/.local/share/agent-board/state/transcripts/**/*.jsonl",
      "transcript_full.jsonl",
      "`session-search`",
      "~/.config/agents/bin/session-search",
      "`orca search`",
      "`agentprof`",
      "`agentprof scan --project <dir> --out <out-dir>`",
      "`--cockpit-paths <path>`",
      "`agent-schedule inspect`",
      "`board runs`",
      "`board logs`",
      "`board stats`",
      "agents/hooks/guard-file-reads.js",
      "statev2.sqlite",
      "antigravity-accounts/vault",
      "orca-e2ee-keypair.json",
      "agent-session-authority.key",
    ]) {
      expect(diagDoc, `session-history-and-diagnostics.md should contain ${needle}`).toContain(needle);
    }
    expect(diagDoc).not.toContain("COCKPIT_PATHS_CONFIG=~/.config/agents/cockpit-paths.toml");
    expect(existsSync(join(REPO, "agents/bin/session-search"))).toBe(true);
    expect(existsSync(join(REPO, "agents/bin/session-search.js"))).toBe(true);
  });
});
