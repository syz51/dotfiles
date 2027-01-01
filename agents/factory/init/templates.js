// Archetype definitions and file templates for `factory init`.
// Every template is strictly portable and contains zero personal hostnames,
// domains, usernames, or private repository names.

export const RESEARCH_PROFILES = ["quant", "formal-math", "philology-ir", "owner-paced"];
export const LANGUAGES = ["rust", "bun", "python"];
export const WORKTREE_DATA_MODES = ["cow", "symlink", "none"];
export const CLIMB_DEAD_END_ARCHETYPES = new Set(["app-ui", "game-sim", "agent-eval", "sim-distill"]);

// Verified 40-character commit SHAs for GitHub Actions workflows.
export const ACTION_SHAS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupBun: "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0",
  setupUv: "astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2",
  rustCache: "Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3",
};

export const ARCHETYPES = {
  "app-ui": {
    defaultLang: "bun",
    defaultWorktreeData: "symlink",
    oracleSummary: "Typecheck + zero-warning lint (denyWarnings: true) + unit tests + Layer-1 UX physics floor (zero console/overflow/CLS defects)",
    harnessSummary: "climb.json (visual-pairwise, unrestricted-ui) + ui-brief.md + CLOSED_ROUTES.md",
  },
  "game-sim": {
    defaultLang: "python",
    defaultWorktreeData: "cow",
    oracleSummary: "Layer-0 art fidelity + Layer-1/1B 3D/NavMesh/state-space invariants",
    harnessSummary: "climb.json (visual-pairwise, reference-faithful, layer0, zeroLeakScrubber, hardReject) + CLOSED_ROUTES.md",
  },
  research: {
    defaultLang: "python",
    defaultWorktreeData: "cow",
    profiles: {
      quant: {
        defaultLang: "python",
        defaultWorktreeData: "cow",
        oracleSummary: "Plane-1 0-LLM incumbents, PIT data checksums, pre-review & leak replay",
        harnessSummary: "Portable research.toml (Archive Model 2, home unset) + rf.trial-ledger/1 + CLOSED_ROUTES.md",
      },
      "formal-math": {
        defaultLang: "python",
        defaultWorktreeData: "symlink",
        oracleSummary: "Workflow checker, Lean axiom/anti-vacuity audit, ball-arithmetic red-team",
        harnessSummary: "Portable research.toml (Archive Model 2, home unset) + CLOSED_ROUTES.md",
      },
      "philology-ir": {
        defaultLang: "python",
        defaultWorktreeData: "cow",
        oracleSummary: "papers registry check, claimcheck --measure, prov, ireval, domain checkers",
        harnessSummary: "Portable research.toml (Archive Model 2, home unset) + lab check + optional climb.metric.json",
      },
      "owner-paced": {
        defaultLang: "bun",
        defaultWorktreeData: "symlink",
        oracleSummary: "Domain tests + lab check",
        harnessSummary: "Minimal research.toml with governance.mode = \"owner-paced\" (no_autonomous_proposals = true)",
      },
    },
  },
  "cli-library-plugin": {
    defaultLang: "rust",
    defaultWorktreeData: "symlink",
    oracleSummary: "Format, lint (-D warnings), unit/property tests, and public hygiene check when public",
    harnessSummary: "AGENTS.md + SHA-pinned PR CI + optional climb.metric.json",
  },
  "service-infra": {
    defaultLang: "rust",
    defaultWorktreeData: "symlink",
    oracleSummary: "Format, lint (-D warnings), offline boundary/contract test suites, and host/review guards",
    harnessSummary: "AGENTS.md + SHA-pinned PR CI + optional climb.metric.json",
  },
  "agent-eval": {
    defaultLang: "bun",
    defaultWorktreeData: "symlink",
    oracleSummary: "Zero-warning lint (denyWarnings: true) + deterministic rubric/entailment/boundary graders + context budget gate",
    harnessSummary: "climb.json (metric+text-pairwise, behavioral-qa, VerbosityBiasReport, bad/guard/control) + CLOSED_ROUTES.md",
  },
  "analytical-workbench": {
    defaultLang: "python",
    defaultWorktreeData: "symlink",
    oracleSummary: "Zero-warning lint (ruff check .) + schema/boundary validation tests + deterministic scoring + shrinkage checks",
    harnessSummary: "AGENTS.md + SHA-pinned PR CI + STATUS.md + optional climb.metric.json",
  },
  "sim-distill": {
    defaultLang: "python",
    defaultWorktreeData: "cow",
    oracleSummary: "Layer-1 $0 artifact hard gates (two-run isolated SHA-256 reproducibility, byte/latency/0-token/cost caps, external zero-leak, tight simFidelity)",
    harnessSummary: "climb.distill.json (metric + kernel distill gates) + lean (<100 LOC) adapter + canonical artifact-manifest.json + CLOSED_ROUTES.md",
  },
};

export function archetypeMeta(archetype, profile) {
  const entry = ARCHETYPES[archetype];
  if (!entry) return null;
  if (archetype === "research") {
    return entry.profiles[profile] ?? null;
  }
  return entry;
}

function defaultCheckCommands(lang, archetype) {
  if (lang === "rust") {
    return [
      ["cargo", "clippy", "--workspace", "--all-targets", "--", "-D", "warnings"],
      ["cargo", "test", "--workspace", "--quiet"],
    ];
  }
  if (lang === "bun") {
    return [
      archetype === "app-ui" ? ["vp", "check", "--deny-warnings"] : ["bunx", "oxlint", "--deny-warnings", "."],
      ["bun", "test"],
    ];
  }
  return [
    ["uv", "run", "--no-project", "--with", "ruff", "ruff", "check", "."],
    ["uv", "run", "--no-project", "--with", "pytest", "python", "-B", "-m", "pytest", "-q"],
  ];
}

function defaultVerifyLines(lang, isPublic, archetype) {
  const lines = [];
  if (lang === "rust") {
    lines.push("cargo fmt --all -- --check");
    lines.push("cargo clippy --workspace --all-targets -- -D warnings");
    lines.push("cargo test --workspace --quiet");
  } else if (lang === "bun") {
    lines.push(archetype === "app-ui" ? "vp check --deny-warnings" : "bunx oxlint --deny-warnings .");
    lines.push("bun test");
  } else {
    lines.push("uv run --no-project --with ruff ruff check .");
    lines.push("uv run --no-project --with pytest python -B -m pytest -q");
  }
  if (isPublic) {
    lines.push("uv run --no-project python -B scripts/check_public_hygiene.py");
  }
  return lines;
}

function zeroWarningStaticCheckNote(lang) {
  if (lang === "rust") {
    return "- **Zero-warning static checks (allow or block):** Every lint is off or error-only (`cargo clippy --workspace --all-targets -- -D warnings`); never leave non-fatal warnings.";
  }
  if (lang === "bun") {
    return "- **Zero-warning static checks (allow or block):** Every lint rule is `\"error\"` or `\"off\"`, never `\"warn\"`; fail closed via `lint: { options: { denyWarnings: true } }` in `vite.config.ts` and `vp check --deny-warnings` (or `oxlint --deny-warnings .`).";
  }
  return "- **Zero-warning static checks (allow or block):** Keep `ruff check .` error-only (never `--exit-zero`; pass `--exit-non-zero-on-fix` whenever `--fix` is used).";
}

