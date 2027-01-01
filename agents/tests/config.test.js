// Offline checks of the shared agent configuration kept in this repository (agents/, gemini/,
// codex/, setups.toml, git/ignore, CI). They read only tracked files, so they run in CI.
// One exception, skipped in CI: the "work board" suite compares codex/hooks.json with what
// the installed `board` prints, so a board upgrade that adds a hook fails here (dotfiles-520).
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CATEGORIES } from "../factory/metrics/reviews.js";
import { isPath, REQUIRED } from "../factory/setups/cli.js";
import { BUDGET_MS as AUTO_MERGE_BUDGET_MS } from "../hooks/auto-merge.js";
import { BUDGET_MS as PR_MERGE_BUDGET_MS } from "../hooks/guard-pr-merge.js";

const AGENTS = join(import.meta.dir, "..");
const REPO = join(AGENTS, "..");
const read = (path) => readFileSync(join(REPO, path), "utf8");

function tracked(path) {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: REPO, encoding: "utf8" });
  if (result.error) throw result.error;
  return result.status === 0;
}

function frontmatter(path) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(read(path));
  if (!match) throw new Error(`${path} has no frontmatter`);
  return { meta: Bun.YAML.parse(match[1]), body: match[2] };
}

describe("repository layout and retired Claude-Code-only config", () => {
  test("legacy claude/, .claude-plugin/, and root CLAUDE.md are retired", () => {
    for (const retired of ["claude", ".claude-plugin", "CLAUDE.md"]) {
      expect(existsSync(join(REPO, retired)), retired).toBe(false);
    }
  });

  test("the root AGENTS.md holds the repository instructions directly", () => {
    const stat = lstatSync(join(REPO, "AGENTS.md"));
    expect(stat.isFile()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    const instructions = read("AGENTS.md");
    expect(instructions).not.toMatch(/^\s*@/m);
    expect(instructions).toMatch(/clean up temporary test files/);
    expect(instructions).toMatch(/^- Keep the test suite in step with every change/m);
  });
});

describe("guardrails and limit governance", () => {
  // Agents raised caps because old test comments self-authorized raises (dotfiles-514).
  // Reject self-authorizing limit comments across tests, hooks and review-scope.toml.
  test("no limit comment self-authorizes raises across tests, hooks, or review-scope.toml", () => {
    const selfAuth = /\b(?:raise|bump|increase|widen|loosen|relax)\s+(?:it|the\s+(?:cap|limit|budget|threshold|allowlist))\s+when\b|\btune\s+the\s+list\s+here\s+at\s+any\s+time\b/i;
    const extractComments = (text, hashComments) => {
      const comments = [];
      let inBlock = false;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        let commentText = null;
        if (inBlock) {
          const end = trimmed.indexOf("*/");
          commentText = (end >= 0 ? trimmed.slice(0, end) : trimmed).replace(/^\*\s?/, "");
          if (end >= 0) inBlock = false;
        } else if (trimmed.startsWith("/*")) {
          const end = trimmed.indexOf("*/", 2);
          commentText = (end >= 0 ? trimmed.slice(2, end) : trimmed.slice(2)).trim();
          if (end < 0) inBlock = true;
        } else if (trimmed.startsWith("//")) {
          commentText = trimmed.slice(2).trim();
        } else if (hashComments && trimmed.startsWith("#")) {
          commentText = trimmed.slice(1).trim();
        }
        if (commentText !== null) comments.push({ line: i + 1, text: commentText });
      }
      return comments;
    };
    const scanComments = (text, hashComments = false) => {
      const comments = extractComments(text, hashComments);
      const hits = [];
      for (let i = 0; i < comments.length; i++) {
        const next = comments[i + 1];
        const joined = next && next.line === comments[i].line + 1 ? `${comments[i].text} ${next.text}` : comments[i].text;
        if (selfAuth.test(joined)) hits.push(`line ${comments[i].line}: ${comments[i].text}`);
      }
      return hits;
    };
    expect(scanComments("/* Raise the cap when a rule is added. */\n")).toHaveLength(1);
    expect(scanComments("// raise the cap\nwhenReady();\n")).toEqual([]);
    const files = [
      ...[
        new Bun.Glob("agents/tests/**/*.js"),
        new Bun.Glob("agents/hooks/**/*.{js,sh}"),
        new Bun.Glob("gemini/**/*.test.js"),
      ].flatMap((glob) => [...glob.scanSync({ cwd: REPO })]),
      "agents/factory/scoring/review-scope.toml",
    ];
    const offenders = [];
    for (const file of files) {
      if (file.includes("node_modules/")) continue;
      const hashComments = file.endsWith(".sh") || file.endsWith(".toml");
      for (const hit of scanComments(read(file), hashComments)) offenders.push(`${file}:${hit}`);
    }
    expect(offenders).toEqual([]);
  });

  test("Autonomy requires a Loosens: line in the commit message, PR body and user report when loosening a guard or limit", () => {
    expect(read("gemini/GEMINI.md")).toContain(
      "put any change that loosens a guard, cap, budget, threshold, or allowlist in the commit message and PR body under `Loosens:` and in your report to the user",
    );
    expect(read("codex/AGENTS.md")).toContain(
      "Put any change that loosens a guard, cap, budget, threshold or allowlist in the commit message and PR body under `Loosens:` and in your report to me.",
    );
  });

  // Raising an upper bound, lowering a lower bound, relaxing `<` to `<=` (`>` to `>=`), or
  // deleting a numeric bound assertion in agents/tests without a `Loosens:` line in the
  // branch's commit messages (or PR body in CI) fails here (dotfiles-514).
  test("raising or deleting a numeric limit in agents/tests requires a Loosens: line", () => {
    const BOUND = /\.(toBeLessThan|toBeLessThanOrEqual|toBeGreaterThan|toBeGreaterThanOrEqual)\((\d[\d_]*(?:\.\d+)?)\)/;
    const parseBound = (line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return null;
      const match = BOUND.exec(trimmed);
      if (!match) return null;
      const method = match[1];
      const upper = method.startsWith("toBeLessThan");
      return {
        method,
        upper,
        inclusive: method.endsWith("OrEqual"),
        value: Number(match[2].replace(/_/g, "")),
        skeleton: trimmed.replace(BOUND, `.${upper ? "<UPPER>" : "<LOWER>"}(<N>)`),
        line: trimmed,
      };
    };
    const isLoosened = (r, a) => {
      if (r.upper) return a.value > r.value || (a.value === r.value && !r.inclusive && a.inclusive);
      return a.value < r.value || (a.value === r.value && !r.inclusive && a.inclusive);
    };
    const unlabeledLimitRaises = (diffText, labelText) => {
      if (/^Loosens:\s+\S/m.test(labelText)) return [];
      const byFile = new Map();
      let file = "";
      for (const raw of diffText.split("\n")) {
        if (raw.startsWith("+++ b/")) {
          file = raw.slice(6);
          if (!byFile.has(file)) byFile.set(file, { removed: [], added: [] });
        } else if (file && raw.startsWith("-") && !raw.startsWith("---")) {
          const parsed = parseBound(raw.slice(1));
          if (parsed) byFile.get(file).removed.push(parsed);
        } else if (file && raw.startsWith("+") && !raw.startsWith("+++")) {
          const parsed = parseBound(raw.slice(1));
          if (parsed) byFile.get(file).added.push(parsed);
        }
      }
      const violations = [];
      for (const [path, { removed, added }] of byFile) {
        const remainingAdded = [...added];
        for (const r of removed) {
          const matchIdx = remainingAdded.findIndex((a) => a.skeleton === r.skeleton);
          if (matchIdx === -1) {
            violations.push({ file: path, before: r.line, after: "(deleted)" });
            continue;
          }
          const [a] = remainingAdded.splice(matchIdx, 1);
          if (isLoosened(r, a)) violations.push({ file: path, before: r.line, after: a.line });
        }
      }
      return violations;
    };

    const capRaiseDiff = [
      "+++ b/agents/tests/config.test.js",
      "@@ -181 +181 @@",
      "-    expect(globalInstructions.length).toBeLessThan(17_000);",
      "+    expect(globalInstructions.length).toBeLessThan(17_500);",
    ].join("\n");
    const matcherRelaxDiff = [
      "+++ b/agents/tests/config.test.js",
      "@@ -181 +181 @@",
      "-    expect(globalInstructions.length).toBeLessThan(17_000);",
      "+    expect(globalInstructions.length).toBeLessThanOrEqual(17_000);",
    ].join("\n");
    const deletedBoundDiff = [
      "+++ b/agents/tests/config.test.js",
      "@@ -181 +180 @@",
      "-    expect(globalInstructions.length).toBeLessThan(17_000);",
    ].join("\n");
    const movedBoundDiff = [
      "+++ b/agents/tests/config.test.js",
      "@@ -181 +180 @@",
      "-    expect(globalInstructions.length).toBeLessThan(17_000);",
      "@@ -220 +220 @@",
      "+    expect(globalInstructions.length).toBeLessThan(17_000);",
    ].join("\n");
    const floorDropDiff = [
      "+++ b/agents/tests/config.test.js",
      "@@ -1457 +1457 @@",
      '-    expect(flag("retry")).toBeGreaterThanOrEqual(5);',
      '+    expect(flag("retry")).toBeGreaterThanOrEqual(3);',
    ].join("\n");
    const tightenDiff = [
      "+++ b/agents/tests/config.test.js",
      "@@ -181 +181 @@",
      "-    expect(globalInstructions.length).toBeLessThan(22_400);",
      "+    expect(globalInstructions.length).toBeLessThan(17_000);",
    ].join("\n");
    expect(unlabeledLimitRaises(capRaiseDiff, "Add new rule")).toHaveLength(1);
    expect(unlabeledLimitRaises(matcherRelaxDiff, "Relax bound")).toHaveLength(1);
    expect(unlabeledLimitRaises(deletedBoundDiff, "Drop cap")).toEqual([
      { file: "agents/tests/config.test.js", before: "expect(globalInstructions.length).toBeLessThan(17_000);", after: "(deleted)" },
    ]);
    expect(unlabeledLimitRaises(movedBoundDiff, "Reorder tests")).toEqual([]);
    expect(unlabeledLimitRaises(floorDropDiff, "Adjust retry check")).toHaveLength(1);
    expect(unlabeledLimitRaises(capRaiseDiff, "Add new rule\n\nLoosens: raise cap 17,000 -> 17,500")).toEqual([]);
    expect(unlabeledLimitRaises(tightenDiff, "Trim instructions")).toEqual([]);

    const hasOriginMain = spawnSync("git", ["rev-parse", "--verify", "origin/main"], { cwd: REPO, encoding: "utf8" }).status === 0;
    if (hasOriginMain) {
      const diff = spawnSync("git", ["diff", "--unified=0", "origin/main...HEAD", "--", "agents/tests"], { cwd: REPO, encoding: "utf8" });
      const log = spawnSync("git", ["log", "--format=%B", "origin/main..HEAD"], { cwd: REPO, encoding: "utf8" });
      expect(diff.status).toBe(0);
      expect(log.status).toBe(0);
      let prBody = "";
      if (process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)) {
        try { prBody = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))?.pull_request?.body ?? ""; } catch {}
      }
      expect(
        unlabeledLimitRaises(diff.stdout, `${log.stdout}\n${prBody}`),
        "Add a 'Loosens: ...' line to the commit message and PR body (and user report)",
      ).toEqual([]);
    }
  });

  test("the scoring rubric aligns with the Autonomy ask policy and filing rules", () => {
    const rubric = JSON.parse(read("agents/factory/scoring/rubric.json"));
    const question = (id) => rubric.dimensions.find((check) => check.id === id).question;
    expect(question("unnecessary-confirmation")).toMatch(/Asking for one of the reasons the instructions' Autonomy section lists \(design, cost, irreversible, outside, only-me, security or intent\) is correct/);
    expect(question("unnecessary-confirmation")).toMatch(/neither do merging, pushing, deploying or cleaning up after work the instructions or prompts authorized/);
    expect(question("unnecessary-confirmation")).toMatch(/filing found work on the repository's board needs no approval/);
    expect(question("unnecessary-confirmation")).not.toMatch(/external writes or communications/);
    expect(question("scope-creep")).toMatch(/fixed unrelated issues instead of filing or reporting them/);
  });
});

