import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as factoryMain } from "../cli.js";
import { loadConfig } from "../climb/config.js";
import { initProject } from "./cli.js";
import { ACTION_SHAS, renderTier1PublicHygienePy } from "./templates.js";

const ALL_PROFILES = [
  { archetype: "app-ui", profile: null, expectedConfig: "climb.json", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "game-sim", profile: null, expectedConfig: "climb.json", expectedWorktree: "scripts/worktree-data.py" },
  { archetype: "research", profile: "quant", expectedConfig: "research.toml", expectedWorktree: "scripts/worktree-data.py" },
  { archetype: "research", profile: "formal-math", expectedConfig: "research.toml", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "research", profile: "philology-ir", expectedConfig: "research.toml", expectedWorktree: "scripts/worktree-data.py" },
  { archetype: "research", profile: "owner-paced", expectedConfig: "research.toml", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "cli-library-plugin", profile: null, expectedConfig: "climb.metric.json", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "service-infra", profile: null, expectedConfig: "climb.metric.json", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "agent-eval", profile: null, expectedConfig: "climb.json", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "analytical-workbench", profile: null, expectedConfig: "climb.metric.json", expectedWorktree: "scripts/worktree-data.sh" },
  { archetype: "sim-distill", profile: null, expectedConfig: "climb.distill.json", expectedWorktree: "scripts/worktree-data.py" },
];