function renderAgentsMd({ name, board, archetype, profile, lang, worktreeData, isPublic, configPath }) {
  const meta = archetypeMeta(archetype, profile);
  const label = profile ? `${archetype} (${profile})` : archetype;
  const verifyLines = defaultVerifyLines(lang, isPublic, archetype);
  const sections = [
    `# ${name}`,
    "",
    `- **Archetype:** \`${label}\``,
    `- **Board:** \`${board}\` (track all work on the board, not ad-hoc TODO lists)`,
    `- **Day-0 $0 Oracle:** ${meta.oracleSummary}`,
    `- **Harness:** ${meta.harnessSummary} (\`${configPath}\`)`,
    "",
    "## Verification ($0 Offline Floor)",
    "",
    "Run these deterministic checks before committing or invoking any LLM judge:",
    "",
    "```sh",
    ...verifyLines,
    "```",
    "",
    zeroWarningStaticCheckNote(lang),
  ];

  if (CLIMB_DEAD_END_ARCHETYPES.has(archetype)) {
    sections.push(
      "",
      "## Closed Routes & Climb Dead-End Memory",
      "",
      "- **Check before experimenting:** Read `CLOSED_ROUTES.md` before starting an optimization or redesign; do not retry a `CLOSED` route unless its **Reopen condition** is met.",
      `- **Record dead ends:** After any reverted \`climb round\` or failed experiment, append a dated entry to \`CLOSED_ROUTES.md\` with commit/run evidence and a concrete reopen condition (or file a \`${board}\` board task if a ruler/harness blind spot caused the failure).`,
      `- **Optional \`postRound\` hook:** Wire \`hooks.postRound\` in \`${configPath}\` to \`["sh", "-c", "exec bun \\"$HOME/.config/agents/factory/cli.js\\" climb post-round --board ${board}"]\` (or a repo-local \`{sourceRoot}/...\` script) to append non-promoting committed rounds to \`\${CLIMB_RUN_DIR}/closed-route-candidates.jsonl\` and maintain one rolling \`${board}\` review task + deduplicated plateau \`Proposal:\` without dirtying git.`,
    );
  }

  if (worktreeData === "cow") {
    sections.push(
      "",
      "## Worktree Data Sync (APFS Copy-on-Write)",
      "",
      "Seed git-ignored binary/dataset files into linked worktrees without duplicating disk blocks:",
      "",
      "```sh",
      "uv run --script scripts/worktree-data.py seed",
      "uv run --script scripts/worktree-data.py status",
      "```",
    );
  } else if (worktreeData === "symlink") {
    sections.push(
      "",
      "## Worktree Data Sync (Symlink Helper)",
      "",
      "Link declared read-only git-ignored text assets from the main checkout into linked worktrees:",
      "",
      "```sh",
      "sh scripts/worktree-data.sh seed",
      "sh scripts/worktree-data.sh status",
      "```",
    );
  }

  if (isPublic) {
    sections.push(
      "",
      "## Public-Repository Hygiene",
      "",
      "- Keep `scripts/check_public_hygiene.py` free of personal hostnames, domains, usernames, or private repo names (Tier-1 structural regexes only).",
      "- Local pre-push Tier-2 deny-patterns stay host-local in `~/.local/state/agents/public-hygiene-deny.json`.",
    );
  }

  if (archetype === "sim-distill") {
    sections.push(
      "",
      "## Closed-Loop Sim/Self-Play Distillation Workflow",
      "",
      "Keep `climb round` strictly pure / evaluator-only; materialize artifacts pre-commit via `climb distill`:",
      "",
      "```sh",
      `bun ~/.config/agents/factory/cli.js climb distill --config ${configPath}`,
      "git add artifacts/ && git commit -m \"distill: update compact policy table\"",
      `bun ~/.config/agents/factory/cli.js climb round --config ${configPath} -m "evaluate distilled table"`,
      `bun ~/.config/agents/factory/cli.js climb round --config ${configPath} --simplify -m "prune policy table"`,
      "```",
      "",
      "## Distilled Artifact Storage Hygiene & Hot-Path Guidance",
      "",
      "- **Size split (`< 1 MiB` vs `> 1 MiB`):** Commit `< 1 MiB` deterministic tables directly in Git in canonical compact form (sorted keys, zero volatile telemetry). Keep `> 1 MiB` binary tables out of Git via hash-pinned `artifact-manifest.json` + `storagectl` (`pro:`, `sai:`, or `cloud:archive/`).",
      "- **Strict artifact vs. manifest separation:** Volatile telemetry (`p99_inference_us`, `distiller_commit`, `sim_calib_score`, timestamps) MUST live strictly in `artifact-manifest.json`; `artifact_sha256` hashes ONLY canonical runtime artifact bytes.",
      "- **Target shared hot-path components:** Distill policies for shared hot-path components (query routing, fusion weights, abstention gates, controllers) rather than offline-only fallbacks whenever feasible.",
      "- **Zero-leak boundary guard:** Once merged to `main`, pin a frozen `boundaryGuard.scriptFromBase` in `" + configPath + "` alongside `forbiddenSeeds` and `forbiddenPaths`.",
      "- **CI path-filter & linter ignores:** Add `climb.*.json` and canonical compact artifacts (`artifacts/*.json`, `artifacts/artifact-manifest.json`) to formatter/linter ignore files (e.g. `.prettierignore`, `biome.json`, `ruff`) and optionally `paths-ignore` for doc/harness-only tweaks so linters never reformat canonical compact JSON.",
    );
  }

  if (archetype === "research" && profile === "owner-paced") {
    sections.push(
      "",
      "## Governance",
      "",
      "- `governance.mode = \"owner-paced\"` (`no_autonomous_proposals = true`): do not file autonomous improvement proposals without owner direction.",
    );
  }

  return `${sections.join("\n")}\n`;
}