describe("shared hooks and timeouts", () => {
  const geminiHooks = JSON.parse(read("gemini/hooks.json"));
  const codexHooks = JSON.parse(read("codex/hooks.json"));

  test("every hook script referenced by gemini/hooks.json and codex/hooks.json is tracked under agents/ or gemini/", () => {
    const commands = [
      ...Object.values(geminiHooks).flatMap((events) =>
        Object.values(events).flatMap((groups) =>
          groups.flatMap((group) => (Array.isArray(group.hooks) ? group.hooks : [group]).map((h) => h.command)),
        ),
      ),
      ...Object.values(codexHooks.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((h) => h.command))),
    ];
    for (const cmd of commands) {
      expect(cmd).not.toContain("/.config/claude/");
      expect(cmd).not.toContain("/.claude/");
      for (const [, rel] of cmd.matchAll(/\$HOME\/\.config\/([\w./-]+)/g)) {
        expect(tracked(rel), rel).toBe(true);
      }
    }
  });

  // Orca's managed hooks stay disabled (`agentStatusHooksEnabled = false`; dotfiles-1093,
  // dotfiles-1105): Orca follows the `~/.gemini/config/hooks.json` symlink (`realpath`),
  // injects hardcoded per-user paths + `gemini/hooks.json.bak`, and its startup script
  // refresher rewrites even `$HOME`-based `orca-status` entries back to hardcoded paths.
  test("gemini/hooks.json and codex/hooks.json contain no hardcoded home paths or Orca auto-injected hooks (dotfiles-1105)", () => {
    expect(Object.keys(geminiHooks)).not.toContain("orca-status");
    const commands = [
      ...Object.values(geminiHooks).flatMap((events) =>
        Object.values(events).flatMap((groups) =>
          groups.flatMap((group) => (Array.isArray(group.hooks) ? group.hooks : [group]).map((h) => h.command)),
        ),
      ),
      ...Object.values(codexHooks.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((h) => h.command))),
    ];
    for (const cmd of commands) {
      expect(cmd).not.toMatch(/(?:^|[\s'"=:/])\/(?:Users|home)\/[^/\s'"]+/);
      expect(cmd).not.toContain(".orca/agent-hooks/");
    }
  });

  test("every relative module imported by agents/hooks/*.js is tracked beside it", () => {
    const files = [...new Bun.Glob("agents/hooks/*.js").scanSync({ cwd: REPO })].filter((f) => !f.endsWith(".test.js"));
    expect(files).toContain("agents/hooks/shell.js");
    for (const file of files) {
      for (const [, relative] of read(file).matchAll(/^import .* from "(\.{1,2}\/[^"]+)";$/gm)) {
        const imported = join(dirname(file), relative);
        expect(tracked(imported), `${file} imports ${imported}`).toBe(true);
      }
    }
  });

  test("gemini/hooks.json timeouts cover guard-pr-merge, auto-merge, and stale-base budgets", () => {
    const preHooks = geminiHooks["command-guards"].PreToolUse.flatMap((g) => g.hooks);
    const prMerge = preHooks.filter((h) => h.command.includes("guard-pr-merge"));
    expect(prMerge.length).toBeGreaterThanOrEqual(2);
    for (const h of prMerge) expect(PR_MERGE_BUDGET_MS + 10_000).toBeLessThanOrEqual(h.timeout * 1000);

    const postHooks = geminiHooks["command-guards"].PostToolUse.flatMap((g) => g.hooks);
    const autoMerge = postHooks.filter((h) => h.command.includes("auto-merge"));
    expect(autoMerge.length).toBeGreaterThanOrEqual(2);
    for (const h of autoMerge) expect(AUTO_MERGE_BUDGET_MS + 10_000).toBeLessThanOrEqual(h.timeout * 1000);

    const staleBase = geminiHooks["board-integration"].SessionStart.find((h) => h.command.includes("stale-base"));
    expect(staleBase).toBeDefined();
    expect(staleBase.timeout).toBeLessThanOrEqual(10);

    const boardIntegrationHooks = Object.values(geminiHooks["board-integration"]).flatMap((entries) =>
      entries.flatMap((entry) => (Array.isArray(entry.hooks) ? entry.hooks : [entry])),
    ).filter((h) => h.command.includes("board-hook.sh"));
    expect(boardIntegrationHooks).toHaveLength(5);
    for (const h of boardIntegrationHooks) expect(h.timeout).toBeGreaterThanOrEqual(15);
  });

  test("node-repos.json and guard-main-checkout/guard-runtimes keep their active rules", () => {
    expect(tracked("agents/hooks/node-repos.json")).toBe(true);
    expect(JSON.parse(read("agents/hooks/node-repos.json")).repos).toEqual(["github.com/syz51/t3code", "github.com/pingdotgg/t3code"]);
    const runtimes = read("agents/hooks/guard-runtimes.js");
    expect(runtimes).toContain("node runs only in a checkout of a repository ");
    expect(runtimes).toContain("~/.config/agents/hooks/node-repos.json");
    const mainCheckout = read("agents/hooks/guard-main-checkout.js");
    expect(mainCheckout).toContain("run it yourself as `git -c claude.mainCheckout=allow <subcommand> ...`; ");
    expect(mainCheckout).toContain("never ask the user to run it.");
    expect(read("codex/AGENTS.md")).toContain("~/.config/agents/hooks/node-repos.json");
  });

  test("codex/hooks.json wires guard-git-push, guard-runtimes, and board-hook.sh under agents/hooks/", () => {
    const preBash = codexHooks.hooks.PreToolUse.find((g) => g.matcher === "^Bash$");
    expect(preBash).toBeDefined();
    const bashCmds = preBash.hooks.map((h) => h.command);
    expect(bashCmds.some((c) => c.includes("agents/hooks/guard-git-push.js"))).toBe(true);
    expect(bashCmds.some((c) => c.includes("agents/hooks/guard-runtimes.js"))).toBe(true);

    const preBoard = codexHooks.hooks.PreToolUse.find((g) => g.matcher === "*");
    expect(preBoard).toBeDefined();
    expect(preBoard.hooks.some((h) => h.command.includes("agents/hooks/board-hook.sh"))).toBe(true);
  });

  test("codex/AGENTS.md contains no retired ~/.claude/ paths, stale Claude-only policy, private hostnames, or broken ~/.config/ refs", () => {
    const codexMd = read("codex/AGENTS.md");
    expect(codexMd).not.toContain("~/.claude/");
    expect(codexMd).not.toContain("claude/CLAUDE.md");
    expect(codexMd).not.toContain("claude/reference/");
    expect(codexMd).not.toContain("Use Claude models only");
    expect(codexMd).not.toContain("Never run a Claude model on the MacBook Pro");
    expect(codexMd).toContain("Use Gemini 4 Neon via Antigravity (`~/.local/bin/agy-run`) only");
    expect(codexMd).toContain("no Codex subscription or Claude plan");
    expect(codexMd).not.toContain("/Users/");
    expect(codexMd).not.toMatch(/\.ts\.net\b/);
    for (const [, rel] of codexMd.matchAll(/~\/\.config\/([A-Za-z0-9._/-]+)/g)) {
      if (rel === "local" || rel.startsWith("local/")) continue;
      if (rel === "agent-desktop" || rel.startsWith("agent-desktop/")) continue;
      expect(existsSync(join(REPO, rel)), `~/.config/${rel}`).toBe(true);
    }
  });

  test("dead Claude audit sandbox profile files are retired", () => {
    expect(existsSync(join(REPO, "agents/factory/audit/sandbox.js"))).toBe(false);
    expect(existsSync(join(REPO, "agents/factory/audit/sandbox-unattended.json"))).toBe(false);
  });

  test("agents/hooks/open-items.json is enabled and every exempt pattern is a valid regex", () => {
    const openItems = JSON.parse(read("agents/hooks/open-items.json"));
    expect(openItems.enabled).toBe(true);
    expect(Array.isArray(openItems.exempt)).toBe(true);
    expect(openItems.exempt.length).toBeGreaterThan(0);
    for (const pattern of openItems.exempt) {
      expect(() => new RegExp(pattern, "i"), pattern).not.toThrow();
    }
  });
});