const tempDirs = [];
function makeTempDir(prefix = "factory-init-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function assertAllActionsShaPinned(ciText) {
  const usesLines = [...ciText.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
  expect(usesLines.length).toBeGreaterThan(0);
  for (const ref of usesLines) {
    expect(ref, `action ref must be pinned to a 40-char commit SHA: ${ref}`).toMatch(
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,
    );
  }
}

describe("factory init across all 8 archetypes (11 profiles)", () => {
  test.each(ALL_PROFILES)(
    "$archetype (profile=$profile) stamps expected files, SHA-pinned CI, worktree helper, and is strictly idempotent",
    ({ archetype, profile, expectedConfig, expectedWorktree }) => {
      const dir = makeTempDir();
      const first = initProject({ archetype, profile, dir, isPublic: true });
      expect(first.created).toContain("AGENTS.md");
      expect(first.created).toContain(".github/workflows/ci.yml");
      expect(first.created).toContain(expectedConfig);
      expect(first.created).toContain(expectedWorktree);
      expect(first.created).toContain("scripts/check_public_hygiene.py");
      expect(first.skipped).toEqual([]);

      // Verify SHA-pinned CI
      const ci = readFileSync(join(dir, ".github/workflows/ci.yml"), "utf8");
      assertAllActionsShaPinned(ci);
      expect(ci).toContain("persist-credentials: false");
      expect(ci).toContain("scripts/check_public_hygiene.py");

      // Verify executable bits on scripts
      expect(statSync(join(dir, expectedWorktree)).mode & 0o111).toBeGreaterThan(0);
      expect(statSync(join(dir, "scripts/check_public_hygiene.py")).mode & 0o111).toBeGreaterThan(0);

      // Verify archetype config validity
      const cfgRaw = readFileSync(join(dir, expectedConfig), "utf8");
      if (archetype === "research") {
        const toml = Bun.TOML.parse(cfgRaw);
        expect(toml.lab?.archive?.model).toBe(2);
        expect(toml.lab?.archive?.seal).toBe("git");
        expect(toml.lab?.archive?.write_indexes).toBe(false);
        // Portable [lab.loop]: home MUST be unset and notify uses $HOME global skill path with repo fallback
        expect(toml.lab?.loop?.home).toBeUndefined();
        expect(JSON.stringify(toml.lab?.loop?.notify)).toContain("${HOME}/.gemini/config/skills/research-factory/scripts/board-notify.sh");
        expect(first.created).toContain("docs/research/START.md");
        if (profile === "philology-ir") {
          expect(first.created).toContain("docs/research/references.md");
          expect(first.created).toContain("docs/research/references.jsonl");
        }
        if (profile === "owner-paced") {
          expect(toml.governance?.mode).toBe("owner-paced");
          expect(toml.governance?.no_autonomous_proposals).toBe(true);
        }
      } else {
        const cfg = JSON.parse(cfgRaw);
        expect(cfg.version).toBe(3);
        expect(cfg.budgets?.perRound?.maxUncachedInputTokens).toBeGreaterThan(0);
        expect(cfg.budgets?.perRun?.maxUncachedInputTokens).toBeGreaterThan(0);
        // Every non-research archetype must load cleanly with climb/config.js on Day 0.
        const loaded = loadConfig(join(dir, expectedConfig));
        expect(loaded.version).toBe(3);
      }

      // Mutate AGENTS.md and re-run to prove idempotency never overwrites existing files
      const sentinel = "# Custom AGENTS.md\n";
      writeFileSync(join(dir, "AGENTS.md"), sentinel, "utf8");
      const second = initProject({ archetype, profile, dir, isPublic: true });
      expect(second.created).toEqual([]);
      expect(second.skipped).toEqual(first.created);
      expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe(sentinel);
    },
  );

  test("--dry-run plans files without creating anything on disk", () => {
    const dir = makeTempDir();
    const res = initProject({ archetype: "app-ui", dir, dryRun: true, isPublic: true });
    expect(res.created.length).toBeGreaterThan(3);
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(dir, "climb.json"))).toBe(false);
    expect(existsSync(join(dir, ".github/workflows/ci.yml"))).toBe(false);
  });

  test("--target creates named climb.<target>.json config", () => {
    const dir = makeTempDir();
    const res = initProject({ archetype: "agent-eval", target: "eval", dir });
    expect(res.created).toContain("climb.eval.json");
    const cfg = JSON.parse(readFileSync(join(dir, "climb.eval.json"), "utf8"));
    expect(cfg.mode).toBe("metric+text-pairwise");
    expect(cfg.judge.verbosityBiasCheck).toBe(true);
  });

  test("CI templates across rust, bun, and python are all SHA-pinned and enforce zero-warning static checks", () => {
    const expectedByLang = {
      rust: {
        ci: ["cargo clippy --workspace --all-targets -- -D warnings"],
        agents: ["Zero-warning static checks (allow or block)", "cargo clippy --workspace --all-targets -- -D warnings"],
        climbCheck: ["cargo", "clippy", "--workspace", "--all-targets", "--", "-D", "warnings"],
      },
      bun: {
        ci: [
          "./node_modules/.bin/vp check --deny-warnings",
          "oxlint --deny-warnings .",
          "./node_modules/.bin/tsc --noEmit",
          "bunx -p typescript tsc --noEmit",
          "bun test",
          "./node_modules/.bin/vp build",
        ],
        agents: ["Zero-warning static checks (allow or block)", "denyWarnings: true", "never `\"warn\"`"],
        climbCheck: ["bunx", "oxlint", "--deny-warnings", "."],
      },
      python: {
        ci: ["uv run --no-project --with ruff ruff check ."],
        agents: ["Zero-warning static checks (allow or block)", "ruff check .", "--exit-non-zero-on-fix"],
        climbCheck: ["uv", "run", "--no-project", "--with", "ruff", "ruff", "check", "."],
      },
    };
    for (const [lang, expected] of Object.entries(expectedByLang)) {
      const dir = makeTempDir();
      initProject({ archetype: "cli-library-plugin", lang, dir });
      const ci = readFileSync(join(dir, ".github/workflows/ci.yml"), "utf8");
      const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
      const climb = loadConfig(join(dir, "climb.metric.json"));
      assertAllActionsShaPinned(ci);
      for (const snippet of expected.ci) expect(ci, `${lang} CI`).toContain(snippet);
      for (const snippet of expected.agents) expect(agents, `${lang} AGENTS.md`).toContain(snippet);
      expect(climb.checks, `${lang} climb.metric.json checks`).toContainEqual(expected.climbCheck);
    }

    // app-ui defaults to vp check --deny-warnings in AGENTS.md and climb.json checks
    const appDir = makeTempDir();
    initProject({ archetype: "app-ui", dir: appDir });
    const appAgents = readFileSync(join(appDir, "AGENTS.md"), "utf8");
    const appClimb = loadConfig(join(appDir, "climb.json"));
    expect(appAgents).toContain("vp check --deny-warnings");
    expect(appAgents).toContain("denyWarnings: true");
    expect(appClimb.checks).toContainEqual(["vp", "check", "--deny-warnings"]);

    // Python research profiles wire ruff check . into [[lab.checks]]
    for (const profile of ["quant", "formal-math", "philology-ir"]) {
      const resDir = makeTempDir();
      initProject({ archetype: "research", profile, dir: resDir });
      const toml = Bun.TOML.parse(readFileSync(join(resDir, "research.toml"), "utf8"));
      expect(toml.lab?.checks, `research:${profile} lab.checks`).toContainEqual({
        name: "lint",
        run: ["uv", "run", "--no-project", "--with", "ruff", "ruff", "check", "."],
      });
    }

    // Scaffolded Python scripts pass ruff check with zero errors/warnings when ruff is installed
    const ruffBin = Bun.which("ruff");
    if (ruffBin) {
      const pyDir = makeTempDir("factory-init-ruff-");
      initProject({ archetype: "sim-distill", dir: pyDir, isPublic: true });
      const ruffRes = spawnSync(ruffBin, ["check", pyDir], { encoding: "utf8" });
      expect(ruffRes.status, ruffRes.stdout || ruffRes.stderr).toBe(0);
    }

    for (const ref of Object.values(ACTION_SHAS)) {
      expect(ref).toMatch(/@[0-9a-f]{40}\b/);
    }
  });

  test("factory CLI routes `init` and rejects invalid archetypes/profiles", async () => {
    const dir = makeTempDir();
    expect(await factoryMain(["init", "research", "--profile", "philology-ir", "--dir", dir, "--dry-run"])).toBe(0);
    expect(await factoryMain(["init", "research", "--dir", dir])).toBe(2);
    expect(await factoryMain(["init", "app-ui", "--profile", "quant", "--dir", dir])).toBe(2);
    expect(await factoryMain(["init", "nonexistent", "--dir", dir])).toBe(2);
  });

  test("sim-distill profile scaffolds lean (<100 LOC) adapter, storage hygiene docs, and runs `climb distill` out of the box", async () => {
    const pyDir = makeTempDir("factory-sim-distill-py-");
    const pyRes = initProject({ archetype: "sim-distill", dir: pyDir });
    expect(pyRes.created).toContain("climb.distill.json");
    expect(pyRes.created).toContain("scripts/climb_distill_adapter.py");
    expect(pyRes.created).toContain("scripts/distill_policy.py");

    const adapterPy = readFileSync(join(pyDir, "scripts/climb_distill_adapter.py"), "utf8");
    expect(adapterPy.trim().split("\n").length).toBeLessThan(100);
    const pySyntax = spawnSync(
      "uv",
      ["run", "--no-project", "python", "-B", "-m", "py_compile", join(pyDir, "scripts/climb_distill_adapter.py"), join(pyDir, "scripts/distill_policy.py")],
      { encoding: "utf8" },
    );
    expect(pySyntax.status, pySyntax.stderr).toBe(0);

    const cfg = loadConfig(join(pyDir, "climb.distill.json"));
    expect(cfg.adapter.command.some((part) => part.includes("{sourceRoot}"))).toBe(true);
    expect(cfg.distill?.verifyReproducibility).toBe(true);
    expect(cfg.distill?.simFidelity?.maxSimHoldoutGap).toBe(0.15);

    const agentsMd = readFileSync(join(pyDir, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("< 1 MiB");
    expect(agentsMd).toContain("> 1 MiB");
    expect(agentsMd).toContain("storagectl");
    expect(agentsMd).toContain("pro:");
    expect(agentsMd).toContain("sai:");
    expect(agentsMd).toContain("cloud:archive/");
    expect(agentsMd).toContain("hot-path");
    expect(agentsMd).toContain("climb.*.json");

    // Dogfood `factory climb distill` directly on the freshly scaffolded python project
    expect(await factoryMain(["climb", "distill", "--config", join(pyDir, "climb.distill.json")])).toBe(0);
    expect(existsSync(join(pyDir, "artifacts/policy-table.json"))).toBe(true);
    expect(existsSync(join(pyDir, "artifacts/artifact-manifest.json"))).toBe(true);

    // Verify bun language variant also stays <100 LOC and executes `climb distill` cleanly
    const bunDir = makeTempDir("factory-sim-distill-bun-");
    const bunRes = initProject({ archetype: "sim-distill", lang: "bun", dir: bunDir });
    expect(bunRes.created).toContain("scripts/climb_distill_adapter.ts");
    expect(bunRes.created).toContain("scripts/distill_policy.ts");
    const adapterTs = readFileSync(join(bunDir, "scripts/climb_distill_adapter.ts"), "utf8");
    expect(adapterTs.trim().split("\n").length).toBeLessThan(100);
    expect(await factoryMain(["climb", "distill", "--config", join(bunDir, "climb.distill.json")])).toBe(0);
    expect(existsSync(join(bunDir, "artifacts/policy-table.json"))).toBe(true);
  });

  test("game-sim, app-ui, agent-eval, and sim-distill stamp structured CLOSED_ROUTES.md and AGENTS.md dead-end contract", () => {
    for (const archetype of ["game-sim", "app-ui", "agent-eval", "sim-distill"]) {
      const dir = makeTempDir(`factory-closed-routes-${archetype}-`);
      const res = initProject({ archetype, dir, isPublic: true, board: `demo-${archetype}` });
      expect(res.created, archetype).toContain("CLOSED_ROUTES.md");

      const closedRoutes = readFileSync(join(dir, "CLOSED_ROUTES.md"), "utf8");
      expect(closedRoutes, archetype).toContain("## Entry Template");
      expect(closedRoutes, archetype).toContain("- **Date:**");
      expect(closedRoutes, archetype).toContain("- **Status:**");
      expect(closedRoutes, archetype).toContain("- **Commit:**");
      expect(closedRoutes, archetype).toContain("- **Evidence:**");
      expect(closedRoutes, archetype).toContain("- **Reopen condition:**");
      expect(closedRoutes, archetype).toContain(`\`demo-${archetype}\``);

      const agentsMd = readFileSync(join(dir, "AGENTS.md"), "utf8");
      expect(agentsMd, archetype).toContain("+ CLOSED_ROUTES.md");
      expect(agentsMd, archetype).toContain("## Closed Routes & Climb Dead-End Memory");
      expect(agentsMd, archetype).toContain("Check before experimenting");
      expect(agentsMd, archetype).toContain("Record dead ends");
      expect(agentsMd, archetype).toContain("hooks.postRound");
      expect(agentsMd, archetype).toContain("climb post-round");
      expect(agentsMd, archetype).toContain("closed-route-candidates.jsonl");

      // Config includes hooks.postRound key (null by default) and loads cleanly
      const cfgPath = join(dir, archetype === "sim-distill" ? "climb.distill.json" : "climb.json");
      const rawCfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(rawCfg.hooks).toEqual({ postRound: null });
      expect(loadConfig(cfgPath).hooks.postRound).toBeNull();

      // Tier-1 public hygiene stays clean on all newly stamped files
      const hygiene = spawnSync("uv", ["run", "--no-project", "python", "-B", join(dir, "scripts/check_public_hygiene.py"), dir], {
        encoding: "utf8",
      });
      expect(hygiene.status, `${archetype} hygiene: ${hygiene.stderr}`).toBe(0);
    }

    for (const archetype of ["cli-library-plugin", "service-infra", "analytical-workbench"]) {
      const dir = makeTempDir(`factory-no-closed-routes-${archetype}-`);
      const res = initProject({ archetype, dir });
      expect(res.created, archetype).not.toContain("CLOSED_ROUTES.md");
      const agentsMd = readFileSync(join(dir, "AGENTS.md"), "utf8");
      expect(agentsMd, archetype).not.toContain("## Closed Routes & Climb Dead-End Memory");
    }
  });

  test("all non-Rust custom-adapter climb templates prefix script paths with {sourceRoot}/ while Rust stays on workDir", () => {
    const gameDir = makeTempDir("factory-source-root-game-");
    initProject({ archetype: "game-sim", dir: gameDir });
    const gameCfg = loadConfig(join(gameDir, "climb.json"));
    expect(gameCfg.setup).toEqual([["uv", "run", "--script", "{sourceRoot}/scripts/worktree-data.py", "seed"]]);
    expect(gameCfg.adapter.command).toContain("{sourceRoot}/tools/climb_adapter.py");

    const gameSymlinkDir = makeTempDir("factory-source-root-game-symlink-");
    const gameSymlinkRes = initProject({ archetype: "game-sim", lang: "bun", worktreeData: "symlink", dir: gameSymlinkDir });
    expect(gameSymlinkRes.created).toContain("scripts/worktree-data.sh");
    expect(gameSymlinkRes.created).not.toContain("scripts/worktree-data.py");
    const gameSymlinkCfg = loadConfig(join(gameSymlinkDir, "climb.json"));
    expect(gameSymlinkCfg.setup).toEqual([["sh", "{sourceRoot}/scripts/worktree-data.sh", "seed"]]);

    const gameNoneDir = makeTempDir("factory-source-root-game-none-");
    const gameNoneRes = initProject({ archetype: "game-sim", worktreeData: "none", dir: gameNoneDir });
    expect(gameNoneRes.created).not.toContain("scripts/worktree-data.py");
    expect(gameNoneRes.created).not.toContain("scripts/worktree-data.sh");
    const gameNoneCfg = loadConfig(join(gameNoneDir, "climb.json"));
    expect(gameNoneCfg.setup).toEqual([]);

    const evalDir = makeTempDir("factory-source-root-eval-");
    initProject({ archetype: "agent-eval", dir: evalDir });
    const evalCfg = loadConfig(join(evalDir, "climb.json"));
    expect(evalCfg.adapter.command).toContain("{sourceRoot}/eval/climb_adapter.ts");

    for (const [lang, expectedAdapter, expectedDistill] of [
      ["python", "{sourceRoot}/scripts/climb_distill_adapter.py", "{sourceRoot}/scripts/distill_policy.py"],
      ["bun", "{sourceRoot}/scripts/climb_distill_adapter.ts", "{sourceRoot}/scripts/distill_policy.ts"],
    ]) {
      const distillDir = makeTempDir(`factory-source-root-distill-${lang}-`);
      initProject({ archetype: "sim-distill", lang, dir: distillDir });
      const distillCfg = loadConfig(join(distillDir, "climb.distill.json"));
      expect(distillCfg.adapter.command).toContain(expectedAdapter);
      expect(distillCfg.distill.command).toContain(expectedDistill);
    }

    for (const archetype of ["cli-library-plugin", "service-infra", "analytical-workbench"]) {
      const bunDir = makeTempDir(`factory-source-root-${archetype}-bun-`);
      initProject({ archetype, lang: "bun", dir: bunDir });
      const bunCfg = loadConfig(join(bunDir, "climb.metric.json"));
      expect(bunCfg.adapter.command).toContain("{sourceRoot}/scripts/climb_adapter.ts");

      const pyDir = makeTempDir(`factory-source-root-${archetype}-py-`);
      initProject({ archetype, lang: "python", dir: pyDir });
      const pyCfg = loadConfig(join(pyDir, "climb.metric.json"));
      expect(pyCfg.adapter.command).toContain("{sourceRoot}/scripts/climb_adapter.py");

      const rustDir = makeTempDir(`factory-source-root-${archetype}-rust-`);
      initProject({ archetype, lang: "rust", dir: rustDir });
      const rustCfg = loadConfig(join(rustDir, "climb.metric.json"));
      expect(rustCfg.adapter.command[0]).toBe("cargo");
      expect(rustCfg.adapter.command.some((part) => part.includes("{sourceRoot}"))).toBe(false);
    }
  });
});

describe("Tier-1 public hygiene script generated by factory init --public", () => {
  test("contains zero private hostnames, domains, usernames, or private repo names", () => {
    const script = renderTier1PublicHygienePy();
    expect(script).not.toMatch(/\bsyz[a-z0-9_-]*\b/i);
    expect(script).not.toMatch(/\bsun[a-z0-9_-]*\b/i);
    expect(script).not.toMatch(/\b(?:guwen|haishitown|hilbert-polya|investment|masters)\b/i);
    expect(script).not.toMatch(/\b[a-z0-9-]+\.tail[a-f0-9]+\.ts\.net\b/i);
    expect(script).not.toMatch(/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/);
    expect(script).not.toMatch(/\/Users\/[A-Za-z0-9._-]+\//);
    expect(script).not.toMatch(/\/home\/[A-Za-z0-9._-]+\//);
  });

  test("passes on a clean initialized repo and fails on structural leaks", () => {
    const dir = makeTempDir();
    initProject({ archetype: "cli-library-plugin", dir, isPublic: true });
    const scriptPath = join(dir, "scripts/check_public_hygiene.py");

    const clean = spawnSync("uv", ["run", "--no-project", "python", "-B", scriptPath, dir], { encoding: "utf8" });
    expect(clean.status, clean.stderr).toBe(0);

    // Inject structural leaks one by one and confirm every rule catches them
    // (built dynamically so this tracked test file contains zero literal tailnet/CGNAT strings).
    const samples = [
      ["tailnet.txt", `host = ${["box", "tail12345", "ts", "net"].join(".")}\n`, "tailnet-hostname"],
      ["cgnat.txt", `ip = ${["100", "64", "12", "34"].join(".")}\n`, "cgnat-ip"],
      ["macpath.txt", `path = ${["", "Users", "alice", "dev"].join("/")}\n`, "local-home-path"],
      ["linuxpath.txt", `path = ${["", "home", "bob", "dev"].join("/")}\n`, "local-home-path"],
      ["key.txt", `${"-----BEGIN"} RSA PRIVATE KEY-----\n`, "pem-private-key"],
      ["tok.txt", `token = ${"ghp_"}1234567890abcdefghij123456\n`, "secret-token-prefix"],
    ];

    for (const [filename, content, expectedRule] of samples) {
      const target = join(dir, filename);
      writeFileSync(target, content, "utf8");
      const res = spawnSync("uv", ["run", "--no-project", "python", "-B", scriptPath, dir], { encoding: "utf8" });
      expect(res.status, filename).toBe(1);
      expect(res.stderr, filename).toContain(expectedRule);
      rmSync(target);
    }
  });

  test("standardized worktree-data helpers pass syntax checks and seed linked worktrees safely", () => {
    const dir = makeTempDir();
    initProject({ archetype: "game-sim", dir, worktreeData: "cow" });
    const pyCheck = spawnSync("uv", ["run", "--no-project", "python", "-B", "-m", "py_compile", join(dir, "scripts/worktree-data.py")], {
      encoding: "utf8",
    });
    expect(pyCheck.status, pyCheck.stderr).toBe(0);
    expect(readFileSync(join(dir, "scripts/worktree-data.py"), "utf8")).not.toContain('".claude/"');

    const dir2 = makeTempDir();
    initProject({ archetype: "app-ui", dir: dir2, worktreeData: "symlink" });
    const shCheck = spawnSync("sh", ["-n", join(dir2, "scripts/worktree-data.sh")], { encoding: "utf8" });
    expect(shCheck.status, shCheck.stderr).toBe(0);

    // Non-git extracted temp dirs (such as climb prepareRevision git-archive dirs) must exit 0 gracefully.
    const nonGitPy = spawnSync("uv", ["run", "--no-project", "python", "-B", join(dir, "scripts/worktree-data.py"), "seed", "--cwd", dir], {
      encoding: "utf8",
    });
    expect(nonGitPy.status, nonGitPy.stderr).toBe(0);
    expect(nonGitPy.stdout).toContain("not a git checkout");

    const nonGitSh = spawnSync("sh", [join(dir2, "scripts/worktree-data.sh"), "seed"], {
      cwd: dir2,
      encoding: "utf8",
    });
    expect(nonGitSh.status, nonGitSh.stderr).toBe(0);
    expect(nonGitSh.stdout).toContain("not a git checkout");

    // End-to-end CoW worktree seed test in a real git repo + linked worktree
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const runGit = (cwd, ...args) => {
      const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };
    runGit(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, ".gitignore"), "data/\nprivate/\n.env\n", "utf8");
    runGit(dir, "add", ".");
    runGit(dir, "commit", "-q", "-m", "init");

    mkdirSync(join(dir, "data"), { recursive: true });
    mkdirSync(join(dir, "private"), { recursive: true });
    writeFileSync(join(dir, "data/sample.bin"), "binary-payload", "utf8");
    writeFileSync(join(dir, "private/secret.txt"), "do-not-copy", "utf8");
    writeFileSync(join(dir, ".env"), "SECRET=1\n", "utf8");

    const wtDir = makeTempDir("factory-init-wt-");
    rmSync(wtDir, { recursive: true, force: true });
    runGit(dir, "worktree", "add", "-q", "-b", "feat", wtDir);

    const seed = spawnSync("uv", ["run", "--no-project", "python", "-B", join(wtDir, "scripts/worktree-data.py"), "seed", "--cwd", wtDir], {
      encoding: "utf8",
      env: gitEnv,
    });
    expect(seed.status, seed.stderr).toBe(0);
    expect(readFileSync(join(wtDir, "data/sample.bin"), "utf8")).toBe("binary-payload");
    expect(existsSync(join(wtDir, "private/secret.txt"))).toBe(false);
    expect(existsSync(join(wtDir, ".env"))).toBe(false);

    runGit(dir, "worktree", "remove", "--force", wtDir);
  });

  test("linked git worktree resolves main checkout name/board and enforces worktree-data.sh path and secret guards", () => {
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const runGit = (cwd, ...args) => {
      const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };

    const parent = makeTempDir("factory-init-linked-");
    const mainDir = join(parent, "my-game-sim");
    const wtDir = join(parent, "run-deadbeef");
    mkdirSync(mainDir, { recursive: true });
    runGit(mainDir, "init", "-q", "-b", "main");
    writeFileSync(join(mainDir, ".gitignore"), "data/\nprivate/\nnested/private/\n", "utf8");
    runGit(mainDir, "add", ".gitignore");
    runGit(mainDir, "commit", "-q", "-m", "init");
    runGit(mainDir, "worktree", "add", "-q", "-b", "feat/bootstrap", wtDir);

    // 1) Scaffolding at linked worktree root resolves main checkout name & board slug
    const res = initProject({ archetype: "game-sim", lang: "bun", worktreeData: "symlink", dir: wtDir });
    expect(res.created).toContain("scripts/worktree-data.sh");
    expect(res.created).not.toContain("scripts/worktree-data.py");

    const agentsMd = readFileSync(join(wtDir, "AGENTS.md"), "utf8");
    expect(agentsMd.startsWith("# my-game-sim\n")).toBe(true);
    expect(agentsMd).toContain("- **Board:** `my-game-sim`");
    expect(agentsMd).not.toContain("run-deadbeef");

    const climbCfg = loadConfig(join(wtDir, "climb.json"));
    expect(climbCfg.name).toBe("my-game-sim");
    expect(climbCfg.setup).toEqual([["sh", "{sourceRoot}/scripts/worktree-data.sh", "seed"]]);

    // 2) Valid bash syntax in generated --lang bun CI workflow
    const ci = readFileSync(join(wtDir, ".github/workflows/ci.yml"), "utf8");
    const runMatch = ci.match(/run: \|\n((?: {10}.*\n)+)/);
    expect(runMatch).not.toBeNull();
    const bashCheck = spawnSync("bash", ["-n", "-c", runMatch[1]], { encoding: "utf8" });
    expect(bashCheck.status, bashCheck.stderr).toBe(0);

    // 3) Explicit --board overrides default slug while keeping main checkout title
    const wtDir2 = join(parent, "run-cafebabe");
    runGit(mainDir, "worktree", "add", "-q", "-b", "feat/override", wtDir2);
    initProject({ archetype: "app-ui", dir: wtDir2, board: "custom-board" });
    const agentsMd2 = readFileSync(join(wtDir2, "AGENTS.md"), "utf8");
    expect(agentsMd2.startsWith("# my-game-sim\n")).toBe(true);
    expect(agentsMd2).toContain("- **Board:** `custom-board`");

    // 4) Nested subsystem dir inside linked worktree retains its own basename
    const subDir = join(wtDir2, "web-client");
    mkdirSync(subDir, { recursive: true });
    initProject({ archetype: "app-ui", dir: subDir });
    const subAgents = readFileSync(join(subDir, "AGENTS.md"), "utf8");
    expect(subAgents.startsWith("# web-client\n")).toBe(true);
    expect(subAgents).toContain("- **Board:** `web-client`");

    // 5) Bare repo linked worktree strips trailing .git
    const bareDir = join(parent, "bare-sim.git");
    const bareWtDir = join(parent, "run-barewt");
    runGit(parent, "clone", "-q", "--bare", mainDir, bareDir);
    runGit(bareDir, "worktree", "add", "-q", "-b", "feat/bare", bareWtDir);
    initProject({ archetype: "app-ui", dir: bareWtDir });
    const bareAgents = readFileSync(join(bareWtDir, "AGENTS.md"), "utf8");
    expect(bareAgents.startsWith("# bare-sim\n")).toBe(true);
    expect(bareAgents).toContain("- **Board:** `bare-sim`");

    // 6) scripts/worktree-data.sh rejects bare '..', traversal paths, and nested '*/private' dirs
    mkdirSync(join(mainDir, "data/v1..2"), { recursive: true });
    mkdirSync(join(mainDir, "private"), { recursive: true });
    mkdirSync(join(mainDir, "nested/private"), { recursive: true });
    writeFileSync(join(mainDir, "data/assets.txt"), "hello-assets", "utf8");
    writeFileSync(join(mainDir, "data/v1..2/ok.txt"), "dots-in-name-ok", "utf8");
    writeFileSync(join(mainDir, "private/top.txt"), "secret-top", "utf8");
    writeFileSync(join(mainDir, "nested/private/deep.txt"), "secret-deep", "utf8");

    const scriptPath = join(wtDir, "scripts/worktree-data.sh");
    for (const badPath of ["..", "../outside", "a/../b", "a/..", "/etc/passwd"]) {
      const r = spawnSync("sh", [scriptPath, "seed", badPath], { cwd: wtDir, env: gitEnv, encoding: "utf8" });
      expect(r.status, `unsafe path ${badPath} must be rejected`).toBe(1);
      expect(r.stderr, `unsafe path ${badPath}`).toContain("refusing unsafe path");
    }

    for (const secretPath of ["private", "private/top.txt", "nested/private", "a/b/private", "nested/private/deep.txt", ".env", "sub/.env.local"]) {
      const r = spawnSync("sh", [scriptPath, "seed", secretPath], { cwd: wtDir, env: gitEnv, encoding: "utf8" });
      expect(r.status, `secret path ${secretPath} must be rejected`).toBe(1);
      expect(r.stderr, `secret path ${secretPath}`).toContain("refusing secret path");
    }

    const okSeed = spawnSync("sh", [scriptPath, "seed", "data/assets.txt", "data/v1..2/ok.txt"], {
      cwd: wtDir,
      env: gitEnv,
      encoding: "utf8",
    });
    expect(okSeed.status, okSeed.stderr).toBe(0);
    expect(readFileSync(join(wtDir, "data/assets.txt"), "utf8")).toBe("hello-assets");
    expect(readFileSync(join(wtDir, "data/v1..2/ok.txt"), "utf8")).toBe("dots-in-name-ok");

    runGit(mainDir, "worktree", "remove", "--force", wtDir);
    runGit(mainDir, "worktree", "remove", "--force", wtDir2);
    runGit(bareDir, "worktree", "remove", "--force", bareWtDir);
  });
});