function renderCiYml({ lang, isPublic }) {
  const steps = [
    `      - uses: ${ACTION_SHAS.checkout}`,
    "        with:",
    "          persist-credentials: false",
  ];

  if (lang === "rust") {
    steps.push(
      `      - uses: ${ACTION_SHAS.rustCache}`,
      "      - name: Format, lint, and test",
      "        shell: bash",
      "        run: |",
      "          set -euo pipefail",
      "          rustup component add rustfmt clippy",
      "          cargo fmt --all -- --check",
      "          cargo clippy --workspace --all-targets -- -D warnings",
      "          cargo test --workspace --quiet",
    );
  } else if (lang === "bun") {
    steps.push(
      `      - uses: ${ACTION_SHAS.setupBun}`,
      "        timeout-minutes: 3",
      "        with:",
      "          bun-version: 1.4.4",
      "      - name: Install, lint, typecheck, test, and build",
      "        shell: bash",
      "        run: |",
      "          set -euo pipefail",
      "          if [ -f bun.lock ]; then bun install --frozen-lockfile; fi",
      "          if [ -x node_modules/.bin/vp ]; then",
      "            ./node_modules/.bin/vp check --deny-warnings",
      "          elif [ -x node_modules/.bin/oxlint ]; then",
      "            ./node_modules/.bin/oxlint --deny-warnings .",
      "          else",
      "            bunx oxlint --deny-warnings .",
      "          fi",
      "          if [ -f tsconfig.json ]; then",
      "            if [ -x node_modules/.bin/tsc ]; then",
      "              ./node_modules/.bin/tsc --noEmit",
      "            else",
      "              bunx -p typescript tsc --noEmit",
      "            fi",
      "          fi",
      "          bun test",
      "          if [ -x node_modules/.bin/vp ]; then",
      "            ./node_modules/.bin/vp build",
      "          fi",
    );
  } else {
    steps.push(
      `      - uses: ${ACTION_SHAS.setupUv}`,
      "        with:",
      "          version: 0.13.5",
      "          enable-cache: false",
      "      - name: Lint and run offline tests",
      "        shell: bash",
      "        run: |",
      "          set -euo pipefail",
      "          uv run --no-project --with ruff ruff check .",
      "          uv run --no-project --with pytest python -B -m pytest -q",
    );
  }

  if (isPublic) {
    if (lang !== "python") {
      steps.push(
        `      - uses: ${ACTION_SHAS.setupUv}`,
        "        with:",
        "          version: 0.13.5",
        "          enable-cache: false",
      );
    }
    steps.push(
      "      - name: Public repository structural hygiene",
      "        shell: bash",
      "        run: uv run --no-project python -B scripts/check_public_hygiene.py",
    );
  }

  return [
    "name: CI",
    "",
    "on:",
    "  push:",
    "    branches: [main]",
    "  pull_request:",
    "  workflow_dispatch:",
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  checks:",
    "    name: Offline checks",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 10",
    "    steps:",
    ...steps,
    "",
  ].join("\n");
}

function baseBudgets() {
  return {
    perRound: {
      maxJudgeCalls: 6,
      maxUncachedInputTokens: 400000,
      maxOutputTokens: 60000,
      maxWallMs: 900000,
      maxUsd: null,
    },
    perRun: {
      maxRounds: 12,
      maxJudgeCalls: 40,
      maxUncachedInputTokens: 2000000,
      maxOutputTokens: 300000,
      maxWallMs: 3600000,
      maxUsd: null,
    },
  };
}

function slugifyClimbName(raw) {
  const slug = String(raw || "project")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "project";
}

function worktreeDataSetup(worktreeData) {
  if (worktreeData === "cow") {
    return [["uv", "run", "--script", "{sourceRoot}/scripts/worktree-data.py", "seed"]];
  }
  if (worktreeData === "symlink") {
    return [["sh", "{sourceRoot}/scripts/worktree-data.sh", "seed"]];
  }
  return [];
}