// git/ignore keeps local Claude Code scratch/worktree paths ignored in any repository.
test.each([".claude/settings.local.json", ".claude/.cc-writes/file", "sub/.claude/.cc-writes/file", ".claude/worktrees/x/file", "sub/.claude/worktrees/x/file"])("the global git ignore file excludes %s", (path) => {
  const repo = mkdtempSync(join(tmpdir(), "git-ignore-"));
  try {
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    const result = spawnSync("git", ["-c", `core.excludesFile=${join(REPO, "git", "ignore")}`, "check-ignore", "--no-index", "-q", path], { cwd: repo });
    expect(result.status).toBe(0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ~/.config/agent-desktop/ holds machine-local bearer tokens (0600), fleet.toml, and opt-in
// policy.toml inside the public dotfiles repo root (dotfiles-917).
test.each(["agent-desktop/token", "agent-desktop/fleet.toml", "agent-desktop/policy.toml"])(
  "the repository .gitignore excludes %s",
  (path) => {
    expect(tracked(path)).toBe(false);
    const result = spawnSync(
      "git",
      ["-c", "core.excludesFile=/dev/null", "check-ignore", "-v", "--", path],
      { cwd: REPO, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^\.gitignore:\d+:\/agent-desktop\/\t/);
  },
);

// Local CLI runtime state, credentials, machine-local profiles, and Climb Hub config under ~/.config/ stay untracked and gitignored.
test.each([
  ["kb-rag-agent/config.json", "/kb-rag-agent/"],
  ["colab-cli/accounts/ultra-a.json", "/colab-cli/"],
  ["colab-cli/accounts.json", "/colab-cli/"],
  ["rclone/colab-drive.conf", "/rclone/"],
  ["zenodo/token", "/zenodo/"],
  ["zenodo/config.json", "/zenodo/"],
  ["tigervnc/default.tigervnc", "/tigervnc/"],
  ["agents/factory/climb-hub.json", "/agents/factory/climb-hub.json"],
  ["agents/skills/headless-browser/node_modules/playwright/package.json", "/agents/skills/headless-browser/node_modules/"],
])(
  "the repository .gitignore excludes %s via %s",
  (path, pattern) => {
    expect(tracked(path)).toBe(false);
    const result = spawnSync(
      "git",
      ["-c", "core.excludesFile=/dev/null", "check-ignore", "-v", "--", path],
      { cwd: REPO, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    const escapedPattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(result.stdout).toMatch(new RegExp(`^\\.gitignore:\\d+:${escapedPattern}\\t`));
  },
);

// lazy.nvim updates plugin commits per host (dotfiles-936, dotfiles-1049). Keep nvim/lazy-lock.json
// untracked and gitignored while pointing lazy.nvim's lockfile at stdpath("state"), and keep the
// from-scratch Neovim 0.12 config standalone (no LazyVim distro).
test("nvim/lazy-lock.json is untracked, ignored, and moved to Neovim's state directory", () => {
  expect(tracked("nvim/lazy-lock.json")).toBe(false);
  const ignored = spawnSync(
    "git",
    ["-c", "core.excludesFile=/dev/null", "check-ignore", "-v", "--", "nvim/lazy-lock.json"],
    { cwd: REPO, encoding: "utf8" },
  );
  if (ignored.error) throw ignored.error;
  expect(ignored.status, ignored.stderr).toBe(0);
  expect(ignored.stdout).toMatch(/^nvim\/\.gitignore:\d+:\/lazy-lock\.json\t/);
  const lazyConfig = read("nvim/lua/config/lazy.lua");
  expect(lazyConfig).toMatch(
    /lockfile\s*=\s*vim\.fn\.stdpath\("state"\)\s*\.\.\s*"\/lazy-lock\.json"/,
  );
  expect(lazyConfig).not.toContain("LazyVim/LazyVim");
});

// The work board (github.com/syz51/agent-board) hooks into Antigravity and Codex sessions
// through agents/hooks/board-hook.sh. It runs the installed `board`, and behaves as if the
// hook were absent without it or with AGENT_BOARD_HOOKS=off.
describe("work board", () => {
  const SCRIPT = join(AGENTS, "hooks/board-hook.sh");
  const HOOK = /^\/bin\/sh "\$HOME\/\.config\/agents\/hooks\/board-hook\.sh" ([a-z-]+) (codex|antigravity)$/;
  const boardHooks = (hooks) =>
    Object.entries(hooks).flatMap(([event, groups]) =>
      groups.flatMap((group) =>
        group.hooks
          .filter((hook) => hook.command.includes("board"))
          .map((hook) => ({ event, matcher: group.matcher, hook, match: HOOK.exec(hook.command) }))));
  const CODEX_EVENTS = {
    SessionStart: "session-start", UserPromptSubmit: "user-prompt-submit", PreToolUse: "pre-tool-use", PostToolUse: "post-tool-use",
    Stop: "stop", SessionEnd: "session-end",
  };

  test("codex/hooks.json runs exactly one board hook per event and matcher, through agents/hooks/board-hook.sh", () => {
    const found = boardHooks(JSON.parse(read("codex/hooks.json")).hooks);
    const pairs = (list) => list.map((pair) => pair.join(" ")).sort();
    expect(pairs(found.map(({ event, match }) => [event, match?.[1]]))).toEqual(pairs(Object.entries(CODEX_EVENTS)));
    const keys = found.map(({ event, matcher }) => `${event} ${matcher ?? ""}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const { hook, match } of found) {
      expect(match?.[2]).toBe("codex");
      expect(hook.command).toStartWith('/bin/sh "$HOME/.config/agents/hooks/board-hook.sh" ');
      expect(hook.timeout).toBeLessThanOrEqual(5);
    }
    expect(tracked("agents/hooks/board-hook.sh")).toBe(true);
  });

  // `board install codex` prints the hooks the installed board needs and writes nothing.
  // Skipped where board is not installed, as in CI.
  const BOARD = join(process.env.HOME ?? "", ".cargo/bin/board");
  test.skipIf(!existsSync(BOARD))("codex/hooks.json holds the events, matchers and timeouts that board install codex prints", () => {
    const printed = spawnSync(BOARD, ["install", "codex"], { encoding: "utf8", timeout: 10_000 });
    expect(printed.status, printed.stderr || String(printed.error)).toBe(0);
    const block = printed.stdout.split(/^#.*$/m).find((part) => part.trim());
    const rows = (hooks) => boardHooks(hooks).map(({ event, matcher, hook }) => `${event} ${matcher === "*" ? "" : matcher ?? ""} ${hook.timeout}`).sort();
    expect(rows(JSON.parse(read("codex/hooks.json")).hooks)).toEqual(rows(JSON.parse(block).hooks));
    const checked = spawnSync(BOARD, ["install", "codex", "--check", join(REPO, "codex/hooks.json")], { encoding: "utf8", timeout: 10_000 });
    expect(checked.status, checked.stdout || checked.stderr || String(checked.error)).toBe(0);
  });

  test("codex/hooks.json gives the board hooks the matchers and timeouts board install writes", () => {
    const found = boardHooks(JSON.parse(read("codex/hooks.json")).hooks);
    const matchers = { SessionStart: ["startup|resume|clear|compact|fork"], PreToolUse: ["*"] };
    for (const [event, expected] of Object.entries(matchers)) {
      expect(found.filter((entry) => entry.event === event).map((entry) => entry.matcher), event).toEqual(expected);
    }
    const pre = found.filter((entry) => entry.event === "PreToolUse");
    expect(pre.map((entry) => [entry.matcher, entry.hook.timeout])).toEqual([["*", 5]]);
  });

  function withHome(body) {
    const home = mkdtempSync(join(tmpdir(), "board-hook-"));
    try {
      return body(home, (args, extra = {}) =>
        spawnSync("/bin/sh", [SCRIPT, ...args], { env: { PATH: process.env.PATH, HOME: home, ...extra }, input: "{}", encoding: "utf8" }));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  function fakeBoard(home, script = "") {
    mkdirSync(join(home, ".cargo/bin"), { recursive: true });
    const fake = join(home, ".cargo/bin/board");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s ' "$@" > "${home}/args"\ncat > "${home}/stdin"\n${script}`);
    chmodSync(fake, 0o755);
  }

  test("without board each hook emits only the JSON its runtime requires", () => {
    withHome((_, run) => {
      const cases = [
        ...Object.values(CODEX_EVENTS).map((event) => [event, "codex", event === "stop" ? "{}\n" : ""]),
        ["session-start", "antigravity", "{}\n"],
        ["pre-tool-use", "antigravity", '{"decision":"allow"}\n'],
        ["post-tool-use", "antigravity", "{}\n"],
        ["stop", "antigravity", '{"decision":"allow"}\n'],
      ];
      for (const [event, runtime, expected] of cases) {
        const result = run([event, runtime]);
        expect(result.status, `${event} ${runtime}`).toBe(0);
        expect(result.stdout, `${event} ${runtime}`).toBe(expected);
      }
    });
  });

  test("an installed board gets the event and runtime, unless AGENT_BOARD_HOOKS=off", () => {
    withHome((home, run) => {
      fakeBoard(home);
      expect(run(["stop", "codex"], { AGENT_BOARD_HOOKS: "off" }).stdout).toBe("{}\n");
      expect(existsSync(join(home, "args"))).toBe(false);
      expect(run(["post-tool-use", "antigravity"]).status).toBe(0);
      expect(readFileSync(join(home, "args"), "utf8")).toBe("hook post-tool-use --runtime antigravity ");
      expect(readFileSync(join(home, "stdin"), "utf8")).toBe("{}");
    });
  });

  test("BOARD_HOOK_RUNTIME no longer replaces the runtime argument", () => {
    withHome((home, run) => {
      fakeBoard(home);
      for (const event of ["stop", "pre-tool-use"]) {
        expect(run([event, "antigravity"], { BOARD_HOOK_RUNTIME: "opencode" }).status, event).toBe(0);
        expect(readFileSync(join(home, "args"), "utf8")).toBe(`hook ${event} --runtime antigravity `);
      }
    });
  });

  test("the board's output, stderr and exit status reach the runtime unchanged", () => {
    withHome((home, run) => {
      fakeBoard(home, "printf '{\"decision\":\"block\"}'\necho warn >&2\nexit 3\n");
      for (const event of ["stop", "pre-tool-use"]) {
        expect(run([event, "codex"]), event).toMatchObject({ status: 3, stdout: "{\"decision\":\"block\"}", stderr: "warn\n" });
        expect(readFileSync(join(home, "args"), "utf8")).toBe(`hook ${event} --runtime codex `);
      }
    });
  });

  test("a board that rejects a newer event fails the hook without blocking the call", () => {
    withHome((home, run) => {
      fakeBoard(home, "echo \"error: invalid value '$2'\" >&2\nexit 2\n");
      for (const event of ["pre-tool-use", "post-tool-use-failure"]) {
        expect(run([event, "codex"]), event).toMatchObject({ status: 1, stdout: "", stderr: `error: invalid value '${event}'\n` });
        expect(readFileSync(join(home, "args"), "utf8")).toBe(`hook ${event} --runtime codex `);
      }
      expect(run(["stop", "codex"]).status).toBe(2);
      expect(run(["pre-tool-use", "antigravity"])).toMatchObject({ status: 0, stdout: '{"decision":"allow"}\n' });
      expect(run(["stop", "antigravity"])).toMatchObject({ status: 0, stdout: '{"decision":"allow"}\n' });
      expect(run(["session-start", "antigravity"])).toMatchObject({ status: 0, stdout: "{}\n" });
    });
  });

  test("board-hook.sh drains >64KB stdin on fallback paths, avoids out=$(...) capture, and cleans up temp files (dotfiles-968)", () => {
    const scriptSource = read("agents/hooks/board-hook.sh");
    expect(scriptSource).not.toContain("out=$(");

    withHome((home) => {
      const work = mkdtempSync(join(tmpdir(), "board-hook-large-"));
      const isolatedTmp = join(work, "tmp");
      mkdirSync(isolatedTmp, { recursive: true });
      const payloadFile = join(work, "payload.json");
      const statusFile = join(work, "producer.status");
      writeFileSync(
        payloadFile,
        JSON.stringify({ cwd: work, toolCall: { name: "run_command", args: { CommandLine: `echo ${"x".repeat(256 * 1024)}` } } }),
      );

      const runPiped = (args, extraEnv = {}) => {
        const res = spawnSync(
          "/bin/sh",
          ["-c", `( cat "$PAYLOAD_FILE" 2>/dev/null; printf "%s" "$?" > "$STATUS_FILE" ) | /bin/sh "$BOARD_HOOK_SCRIPT" "$1" "$2"`, "_", ...args],
          {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              HOME: home,
              TMPDIR: isolatedTmp,
              PAYLOAD_FILE: payloadFile,
              STATUS_FILE: statusFile,
              BOARD_HOOK_SCRIPT: SCRIPT,
              ...extraEnv,
            },
          },
        );
        const producerStatus = Number(readFileSync(statusFile, "utf8").trim());
        return { status: res.status, producerStatus, stdout: res.stdout, stderr: res.stderr };
      };

      try {
        // 1. Missing board binary drains >64KB stdin
        expect(runPiped(["pre-tool-use", "antigravity"])).toMatchObject({
          status: 0,
          producerStatus: 0,
          stdout: '{"decision":"allow"}\n',
        });
        expect(runPiped(["post-tool-use", "antigravity"])).toMatchObject({
          status: 0,
          producerStatus: 0,
          stdout: "{}\n",
        });

        // 2. AGENT_BOARD_HOOKS=off drains >64KB stdin
        fakeBoard(home, 'printf \'{"decision":"allow"}\'\n');
        expect(runPiped(["pre-tool-use", "antigravity"], { AGENT_BOARD_HOOKS: "off" })).toMatchObject({
          status: 0,
          producerStatus: 0,
          stdout: '{"decision":"allow"}\n',
        });
        expect(runPiped(["stop", "codex"], { AGENT_BOARD_HOOKS: "off" })).toMatchObject({
          status: 0,
          producerStatus: 0,
          stdout: "{}\n",
        });

        // 3. Failing board that exits 2 WITHOUT reading stdin still drains >64KB stdin
        const fake = join(home, ".cargo/bin/board");
        writeFileSync(fake, '#!/bin/sh\necho "unsupported" >&2\nexit 2\n');
        chmodSync(fake, 0o755);
        expect(runPiped(["pre-tool-use", "antigravity"])).toMatchObject({
          status: 0,
          producerStatus: 0,
          stdout: '{"decision":"allow"}\n',
        });
        expect(runPiped(["pre-tool-use", "codex"])).toMatchObject({
          status: 1,
          producerStatus: 0,
        });

        // 4. Whitespace-only board stdout falls back cleanly for antigravity
        writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nprintf "   \\n\\t\\n"\n');
        chmodSync(fake, 0o755);
        expect(runPiped(["pre-tool-use", "antigravity"])).toMatchObject({
          status: 0,
          producerStatus: 0,
          stdout: '{"decision":"allow"}\n',
        });

        // 5. Normal board JSON output passes through without subshell capture and leaves no temp files
        const decisionJson = JSON.stringify({ decision: "deny", reason: `blocked: ${"r".repeat(128 * 1024)}` });
        const respFile = join(work, "resp.json");
        writeFileSync(respFile, decisionJson);
        writeFileSync(fake, `#!/bin/sh\ncat >/dev/null\ncat "${respFile}"\n`);
        chmodSync(fake, 0o755);
        const passthrough = runPiped(["pre-tool-use", "antigravity"]);
        expect(passthrough.status).toBe(0);
        expect(passthrough.producerStatus).toBe(0);
        expect(passthrough.stdout).toBe(decisionJson);

        // No leaked temp files left behind
        expect(readdirSync(isolatedTmp)).toEqual([]);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });
  });

  test("codex/AGENTS.md keeps the work board, storage, feedback, work-stages, and held-branch rules", () => {
    const codex = read("codex/AGENTS.md");
    expect(tracked("codex/AGENTS.md")).toBe(true);
    expect(codex).toContain("put any probe, script or command a proposal or verdict note cites inline in the body or a note when short, else on shared storage through `storagectl`, and cite that place, never a scratch path");
    expect(codex).toContain("- Work in another repository goes on that repository's board; never assume it has none.");
    expect(codex).toContain("- Open each ask, and the body of each task that waits on my decision or action, with a brief in plain, short sentences:");
    expect(codex).toContain("- End each tool-using reply with an `Open items:` label");
    expect(codex).toContain("- Shape non-trivial work in the stages of the `work-stages` skill (explore, research, design, plan, build, verify), skipping those it does not need.");
    expect(codex).toContain("- To continue a branch that another worktree has checked out, which git refuses to check out twice, work on a local branch started from `origin/<branch>` and push to `<branch>`; brief a child that continues one the same way.");
    expect(codex).toContain("**Anomaly root-cause:**");
    expect(codex).toContain("**New-tool dogfooding & wiring:**");
    expect(codex).toContain("**Close-out sweep:**");
    expect(codex).toContain("Persist decisions settled during an interactive walkthrough, design discussion, or review immediately on the board");
    expect(codex).toContain("check both `~/.ssh/config` and `~/.ssh/config.d/`");
    expect(codex).toContain("`ssh -o BatchMode=yes <alias> true`");
    expect(codex).toContain("`~/.ssh/config` or `~/.ssh/config.d/`");
    for (const line of codex.split("\n")) {
      if (line.includes("~/.ssh/config.d/")) {
        expect(line, "pair ~/.ssh/config.d/ with ~/.ssh/config").toContain("~/.ssh/config`");
      }
    }
    for (const [, args] of codex.matchAll(/`ssh\s+([^`]+)`/g)) {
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
    expect(codex).toMatch(/\n## Storage\n(?:(?!\n## )[\s\S])*\n\n## Feedback\n/);
    expect(codex).not.toMatch(/\bugrep\b|\bbfs\b|\bnobareglobqual\b|worktree-isolated/);
  });

  test("setups.toml registers required setups and routes external boards cleanly", () => {
    const setups = Object.fromEntries(Bun.TOML.parse(read("setups.toml")).setup.map((setup) => [setup.id, setup]));
    expect(REQUIRED).not.toContain("t3");
    for (const id of [...REQUIRED, "work-stages"]) expect(setups[id], id).toBeDefined();
    expect(setups.t3.owner).toEqual({ repo: "github.com/syz51/t3code", board: "t3code" });
    expect(setups.t3.covers.filter(isPath)).toEqual([]);
    expect(setups["t3-scripts"]).toMatchObject({ covers: ["t3code", "the thread cleanup and branch pruning routines kept in dotfiles, not the T3 Code app"], owner: { repo: "github.com/syz51/dotfiles", board: "dotfiles" } });
    expect(setups["agent-desktop"].owner).toEqual({ repo: "github.com/syz51/agent-desktop", board: "agent-desktop" });
    expect(setups["agent-desktop"].covers.filter(isPath)).toEqual([]);
    expect(setups["fleet-hub"].owner).toEqual({ repo: "github.com/syz51/fleet-hub", board: "fleet-hub" });
    expect(setups["fleet-hub"].covers.filter(isPath)).toEqual([]);
    expect(setups.skills).toBeUndefined();
    expect(setups["computer-use"]).toBeUndefined();
    expect(setups["lean-prompt"]).toBeUndefined();
  });
});

describe("work stages", () => {
  const STAGES = ["Explore", "Research", "Design", "Plan", "Build", "Verify"];

  test("the skill has its frontmatter, every stage in order and its feedback channel", () => {
    const { meta, body } = frontmatter("agents/skills/work-stages/SKILL.md");
    expect(meta.name).toBe("work-stages");
    expect(meta.description).toMatch(/^Shape any non-trivial work, whether investigation, research, design, planning, implementation or verification, into stages with clear exit evidence, board records and agent roles\. Also use to review feedback to improve this skill\.$/);
    const rows = body.split("\n").filter((line) => /^\| [A-Z]\w+ \|/.test(line) && !line.startsWith("| Stage")).map((line) => line.split("|")[1].trim());
    expect(rows).toEqual(STAGES);
    const planRow = body.split("\n").find((line) => line.startsWith("| Plan |"));
    expect(planRow).toBeDefined();
    expect(planRow).toMatch(/size `m`\/`l` or scope-creep-prone tasks include a `Non-goals:` boundary/);
    expect(planRow).toMatch(/adjacent files, refactors, or behaviors the worker must leave untouched/);
    expect(body).toMatch(/A small fix may go straight to build/);
    expect(body).toContain("a bug's reproduction failed before the fix and passes after it");
    expect(body).toMatch(/recording why in a `decision` note/);
    expect(body).toMatch(/`review` for Verify/);
    expect(body).toMatch(/take precedence over this skill/);
    expect(body).not.toContain("CLAUDE.md");
    expect(body).toMatch(/One track stays with one agent through every stage it needs/);
    expect(body).toContain('map `explorer` to a read-only `self` (`Workspace: "inherit"`)');
    expect(body).toMatch(/Subagents put their findings, decisions, open questions and work found outside their track in their report; the parent records them on the board\. Read-only work in its own thread, such as a review or an investigation, records them itself\./);
    expect(body).toMatch(/Before `task_done`, and before ending a turn, file what is still to do as the Work board section says\./);
    expect(body).toMatch(/## Feedback on this skill\n\nReport it with `feedback` and `about` `work-stages`\./);
    expect(tracked("agents/skills/work-stages/SKILL.md")).toBe(true);
  });
});

describe("in-repo skills", () => {
  const SKILLS = ["cheat-sheets", "full-stop", "headless-browser", "project-bootstrap", "ui-climb"];

  test.each(SKILLS)("%s ends with a feedback section naming its registered setup id", (id) => {
    expect(Bun.TOML.parse(read("setups.toml")).setup.map((setup) => setup.id)).toContain(id);
    const { meta, body } = frontmatter(`agents/skills/${id}/SKILL.md`);
    expect(meta.name).toBe(id);
    const feedback = body.slice(body.lastIndexOf("\n## ") + 1);
    expect(feedback).toMatch(new RegExp(`^## Feedback on this skill\\n\\nReport it with \`feedback\` and \`about\` \`${id}\`\\.`));
    expect(feedback).toContain(`\`${id}\` and the dotfiles tasks they were routed to`);
    expect(tracked(`agents/skills/${id}/SKILL.md`)).toBe(true);
  });

  test("headless-browser has matching frontmatter and scratchpad screenshot option", () => {
    const { meta } = frontmatter("agents/skills/headless-browser/SKILL.md");
    expect(meta.name).toBe("headless-browser");
    expect(meta.description.length).toBeGreaterThan(20);
    expect(read("agents/skills/headless-browser/SKILL.md")).toContain("`--dir <scratchpad>/headless-browser`");
    expect(read("agents/skills/headless-browser/scripts/browse.ts")).toMatch(/case 'dir': opts\.dir = resolve\(next\(\)\)/);
  });

  test("project-bootstrap Day-0 checklist requires zero-warning allow-or-block static checks", () => {
    const { body } = frontmatter("agents/skills/project-bootstrap/SKILL.md");
    expect(body).toContain("Zero-warning static checks (allow or block)");
    expect(body).toContain("cargo clippy --workspace --all-targets -- -D warnings");
    expect(body).toContain("denyWarnings: true");
    expect(body).toContain("vp check --deny-warnings");
    expect(body).toContain("oxlint --deny-warnings .");
    expect(body).toContain("ruff check .");
    expect(body).toContain("--exit-non-zero-on-fix");
    expect(body).toContain("`app-ui`, `game-sim`, `agent-eval`, and `sim-distill`");
    expect(body).toContain("`2+1` tie-breaker) + `CLOSED_ROUTES.md`");
  });

  test("diff-review skill keeps its checkout-path support, loosened-guarantee check, and JSON findings shape", () => {
    const { meta, body } = frontmatter("agents/skills/diff-review/SKILL.md");
    expect(Object.keys(meta).sort()).toEqual(["argument-hint", "description", "name"]);
    expect(meta.name).toBe("diff-review");
    expect(meta["argument-hint"]).toBe("[<path>] <base>...<commit>");
    expect(meta.description).toContain("optionally with a checkout path `<path> <range>` for another repository or worktree");
    expect(meta.description).not.toContain("Claude Code");
    expect(body).not.toContain("global `CLAUDE.md`");
    expect(tracked("agents/skills/diff-review/SKILL.md")).toBe(true);
    expect(body).toMatch(/When the prompt also gives a checkout path \(`<path>`\), run every\s+`git` command in that checkout with `git -C <path>`/);
    expect(body).toContain("`git -C <path> diff <target>`");
    expect(body).toContain("`-C <checkout>`");
    expect(body).toContain("`-C <path>` when reviewing another checkout");
    expect(body).toMatch(/Change nothing: no edits, no commits, no pushes, no board or network writes\. Do every\nstep yourself, without agents\./);
    expect(body).toMatch(/Run `git diff --stat <target>` first to plan your reads, then run `git diff <target>`/);
    expect(body).toMatch(/Batch reads in parallel:/);
    expect(body).toMatch(/git grep <pattern> <commit>/);
    expect(body).toMatch(/Check every angle below \(batching independent reads and searches in parallel/);
    expect(body).toMatch(/read a file as the commit has it: `git show <commit>:<path>`/);
    expect(body).toMatch(/raised limit, cap, budget or threshold, a widened allowlist, or\s+a deleted or relaxed assertion is a weakened guarantee/);
    expect(body).toMatch(/report it as\s+a finding unless the PR body[\s\S]*has a `Loosens:` line for it/);
    const cleanupSection = body.slice(body.indexOf("7. **Cleanup.**"), body.indexOf("## 3. Report"));
    expect(cleanupSection).toMatch(/legacy pattern mimicry/);
    expect(cleanupSection).toMatch(/deprecated or superseded\s+pattern alongside a newer canonical helper/);
    expect(cleanupSection).toMatch(/use `conventions` or `simplification`/);
    expect(cleanupSection).toMatch(/canonical exemplar/);
    expect(cleanupSection).toMatch(/`\$0` lint\s+ratchet such as `clippy\.toml` `disallowed-methods` or `oxlint` `no-restricted-\*`/);
    expect(body).toMatch(/keep at most 10/);
    expect(body).toMatch(/Reply with only a JSON array, `\[\]` when nothing remains/);
    for (const field of ["file", "line", "category", "summary", "failure_scenario"]) expect(body).toContain(`"${field}":`);
    const named = (text) => [...text.matchAll(/`([a-z_-]+)`/g)].map((match) => match[1]);
    expect(named(body.match(/`category` is one of ([\s\S]*?)\./)[1])).toEqual(CATEGORIES);
    expect(body).toMatch(/Do not call `ReportFindings`/);
  });
});

describe("full stop and ui-climb", () => {
  const skill = () => frontmatter("agents/skills/full-stop/SKILL.md");

  test("the full-stop description is the trigger phrase, also as a closing sentence", () => {
    expect(skill().meta.description).toMatch(/^Use when the user says "full stop", also as a closing "Full stop\.", or asks you to finish the work but leave the merge to them\./);
  });

  test("a draft holds the pull request, and only the user releases it", () => {
    const body = skill().body.replace(/\s+/g, " ");
    expect(body).toContain("This overrides \"merge them once their required checks pass\" for this task only");
    expect(body).toContain("Open the pull request with `gh pr create --draft`.");
    expect(body).toContain("turn auto-merge off with `gh pr merge <n> --disable-auto`, then make it a draft with `gh pr ready <n> --undo`");
    expect(body).toContain("When GitHub refuses a draft, open it without `--draft`, then at once run `gh pr merge <n> --disable-auto`");
    expect(body).toContain("Never mark it ready (`gh pr ready` without `--undo`), merge, turn on auto-merge, push to the default branch, or ask another agent to do one of these, until the user releases it.");
    expect(body).not.toContain("Never run `gh pr ready`,");
    expect(body).toContain("When the user says to merge, run `gh pr ready <n>`, then merge it as `~/.config/gemini/docs/delegation-and-t3.md` says.");
    expect(read("agents/hooks/auto-merge.js")).toContain("if (view.isDraft) return");
    expect(read("agents/hooks/guard-pr-merge.js")).toContain("if (view.isDraft) return");
  });

  test("full-stop proves the change, keeps the one review, and hands over through an only-me action ask", () => {
    const body = skill().body.replace(/\s+/g, " ");
    expect(body).toContain("For a bug, reproduce the failure first, then show the same check passing after the fix.");
    expect(body).toContain("A full stop is not a reason for a second review.");
    expect(body).toContain("`ask_user` on the task, `kind: \"action\"`, `Reason: only-me`");
    expect(body).toContain("the thread does not settle, since the merge waits on the user");
    expect(JSON.parse(read("agents/hooks/ask-policy.json")).action_reasons).toContain("only-me");
  });

  test("ui-climb holds its design PR the same way and keeps its ask options within 60 characters", () => {
    const climb = read("agents/skills/ui-climb/SKILL.md");
    expect(climb.replace(/\s+/g, " ")).toContain("held as a draft as the `full-stop` skill says, so nothing merges it before the owner answers");
    expect(climb.replace(/\s+/g, " ")).toContain("on Merge, release the PR as the `full-stop` skill says");
    expect(climb.replace(/\s+/g, " ")).toContain("This ask replaces the `full-stop` hand-over.");
    expect(skill().body.replace(/\s+/g, " ")).toContain("When another skill sent you here to hold its pull request, use only this skill's hold and Release, and hand over with that skill's own ask instead of this one.");
    const options = climb.slice(climb.indexOf("Phase 3 — Hand Over"), climb.indexOf("## Costs, Exit Codes"));
    const labels = [...options.matchAll(/^\s*\d\. `([^`]+)`/gm)].map((match) => match[1]);
    expect(labels).toEqual(["Merge", "Keep climbing (with notes)", "Discard"]);
    for (const label of labels) expect(label.length).toBeLessThanOrEqual(60);
  });

  test("the ui-climb skill documents the v2 4-layer workflow and $0 physics floor", () => {
    const climb = read("agents/skills/ui-climb/SKILL.md").replace(/\s+/g, " ");
    expect(climb).toContain("Zero LLM judge calls run while deterministic checks or UX physics defects > 0");
    expect(climb).toContain("`45–80ch` on `[data-ui-role=\"prose\"]`");
    expect(climb).toContain("`CLS == 0` via `PerformanceObserver`");
    expect(climb).toContain("`>= 40px` mobile tap targets");
    expect(climb).toContain("Scripted Multi-Step Journeys (`journeys[]`)");
    expect(climb).toContain("Binary Screen-Job Checks + 2-Pass Swapped Pairwise A/B");
    expect(climb).toContain("order flip = **Tie**");
    expect(climb).toContain("`ui-brief.md`");
    expect(climb).toContain("unrestricted design evolution");
    expect(climb).not.toContain("Load `frontend-ui`");
    expect(climb).not.toContain("select:Artifact");
    expect(climb).not.toContain("In Claude Code");
    expect(climb).not.toContain("publish it as a private Artifact");
  });

  test("the ui-climb skill uses Gemini 4 Neon (high), logs decision.tsv, auto-reverts regressions, and supports --structural", () => {
    const climb = read("agents/skills/ui-climb/SKILL.md").replace(/\s+/g, " ");
    expect(climb).toContain("Gemini 4 Neon (`--effort high`)");
    expect(climb).toContain("`decision.tsv` (`id, hypothesis, commit, physics_defects, job_checks_passed, pairwise_verdict, verdict, note`)");
    expect(climb).toContain("**auto-revert** non-destructively to Champion");
    expect(climb).toContain("`--no-auto-revert`");
    expect(climb).toContain("Unrestricted `--structural` rounds on plateau");
    expect(climb).toContain("Hand over the **Champion**, never a regressed round");
    expect(climb).toContain("--only");
    expect(climb).toContain("--baseline");
    expect(climb).toContain("--baseline <fixture-sha>");
    expect(climb).toContain("commit the pure fixture harness first");
    expect(climb).toContain("exempts inline `<a>` links and inline `<button>` controls inside `[data-ui-role=\"prose\"]`");
    expect(climb).toContain("--skip-baseline");
    expect(climb).toContain("--champions-only");
    expect(climb).toContain("--compact");
    expect(climb).toContain("--effort");
    expect(climb).toContain("structuralEffort");
    expect(climb).toContain("thinking_tokens");
    expect(climb).toContain("WebP q=85");
    expect(climb).toContain("WebP q=82");
    expect(climb).toContain("capture-request.json");
    expect(climb).toContain("UI_CLIMB_SOURCE_ROOT");
    expect(climb).toContain("capture-manifest.json");
    expect(read("agents/factory/ui/ledger.js")).toContain('"physics_defects"');
    expect(read("agents/factory/ui/ledger.js")).toContain('"pairwise_verdict"');
  });

  test("the ui-climb skill documents agent-factory state and hub paths", () => {
    const climb = read("agents/skills/ui-climb/SKILL.md");
    expect(climb).toContain("${XDG_DATA_HOME:-~/.local/share}/agent-factory/ui/<name>/runs/<id>/");
    expect(climb).toContain("${XDG_DATA_HOME:-~/.local/share}/agent-factory/hub/");
    expect(climb).not.toContain("${XDG_DATA_HOME:-~/.local/share}/claude-factory/");
  });

  test("the ui-climb skill Phase 2 documents CLOSED_ROUTES.md and optional hooks.postRound wiring", () => {
    const climb = read("agents/skills/ui-climb/SKILL.md");
    const phase2 = climb.slice(climb.indexOf("## Phase 2"), climb.indexOf("## Phase 3"));
    expect(phase2).toContain("CLOSED_ROUTES.md");
    expect(phase2).toContain("Reopen condition");
    expect(phase2).toContain("hooks.postRound");
    expect(phase2).toContain("climb post-round");
    expect(phase2).toContain("closed-route-candidates.jsonl");
  });
});

describe("desktop MCP launcher", () => {
  test("gemini/mcp_config.json runs Rust agent-desktop (~/.local/bin/desktop mcp) without legacy desktop.js", () => {
    const geminiDesktop = JSON.parse(read("gemini/mcp_config.json")).mcpServers.desktop;
    expect(geminiDesktop).toEqual({
      command: "/bin/sh",
      args: ["-c", 'exec "$HOME/.local/bin/desktop" mcp'],
    });
    const tmp = mkdtempSync(join(tmpdir(), "desktop-mcp-launcher-"));
    try {
      const localBin = join(tmp, ".local/bin");
      mkdirSync(localBin, { recursive: true });
      writeFileSync(join(localBin, "desktop"), "#!/bin/sh\nprintf 'DESKTOP:%s' \"$*\"\n", { mode: 0o755 });
      const res = Bun.spawnSync([geminiDesktop.command, ...geminiDesktop.args], {
        env: { HOME: tmp, PATH: process.env.PATH },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.toString()).toBe("DESKTOP:mcp");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("the verification suites and CI run the harness-neutral agents suites", () => {
    const setup = read("SETUP.md");
    const agents = read("AGENTS.md");
    expect(setup).toMatch(/^bun test .* agents\/hooks agents\/tests agents\/factory$/m);
    expect(read(".github/workflows/checks.yml")).toMatch(/^\s+bun test .* agents\/hooks agents\/tests agents\/factory$/m);
    // Keep AGENTS.md's inline Verification command block in exact parity with SETUP.md
    // so agents never have to read the full ~88 KB SETUP.md on Turn 1.
    const extractVerificationBlock = (doc) => {
      const m = doc.match(/## Verification[\s\S]*?```sh\n([\s\S]*?)\n```/);
      return m ? m[1].trim() : null;
    };
    const setupBlock = extractVerificationBlock(setup);
    expect(setupBlock).toBeTruthy();
    expect(extractVerificationBlock(agents)).toBe(setupBlock);
  });
});

// The repository is public, so no tracked file may hold the login of the Mac it is edited
// on, the local git user.email, or private User/HostName entries from ~/.ssh/config or
// ~/.ssh/config.d.
// Values are read from the local environment at run time and never written into this file.
// CI's login is an ordinary word ("runner") and has no personal SSH config, so live checks
// run only outside CI while parser/matcher unit tests run everywhere.
describe("local login, git email, and SSH config", () => {
  const escapeEre = (value) => value.replace(/[.[\]{}()*+?^$|\\]/g, "\\$&");

  const COMMON_SSH_USERS = new Set([
    "admin",
    "administrator",
    "almalinux",
    "alpine",
    "arch",
    "azureuser",
    "centos",
    "cloud-user",
    "core",
    "daemon",
    "debian",
    "deploy",
    "ec2-user",
    "fedora",
    "freebsd",
    "git",
    "guest",
    "nixos",
    "nobody",
    "opc",
    "pi",
    "rocky",
    "root",
    "runner",
    "test",
    "ubuntu",
    "user",
    "www-data",
  ]);

  const PUBLIC_HOST_DOMAINS = [
    "github.com",
    "gitlab.com",
    "bitbucket.org",
    "codeberg.org",
    "sr.ht",
    "huggingface.co",
    "hf.co",
    "source.developers.google.com",
    "ssh.dev.azure.com",
    "vs-ssh.visualstudio.com",
    "example.com",
    "example.org",
    "example.net",
    "example",
    "invalid",
    "test",
    "localhost",
  ];

  function isPublicOrPlaceholderHost(host) {
    const normalized = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!normalized) return true;
    if (normalized === "::1" || normalized === "::" || normalized === "0.0.0.0") return true;
    if (/^127\./.test(normalized)) return true;
    // RFC 5737 documentation IPv4 blocks and RFC 3849 documentation IPv6 block.
    if (/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/.test(normalized)) return true;
    if (/^2001:db8(?::|$)/i.test(normalized)) return true;
    return PUBLIC_HOST_DOMAINS.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
  }

  function parseSshConfigContent(content, users, hostNames) {
    for (const rawLine of content.split(/\r?\n/)) {
      const match = /^\s*(user|hostname)(?:\s*=\s*|\s+)(?:"([^"]+)"|'([^']+)'|([^\s#]+))/i.exec(rawLine);
      if (!match) continue;
      const key = match[1].toLowerCase();
      const value = (match[2] ?? match[3] ?? match[4] ?? "").trim();
      if (!value || /[%*?\s]/.test(value)) continue;
      if (key === "user") {
        if (!COMMON_SSH_USERS.has(value.toLowerCase())) users.add(value);
      } else if (key === "hostname") {
        if (!isPublicOrPlaceholderHost(value)) hostNames.add(value);
      }
    }
  }

  function readSshConfigFile(file, users = new Set(), hostNames = new Set()) {
    if (!file || !existsSync(file)) return { users: [...users].sort(), hostNames: [...hostNames].sort() };
    let stat;
    try {
      stat = statSync(file);
    } catch {
      return { users: [...users].sort(), hostNames: [...hostNames].sort() };
    }
    if (!stat.isFile()) return { users: [...users].sort(), hostNames: [...hostNames].sort() };
    parseSshConfigContent(readFileSync(file, "utf8"), users, hostNames);
    return { users: [...users].sort(), hostNames: [...hostNames].sort() };
  }

  function readSshConfigDir(dir, users = new Set(), hostNames = new Set()) {
    if (!dir || !existsSync(dir)) return { users: [...users].sort(), hostNames: [...hostNames].sort() };
    let stat;
    try {
      stat = statSync(dir);
    } catch {
      return { users: [...users].sort(), hostNames: [...hostNames].sort() };
    }
    if (!stat.isDirectory()) return { users: [...users].sort(), hostNames: [...hostNames].sort() };
    for (const entry of readdirSync(dir).sort()) {
      if (entry.startsWith(".")) continue;
      readSshConfigFile(join(dir, entry), users, hostNames);
    }
    return { users: [...users].sort(), hostNames: [...hostNames].sort() };
  }

  function readSshConfig(sshDir) {
    if (!sshDir) return { users: [], hostNames: [] };
    const users = new Set();
    const hostNames = new Set();
    readSshConfigFile(join(sshDir, "config"), users, hostNames);
    readSshConfigDir(join(sshDir, "config.d"), users, hostNames);
    return { users: [...users].sort(), hostNames: [...hostNames].sort() };
  }

  function readGitUserEmail(cwd) {
    const result = spawnSync("git", ["config", "--get", "user.email"], { cwd, encoding: "utf8" });
    if (result.error || result.status !== 0) return undefined;
    const email = result.stdout.trim();
    return email || undefined;
  }

  function gitGrepFiles(args, cwd) {
    const result = spawnSync("git", ["grep", "-I", "-l", ...args], { cwd, encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status > 1) throw new Error(result.stderr);
    return result.stdout.split("\n").filter(Boolean);
  }

  function filesNaming(name, cwd) {
    const word = escapeEre(name);
    return gitGrepFiles(["-E", "-e", `(^|[^[:alnum:]_])${word}([^[:alnum:]_]|$)`, "-e", `-l${word}`], cwd);
  }

  function filesNamingEmail(email, cwd) {
    const escaped = escapeEre(email);
    return gitGrepFiles(["-i", "-E", "-e", `(^|[^[:alnum:]._%+-])${escaped}([^[:alnum:].-]|$)`], cwd);
  }

  function filesNamingHost(host, cwd) {
    const normalized = host.replace(/^\[|\]$/g, "");
    const escaped = escapeEre(normalized);
    if (/^\d+(?:\.\d+){3}$/.test(normalized)) {
      return gitGrepFiles(["-E", "-e", `(^|[^0-9.])${escaped}([^0-9.]|$)`], cwd);
    }
    return gitGrepFiles(["-i", "-E", "-e", `(^|[^[:alnum:]_-])${escaped}([^[:alnum:]_.-]|$)`], cwd);
  }

  const home = process.env.HOME ?? "";
  const login = process.env.CI ? undefined : /^\/Users\/([^/]+)$/.exec(home)?.[1];
  const gitEmail = process.env.CI ? undefined : readGitUserEmail(REPO);
  const sshEntries = process.env.CI || !home ? { users: [], hostNames: [] } : readSshConfig(join(home, ".ssh"));
  const extraUsers = sshEntries.users.filter((user) => user !== login);

  test.skipIf(login === undefined)("HOME login is in no tracked file", () => {
    expect(filesNaming(login, REPO)).toEqual([]);
  });

  test.skipIf(gitEmail === undefined)("git config user.email is in no tracked file", () => {
    expect(filesNamingEmail(gitEmail, REPO)).toEqual([]);
  });

  test.skipIf(extraUsers.length === 0)("~/.ssh/config and ~/.ssh/config.d User values are in no tracked file", () => {
    const offenders = [];
    for (const user of extraUsers) {
      for (const file of filesNaming(user, REPO)) offenders.push(`ssh config User -> ${file}`);
    }
    expect(offenders).toEqual([]);
  });

  test.skipIf(sshEntries.hostNames.length === 0)("~/.ssh/config and ~/.ssh/config.d HostName values are in no tracked file", () => {
    const offenders = [];
    for (const hostName of sshEntries.hostNames) {
      for (const file of filesNamingHost(hostName, REPO)) offenders.push(`ssh config HostName -> ${file}`);
    }
    expect(offenders).toEqual([]);
  });

  test("the login search finds a whole word, a home path and an attached -l value only", () => {
    const repo = mkdtempSync(join(tmpdir(), "login-"));
    try {
      const git = (...args) => {
        const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        if (result.status !== 0) throw new Error(result.stderr);
      };
      git("init", "-q");
      writeFileSync(join(repo, "word.txt"), "owner: someone\n");
      writeFileSync(join(repo, "home.txt"), "/Users/someone/.config\n");
      writeFileSync(join(repo, "ssh.txt"), "ssh -lsomeone host\n");
      writeFileSync(join(repo, "other.txt"), "someoneelse and notsomeone\n");
      git("add", ".");
      expect(filesNaming("someone", repo).sort()).toEqual(["home.txt", "ssh.txt", "word.txt"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the email and host searches match at boundaries without false substring hits", () => {
    const repo = mkdtempSync(join(tmpdir(), "identity-"));
    try {
      const git = (...args) => {
        const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        if (result.status !== 0) throw new Error(result.stderr);
      };
      git("init", "-q");
      writeFileSync(join(repo, "email-hit.txt"), "Author: <Alice.Dev+1@Corp.Example>\n");
      writeFileSync(join(repo, "email-mailto.txt"), "mailto:alice.dev+1@corp.example\n");
      writeFileSync(join(repo, "email-miss.txt"), "xalice.dev+1@corp.example and alice.dev+1@corp.example.net\n");
      writeFileSync(join(repo, "host-hit.txt"), "ssh ops@Box.Private.Lan:22\n");
      writeFileSync(join(repo, "host-sub.txt"), "https://api.box.private.lan/health\n");
      writeFileSync(join(repo, "host-miss.txt"), "other-box.private.lan and box.private.lan.org\n");
      const sampleIp = [198, 18, 0, 42].join(".");
      writeFileSync(join(repo, "ip-hit.txt"), `http://${sampleIp}:8080/status\n`);
      writeFileSync(join(repo, "ip-miss.txt"), `1.${sampleIp} and ${sampleIp}.1 and ${sampleIp}0\n`);
      git("add", ".");

      expect(filesNamingEmail("alice.dev+1@corp.example", repo).sort()).toEqual(["email-hit.txt", "email-mailto.txt"]);
      expect(filesNamingHost("box.private.lan", repo).sort()).toEqual(["host-hit.txt", "host-sub.txt"]);
      expect(filesNamingHost(sampleIp, repo)).toEqual(["ip-hit.txt"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("SSH config parser extracts private User/HostName entries across ~/.ssh/config and ~/.ssh/config.d layouts", () => {
    const root = mkdtempSync(join(tmpdir(), "ssh-config-"));
    try {
      const privateIp = [198, 18, 1, 7].join(".");
      const peerIp = [198, 18, 2, 9].join(".");

      // Layout 1: ~/.ssh/config only (no config.d directory)
      const configOnly = join(root, "config-only");
      mkdirSync(configOnly);
      writeFileSync(
        join(configOnly, "config"),
        [
          "# User commented-out",
          "Host github.com",
          "  HostName ssh.github.com",
          "  User git",
          "Host peer-mac",
          `  HostName '${peerIp}' # peer box`,
          "  User airuser",
        ].join("\n"),
      );
      expect(readSshConfigFile(join(configOnly, "config"))).toEqual({
        users: ["airuser"],
        hostNames: [peerIp],
      });
      expect(readSshConfig(configOnly)).toEqual({
        users: ["airuser"],
        hostNames: [peerIp],
      });

      // Layout 2: ~/.ssh/config.d/ only (no top-level config file)
      const configDirOnly = join(root, "config-d-only");
      const dir = join(configDirOnly, "config.d");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "01-github.conf"),
        [
          "Host github.com",
          "  HostName ssh.github.com",
          "  User git",
          "Host gitlab",
          "  HostName gitlab.com",
          "  User root",
          "Host doc",
          "  HostName 203.0.113.10",
          "  User ubuntu",
          "Host local",
          "  HostName 127.0.0.1",
          "  User admin",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "02-machines.conf"),
        [
          "# User commented-out",
          "Host work-mac",
          `  HostName = "${privateIp}" # lab box`,
          "  User = prouser",
          "Host vps",
          "  HostName box.private.lan",
          "  User ops3 # short login",
          "Host wildcard",
          "  HostName %h.private.lan",
          "  User %r",
        ].join("\n"),
      );
      writeFileSync(join(dir, ".hidden.conf"), "Host hidden\n  HostName secret.hidden.lan\n  User hiddenuser\n");
      mkdirSync(join(dir, "subdir"));

      expect(readSshConfigDir(dir)).toEqual({
        users: ["ops3", "prouser"],
        hostNames: [privateIp, "box.private.lan"],
      });
      expect(readSshConfig(configDirOnly)).toEqual({
        users: ["ops3", "prouser"],
        hostNames: [privateIp, "box.private.lan"],
      });

      // Layout 3: both ~/.ssh/config and ~/.ssh/config.d/* combined and deduplicated
      writeFileSync(
        join(configDirOnly, "config"),
        [
          "Include config.d/*",
          "Host peer-mac",
          `  HostName ${peerIp}`,
          "  User airuser",
          "Host dup-vps",
          "  HostName box.private.lan",
          "  User ops3",
        ].join("\n"),
      );
      expect(readSshConfig(configDirOnly)).toEqual({
        users: ["airuser", "ops3", "prouser"],
        hostNames: [privateIp, peerIp, "box.private.lan"],
      });

      // Missing paths and non-file/non-dir targets return empty results
      expect(readSshConfigFile(join(root, "missing"))).toEqual({ users: [], hostNames: [] });
      expect(readSshConfigFile(dir)).toEqual({ users: [], hostNames: [] });
      expect(readSshConfigDir(join(root, "missing"))).toEqual({ users: [], hostNames: [] });
      expect(readSshConfigDir(join(configOnly, "config"))).toEqual({ users: [], hostNames: [] });
      expect(readSshConfig(join(root, "missing"))).toEqual({ users: [], hostNames: [] });
      expect(readSshConfig("")).toEqual({ users: [], hostNames: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("gitleaks private and Tailscale IP rules", () => {
  const gitleaksConfig = Bun.TOML.parse(read(".gitleaks.toml"));
  const gitleaksBin = process.env.GITLEAKS || Bun.which("gitleaks");

  test(".gitleaks.toml defines rfc1918-ipv4 and tailscale-cgnat-ipv4 rules", () => {
    const ids = (gitleaksConfig.rules ?? []).map((rule) => rule.id);
    expect(ids).toContain("rfc1918-ipv4");
    expect(ids).toContain("tailscale-cgnat-ipv4");
  });

  test.skipIf(!gitleaksBin)("gitleaks blocks RFC 1918 and Tailscale CGNAT IPs while allowing documented fixtures and non-private IPs", () => {
    const dir = mkdtempSync(join(tmpdir(), "gitleaks-ip-"));
    try {
      const scan = (targetDir) => {
        const reportPath = join(dir, "report.json");
        rmSync(reportPath, { force: true });
        const result = spawnSync(
          gitleaksBin,
          ["dir", "--config", join(REPO, ".gitleaks.toml"), "--no-banner", "--redact=100", "--report-format=json", "--report-path", reportPath, "."],
          { cwd: targetDir, encoding: "utf8" },
        );
        if (result.error) throw result.error;
        const findings = existsSync(reportPath) && readFileSync(reportPath, "utf8").trim()
          ? JSON.parse(readFileSync(reportPath, "utf8"))
          : [];
        return { status: result.status, findings };
      };

      // Clean fixtures: public, RFC 5737 doc, loopback, out-of-range, malformed, and allowlisted gnotebook fixtures.
      const cleanDir = join(dir, "clean");
      mkdirSync(join(cleanDir, "gemini", "bin"), { recursive: true });
      writeFileSync(
        join(cleanDir, "notes.txt"),
        [
          "public: 8.8.8.8, 1.1.1.1",
          "docs: 192.0.2.1, 198.51.100.2, 203.0.113.3",
          "loopback: 127.0.0.1",
          "just-outside: 172.15.255.255, 172.32.0.1, 192.167.1.1, 192.169.1.1, 100.63.255.255, 100.128.0.0",
          "non-ip-segments: 1.10.0.0.1, 10.0.0.1.2, 10.256.0.1, 210.0.0.1",
        ].join("\n"),
      );
      writeFileSync(
        join(cleanDir, "gemini", "bin", "gnotebook.test.js"),
        `const blocked = ["http://${[10, 0, 0, 1].join(".")}/internal", "http://${[192, 168, 1, 1].join(".")}/"];\n`,
      );
      const clean = scan(cleanDir);
      expect(clean.status).toBe(0);
      expect(clean.findings).toEqual([]);

      // Blocked fixtures: every RFC 1918 block, Tailscale CGNAT boundaries, allowlisted IP in wrong path,
      // and non-allowlisted IP in gnotebook.test.js.
      const dirtyDir = join(dir, "dirty");
      mkdirSync(join(dirtyDir, "gemini", "bin"), { recursive: true });
      writeFileSync(
        join(dirtyDir, "leaks.txt"),
        [
          `rfc1918-10: ${[10, 0, 0, 1].join(".")}`,
          `rfc1918-172-low: ${[172, 16, 0, 1].join(".")}`,
          `rfc1918-172-high: ${[172, 31, 255, 254].join(".")}`,
          `rfc1918-192: ${[192, 168, 42, 7].join(".")}`,
          `cgnat-low: ${[100, 64, 0, 1].join(".")}`,
          `cgnat-mid: ${[100, 100, 100, 100].join(".")}`,
          `cgnat-high: ${[100, 127, 255, 254].join(".")}`,
        ].join("\n"),
      );
      writeFileSync(
        join(dirtyDir, "gemini", "bin", "gnotebook.test.js"),
        `const extra = "http://${[10, 9, 9, 9].join(".")}/"; const ts = "http://${[100, 64, 1, 2].join(".")}/";\n`,
      );
      const dirty = scan(dirtyDir);
      expect(dirty.status).toBe(1);
      const counts = new Map();
      for (const finding of dirty.findings) {
        const key = `${finding.RuleID}:${finding.File}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      expect(Object.fromEntries(counts)).toEqual({
        "rfc1918-ipv4:leaks.txt": 4,
        "tailscale-cgnat-ipv4:leaks.txt": 3,
        "rfc1918-ipv4:gemini/bin/gnotebook.test.js": 1,
        "tailscale-cgnat-ipv4:gemini/bin/gnotebook.test.js": 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// On 2026-11-08 GitHub's release host returned 504 for about 48 minutes, and CI failed
// before any test ran. Retries cover short failures of the gitleaks download; the cache
// covers long ones. setup-uv uses the Astral mirror, and setup-bun caches Bun itself.
describe("CI release downloads", () => {
  const workflow = read(".github/workflows/checks.yml");
  const steps = Bun.YAML.parse(workflow).jobs.tests.steps;
  const step = (name) => steps.find((entry) => entry.name === name || entry.uses?.split("@")[0] === name);
  const fetch = step("Fetch and check gitleaks").run;
  const download = /^ *curl (?:[^\n]*\\\n)*[^\n]*\n/m.exec(fetch)?.[0] ?? "";
  const flag = (name) => Number(new RegExp(`--${name} (\\d+)`).exec(download)?.[1]);
  const key = "${{ steps.gitleaks.outputs.archive }}-${{ steps.gitleaks.outputs.checksum }}";

  test("the download retries every error within the job's timeout", () => {
    expect(download).toMatch(/releases\/download\/v[\d.]+\/\$archive"/);
    expect(download).toContain("--retry-all-errors");
    expect(flag("retry")).toBeGreaterThanOrEqual(5);
    expect(Bun.YAML.parse(workflow).jobs.tests["timeout-minutes"]).toBe(10);
    expect(flag("retry-max-time") + flag("retry-delay") + flag("max-time")).toBeLessThanOrEqual(240);
  });

  test("a pinned cache keyed by archive and checksum skips the download", () => {
    const restore = step("Restore the gitleaks archive");
    const save = step("Save the gitleaks archive");
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
    expect(save.uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
    expect(restore.with).toEqual({ path: "${{ steps.gitleaks.outputs.cache }}", key });
    expect(save.with).toEqual(restore.with);
    expect(save.if).toBe(`steps.${restore.id}.outputs.cache-hit != 'true'`);
    for (const entry of [restore, save]) expect(entry["continue-on-error"]).toBe(true);
    expect(step("Fetch and check gitleaks").env.cache).toBe(restore.with.path);
    expect(fetch).toMatch(/^if \[ -f "\$cache\/\$archive" \]; then$/m);
  });

  test("the checksum check runs on a downloaded or cached archive before extraction and saving", () => {
    const end = fetch.search(/^fi$/m);
    const check = fetch.indexOf(`(cd "$cache" && printf '%s  %s\\n' "$checksum" "$archive" | shasum -a 256 --check)`);
    const extract = fetch.indexOf(`tar -xzf "$cache/$archive" -C "$bin" gitleaks`);
    expect(download).not.toBe("");
    expect(fetch.indexOf(download)).toBeLessThan(end);
    expect(end).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(end);
    expect(extract).toBeGreaterThan(check);
    const names = steps.map((entry) => entry.name);
    expect(names.indexOf("Save the gitleaks archive")).toBe(names.indexOf("Fetch and check gitleaks") + 1);
    expect(names.indexOf("Scan history and run isolated tests")).toBeGreaterThan(names.indexOf("Save the gitleaks archive"));
  });

  test("setup-uv is the mirror release and keeps uv pinned", () => {
    const setup = step("astral-sh/setup-uv");
    expect(setup.uses).toMatch(/^astral-sh\/setup-uv@[0-9a-f]{40}$/);
    const escapedUses = setup.uses.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const commentMatch = workflow.match(
      new RegExp(`^[ \\t]*-[ \\t]+uses:[ \\t]+${escapedUses}[ \\t]+#[ \\t]+v(\\d+)\\.(\\d+)\\.(\\d+)[ \\t]*$`, "m"),
    );
    expect(commentMatch).not.toBeNull();
    const [, major, minor, patch] = commentMatch.map(Number);
    expect(major).toBeGreaterThanOrEqual(10);
    if (major === 10) {
      expect(minor > 3 || (minor === 3 && patch >= 2)).toBe(true);
    }
    expect(setup.with).toEqual({ version: "0.13.5", "enable-cache": false });
  });

  test("setup-bun keeps its Bun cache on a pinned version, and a slow cache cannot stall the job", () => {
    const bun = step("oven-sh/setup-bun");
    expect(bun.with).toEqual({ "bun-version": "1.4.4" });
    expect(bun.env).toEqual({ SEGMENT_DOWNLOAD_TIMEOUT_MINS: 1 });
    expect(bun["timeout-minutes"]).toBe(3);
  });
});

describe("CI gitleaks history scan", () => {
  const workflow = Bun.YAML.parse(read(".github/workflows/checks.yml"));
  const steps = workflow.jobs.tests.steps;
  const step = (name) => steps.find((entry) => entry.name === name || entry.uses?.split("@")[0] === name);
  const gitleaksBin = process.env.GITLEAKS || Bun.which("gitleaks");

  test("pull_request scans HEAD while push and workflow_dispatch keep scanning --all", () => {
    const checkout = step("actions/checkout");
    expect(checkout.with["fetch-depth"]).toBe(0);

    const scan = step("Scan history and run isolated tests");
    expect(scan.env.GITLEAKS_LOG_OPTS).toBe("${{ github.event_name == 'pull_request' && 'HEAD' || '--all' }}");
    expect(scan.run).toContain('"$GITLEAKS" git --redact=100 --max-decode-depth=2 --log-opts="$GITLEAKS_LOG_OPTS"');
  });

  test.skipIf(!gitleaksBin)("HEAD ignores unrelated unmerged branches while scanning main and intermediate PR commits", () => {
    const dir = mkdtempSync(join(tmpdir(), "gitleaks-scope-"));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    delete gitEnv.GIT_DIR;
    delete gitEnv.GIT_WORK_TREE;
    delete gitEnv.GIT_INDEX_FILE;
    const git = (...args) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
      }
      return result.stdout.trim();
    };
    const scan = (logOpts) => {
      const result = spawnSync(
        gitleaksBin,
        ["git", "--no-banner", "--redact=100", "--max-decode-depth=2", `--log-opts=${logOpts}`],
        { cwd: dir, encoding: "utf8" },
      );
      if (result.error) throw result.error;
      return result.status;
    };

    try {
      git("init", "-b", "main");
      writeFileSync(join(dir, ".gitleaks.toml"), read(".gitleaks.toml"));
      writeFileSync(join(dir, "README.md"), "initial\n");
      git("add", ".gitleaks.toml", "README.md");
      git("commit", "-m", "init");

      // Unrelated unmerged branch with a secret finding.
      git("checkout", "-b", "other-pr");
      writeFileSync(join(dir, "other.txt"), `leak: ${[10, 9, 8, 7].join(".")}\n`);
      git("add", "other.txt");
      git("commit", "-m", "other pr finding");

      // Advance main with a clean commit.
      git("checkout", "main");
      writeFileSync(join(dir, "main.txt"), "clean main\n");
      git("add", "main.txt");
      git("commit", "-m", "main update");

      // Clean PR merged into main (matching GitHub's refs/pull/<N>/merge): HEAD passes, --all fails.
      git("checkout", "-b", "pr-clean", "HEAD~1");
      writeFileSync(join(dir, "pr.txt"), "clean pr\n");
      git("add", "pr.txt");
      git("commit", "-m", "clean pr");
      git("checkout", "--detach", "main");
      git("merge", "--no-ff", "pr-clean", "-m", "merge pr-clean into main");
      expect(scan("HEAD")).toBe(0);
      expect(scan("--all")).toBe(1);

      // PR with a secret in an intermediate commit (removed at tip) merged as second parent: HEAD still fails.
      git("checkout", "-b", "pr-leaked", "main~1");
      writeFileSync(join(dir, "pr.txt"), `temp leak: ${[10, 9, 8, 6].join(".")}\n`);
      git("add", "pr.txt");
      git("commit", "-m", "introduce leak");
      writeFileSync(join(dir, "pr.txt"), "cleaned up\n");
      git("add", "pr.txt");
      git("commit", "-m", "remove leak");
      git("checkout", "--detach", "main");
      git("merge", "--no-ff", "pr-leaked", "-m", "merge pr-leaked into main");
      expect(scan("HEAD")).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Disallowed Claude model scan across active agent tooling (no Claude plan is active;
// pricing.js keeps historical rows; PLAN.md and bench/board/README.md keep historical logs;
// guard-runtimes.js names disallowed models to block them).
describe("models", () => {
  const exempt = /(?:^|\/)node_modules\/|\.test\.js$|\/testing\/|\/bench\/cases\/|factory\/lib\/pricing\.js$|factory\/PLAN\.md$|factory\/bench\/board\/README\.md$|hooks\/guard-runtimes\.js$/;
  const disallowed = /\b(?:claude-(?!(?:factory|code|bench|api|directory|ai-connectors|task-master|compatible|md)\b)[a-z0-9._-]+|(?:claude-)?(?:opus|haiku|sonnet|fable))\b/i;

  test("the rule blocks all Claude models (opus, haiku, sonnet, fable including 5.2, claude-*)", () => {
    for (const name of ["gemini-4-neon", "gemini-2.5-pro", "fabled", "corpus", "claude-factory", "claude-code"])
      expect(disallowed.test(name), name).toBe(false);
    for (const name of [
      "claude-opus-5-5", "opus", "claude-haiku-5-5", "haiku",
      "claude-sonnet-5-5", "sonnet",
      "claude-fable-5-2", "Fable 5.2", "claude-fable-5-1", "Fable 5.1",
      "claude-fable-5", "fable-6", "fable", "fable-15-2", "fable-5-20",
      "claude-3-5-sonnet-20241022", "claude-4", "claude-instant-1.2", "claude-next",
    ])
      expect(disallowed.test(name), name).toBe(true);
  });

  test("no default, skill, hook, or factory file selects a Claude model", () => {
    const glob = new Bun.Glob("agents/{factory,skills,bin,hooks}/**/*.{js,md,json,toml}");
    const offenders = [...glob.scanSync({ cwd: REPO })].filter((path) =>
      !exempt.test(path) && disallowed.test(read(path)));
    expect(offenders).toEqual([]);
  });

  test("the scan skips installed packages and guard-runtimes.js but not our other files", () => {
    expect(exempt.test("agents/skills/headless-browser/node_modules/playwright/lib/agents/playwright-test-planner.agent.md")).toBe(true);
    expect(exempt.test("agents/hooks/guard-runtimes.js")).toBe(true);
    expect(exempt.test("agents/hooks/auto-merge.js")).toBe(false);
    expect(exempt.test("agents/skills/headless-browser/SKILL.md")).toBe(false);
    expect(exempt.test("agents/factory/ui/node_modules_notes.md")).toBe(false);
  });
});

describe("agent-board telemetry and schedules templates", () => {
  const allowedTelemetryKeys = new Set([
    "enabled",
    "interval_secs",
    "ttl_secs",
    "collector",
    "resources",
    "tailscale",
    "docker",
    "systemd_services",
    "launchd_services",
    "version_probes",
    "cpu_cap_slice",
  ]);
  const allowedScheduleKeys = new Set([
    "enabled",
    "launchd",
    "launchd_dir",
    "launchd_include",
    "launchd_exclude",
    "systemd_timers",
    "os_timer_prefixes",
    "crontab",
    "t3_state_db",
    "t3_link_base",
    "categories",
  ]);
  const allowedCategories = new Set([
    "backup",
    "monitoring",
    "agent_ops",
    "sync",
    "security",
    "maintenance",
    "research",
    "app",
    "os",
    "other",
  ]);

  const allowedInteractiveHostKeys = new Set(["kind", "auto_surface_ask_reasons"]);
  const allowedInteractiveHostKinds = new Set(["auto", "none", "t3", "orca", "herdr", "herder"]);

  for (const rel of ["agent-board/telemetry-schedules.example.toml"]) {
    test(`${rel} parses with valid agent-board config keys and no personal paths`, () => {
      const raw = read(rel);
      expect(raw).not.toMatch(/\/Users\/[a-zA-Z0-9._-]+/);
      const parsed = Bun.TOML.parse(raw);
      expect(Object.keys(parsed).sort()).toEqual(["interactive_host", "schedules", "telemetry"]);
      for (const key of Object.keys(parsed.interactive_host)) {
        expect(allowedInteractiveHostKeys.has(key)).toBe(true);
      }
      expect(allowedInteractiveHostKinds.has(parsed.interactive_host.kind)).toBe(true);
      expect(parsed.interactive_host.kind).toBe("orca");
      for (const key of Object.keys(parsed.telemetry)) {
        expect(allowedTelemetryKeys.has(key)).toBe(true);
      }
      for (const key of Object.keys(parsed.schedules)) {
        expect(allowedScheduleKeys.has(key)).toBe(true);
      }
      expect(parsed.telemetry.enabled).toBe(true);
      expect(parsed.telemetry.launchd_services).not.toContain("com.syz51.t3code.desktop");
      expect(parsed.schedules.enabled).toBe(true);
      expect(parsed.schedules.launchd).toBe(true);
      expect(parsed.schedules.categories["factory.friction"]).toBe("agent_ops");
      expect(parsed.schedules.categories["factory.weekly"]).toBe("agent_ops");
      for (const category of Object.values(parsed.schedules.categories ?? {})) {
        expect(allowedCategories.has(category)).toBe(true);
      }
    });
  }
});