function renderClimbConfig({ name, archetype, lang, worktreeData, target }) {
  const checks = defaultCheckCommands(lang, archetype);
  const runName = slugifyClimbName(target ? `${name}-${target}` : name);

  if (archetype === "app-ui") {
    return `${JSON.stringify({
      version: 3,
      name: runName,
      mode: "visual-pairwise",
      root: ".",
      baseline: "origin/main",
      setup: [],
      checks,
      adapter: {
        driver: "playwright",
        timeoutMs: 180000,
        worktreeMode: "clean-head-reuse",
        env: {},
      },
      serve: {
        command: ["bun", "run", "dev", "--port", "{port}"],
        ready: "/",
        timeoutMs: 30000,
      },
      viewports: {
        desktop: { width: 1280, height: 800 },
        phone: { width: 390, height: 844 },
      },
      screens: [
        {
          id: "home",
          title: "Home",
          path: "/",
          views: ["desktop-light", "phone-light"],
        },
      ],
      layer1: {
        physics: "playwright",
        minFontPx: 14,
        maxDefects: 0,
      },
      judge: {
        model: "gemini-4-neon",
        effort: "high",
        promptMode: "unrestricted-ui",
        brief: "ui-brief.md",
        pairwiseSwap: true,
        hardReject: false,
        verbosityBiasCheck: false,
        settledFixes: true,
        jobChecks: [],
        blindHumanExport: false,
        sampling: { samples: 1, tieBreaker: false, failRateThreshold: 0.5 },
      },
      budgets: baseBudgets(),
      plateau: {
        stalledRounds: 2,
        allowStructural: true,
        simplifyAfterWin: true,
        maxTournamentBranches: 4,
      },
      hooks: { postRound: null },
      hub: { kind: "ui", autoPublish: true },
    }, null, 2)}\n`;
  }

  if (archetype === "game-sim") {
    return `${JSON.stringify({
      version: 3,
      name: runName,
      mode: "visual-pairwise",
      root: ".",
      baseline: "origin/main",
      setup: worktreeDataSetup(worktreeData),
      checks,
      boundaryGuard: {
        immutablePaths: ["docs/art-brief.md", "tools/leak-patterns.json"],
        scriptFromBase: null,
      },
      adapter: {
        driver: "custom",
        command: ["uv", "run", "--no-project", "python", "-B", "{sourceRoot}/tools/climb_adapter.py", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"],
        timeoutMs: 300000,
        worktreeMode: "clean-head-reuse",
        serializeTournament: true,
        env: {},
      },
      layer0: {
        enabled: true,
        description: "Deterministic art-fidelity and invariant hard gate",
      },
      layer1: {
        physics: "adapter",
        minFontPx: null,
        maxDefects: 0,
      },
      layer2: {
        zeroLeakScrubber: {
          enabled: true,
          forbiddenPatternsFile: "tools/leak-patterns.json",
          skipAssetPatterns: ["prop_mask", "nav_debug", "wireframe", "heatmap", "silhouette_audit", "depth_buffer", "object_id"],
          neutralTelemetryKeys: ["avg_fps", "p50_ms", "p95_ms"],
        },
      },
      judge: {
        model: "gemini-4-neon",
        effort: "high",
        promptMode: "reference-faithful",
        brief: "docs/art-brief.md",
        rubricAxes: [
          "director_art_style_fidelity",
          "mood_lighting_parity",
          "silhouette_depth_readability",
          "character_grounding_posture",
          "interaction_believability",
        ],
        pairwiseSwap: true,
        hardReject: true,
        verbosityBiasCheck: false,
        settledFixes: true,
        jobChecks: [],
        blindHumanExport: false,
        sampling: { samples: 1, tieBreaker: false, failRateThreshold: 0.5 },
      },
      budgets: baseBudgets(),
      plateau: {
        stalledRounds: 2,
        allowStructural: true,
        simplifyAfterWin: true,
        maxTournamentBranches: 4,
      },
      hooks: { postRound: null },
      hub: { kind: "game", autoPublish: true },
    }, null, 2)}\n`;
  }

  if (archetype === "agent-eval") {
    return `${JSON.stringify({
      version: 3,
      name: runName,
      mode: "metric+text-pairwise",
      root: ".",
      baseline: "origin/main",
      setup: [],
      checks,
      boundaryGuard: {
        immutablePaths: [],
        scriptFromBase: null,
      },
      adapter: {
        driver: "custom",
        command: ["bun", "run", "{sourceRoot}/eval/climb_adapter.ts", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"],
        timeoutMs: 300000,
        worktreeMode: "clean-head-reuse",
        env: {},
        checkpoint: { enabled: true, dir: ".climb/checkpoints" },
      },
      layer1: {
        physics: "adapter",
        minFontPx: null,
        maxDefects: 0,
      },
      metric: {
        primary: "primary_score",
        direction: "higher",
        minDelta: 0.0,
        noiseBand: "adapter",
        targetScore: null,
        minAttempts: 3,
        revertOnInconclusive: true,
        requireEnvMatch: true,
      },
      judge: {
        model: "gemini-4-neon",
        effort: "high",
        promptMode: "behavioral-qa",
        brief: "AGENTS.md",
        pairwiseSwap: true,
        hardReject: false,
        verbosityBiasCheck: true,
        settledFixes: false,
        jobChecks: [],
        blindHumanExport: true,
        sampling: { samples: 2, tieBreaker: true, failRateThreshold: 0.5 },
      },
      budgets: baseBudgets(),
      plateau: {
        stalledRounds: 2,
        allowStructural: true,
        simplifyAfterWin: true,
        maxTournamentBranches: 4,
      },
      hooks: { postRound: null },
      hub: { kind: "eval", autoPublish: true },
    }, null, 2)}\n`;
  }

  if (archetype === "sim-distill") {
    const isBun = lang === "bun";
    const adapterCmd = isBun
      ? ["bun", "run", "{sourceRoot}/scripts/climb_distill_adapter.ts", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"]
      : ["uv", "run", "--no-project", "python", "-B", "{sourceRoot}/scripts/climb_distill_adapter.py", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"];
    const distillCmd = isBun
      ? ["bun", "run", "{sourceRoot}/scripts/distill_policy.ts", "--out-artifact", "{outArtifact}", "--out-manifest", "{outManifest}", "--seed", "{seed}", "--work-dir", "{workDir}"]
      : ["uv", "run", "--no-project", "python", "-B", "{sourceRoot}/scripts/distill_policy.py", "--out-artifact", "{outArtifact}", "--out-manifest", "{outManifest}", "--seed", "{seed}", "--work-dir", "{workDir}"];
    return `${JSON.stringify({
      version: 3,
      name: runName,
      mode: "metric",
      root: ".",
      baseline: "origin/main",
      setup: [],
      checks,
      boundaryGuard: {
        immutablePaths: ["eval/holdout/**"],
        scriptFromBase: null,
      },
      adapter: {
        driver: "custom",
        command: adapterCmd,
        timeoutMs: 300000,
        worktreeMode: "clean-head-reuse",
        env: {},
      },
      distill: {
        command: distillCmd,
        seed: 42,
        artifactPath: "artifacts/policy-table.json",
        manifestPath: "artifacts/artifact-manifest.json",
        timeoutSec: 300,
        verifyReproducibility: true,
        forbiddenSeeds: ["holdout", "eval", "test"],
        forbiddenPaths: ["eval/holdout/**", "data/holdout/**"],
        maxArtifactBytes: 1048576,
        maxInferenceUs: 1000,
        requireZeroRuntimeTokens: true,
        maxEndToEndLatencyMs: 500,
        maxToolCalls: 0,
        simFidelity: {
          enabled: true,
          maxSimHoldoutGap: 0.15,
          warnOnIdenticalTrainCalib: true,
        },
      },
      layer1: {
        physics: "adapter",
        minFontPx: null,
        maxDefects: 0,
      },
      metric: {
        primary: "holdout_score",
        direction: "higher",
        minDelta: 0.005,
        noiseBand: "adapter",
        targetScore: null,
        minAttempts: 2,
        revertOnInconclusive: true,
        requireEnvMatch: true,
      },
      budgets: baseBudgets(),
      plateau: {
        stalledRounds: 2,
        allowStructural: false,
        simplifyAfterWin: true,
        maxTournamentBranches: 4,
      },
      hooks: { postRound: null },
      hub: { kind: "eval", autoPublish: true },
    }, null, 2)}\n`;
  }

  // cli-library-plugin, service-infra, analytical-workbench -> metric config
  const direction = archetype === "analytical-workbench" ? "higher" : "lower";
  const primary = archetype === "analytical-workbench" ? "primary_score" : "p95_ms";
  const hubKind = archetype === "analytical-workbench" ? "eval" : "bench";
  return `${JSON.stringify({
    version: 3,
    name: runName,
    mode: "metric",
    root: ".",
    baseline: "origin/main",
    setup: [],
    checks,
    adapter: {
      driver: "custom",
      command: lang === "rust"
        ? ["cargo", "run", "--release", "--bin", "climb_adapter", "--", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"]
        : lang === "bun"
          ? ["bun", "run", "{sourceRoot}/scripts/climb_adapter.ts", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"]
          : ["uv", "run", "--no-project", "python", "-B", "{sourceRoot}/scripts/climb_adapter.py", "--request", "{request}", "--out-dir", "{outDir}", "--result", "{result}"],
      timeoutMs: 300000,
      worktreeMode: "clean-head-reuse",
      env: {},
    },
    layer1: {
      physics: "adapter",
      minFontPx: null,
      maxDefects: 0,
    },
    metric: {
      primary,
      direction,
      minDelta: 0.0,
      noiseBand: "adapter",
      targetScore: null,
      minAttempts: 3,
      revertOnInconclusive: true,
      requireEnvMatch: true,
    },
    budgets: baseBudgets(),
    plateau: {
      stalledRounds: 2,
      allowStructural: false,
      simplifyAfterWin: true,
      maxTournamentBranches: 4,
    },
    hub: { kind: hubKind, autoPublish: true },
  }, null, 2)}\n`;
}

function renderClosedRoutesMd({ name, board, archetype }) {
  const isResearch = archetype === "research";
  const intro = isResearch
    ? "Record ruled-out approaches and failed experiments with exact failure evidence so future runs never repeat a dead end unless its **Reopen condition** is met."
    : "Record ruled-out optimization attempts, design ideas, and architectural paths (including reverted `climb` rounds) so future sessions never repeat a dead end unless its **Reopen condition** is met.";
  return [
    `# Closed Routes & Dead-End Log (\`${name}\`)`,
    "",
    intro,
    "",
    "- **Read before starting:** Check active entries here before proposing or implementing a new experiment or redesign route.",
    "- **Write after failure/revert:** Whenever an experiment fails or a `climb round` reverts, add a dated entry below with exact commit, evidence, and reopen condition.",
    `- **Actionable follow-ups stay on the board:** If a dead end reveals missing infrastructure or a ruler/harness blind spot, file a task on the \`${board}\` board and link its ID here.`,
    "",
    "## Entry Template",
    "",
    "```markdown",
    "### YYYY-MM-DD — <Short route/idea title>",
    "",
    "- **Date:** `YYYY-MM-DD`",
    "- **Status:** `CLOSED` | `REOPENED`",
    "- **Commit:** `<sha>` (`Run <id>`, `round-N`)",
    "- **What we tried:** One-sentence summary of the change.",
    "- **Evidence:** Metric delta, gate failure, pairwise verdict, or observed defect.",
    "- **Why it closed:** Root cause (bottleneck mismatch, ruler blind spot, visual regression, etc.).",
    "- **Reopen condition:** Exact change in workload, harness/ruler, or constraints required before retrying.",
    "```",
    "",
    "---",
    "",
    "## Entries",
    "",
    "<!-- Append dated entries below using the Entry Template above. -->",
    "",
  ].join("\n");
}

function renderResearchToml({ name, board, profile }) {
  const lines = [
    `# Portable research-factory configuration (${profile} profile).`,
    "# Generated by `factory init research --profile " + profile + "`.",
    "",
    "[project]",
    `name = ${JSON.stringify(name)}`,
    'timezone = "Asia/Tokyo"',
    'state_dir = ".research"',
    `profile = ${JSON.stringify(profile)}`,
    "",
  ];

  if (profile === "owner-paced") {
    lines.push(
      "[governance]",
      'mode = "owner-paced"',
      "no_autonomous_proposals = true",
      "",
    );
  }

  if (profile === "philology-ir") {
    lines.push(
      "[papers]",
      'catalogue = "docs/research/references.md"',
      'registry = "docs/research/references.jsonl"',
      "cards = true",
      'card_dir = "docs/research/sources/cards"',
      'card_model = "gemini-4-neon"',
      "",
      "[claimcheck]",
      'registry = "docs/research/references.jsonl"',
      'paths = ["docs/research"]',
      "",
      "[claimcheck.numbers]",
      "links_are_evidence = true",
      "",
    );
  }

  lines.push(
    "[lab]",
    'lessons_dir = "docs/process/lessons"',
    "recurrence = 3",
    'agent_findings = ".research/agentprof/findings.jsonl"',
    'min_version = "0.25.0"',
    "",
    "[lab.evaluate]",
    "min_sessions = 10",
    "alpha = 0.05",
    "baseline_days = 90",
    "",
    "# Keep `[lab.loop] home` unset so every Mac and linked worktree stays portable.",
    "[lab.loop]",
    'measure = [["agentprof", "scan", "--out", ".research/agentprof"]]',
    `notify = ["sh", "-c", ${JSON.stringify(`s="\${HOME}/.gemini/config/skills/research-factory/scripts/board-notify.sh"; [ -f "$s" ] || s=".agents/skills/research-factory/scripts/board-notify.sh"; exec sh "$s" --board ${board} "$@"`)}, "--"]`,
    "renotify_hours = 24",
    "",
    "# Archive Model 2: git-sealed append-only records, on-demand indexes (no committed INDEX.md).",
    "[lab.archive]",
    "model = 2",
    'start = "docs/research/START.md"',
    'seal = "git"',
    'sealed_statuses = ["accepted", "superseded", "rejected", "withdrawn"]',
    'reason_statuses = ["superseded", "rejected", "withdrawn"]',
    "write_indexes = false",
    "",
  );

  if (profile === "philology-ir") {
    lines.push(
      "[[lab.checks]]",
      'name = "references"',
      'run = ["papers", "registry", "check", "--format", "jsonl"]',
      "",
      "[[lab.checks]]",
      'name = "claims"',
      'run = ["claimcheck", "check", "--format", "jsonl", "--measure"]',
      "",
      "[[lab.checks]]",
      'name = "archive"',
      'run = ["lab", "archive", "check", "--format", "jsonl"]',
      "",
      "[[lab.checks]]",
      'name = "lint"',
      'run = ["uv", "run", "--no-project", "--with", "ruff", "ruff", "check", "."]',
      "",
    );
  } else if (profile === "quant") {
    lines.push(
      "[[lab.checks]]",
      'name = "archive"',
      'run = ["lab", "archive", "check", "--format", "jsonl"]',
      "",
      "[[lab.checks]]",
      'name = "lint"',
      'run = ["uv", "run", "--no-project", "--with", "ruff", "ruff", "check", "."]',
      "",
      "[[lab.checks]]",
      'name = "quant-oracle"',
      'run = ["uv", "run", "--no-project", "--with", "pytest", "python", "-B", "-m", "pytest", "-q"]',
      "",
    );
  } else if (profile === "formal-math") {
    lines.push(
      "[[lab.checks]]",
      'name = "archive"',
      'run = ["lab", "archive", "check", "--format", "jsonl"]',
      "",
      "[[lab.checks]]",
      'name = "lint"',
      'run = ["uv", "run", "--no-project", "--with", "ruff", "ruff", "check", "."]',
      "",
      "[[lab.checks]]",
      'name = "formal-oracle"',
      'run = ["uv", "run", "--no-project", "--with", "pytest", "python", "-B", "-m", "pytest", "-q"]',
      "",
    );
  } else {
    lines.push(
      "[[lab.checks]]",
      'name = "archive"',
      'run = ["lab", "archive", "check", "--format", "jsonl"]',
      "",
    );
  }

  return lines.join("\n");
}

function renderWorktreeDataCowPy() {
  return `#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# ///
"""Synchronize git-ignored heavy binary/dataset files across linked git worktrees using APFS CoW.

Usage:
  uv run --script scripts/worktree-data.py seed    # clone ignored files from main checkout into this worktree
  uv run --script scripts/worktree-data.py push    # copy newly created ignored files back to main checkout
  uv run --script scripts/worktree-data.py status  # show pending seed/push items without writing

Uses macOS clonefile(2) for zero-space APFS copy-on-write clones and falls back to shutil.copy2
when cloning is unsupported (cross-volume or non-APFS filesystems). Never copies secrets
(private/, .env, .env.* other than templates), scratch folders, caches, or per-checkout lock/lab state.
"""

from __future__ import annotations

import argparse
import ctypes
import errno
import os
import shutil
import subprocess
import sys
from pathlib import Path

EXCLUDED_PREFIXES = (
    "private/",
    "tmp/",
    ".tmp/",
    ".research/lab/",
    ".research/agentprof/",
)
EXCLUDED_PARTS = {"__pycache__", ".venv", "node_modules", ".ipynb_checkpoints", ".git"}
EXCLUDED_NAMES = {".DS_Store", "lock"}
ENV_TEMPLATE_SUFFIXES = (".example", ".sample", ".template")
EXCLUDED_SUFFIXES = (".lock", "-wal", "-shm", "-journal")


def is_secret(name: str) -> bool:
    return name == ".env" or (name.startswith(".env.") and not name.endswith(ENV_TEMPLATE_SUFFIXES))


def is_excluded(rel: str) -> bool:
    parts = rel.split("/")
    if rel.startswith(EXCLUDED_PREFIXES) or is_secret(parts[-1]):
        return True
    return (
        parts[-1] in EXCLUDED_NAMES
        or parts[-1].endswith(EXCLUDED_SUFFIXES)
        or not EXCLUDED_PARTS.isdisjoint(parts[:-1])
    )


def git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        check=True,
        env={**os.environ, "LC_ALL": "C"},
    )
    return res.stdout


def worktree_roots(cwd: Path) -> tuple[Path, Path] | None:
    try:
        current = Path(git(cwd, "rev-parse", "--show-toplevel").strip()).resolve()
    except subprocess.CalledProcessError:
        return None
    porcelain = git(current, "worktree", "list", "--porcelain")
    main = current
    for line in porcelain.splitlines():
        if line.startswith("worktree "):
            main = Path(line[len("worktree "):].strip()).resolve()
            break
    return main, current


def ignored_files(root: Path) -> list[str]:
    out = git(root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard")
    return [rel for rel in out.split("\\0") if rel and not is_excluded(rel)]


def _clonefile(src: Path, dst: Path) -> bool:
    if sys.platform != "darwin":
        return False
    libc = ctypes.CDLL(None, use_errno=True)
    libc.clonefile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
    libc.clonefile.restype = ctypes.c_int
    rc = libc.clonefile(os.fsencode(src), os.fsencode(dst), 0)
    if rc == 0:
        return True
    err = ctypes.get_errno()
    if err in (errno.ENOTSUP, errno.EXDEV, errno.EOPNOTSUPP):
        return False
    raise OSError(err, os.strerror(err), str(src), None, str(dst))


def copy_cow(src: Path, dst: Path) -> str:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    if src.is_symlink():
        dst.symlink_to(os.readlink(src))
        return "symlink"
    if _clonefile(src, dst):
        return "clone"
    shutil.copy2(src, dst)
    return "copy"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="APFS CoW worktree data sync helper")
    parser.add_argument("action", choices=["seed", "push", "status"])
    parser.add_argument("--cwd", type=Path, default=Path.cwd())
    args = parser.parse_args(argv)

    roots = worktree_roots(args.cwd)
    if roots is None:
        print("worktree-data: not a git checkout; nothing to sync.")
        return 0
    main_root, current_root = roots
    if main_root == current_root:
        print("worktree-data: already in main checkout; nothing to sync.")
        return 0

    main_files = set(ignored_files(main_root))
    work_files = set(ignored_files(current_root))
    to_seed = sorted(main_files - work_files)
    to_push = sorted(work_files - main_files)

    if args.action == "status":
        print(f"main: {main_root}")
        print(f"worktree: {current_root}")
        print(f"seed pending: {len(to_seed)}")
        print(f"push pending: {len(to_push)}")
        return 0

    if args.action == "seed":
        cloned = copied = 0
        for rel in to_seed:
            mode = copy_cow(main_root / rel, current_root / rel)
            if mode == "clone":
                cloned += 1
            else:
                copied += 1
        print(f"worktree-data seed: {cloned} cloned, {copied} copied.")
        return 0

    pushed = 0
    for rel in to_push:
        copy_cow(current_root / rel, main_root / rel)
        pushed += 1
    print(f"worktree-data push: {pushed} synced to main checkout.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

function renderWorktreeDataSymlinkSh() {
  return `#!/bin/sh
# Symlink declared read-only git-ignored text data paths from the main checkout into a linked worktree.
# Usage:
#   sh scripts/worktree-data.sh seed [path ...]
#   sh scripts/worktree-data.sh status [path ...]
#
# Paths can be passed on the command line or listed one per line in .worktree-data-paths
# (blank lines and # comments ignored). Secrets (private/, .env, .env.* other than templates) are refused.
set -eu

action="\${1:-status}"
if [ "$#" -gt 0 ]; then
  shift
fi

case "$action" in
  seed|status) ;;
  *)
    echo "Usage: sh scripts/worktree-data.sh <seed|status> [path ...]" >&2
    exit 2
    ;;
esac

current_root=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "$current_root" ]; then
  echo "worktree-data: not a git checkout; nothing to link."
  exit 0
fi
main_root=$(git worktree list --porcelain | awk '/^worktree /{print substr($0, 10); exit}')

if [ "$current_root" = "$main_root" ]; then
  echo "worktree-data: already in main checkout; nothing to link."
  exit 0
fi

is_secret_path() {
  rel="$1"
  base=$(basename -- "$rel")
  case "$rel" in
    private|private/*|*/private|*/private/*) return 0 ;;
  esac
  case "$base" in
    .env) return 0 ;;
    .env.*.example|.env.*.sample|.env.*.template) return 1 ;;
    .env.*) return 0 ;;
  esac
  return 1
}

paths=""
if [ "$#" -gt 0 ]; then
  for item in "$@"; do
    paths="$paths
$item"
  done
elif [ -f "$main_root/.worktree-data-paths" ]; then
  paths=$(grep -v '^[[:space:]]*#' "$main_root/.worktree-data-paths" | sed '/^[[:space:]]*$/d' || true)
fi

if [ -z "$paths" ]; then
  echo "worktree-data ($action): no paths declared (.worktree-data-paths missing or empty)."
  exit 0
fi

linked=0
pending=0
printf '%s\\n' "$paths" | while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  case "$rel" in
    /*|..|../*|*/..|*/../*) echo "worktree-data: refusing unsafe path '$rel'" >&2; exit 1 ;;
  esac
  if is_secret_path "$rel"; then
    echo "worktree-data: refusing secret path '$rel'" >&2
    exit 1
  fi
  src="$main_root/$rel"
  dst="$current_root/$rel"
  [ -e "$src" ] || continue
  if [ "$action" = "status" ]; then
    if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
      echo "pending: $rel"
      pending=$((pending + 1))
    fi
  else
    if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
      mkdir -p "$(dirname -- "$dst")"
      ln -s "$src" "$dst"
      linked=$((linked + 1))
    fi
  fi
done
`;
}

// Tier-1 public hygiene script: strictly generic structural regexes, zero personal literals.
export function renderTier1PublicHygienePy() {
  return `#!/usr/bin/env python3
"""Tier-1 public-repository structural hygiene scanner (zero private literals).

Rejects accidentally committed Tailscale hostnames, RFC 6598 CGNAT IPs, absolute
local home directory paths, PEM private key blocks, and common secret token prefixes.
Host-specific private deny-patterns stay strictly in local Tier-2 pre-push config.
"""

from __future__ import annotations

import pathlib
import re
import subprocess
import sys

BINARY_EXTENSIONS = frozenset({
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2",
    ".ttf", ".otf", ".pdf", ".zip", ".tar", ".gz", ".zst", ".mp3", ".mp4", ".ogg",
})

SKIP_PATHS = frozenset({
    "scripts/check_public_hygiene.py",
})

STRUCTURAL_RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        "tailnet-hostname",
        re.compile(r"\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.tail[a-z0-9-]+\\.ts\\.net\\b", re.IGNORECASE),
    ),
    (
        "cgnat-ip",
        re.compile(r"\\b100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}\\b"),
    ),
    (
        "local-home-path",
        re.compile(r'(?:^|[\\s"\\'\\\`(=:])/(?:Users|home)/[A-Za-z0-9._-]+/'),
    ),
    (
        "pem-private-key",
        re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    ),
    (
        "secret-token-prefix",
        re.compile(
            r"\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\\b"
            r"|\\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\\b"
            r"|\\bAKI[AD][0-9A-Z]{16}\\b"
        ),
    ),
]


def scan_text(rel_path: str, text: str) -> list[str]:
    findings: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        for rule_name, pattern in STRUCTURAL_RULES:
            if pattern.search(line):
                findings.append(f"{rel_path}:{lineno}: matched structural rule '{rule_name}'")
    return findings


def tracked_files(repo_root: pathlib.Path) -> list[str]:
    res = subprocess.run(
        ["git", "-C", str(repo_root), "ls-files", "-z"],
        capture_output=True,
        check=False,
    )
    if res.returncode == 0:
        items = [p for p in res.stdout.decode("utf-8", errors="replace").split("\\0") if p]
        if items:
            return items
    return [
        p.relative_to(repo_root).as_posix()
        for p in sorted(repo_root.rglob("*"))
        if p.is_file() and ".git" not in p.parts
    ]


def main(argv: list[str] | None = None) -> int:
    root = pathlib.Path(argv[0]).resolve() if argv else pathlib.Path.cwd().resolve()
    violations: list[str] = []
    for rel in tracked_files(root):
        if rel in SKIP_PATHS:
            continue
        path = root / rel
        if path.suffix.lower() in BINARY_EXTENSIONS or not path.is_file() or path.is_symlink():
            continue
        raw = path.read_bytes()
        if b"\\x00" in raw:
            continue
        violations.extend(scan_text(rel, raw.decode("utf-8", errors="replace")))

    if violations:
        for item in violations:
            print(item, file=sys.stderr)
        print(f"public-hygiene: {len(violations)} violation(s) found.", file=sys.stderr)
        return 1
    print("public-hygiene: clean.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
`;
}

function renderSimDistillAdapterPy() {
  return `#!/usr/bin/env python3
"""Lean (<100 LOC) climb.round/1 adapter for sim-distill hot-path evaluation.

The climb kernel owns SHA-256 verification, two-run isolated reproducibility,
byte/latency/0-token/cost caps, external zero-leak checks, and simFidelity gates.
This adapter only loads the runtime table, benchmarks hot-path inference, and scores
the frozen holdout oracle.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path


def evaluate_policy(table: dict | None, work_dir: Path) -> tuple[float, float, float]:
    """Replace with real hot-path inference + frozen holdout oracle evaluation."""
    rules = table.get("rules", []) if isinstance(table, dict) else []
    latencies_us: list[float] = []
    t_total = time.perf_counter()
    for _ in range(50):
        t0 = time.perf_counter()
        _ = len(rules)
        latencies_us.append((time.perf_counter() - t0) * 1e6)
    end_to_end_ms = (time.perf_counter() - t_total) * 1e3
    latencies_us.sort()
    p99_us = latencies_us[min(len(latencies_us) - 1, int(len(latencies_us) * 0.99))]
    holdout_score = 0.50 if not rules else min(0.99, 0.50 + 0.10 * len(rules))
    return holdout_score, p99_us, end_to_end_ms


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--request", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--result", required=True)
    args = ap.parse_args()

    req = json.loads(Path(args.request).read_text(encoding="utf-8"))
    work_dir = Path(req["workDir"])
    artifact_file = work_dir / "artifacts" / "policy-table.json"
    manifest_file = work_dir / "artifacts" / "artifact-manifest.json"

    table = json.loads(artifact_file.read_text(encoding="utf-8")) if artifact_file.exists() else None
    manifest = json.loads(manifest_file.read_text(encoding="utf-8")) if manifest_file.exists() else {}
    raw_bytes = artifact_file.read_bytes() if artifact_file.exists() else b""
    holdout_score, p99_us, end_to_end_ms = evaluate_policy(table, work_dir)

    result = {
        "schema": "climb.round/1",
        "commit": req.get("commit", ""),
        "dirty": bool(req.get("dirty", False)),
        "layer0": {"ok": True, "defects": [], "metrics": {}},
        "layer1": {"ok": True, "defects": [], "runtimeErrors": [], "physicsDefectCount": 0, "metrics": {}},
        "metric": {
            "primary": {"name": "holdout_score", "value": round(holdout_score, 6), "direction": "higher", "noiseBand": 0.002},
            "secondary": {"p99_inference_us": round(p99_us, 3), "end_to_end_latency_ms": round(end_to_end_ms, 3)},
            "hardGatesOk": True,
            "failedGates": [],
        },
        "artifact": {
            "path": "artifacts/policy-table.json",
            "manifestPath": "artifacts/artifact-manifest.json",
            "sha256": hashlib.sha256(raw_bytes).hexdigest() if raw_bytes else None,
            "sizeBytes": len(raw_bytes) if raw_bytes else None,
            "p99InferenceUs": round(p99_us, 3),
            "runtimeLlmTokens": 0,
            "endToEndLatencyMs": round(end_to_end_ms, 3),
            "toolCalls": 0,
            "simFidelity": {
                "simTrainScore": manifest.get("sim_train_score"),
                "simCalibScore": manifest.get("sim_calib_score"),
                "holdoutScore": round(holdout_score, 6),
            },
        } if artifact_file.exists() else None,
    }
    Path(args.result).write_text(json.dumps(result, indent=2) + "\\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

function renderSimDistillPolicyPy() {
  return `#!/usr/bin/env python3
"""Deterministic closed-loop policy distiller (writes canonical runtime artifact + separate manifest)."""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out-artifact", required=True)
    ap.add_argument("--out-manifest", required=True)
    ap.add_argument("--seed", required=True)
    ap.add_argument("--work-dir", required=True)
    args = ap.parse_args()

    # Deterministic compact runtime table: ZERO volatile telemetry (no timestamps/commits/latency).
    table = {
        "schema": "policy-table/1",
        "rules": [
            {"id": "route-default", "weight": 1.0, "threshold": 0.5},
        ],
    }
    canonical_bytes = json.dumps(table, sort_keys=True, separators=(",", ":")).encode("utf-8")
    out_artifact = Path(args.out_artifact)
    out_artifact.parent.mkdir(parents=True, exist_ok=True)
    out_artifact.write_bytes(canonical_bytes)

    # Volatile telemetry lives strictly in artifact-manifest.json; artifact_sha256 hashes ONLY runtime bytes.
    manifest = {
        "schema": "artifact-manifest/1",
        "artifact_sha256": hashlib.sha256(canonical_bytes).hexdigest(),
        "seed": args.seed,
        "sim_train_score": 0.62,
        "sim_calib_score": 0.60,
        "generated_at": dt.datetime.now(dt.UTC).isoformat(),
    }
    out_manifest = Path(args.out_manifest)
    out_manifest.parent.mkdir(parents=True, exist_ok=True)
    out_manifest.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

function renderSimDistillAdapterTs() {
  return `// Lean (<100 LOC) climb.round/1 adapter for sim-distill hot-path evaluation.
// The climb kernel owns SHA-256, isolated reproducibility, caps, zero-leak, and simFidelity gates.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { request: { type: "string" }, "out-dir": { type: "string" }, result: { type: "string" } },
});
const req = JSON.parse(readFileSync(values.request!, "utf8"));
const workDir = String(req.workDir);
const artifactFile = join(workDir, "artifacts", "policy-table.json");
const manifestFile = join(workDir, "artifacts", "artifact-manifest.json");
const hasArtifact = existsSync(artifactFile);
const rawBytes = hasArtifact ? readFileSync(artifactFile) : null;
const table = rawBytes ? JSON.parse(rawBytes.toString("utf8")) : null;
const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : {};

const rules = Array.isArray(table?.rules) ? table.rules : [];
const latenciesUs: number[] = [];
const tTotal = performance.now();
for (let i = 0; i < 50; i++) {
  const t0 = performance.now();
  void rules.length;
  latenciesUs.push((performance.now() - t0) * 1000);
}
const endToEndMs = performance.now() - tTotal;
latenciesUs.sort((a, b) => a - b);
const p99Us = latenciesUs[Math.min(latenciesUs.length - 1, Math.floor(latenciesUs.length * 0.99))] ?? 0;
const holdoutScore = rules.length ? Math.min(0.99, 0.5 + 0.1 * rules.length) : 0.5;

const round = {
  schema: "climb.round/1",
  commit: req.commit ?? "",
  dirty: Boolean(req.dirty),
  layer0: { ok: true, defects: [], metrics: {} },
  layer1: { ok: true, defects: [], runtimeErrors: [], physicsDefectCount: 0, metrics: {} },
  metric: {
    primary: { name: "holdout_score", value: Number(holdoutScore.toFixed(6)), direction: "higher", noiseBand: 0.002 },
    secondary: { p99_inference_us: Number(p99Us.toFixed(3)), end_to_end_latency_ms: Number(endToEndMs.toFixed(3)) },
    hardGatesOk: true,
    failedGates: [],
  },
  artifact: rawBytes
    ? {
        path: "artifacts/policy-table.json",
        manifestPath: "artifacts/artifact-manifest.json",
        sha256: createHash("sha256").update(rawBytes).digest("hex"),
        sizeBytes: rawBytes.length,
        p99InferenceUs: Number(p99Us.toFixed(3)),
        runtimeLlmTokens: 0,
        endToEndLatencyMs: Number(endToEndMs.toFixed(3)),
        toolCalls: 0,
        simFidelity: {
          simTrainScore: manifest.sim_train_score ?? null,
          simCalibScore: manifest.sim_calib_score ?? null,
          holdoutScore: Number(holdoutScore.toFixed(6)),
        },
      }
    : null,
};
writeFileSync(values.result!, JSON.stringify(round, null, 2) + "\\n", "utf8");
`;
}

function renderSimDistillPolicyTs() {
  return `// Deterministic closed-loop policy distiller (canonical runtime artifact + separate manifest).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "out-artifact": { type: "string" },
    "out-manifest": { type: "string" },
    seed: { type: "string" },
    "work-dir": { type: "string" },
  },
});

const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? "[" + v.map(canonical).join(",") + "]"
    : v && typeof v === "object"
      ? "{" + Object.keys(v as Record<string, unknown>).sort().map((k) => JSON.stringify(k) + ":" + canonical((v as Record<string, unknown>)[k])).join(",") + "}"
      : JSON.stringify(v);

const table = {
  schema: "policy-table/1",
  rules: [{ id: "route-default", threshold: 0.5, weight: 1.0 }],
};
const bytes = Buffer.from(canonical(table), "utf8");
mkdirSync(dirname(values["out-artifact"]!), { recursive: true });
writeFileSync(values["out-artifact"]!, bytes);

const manifest = {
  schema: "artifact-manifest/1",
  artifact_sha256: createHash("sha256").update(bytes).digest("hex"),
  seed: values.seed,
  sim_train_score: 0.62,
  sim_calib_score: 0.60,
  generated_at: new Date().toISOString(),
};
mkdirSync(dirname(values["out-manifest"]!), { recursive: true });
writeFileSync(values["out-manifest"]!, JSON.stringify(manifest, null, 2) + "\\n", "utf8");
`;
}

export function buildPlan({ name, board, archetype, profile, lang, worktreeData, isPublic, target }) {
  const files = [];
  const configPath = archetype === "research"
    ? "research.toml"
    : target
      ? `climb.${target}.json`
      : archetype === "sim-distill"
        ? "climb.distill.json"
        : (archetype === "app-ui" || archetype === "game-sim" || archetype === "agent-eval")
          ? "climb.json"
          : "climb.metric.json";

  files.push({
    path: "AGENTS.md",
    content: renderAgentsMd({ name, board, archetype, profile, lang, worktreeData, isPublic, configPath }),
    executable: false,
  });

  files.push({
    path: ".github/workflows/ci.yml",
    content: renderCiYml({ lang, isPublic }),
    executable: false,
  });

  if (archetype === "research") {
    files.push({
      path: "research.toml",
      content: renderResearchToml({ name, board, profile }),
      executable: false,
    });
    files.push({
      path: "docs/process/lessons/README.md",
      content: `# Lessons (${name})\n\nRecord metric-backed workflow lessons here and evaluate them with \`lab evaluate\`.\n`,
      executable: false,
    });
    files.push({
      path: "docs/research/START.md",
      content: `# ${name} Research Archive\n\nStart here for active fronts, key references, and sealed research records (Archive Model 2).\n`,
      executable: false,
    });
    if (profile === "philology-ir") {
      files.push({
        path: "docs/research/references.md",
        content: `# References (${name})\n\nCatalogue of verified sources for \`papers registry build\`.\n`,
        executable: false,
      });
      files.push({
        path: "docs/research/references.jsonl",
        content: "",
        executable: false,
      });
    }
    if (profile === "quant" || profile === "formal-math") {
      files.push({
        path: "CLOSED_ROUTES.md",
        content: renderClosedRoutesMd({ name, board, archetype }),
        executable: false,
      });
    }
  } else {
    files.push({
      path: configPath,
      content: renderClimbConfig({ name, archetype, lang, worktreeData, target }),
      executable: false,
    });
    if (CLIMB_DEAD_END_ARCHETYPES.has(archetype)) {
      files.push({
        path: "CLOSED_ROUTES.md",
        content: renderClosedRoutesMd({ name, board, archetype }),
        executable: false,
      });
    }
    if (archetype === "app-ui") {
      files.push({
        path: "ui-brief.md",
        content: `# UI Brief (${name})\n\n## Product Job\n\nDescribe the core user job, visual tone, density, and screen invariants here.\n`,
        executable: false,
      });
    } else if (archetype === "game-sim") {
      files.push({
        path: "docs/art-brief.md",
        content: `# Art Direction Brief (${name})\n\n## Reference Fidelity\n\nDescribe reference artwork, lighting, camera framing, and silhouette readability requirements.\n`,
        executable: false,
      });
      files.push({
        path: "tools/leak-patterns.json",
        content: `${JSON.stringify({ patterns: ["debug_overlay", "wireframe", "navmesh", "collision_box"] }, null, 2)}\n`,
        executable: false,
      });
    } else if (archetype === "analytical-workbench") {
      files.push({
        path: "STATUS.md",
        content: `# Status (${name})\n\nTrack current baseline metrics, active calibration assumptions, and upcoming decision review horizons.\n`,
        executable: false,
      });
    } else if (archetype === "sim-distill") {
      if (lang === "bun") {
        files.push({
          path: "scripts/climb_distill_adapter.ts",
          content: renderSimDistillAdapterTs(),
          executable: false,
        });
        files.push({
          path: "scripts/distill_policy.ts",
          content: renderSimDistillPolicyTs(),
          executable: false,
        });
      } else {
        files.push({
          path: "scripts/climb_distill_adapter.py",
          content: renderSimDistillAdapterPy(),
          executable: true,
        });
        files.push({
          path: "scripts/distill_policy.py",
          content: renderSimDistillPolicyPy(),
          executable: true,
        });
      }
    }
  }

  if (worktreeData === "cow") {
    files.push({
      path: "scripts/worktree-data.py",
      content: renderWorktreeDataCowPy(),
      executable: true,
    });
  } else if (worktreeData === "symlink") {
    files.push({
      path: "scripts/worktree-data.sh",
      content: renderWorktreeDataSymlinkSh(),
      executable: true,
    });
  }

  if (isPublic) {
    files.push({
      path: "scripts/check_public_hygiene.py",
      content: renderTier1PublicHygienePy(),
      executable: true,
    });
  }

  return files;
}
