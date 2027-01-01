// Unified Domain-Agnostic Climb Kernel CLI (`climb` & backwards-compatible `ui` alias):
//   capture       $0 captures / adapter dry-run + Layer 0/1 hard gates
//   round         Pre-flight boundaryGuard + envFingerprint + L0/L1 -> metric / visual-pairwise /
//                 text-pairwise / metric+text-pairwise -> decision.tsv + Champion + auto-revert
//                 (supports --simplify and --pairwise; strictly NEVER spawns inner coding agents)
//   tournament    Outer-agent-driven bounded-concurrency O(N) bracket across 2..4 candidate refs
//   verify-judge  Optional lightweight judge schema & symmetry sanity check
//   status        Champion, decision.tsv summary, quota totals, plateau / --simplify / --all
//   report        Self-contained HTML comparison report
//   publish-tsv   Publish decision.tsv progress chart into Climb Observatory hub
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { runProcess } from "../../tests/lib/process.js";
import { appendJsonl, warnLegacyStateEnv, writeJsonAtomic } from "../lib/state.js";
import { AdapterError, compareEnvFingerprints, runCustomAdapter } from "./adapter.js";
import {
  CaptureError,
  commitSubject,
  diffComplexityStats,
  gitShowBuffer,
  prefixRepoPath,
  repoPrefixFor,
  repoRoot,
  resolveRev,
  runBoundaryGuard,
  runChecks,
  stepEnv,
  treeState,
} from "./capture.js";
import {
  ConfigError,
  discoverConfigs,
  EFFORTS,
  isRawCommitSha,
  loadConfig,
  resolveDefaultConfigPath,
  selectCaptureTargets,
} from "./config.js";
import {
  decideRound,
  formatDuration,
  formatTokens,
  JudgeFailedError,
  judgeKey,
  money,
  runSwappedPairwise,
  shortTokenCount,
  sumTokenUsage,
} from "./council.js";
import {
  canonicalizeArtifactBuffer,
  compareArtifactCanonical,
  DistillError,
  evaluateDistillGates,
  runDistillMaterialize,
} from "./distill.js";
import { evaluateGates } from "./gates.js";
import { HubError, publishTsvRun, publishUiRun } from "./hub.js";
import {
  addQuotaTotals,
  appendDecisionRow,
  checkBudgets,
  CLIMB_DECISION_COLUMNS,
  CLIMB_DISTILL_DECISION_COLUMNS,
  effectiveUsdCaps,
  emptyQuotaTotals,
  jobLedger,
  markJobChecks,
  readDecisions,
  sanitizeTsv,
  settledFixes,
  UI_DECISION_COLUMNS,
} from "./ledger.js";
import { evaluateMetricRound, evaluateStopPredicate } from "./metric.js";
import { BOARD_SESSION_ENV_VARS, run as runPostRoundCli } from "./post-round.js";
import { renderReport } from "./report.js";
import {
  baselineVersions,
  candidateShots,
  capturedShots,
  checkpointDirOf,
  decisionPath,
  findRun,
  fullRounds,
  ledgerTotals,
  lockRun,
  openRun,
  record,
  roundShots,
  rounds,
  roundsPath,
  RunError,
  savedAdapterRound,
  spent,
  versionDir,
  withSource,
} from "./run.js";
import { LeakDetectedError, scrubBlindBundle } from "./scrubber.js";
import {
  BudgetExceededError,
  buildGuardFailResult,
  estimateTextPairwiseCalls,
  findFailedGuards,
  runTextPairwise,
} from "./text-pairwise.js";
import { runTournament, TournamentError } from "./tournament.js";

const UI_USAGE = `Usage: bun ~/.config/agents/factory/cli.js ui <subcommand> [options]

  capture       Capture screens & multi-step journey filmstrips of the working tree (or --rev)
                and baseline, and run Layer 1 UX physics checks ($0; no LLM judge calls).
  round         Run project checks + Layer 1 UX physics floor ($0), then Layer 3 binary
                jobChecks[] + 2-pass order-swapped pairwise A/B against Champion using
                Gemini 4 Neon. Refuses any LLM call when physics defects > 0. Logs every
                round to decision.tsv and auto-reverts committed regressions to Champion.
  verify-judge  Optional lightweight sanity check that the judge returns valid JSON and
                avoids position bias on a baseline-vs-baseline swap.
  status        Show Champion, spending, decision.tsv ledger, and plateau / --structural status.
  report        Write one standalone self-contained HTML multi-round comparison report.
  publish-tsv   Publish a kb-eval / kb-bench decision.tsv progress chart into the Climb Observatory hub.

Options
  --config PATH       Climb configuration (default ui-climb.json)
  --run ID            Use this run instead of the latest (required for publish-tsv)
  --new-run           Start a new run (captures baseline fresh)
  --baseline REF      capture, round, verify-judge: override baseline ref in run.json (keeps ui-climb.json clean)
  --skip-baseline     capture: skip extracting/capturing baseline (fast fixture-refresh check)
  --only ID[,ID...]   capture: capture & physics-check only these target/shot ids without touching run baseline/champion state
  --rev REV           capture: capture a git rev instead of the working tree
  --checks            capture: run config.checks[] too
  -m, --hypothesis T  round: hypothesis logged to decision.tsv (defaults to commit subject)
  --structural        round: mark as an unrestricted structural redesign round
  --simplify          round: verify diff shrinkage and promote on pass/keep/tie without resetting simplifyDue
  --allow-neutral-loc round --simplify: permit zero net LOC delta with explicit explanation
  --effort LEVEL      round, verify-judge: override judge effort (low|medium|high|xhigh|max)
  --allow-dirty       round: judge uncommitted changes (never replaces Champion / no auto-revert)
  --no-auto-revert    round: print revert command on regression instead of applying it
  --out PATH          report: output HTML path (default <runDir>/report.html)
  --champions-only    report: embed only Baseline + Champion-promoting rounds (skips physics_fail/revert clutter and redundant step frames)
  --compact           report: omit redundant individual step frames when composited journey filmstrips are embedded
  --project NAME      publish-tsv: project name
  --kind eval|bench   publish-tsv: climb kind ("eval", "bench", or "game")
  --direction DIR     publish-tsv: optimization direction ("higher" or "lower")
  --tsv PATH          publish-tsv: path to decision.tsv
  --title TEXT        publish-tsv: custom report title
  --status STATUS     publish-tsv: override live status (running|ready|plateaued)
  --metric COL        publish-tsv: primary numeric metric column to plot first
  --no-sync           capture, round, publish-tsv: skip incremental rsync to configured hub target
  --json              status, round, verify-judge, publish-tsv: print JSON

Exit codes: 0 pass/keep (promoted)/ok, 1 fail/regression/tie/unpromoted, 2 usage/setup/judge error, 3 budget spent.`;

const CLIMB_USAGE = `Usage: bun ~/.config/agents/factory/cli.js climb <subcommand> [options]

  capture       Run $0 capture / adapter dry-run + Layer 0/1 hard gates without judge calls.
  distill       Run pre-commit distill.command to materialize runtime artifact + manifest cleanly.
  round         Evaluate candidate through pre-flight boundaryGuard + envFingerprint + L0/L1,
                then metric / visual-pairwise / text-pairwise / metric+text-pairwise ->
                decision.tsv + Champion + auto-revert.
  tournament    Evaluate 2..4 candidate refs produced by the outer agent through $0 gates and
                an O(N) selection bracket (strictly never spawns inner coding agents).
  verify-judge  Lightweight judge schema & order-symmetry sanity check.
  status        Show Champion, quota usage, decision.tsv, plateau, and --simplify guidance.
                Pass --all to inspect every climb*.json / ui-climb.json config in the repo.
  report        Write one standalone self-contained HTML comparison report.
  post-round    Record non-promoting committed rounds to closed-route-candidates.jsonl and
                idempotently escalate dead ends / plateaus to the work board.
  publish-tsv   Publish a decision.tsv trend report into the Climb Observatory hub.

Options
  --config PATH            Climb configuration (auto-discovers climb.json / climb.<target>.json / ui-climb.json)
  --all                    status: auto-discover and display status for all configs in current directory
  --run ID                 Use this run instead of the latest
  --new-run                Start a new run (captures/evaluates baseline fresh)
  --baseline REF           Override baseline ref in run.json
  --skip-baseline          capture: skip capturing baseline
  --only ID[,ID...]        capture: target subset without touching baseline/Champion state
  --rev REV                capture: evaluate a git rev instead of the working tree
  --seed SEED              distill: override distill.seed for pre-commit artifact materialization
  --checks                 capture: run config.checks[] too
  -m, --hypothesis TEXT    round: hypothesis logged to decision.tsv (defaults to commit subject)
  --structural             round: mark as an unrestricted structural round
  --simplify               round: verify diff shrinkage and promote on pass/keep/tie
  --allow-neutral-loc      round --simplify: permit net LOC == 0 with explicit hypothesis
  --pairwise               round (metric+text-pairwise): force swapped text-pairwise even on clear metric gain
  --candidates R1,R2,...   tournament: comma-separated candidate git refs (2..maxTournamentBranches)
  --concurrency N          tournament: bounded parallel evaluation concurrency (1..4)
  --effort LEVEL           round, tournament, verify-judge: override judge effort (low|medium|high|xhigh|max)
  --allow-dirty            round: judge uncommitted changes (never promotes Champion / no auto-revert)
  --no-auto-revert         round: print revert command on regression instead of applying it
  --out PATH               report: output HTML path (default <runDir>/report.html)
  --champions-only         report: embed only Baseline + Champion-promoting rounds
  --compact                report: omit redundant step frames when filmstrips are embedded
  --project NAME           publish-tsv: project name
  --kind eval|bench|game   publish-tsv: climb kind
  --direction higher|lower publish-tsv: metric optimization direction
  --tsv PATH               publish-tsv: path to decision.tsv
  --title TEXT             publish-tsv: custom report title
  --status STATUS          publish-tsv: override live status (running|ready|plateaued)
  --metric COL             publish-tsv: primary numeric metric column to plot first
  --no-sync                Skip incremental rsync to configured hub target
  --json                   Print machine-readable JSON

Exit codes: 0 pass/keep (promoted)/ok, 1 fail/regression/tie/unpromoted, 2 usage/setup/judge error, 3 budget spent.`;

class UsageError extends Error {}

const OPTIONS = {
  config: { type: "string" },
  all: { type: "boolean", default: false },
  run: { type: "string" },
  "new-run": { type: "boolean", default: false },
  baseline: { type: "string" },
  "skip-baseline": { type: "boolean", default: false },
  only: { type: "string" },
  rev: { type: "string" },
  seed: { type: "string" },
  checks: { type: "boolean", default: false },
  hypothesis: { type: "string", short: "m" },
  structural: { type: "boolean", default: false },
  simplify: { type: "boolean", default: false },
  "allow-neutral-loc": { type: "boolean", default: false },
  pairwise: { type: "boolean", default: false },
  candidates: { type: "string" },
  concurrency: { type: "string" },
  effort: { type: "string" },
  "allow-dirty": { type: "boolean", default: false },
  "no-auto-revert": { type: "boolean", default: false },
  out: { type: "string" },
  "champions-only": { type: "boolean", default: false },
  compact: { type: "boolean", default: false },
  project: { type: "string" },
  kind: { type: "string" },
  direction: { type: "string" },
  tsv: { type: "string" },
  title: { type: "string" },
  status: { type: "string" },
  metric: { type: "string" },
  "no-sync": { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

const log = (message) => console.error(message);
const short = (sha) => String(sha ?? "").slice(0, 12);
const firstLine = (text) => String(text ?? "").split("\n")[0].replace(/:$/, "").slice(0, 120);

export function championOf(list, run) {
  let champion = { round: null, sha: run.baseline.sha };
  for (const round of list) {
    if (round.champion?.promoted) champion = { round: round.round, sha: round.sha };
  }
  return champion;
}

export function championJobChecksOf(list, champion) {
  if (!Array.isArray(list) || !list.length) return null;
  if (champion?.round !== null && champion?.round !== undefined) {
    const champRound = list.find((r) => r.round === champion.round);
    if (!champRound?.jobChecks?.length) return null;
    const map = new Map();
    for (const check of champRound.jobChecks) {
      if (check.unjudged) continue;
      map.set(check.id, {
        pass: Boolean(check.pass),
        region: check.region ?? "",
        reason: check.reason ?? "",
        fix: check.fix ?? "",
      });
    }
    return map.size ? map : null;
  }
  const map = new Map();
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (!r.pairwise || r.pairwise.shortCircuited || !r.jobChecks?.length) continue;
    if (r.champion?.round !== null && r.champion?.round !== undefined) continue;
    const passes = r.pairwise.passes ?? [];
    for (const check of r.jobChecks) {
      if (map.has(check.id) || check.unjudged || typeof check.championPass !== "boolean") continue;
      if (check.carriedForward) {
        map.set(check.id, {
          pass: check.championPass,
          region: check.region ?? "",
          reason: check.reason ?? "",
          fix: check.fix ?? "",
        });
      } else {
        const c1 = passes[0]?.checks?.[check.id]?.champion;
        const c2 = passes[1]?.checks?.[check.id]?.champion;
        const failing = c1 && !c1.pass ? c1 : c2 && !c2.pass ? c2 : null;
        map.set(check.id, {
          pass: check.championPass,
          region: failing?.region ?? c1?.region ?? "",
          reason: failing?.reason ?? c1?.reason ?? "",
          fix: failing?.fix ?? c1?.fix ?? "",
        });
      }
    }
  }
  return map.size ? map : null;
}

function normalizeBaselineArg(raw) {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) throw new UsageError("--baseline requires a non-empty git ref");
  return trimmed;
}

export function resolveRoundJudge(config, { structural = false, effort = null } = {}) {
  let resolvedEffort;
  if (effort !== undefined && effort !== null) {
    const normalized = String(effort).trim();
    if (!EFFORTS.includes(normalized)) {
      throw new UsageError(`--effort must be one of ${EFFORTS.join(", ")}`);
    }
    resolvedEffort = normalized;
  } else if (structural && config.judge.structuralEffort) {
    resolvedEffort = config.judge.structuralEffort;
  } else {
    resolvedEffort = config.judge.effort;
  }
  return { model: config.judge.model, effort: resolvedEffort };
}

function warnIfRawShaBaseline(config) {
  if (isRawCommitSha(config.baseline)) {
    log(
      `Warning: ${config.file} pins raw 40-char commit SHA "${config.baseline}" in "baseline". Raw SHAs become dangling after squash-merge; keep "baseline": "origin/main" in ${config.version === 2 ? "ui-climb.json" : "climb.json"} and pass --baseline <ref> on the CLI instead.`,
    );
  }
}

const championName = (champion) => (champion.round === null ? "baseline (main)" : `round ${champion.round}`);

function preservedPaths(config, repo) {
  const realRepo = realpathSync(repo);
  const keep = [];
  for (const file of [config.file, config.briefFile]) {
    if (!file || !existsSync(file)) continue;
    const rel = relative(realRepo, realpathSync(file));
    if (rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\")) keep.push(rel);
  }
  return [...new Set(keep)];
}

function preservedPathsInHead(config, repo) {
  const keep = [];
  for (const rel of preservedPaths(config, repo)) {
    const gitPath = rel.replaceAll("\\", "/");
    const check = Bun.spawnSync(["git", "-C", repo, "cat-file", "-t", `HEAD:${gitPath}`], {
      cwd: repo,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (check.exitCode === 0 && check.stdout.toString("utf8").trim() === "blob") keep.push(rel);
  }
  return keep;
}

export function restoreCommand(champion, config, repo) {
  const keep = preservedPathsInHead(config, repo);
  const keepPart = keep.length
    ? ` && git restore --source=HEAD --staged --worktree -- ${keep.map((p) => JSON.stringify(p)).join(" ")}`
    : "";
  return `git restore --source=${short(champion.sha)} --staged --worktree -- :/${keepPart} && git commit -m ${JSON.stringify(`Revert to champion (${championName(champion)})`)}`;
}

async function dirtyStatusSample(dir) {
  const status = await runProcess(["git", "-C", dir, "status", "--porcelain", "--untracked-files=normal"], {
    cwd: dir,
    env: process.env,
    timeout: 60_000,
  });
  if (status.code !== 0) return "";
  const lines = status.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "";
  const sample = lines.slice(0, 5).join(", ");
  return lines.length > 5 ? `${sample} (+${lines.length - 5} more)` : sample;
}

// Non-destructive auto-revert commit back to Champion while keeping tracked config & brief.
// Preserves dotfiles-1217 clean-HEAD & expectedCommit protection.
export async function applyAutoRevert(champion, config, repo, { expectedCommit = null } = {}) {
  let state;
  try {
    state = await treeState(repo);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (expectedCommit && state.commit !== expectedCommit) {
    return {
      ok: false,
      error: `HEAD moved (${short(expectedCommit)} -> ${short(state.commit)}); refusing auto-revert`,
    };
  }
  if (state.dirty) {
    const sample = await dirtyStatusSample(repo);
    return {
      ok: false,
      error: `working tree is dirty${sample ? ` (${sample})` : ""}; refusing auto-revert`,
    };
  }

  const git = (args) => runProcess(["git", "-C", repo, ...args], { cwd: repo, env: process.env, timeout: 60_000 });
  const rollback = () => git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ":/"]);
  const keep = preservedPathsInHead(config, repo);

  const r1 = await git(["restore", `--source=${champion.sha}`, "--staged", "--worktree", "--", ":/"]);
  if (r1.code !== 0) {
    await rollback();
    return { ok: false, error: r1.stderr.trim() || "git restore failed" };
  }
  if (keep.length) {
    const r2 = await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...keep]);
    if (r2.code !== 0) {
      await rollback();
      return { ok: false, error: r2.stderr.trim() || "git restore of config/brief failed" };
    }
  }
  const status = await git(["status", "--porcelain"]);
  if (!status.stdout.trim()) return { ok: true, sha: null, unchanged: true };
  const r3 = await git(["commit", "-m", `Revert to champion (${championName(champion)})`]);
  if (r3.code !== 0) {
    await rollback();
    return { ok: false, error: r3.stderr.trim() || "git commit failed" };
  }
  const head = await git(["rev-parse", "HEAD"]);
  return { ok: true, sha: head.stdout.trim() };
}

function fmtMetric(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "-";
  return Math.abs(n) >= 100 ? n.toFixed(1) : Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/\.?0+$/, "");
}

export function scoreLine(round) {
  const parts = [`score: round ${round.round} ${round.verdict}`];
  parts.push(`physics=${round.gates?.physicsDefects ?? 0}`);
  if (round.metric?.after !== undefined) {
    const d = round.metric.delta ?? 0;
    parts.push(`${round.metric.name ?? "metric"}=${fmtMetric(round.metric.after)} (${d >= 0 ? "+" : ""}${fmtMetric(d)})`);
  }
  if (round.pairwise) {
    const p = round.pairwise;
    if (typeof p.totalChecks === "number" && (p.totalChecks > 0 || round.mode === "visual-pairwise" || !round.mode)) {
      parts.push(`jobs=${p.candidatePassed}/${p.totalChecks}`);
    }
    parts.push(`pairwise=${p.orderFlip ? "tie(flip)" : p.pairwiseVerdict}`);
  } else if (round.stage === "gates") {
    parts.push(`gates: ${firstLine(round.gates?.failures?.[0])}`);
  }
  if (round.champion?.promoted) parts.push("new champion");
  else if (round.verdict === "revert" || round.reverted) {
    parts.push(round.reverted ? `auto-reverted to ${championName(round.champion)}` : `champion ${championName(round.champion)}`);
  }
  if (round.structural) parts.push("structural");
  if (round.simplify) parts.push("simplify");
  if (round.stage === "budget") parts.push("budget spent");
  if (round.stage === "error") parts.push(`error: ${firstLine(round.error)}`);
  parts.push(money(round.costUSD), `${short(round.sha)}${round.dirty ? "+dirty" : ""}`);
  return parts.join(" · ");
}

export function plateau(list, stalledRounds = 2) {
  const judged = list.filter((r) => r.pairwise || r.metric || r.stage === "judges" || r.stage === "metric");
  if (judged.length < stalledRounds) return { plateau: false, judged: judged.length, lastPromotedAt: null };
  let lastPromotedAt = null;
  for (const r of judged) if (r.champion?.promoted) lastPromotedAt = r.round;
  const recent = judged.slice(-stalledRounds);
  const stuck = recent.every((r) => !r.champion?.promoted && !r.pass);
  return { plateau: stuck, judged: judged.length, lastPromotedAt };
}

export function structuralTried(list, lastPromotedAt) {
  const since = lastPromotedAt ?? -Infinity;
  const structural = list.findLast((r) => (r.pairwise || r.metric) && r.structural && r.round > since);
  if (!structural) return null;
  return {
    round: structural.round,
    followed: list.some((r) => (r.pairwise || r.metric) && r.round > structural.round && r.sha !== structural.sha),
  };
}

function printPhysics(gates, dir, config = null) {
  const { candidate, baseline } = gates.totals;
  const nonzero = Object.entries(candidate).filter(([, n]) => n > 0);
  console.log(
    `UX physics floor: ${gates.physicsDefects} defect${gates.physicsDefects === 1 ? "" : "s"}` +
      (nonzero.length ? ` (${nonzero.map(([k, v]) => `${k}=${v}`).join(", ")})` : " (clean)") +
      ` · baseline=${Object.values(baseline).reduce((a, b) => a + b, 0)}`,
  );
  for (const failure of gates.failures) console.log(`  PHYSICS ${failure}`);
  if (gates.failures.some((f) => / did not capture: /.test(f))) {
    const isNative = config?.driver === "native" || config?.adapter?.driver === "native-ui";
    console.log(isNative ? `  Capture log: ${join(dir, "capture.log")}` : `  App server log: ${join(dir, "server.log")}`);
  }
}

function existingRun(config, values) {
  const run = findRun(config, values.run);
  if (!run) throw new RunError(`no runs yet for ${config.name}: run \`${config.version === 2 ? "ui" : "climb"} capture\` or \`round\` first`);
  return run;
}

export function loadRunVersions(run, list, baselineOverride = null) {
  const versions = { baseline: baselineOverride ?? capturedShots(run, "baseline") };
  for (const round of list) {
    const shots = capturedShots(run, round.id ?? `round-${round.round}`);
    if (shots) versions[`round-${round.round}`] = shots;
  }
  return versions;
}

export async function refreshObservatory(config, run, { preview = null, baseline = null, sync = true, logger = log } = {}) {
  if (config.hub?.autoPublish === false) return null;
  const list = fullRounds(run);
  const decisions = readDecisions(decisionPath(run));
  const champion = championOf(list, run);
  const totals = ledgerTotals(run);

  // Metric & text-pairwise custom-adapter runs publish as interactive TSV trend reports;
  // visual-pairwise (ui / game) publish full screenshot/filmstrip reports with referenceAssets pinned.
  if (config.version === 3 && (config.mode === "metric" || config.mode === "text-pairwise" || config.mode === "metric+text-pairwise")) {
    const tsvFile = decisionPath(run);
    if (!existsSync(tsvFile)) return null;
    const refAssets = [
      ...(savedAdapterRound(versionDir(run, "baseline"))?.blindBundle?.referenceAssets ?? []),
      ...list.flatMap((r) => r.referenceAssets ?? []),
    ];
    return publishTsvRun({
      project: config.name,
      runId: run.id,
      kind: config.hub?.kind === "ui" ? "eval" : (config.hub?.kind ?? "eval"),
      tsvPath: tsvFile,
      direction: config.metric?.direction ?? "higher",
      judgeCalls: totals.calls,
      uncachedInputTokens: totals.uncachedInputTokens,
      outputTokens: totals.outputTokens,
      referenceAssets: refAssets,
      sync,
      log: logger,
    });
  }

  const versions = loadRunVersions(run, list, baseline);
  const refAssets = [
    ...(savedAdapterRound(versionDir(run, "baseline"))?.blindBundle?.referenceAssets ?? []),
    ...list.flatMap((r) => r.referenceAssets ?? []),
  ];
  return publishUiRun({
    config,
    run,
    rounds: list,
    decisions,
    spentUSD: spent(run),
    quotaTotals: totals,
    versions,
    referenceAssets: refAssets,
    champion,
    preview,
    decisionFile: decisionPath(run),
    kind: config.hub?.kind ?? "ui",
    sync,
    log: logger,
  });
}

export function resolvePostRoundCommand(cmd, { sourceRoot = "" } = {}) {
  if (!Array.isArray(cmd)) return [];
  if (!sourceRoot) return [...cmd];
  return cmd.map((part) => String(part).replaceAll("{sourceRoot}", () => sourceRoot));
}

export async function runPostRoundHook(config, run, result, { logger = log } = {}) {
  const cmd = config.hooks?.postRound;
  if (!cmd?.length) return null;
  const resolvedCmd = resolvePostRoundCommand(cmd, { sourceRoot: config.rootDir ?? "" });
  const roundFile = join(run.dir, "rounds", `${result.id}.json`);
  const baseEnv = stepEnv(config, config.rootDir);
  for (const name of BOARD_SESSION_ENV_VARS) {
    delete baseEnv[name];
  }
  const env = {
    ...baseEnv,
    CLIMB_RUN_ID: run.id,
    CLIMB_RUN_DIR: run.dir,
    CLIMB_ROUND_ID: result.id,
    CLIMB_VERDICT: result.verdict,
    CLIMB_ROUND_JSON: roundFile,
    ...(config.file ? { CLIMB_CONFIG: config.file } : {}),
    ...(config.plateau?.stalledRounds ? { CLIMB_STALLED_ROUNDS: String(config.plateau.stalledRounds) } : {}),
  };
  const proc = await runProcess(resolvedCmd, { cwd: config.rootDir, env, timeout: 120_000 }).catch((err) => ({
    code: null,
    stdout: "",
    stderr: err.message,
  }));
  const output = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`.trim().slice(-1000);
  const hookResult = { ok: proc.code === 0, code: proc.code, output, command: resolvedCmd };
  if (!hookResult.ok) {
    const detail = output ? `: ${output}` : "";
    logger(`warning: postRound hook exited ${proc.code ?? "without finishing"} (${resolvedCmd.join(" ")})${detail}`);
  }
  return hookResult;
}

function championCanonicalBytes(config, { champion, fullPrevious, repo, repoDistillArtifactPath }) {
  if (!config.distill?.artifactPath) return null;
  if (champion.round !== null) {
    const champRound = fullPrevious.find((r) => r.round === champion.round);
    if (typeof champRound?.distill?.canonicalBytes === "number" && Number.isFinite(champRound.distill.canonicalBytes)) {
      return champRound.distill.canonicalBytes;
    }
  }
  if (repo && repoDistillArtifactPath) {
    const champBuf = gitShowBuffer(repo, champion.sha, repoDistillArtifactPath);
    if (champBuf) {
      const champCanon = canonicalizeArtifactBuffer(champBuf, config.distill.artifactPath);
      if (champCanon.ok && Number.isFinite(champCanon.canonicalBytes)) return champCanon.canonicalBytes;
    }
  }
  return null;
}

function formatArtifactBytesDelta(delta) {
  return typeof delta === "number" && Number.isFinite(delta) ? `${delta >= 0 ? "+" : ""}${delta}` : "-";
}

function decisionColumnsFor(config) {
  if (config.version === 2) return UI_DECISION_COLUMNS;
  return config.distill ? CLIMB_DISTILL_DECISION_COLUMNS : CLIMB_DECISION_COLUMNS;
}

function decisionRowFor(config, result) {
  const commitCell = `${short(result.sha)}${result.dirty ? "+dirty" : ""}`;
  if (config.version === 2) {
    return {
      id: result.id,
      hypothesis: result.hypothesis,
      commit: commitCell,
      physics_defects: result.gates?.physicsDefects ?? 0,
      job_checks_passed: result.pairwise ? `${result.pairwise.candidatePassed}/${result.pairwise.totalChecks}` : "-",
      pairwise_verdict: result.pairwise ? (result.pairwise.orderFlip ? "tie(flip)" : result.pairwise.pairwiseVerdict) : "skipped",
      verdict: result.verdict,
      note: result.note,
    };
  }
  const hardGates = result.gates?.ok ? "pass" : "fail";
  const m = result.metric ?? null;
  const pw = result.pairwise ?? null;
  const bytesDelta = formatArtifactBytesDelta(result.artifact_bytes_delta);
  return {
    id: result.id,
    hypothesis: result.hypothesis,
    commit: commitCell,
    mode: config.mode,
    hard_gates: hardGates,
    physics_defects: result.gates?.physicsDefects ?? 0,
    job_checks_passed: pw && typeof pw.totalChecks === "number" && pw.totalChecks > 0 ? `${pw.candidatePassed}/${pw.totalChecks}` : "-",
    primary_metric: m?.name ?? "-",
    primary_before: m ? fmtMetric(m.before) : "-",
    primary_after: m ? fmtMetric(m.after) : "-",
    primary_delta: m ? `${m.delta >= 0 ? "+" : ""}${fmtMetric(m.delta)}` : "-",
    ...(config.distill ? { artifact_bytes_delta: bytesDelta } : {}),
    pairwise_verdict: pw ? (pw.orderFlip ? "tie(flip)" : pw.pairwiseVerdict) : "-",
    verdict: result.verdict,
    note: result.note,
  };
}

function formatSimplifySummary(simplifyStats) {
  if (!simplifyStats) return "simplify";
  const art = simplifyStats.artifact;
  if (art && (art.canonicalBytesDelta < 0 || (art.entryCountDelta !== null && art.entryCountDelta < 0))) {
    const parts = [`${art.canonicalBytesDelta >= 0 ? "+" : ""}${art.canonicalBytesDelta}B canonical`];
    if (art.entryCountDelta !== null && art.entryCountDelta < 0) parts.push(`${art.entryCountDelta} entries`);
    return `simplify (${parts.join(", ")})`;
  }
  return `simplify (${simplifyStats.netLoc} LOC)`;
}

async function distillCommand(config, values) {
  const outcome = await runDistillMaterialize(config, {
    seedOverride: values.seed ?? null,
  });
  if (values.json) {
    console.log(JSON.stringify(outcome, null, 2));
    return 0;
  }
  console.log(
    `Distilled ${outcome.artifactPath} (seed=${outcome.seed}): ${outcome.canonicalBytes}B canonical (${outcome.rawBytes}B raw), sha256=${outcome.sha256.slice(0, 12)}` +
      (outcome.entryCount != null ? `, entries=${outcome.entryCount}` : ""),
  );
  if (outcome.outManifest) {
    console.log(`Manifest: ${outcome.outManifest}${outcome.manifestSha256Matches ? " (artifact_sha256 verified)" : ""}`);
  }
  for (const w of outcome.warnings) console.log(`  WARN ${w}`);
  return 0;
}

async function captureCommand(config, values) {
  if (values.effort !== undefined) throw new UsageError("--effort is only supported with `round`, `tournament`, and `verify-judge`");
  if (values.compact) throw new UsageError("--compact is only supported with `report`");
  const baselineArg = normalizeBaselineArg(values.baseline);
  const onlyTargets = values.only !== undefined ? selectCaptureTargets(config, values.only) : null;
  const skipBaseline = Boolean(values["skip-baseline"]) || Boolean(onlyTargets);
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    let baseline = [];
    let baselineRound = null;
    let baselineResultPath = null;
    if (skipBaseline) {
      const existing = capturedShots(run, "baseline") ?? [];
      if (onlyTargets) {
        const selectedIds = new Set(onlyTargets.map((t) => t.id));
        baseline = existing.filter((shot) => selectedIds.has(shot.id));
      } else {
        baseline = existing;
      }
      baselineRound = savedAdapterRound(versionDir(run, "baseline"));
      if (baselineRound) baselineResultPath = join(versionDir(run, "baseline"), "climb-round.json");
    } else {
      ({ baseline, baselineRound, baselineResultPath } = await baselineVersions(config, run, { log }));
    }

    const stampStr = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
    const name = `${onlyTargets ? "only" : "preview"}-${stampStr}`;
    const source = values.rev ? { sha: await resolveRev(config.rootDir, values.rev) } : { root: config.rootDir };
    const tree = await treeState(config.rootDir);
    const revCommit = source.sha ?? tree.commit;

    log(
      `Capturing ${onlyTargets ? `${onlyTargets.length} target${onlyTargets.length === 1 ? "" : "s"} (--only ${values.only}) of ` : ""}${values.rev ? short(source.sha) : "the working tree"} ($0)…`,
    );

    if (config.adapter?.driver === "custom") {
      const outDir = versionDir(run, name);
      const { checks, adapterRound, distillGate } = await withSource(config, source, async (root) => {
        const checks = values.checks ? await runChecks(config, root) : null;
        const { round } = await runCustomAdapter(config, {
          runId: run.id,
          roundId: name,
          role: "candidate",
          rev: values.rev ?? "HEAD",
          commit: revCommit,
          dirty: !values.rev && tree.dirty,
          workDir: root,
          sourceRoot: config.rootDir,
          outDir,
          champion: null,
          baseline: baselineResultPath ? { commit: run.baseline.sha, resultPath: baselineResultPath } : null,
          checkpointDir: config.adapter.checkpoint?.enabled ? checkpointDirOf(config, run) : null,
          onlyTargets: values.only ? values.only.split(",").map((s) => s.trim()).filter(Boolean) : [],
        });
        const distillGate = config.distill
          ? await evaluateDistillGates(config, { workDir: root, adapterRound: round, verifyReproducibility: true })
          : null;
        return { checks, adapterRound: round, distillGate };
      });
      const gates = evaluateGates({
        checks,
        layer0: adapterRound.layer0,
        layer0Enabled: Boolean(config.layer0?.enabled),
        adapterLayer1: adapterRound.layer1,
        distillGate,
        metric: adapterRound.metric,
        maxDefects: config.layer1?.maxDefects ?? 0,
      });
      console.log(`Run ${run.id} · baseline ${short(run.baseline.sha)} (${run.baseline.rev}) · mode=${config.mode}`);
      if (adapterRound.metric?.primary) {
        console.log(`Primary metric: ${adapterRound.metric.primary.name}=${adapterRound.metric.primary.value}`);
      }
      if (distillGate?.summary) {
        const d = distillGate.summary;
        console.log(
          `Distill (${d.artifactPath}): ${d.canonicalBytes ?? "-"}B canonical · sha256=${d.sha256 ? d.sha256.slice(0, 12) : "-"} · reproducible=${d.reproducible ?? "n/a"}`,
        );
        for (const w of distillGate.warnings ?? []) console.log(`  WARN ${w}`);
      }
      console.log(`Gates: ${gates.ok ? "PASS" : "FAIL"} (${gates.physicsDefects} defects)`);
      for (const f of gates.failures) console.log(`  GATE ${f}`);
      return gates.ok ? 0 : 1;
    }

    const { shots, checks } = await withSource(config, source, async (root) => ({
      checks: values.checks ? await runChecks(config, root) : null,
      shots: await candidateShots(config, run, name, root, onlyTargets ? { targets: onlyTargets } : {}),
    }));
    const gates = evaluateGates({ checks, candidate: shots, baseline, maxDefects: config.layer1?.maxDefects ?? 0 });
    let pub = null;
    if (!onlyTargets) {
      pub = await refreshObservatory(config, run, {
        baseline,
        preview: {
          id: name,
          sha: source.sha ?? null,
          hypothesis: values.rev ? `Capture of ${short(source.sha)}` : "Working tree $0 capture",
          gates,
          shots,
        },
        sync: values["no-sync"] ? false : "background",
      });
    }
    console.log(`Run ${run.id} · baseline ${short(run.baseline.sha)} (${run.baseline.rev})`);
    console.log(`Candidate (${versionDir(run, name)}):`);
    for (const shot of shots) console.log(`  [${shot.kind}] ${shot.file}${shot.error ? `  ERROR ${shot.error}` : ""}`);
    if (onlyTargets) {
      console.log(`Targeted capture (--only ${values.only}): full-run baseline and Champion state untouched.`);
    } else if (values["skip-baseline"]) {
      console.log("Baseline: skipped (--skip-baseline).");
    } else {
      console.log(`Baseline (${versionDir(run, "baseline")}):`);
      for (const shot of baseline) console.log(`  [${shot.kind}] ${shot.file}`);
    }
    printPhysics(gates, versionDir(run, name), config);
    if (pub) console.log(`Observatory: ${pub.publicUrl ?? pub.reportFile}`);
    return gates.ok ? 0 : 1;
  } finally {
    unlock();
  }
}

function printJobChecks(jobChecks, write = console.log) {
  if (!jobChecks?.length) return;
  const passed = jobChecks.filter((c) => c.pass).length;
  write(`\nBinary job checks: ${passed}/${jobChecks.length} passed`);
  for (const c of jobChecks) {
    const marks = `${c.since ? `[unfixed since round ${c.since}] ` : ""}${c.returns ? `[returns after round ${c.returns.round}] ` : ""}`;
    if (c.pass) {
      write(`  PASS  ${c.id} (${c.screen})`);
    } else {
      write(`  FAIL  ${marks}${c.id} (${c.screen}) [${c.candidatePasses}/2]: ${c.region} — ${c.reason}`);
      write(`        fix: ${c.fix}`);
    }
  }
}

export function printVerifyJudge(payload, { json = false, write = console.log } = {}) {
  if (json) {
    write(JSON.stringify(payload, null, 2));
    return;
  }
  const telemetry = [];
  if (typeof payload.durationMs === "number") telemetry.push(formatDuration(payload.durationMs));
  if (payload.usage) telemetry.push(formatTokens(payload.usage));
  const isText = payload.mode === "text-pairwise" || payload.mode === "metric+text-pairwise" || Array.isArray(payload.cases);
  if (isText) {
    write(
      `Judge verify (${payload.judge}): pairwise=${payload.orderFlip ? "tie(flip)" : payload.pairwiseVerdict}` +
        ` (cand=${payload.candidateWins}, champ=${payload.championWins}, tie=${payload.ties}, cases=${payload.totalCases}, calls=${payload.calls}) · ${money(payload.costUSD)}` +
        (telemetry.length ? ` · ${telemetry.join(" · ")}` : ""),
    );
  } else {
    write(
      `Judge verify (${payload.judge}): pairwise=${payload.orderFlip ? "tie(flip)" : payload.pairwiseVerdict}` +
        ` (pass1=${payload.pass1Winner}, pass2=${payload.pass2Winner}) · jobChecks=${payload.candidatePassed}/${payload.totalChecks} · ${money(payload.costUSD)}` +
        (telemetry.length ? ` · ${telemetry.join(" · ")}` : ""),
    );
    printJobChecks(payload.jobChecks, write);
  }
  if (payload.resultFile) write(`\nResult: ${payload.resultFile}`);
  if (!payload.ok) {
    write(`Warning: ${payload.warning || "judge did not call identical baseline copies a tie across swapped passes."}`);
  }
}

async function verifyJudgeCommand(config, values, { call = undefined } = {}) {
  if (values.compact) throw new UsageError("--compact is only supported with `report`");
  if (config.mode === "metric") {
    throw new UsageError('verify-judge is not supported for mode "metric" (0-LLM numeric climbs have no LLM judge)');
  }
  const baselineArg = normalizeBaselineArg(values.baseline);
  const judge = resolveRoundJudge(config, { structural: Boolean(values.structural), effort: values.effort });
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    const configDir = dirname(config.file);
    const { roundUsdCap, runUsdCap } = effectiveUsdCaps(config);
    const hasUsdCap = roundUsdCap != null || runUsdCap != null;
    const effectiveBudgetUsd = hasUsdCap
      ? {
          ...(roundUsdCap != null ? { round: roundUsdCap } : {}),
          ...(runUsdCap != null ? { run: runUsdCap } : {}),
        }
      : null;
    const roundTotals = emptyQuotaTotals();
    const roomFn = () =>
      Math.min(
        roundUsdCap != null ? roundUsdCap - roundTotals.usd : Infinity,
        runUsdCap != null ? runUsdCap - spent(run) : Infinity,
      );

    const emitVerifyBudgetStop = (reason, neededCalls) => {
      const needUsd = neededCalls * config.budgetUsd.call;
      const runTotalsNow = ledgerTotals(run);
      const remainingUSD = roomFn();
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              run: run.id,
              stage: "budget",
              ok: false,
              reason,
              ...(hasUsdCap ? { neededUSD: needUsd, remainingUSD } : {}),
              neededCalls,
              totals: runTotalsNow,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Budget check: ${reason}`);
      }
      return 3;
    };

    const evaluateVerifyBudget = (neededCalls) => {
      const needUsd = neededCalls * config.budgetUsd.call;
      const runTotalsNow = ledgerTotals(run);
      const quotaBudget = checkBudgets({
        runTotals: runTotalsNow,
        roundTotals,
        roundsCount: 0,
        budgets: config.budgets,
        budgetUsd: effectiveBudgetUsd,
        neededCalls,
        neededUsd: hasUsdCap ? needUsd : 0,
      });
      const exceedsV2Run = config.version === 2 && spent(run) + needUsd > config.budgetUsd.run;
      if (!exceedsV2Run && quotaBudget.ok) return { ok: true, reason: null, scope: null };
      const reason = exceedsV2Run
        ? `verify-judge needs up to ${money(needUsd)}; ${money(config.budgetUsd.run - spent(run))} left.`
        : quotaBudget.reason;
      return { ok: false, reason, scope: exceedsV2Run ? "run" : quotaBudget.scope };
    };

    const checkVerifyBudget = (neededCalls) => {
      const check = evaluateVerifyBudget(neededCalls);
      return check.ok ? null : emitVerifyBudgetStop(check.reason, neededCalls);
    };

    const preBudgetExit = checkVerifyBudget(2);
    if (preBudgetExit !== null) return preBudgetExit;

    const { baseline, baselineRound } = await baselineVersions(config, run, { log });
    let cost = 0;
    let result;
    const isTextMode = config.mode === "text-pairwise" || config.mode === "metric+text-pairwise";

    if (isTextMode) {
      let baseBundle = baselineRound?.blindBundle ?? { kind: "text", textCases: [] };
      if (config.layer2?.zeroLeakScrubber?.enabled) {
        try {
          baseBundle = scrubBlindBundle(baseBundle, config.layer2.zeroLeakScrubber, { configDir }).bundle;
        } catch (err) {
          if (!(err instanceof LeakDetectedError)) throw err;
          throw new RunError(err.message);
        }
      }
      const textCases = baseBundle.textCases ?? [];
      if (!textCases.length) {
        throw new RunError(`baseline produced 0 textCases in blindBundle; cannot run verify-judge for mode "${config.mode}"`);
      }
      const baseSamples = Math.max(1, config.judge?.sampling?.samples ?? 1);
      const exactNeededCalls = 2 * textCases.length * baseSamples;
      if (exactNeededCalls > 2) {
        const textBudgetExit = checkVerifyBudget(exactNeededCalls);
        if (textBudgetExit !== null) return textBudgetExit;
      }
      log(`Verifying text judge ${judgeKey(judge)} on ${textCases.length} baseline-vs-baseline swapped case${textCases.length === 1 ? "" : "s"}…`);
      try {
        result = await runTextPairwise({
          judge,
          championCases: textCases,
          candidateCases: textCases,
          config,
          checkpointDir: null,
          roundDir: null,
          roundId: "verify-judge",
          budgetUsd: config.budgetUsd.call,
          shortCircuit: false,
          room: roomFn,
          beforePair: ({ neededCalls }) => evaluateVerifyBudget(neededCalls),
          spend: (usd, telemetryUsage) => {
            cost += usd ?? 0;
            addQuotaTotals(roundTotals, usd, telemetryUsage);
            record(run, `verify-judge ${judgeKey(judge)}`, usd, telemetryUsage);
          },
          ...(call ? { call } : {}),
        });
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          return emitVerifyBudgetStop(err.message, 2);
        }
        throw err;
      }
    } else {
      let shots = baseline;
      let telemetry = baselineRound?.blindBundle?.telemetry ?? {};
      let referenceAssets = baselineRound?.blindBundle?.referenceAssets ?? [];

      if (config.layer2?.zeroLeakScrubber?.enabled) {
        try {
          const scrubbed = scrubBlindBundle(
            baselineRound?.blindBundle ?? { kind: "visual", assets: shots, referenceAssets, telemetry },
            config.layer2.zeroLeakScrubber,
            { configDir },
          );
          shots = scrubbed.bundle.assets ?? shots;
          telemetry = scrubbed.bundle.telemetry ?? {};
          referenceAssets = scrubbed.bundle.referenceAssets ?? referenceAssets;
        } catch (err) {
          if (!(err instanceof LeakDetectedError)) throw err;
          throw new RunError(err.message);
        }
      }

      if (!shots.length) {
        throw new RunError("baseline produced 0 visual assets; cannot run verify-judge");
      }

      log(`Verifying judge ${judgeKey(judge)} on a baseline-vs-baseline swapped pair…`);
      const version = { key: "baseline", shots, telemetry };
      result = await runSwappedPairwise({
        judge,
        championVersion: version,
        candidateVersion: version,
        config,
        budgetUsd: config.budgetUsd.call,
        shortCircuit: false,
        referenceAssets,
        room: roomFn,
        spend: (usd, telemetryUsage) => {
          cost += usd ?? 0;
          addQuotaTotals(roundTotals, usd, telemetryUsage);
          record(run, `verify-judge ${judgeKey(judge)}`, usd, telemetryUsage);
        },
        ...(call ? { call } : {}),
      });
    }

    const ok = result.pairwiseVerdict === "tie";
    const resultFile = join(run.dir, "verify-judge.json");
    const payload = {
      run: run.id,
      ...(config.version === 3 ? { mode: config.mode } : {}),
      at: new Date().toISOString(),
      baseline: run.baseline,
      ...result,
      ok,
      ...(ok ? {} : { warning: "judge did not call identical baseline copies a tie across swapped passes." }),
      costUSD: cost,
      spentUSD: spent(run),
      resultFile,
    };
    writeJsonAtomic(resultFile, payload);
    printVerifyJudge(payload, { json: Boolean(values.json) });
    return ok ? 0 : 1;
  } finally {
    unlock();
  }
}

export async function verifyCleanTree(rootDir, expectedCommit) {
  const after = await treeState(rootDir);
  if (after.commit !== expectedCommit) {
    throw new RunError(
      `HEAD changed during round checks/capture (${short(expectedCommit)} -> ${short(after.commit)}); re-run on a stable commit`,
    );
  }
  if (after.dirty) {
    const sample = await dirtyStatusSample(rootDir);
    throw new RunError(
      `working tree became dirty during round checks/capture${sample ? ` (${sample})` : ""}: keep setup/checks/capture read-only or gitignore build outputs, then re-run`,
    );
  }
}

function loadChampionData(config, run, champion, baseline, baselineRound, baselineResultPath) {
  if (config.adapter?.driver === "custom") {
    const dir = champion.round === null ? versionDir(run, "baseline") : versionDir(run, `round-${champion.round}`);
    const saved = champion.round === null ? baselineRound : savedAdapterRound(dir);
    if (!saved) {
      throw new RunError(`champion ${championName(champion)} has no saved climb-round.json in ${dir}`);
    }
    return {
      resultPath: champion.round === null ? baselineResultPath : join(dir, "climb-round.json"),
      adapterRound: saved,
      shots: saved.blindBundle?.assets ?? [],
      referenceAssets: saved.blindBundle?.referenceAssets ?? [],
      telemetry: saved.blindBundle?.telemetry ?? {},
      textCases: saved.blindBundle?.textCases ?? [],
      primaryMetric: saved.metric?.primary ?? null,
    };
  }
  const shots = champion.round === null ? baseline : roundShots(config, run, champion.round);
  if (!shots) {
    throw new RunError(`champion round ${champion.round} has no complete captures in ${versionDir(run, `round-${champion.round}`)}`);
  }
  return {
    resultPath: null,
    adapterRound: null,
    shots,
    referenceAssets: [],
    telemetry: {},
    textCases: [],
    primaryMetric: null,
  };
}

async function roundCommand(config, values, { call = undefined } = {}) {
  if (values.only !== undefined) throw new UsageError("--only is only supported with `capture`");
  if (values["skip-baseline"]) throw new UsageError("--skip-baseline is only supported with `capture`");
  if (values.compact) throw new UsageError("--compact is only supported with `report`");

  const isSimplify = Boolean(values.simplify);
  const baselineArg = normalizeBaselineArg(values.baseline);
  const roundJudge = resolveRoundJudge(config, { structural: Boolean(values.structural), effort: values.effort });
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    const tree = await treeState(config.rootDir);
    if (tree.dirty && isSimplify) {
      throw new RunError("--simplify requires a clean committed simplification on top of Champion");
    }
    if (tree.dirty && !values["allow-dirty"])
      throw new RunError("the working tree has uncommitted changes: commit first, or pass --allow-dirty for a trial");

    const previous = rounds(run);
    const fullPrevious = fullRounds(run, previous);
    const number = previous.length + 1;
    const roundId = `round-${number}`;
    const hypothesis = sanitizeTsv(values.hypothesis || (await commitSubject(config.rootDir, "HEAD")) || `round ${number}`);
    const champion = championOf(previous, run);
    const championJobChecks = championJobChecksOf(fullPrevious, champion);
    const entries = jobLedger(fullPrevious);
    const settled = config.judge?.settledFixes === false ? [] : settledFixes(entries);
    const repo = await repoRoot(config.rootDir);
    const repoPrefix = repoPrefixFor(repo, config.rootDir);
    const repoDistillArtifactPath = config.distill?.artifactPath ? prefixRepoPath(repoPrefix, config.distill.artifactPath) : null;
    const repoDistillManifestPath = config.distill?.manifestPath ? prefixRepoPath(repoPrefix, config.distill.manifestPath) : null;

    // --simplify: verify diff shrinkage (code LOC or canonicalized artifact bytes/entries) relative to
    // Champion BEFORE spending capture/judge work. Rejects whitespace-only JSON minification gaming.
    let simplifyStats = null;
    if (isSimplify) {
      const excludePaths = config.distill
        ? [repoDistillArtifactPath, repoDistillManifestPath].filter(Boolean)
        : [];
      simplifyStats = await diffComplexityStats(repo, champion.sha, "HEAD", { excludePaths });
      if (simplifyStats.changedFiles === 0) {
        throw new RunError("--simplify requires a non-empty diff against Champion");
      }

      let artifactCompare = null;
      if (repoDistillArtifactPath) {
        const champArtBuf = gitShowBuffer(repo, champion.sha, repoDistillArtifactPath);
        const candArtBuf = gitShowBuffer(repo, "HEAD", repoDistillArtifactPath);
        if (champArtBuf && candArtBuf) {
          const cmp = compareArtifactCanonical(champArtBuf, candArtBuf, config.distill.artifactPath);
          if (!cmp.ok) throw new RunError(`--simplify artifact comparison failed: ${cmp.error}`);
          artifactCompare = cmp;
          simplifyStats.artifact = cmp;
        }
      }

      if (artifactCompare) {
        if (artifactCompare.whitespaceOnlyChange && simplifyStats.codeNetLoc >= 0) {
          throw new RunError(
            `--simplify rejected whitespace-only artifact change on ${config.distill.artifactPath} (canonical bytes unchanged: ${artifactCompare.championCanonicalBytes}B -> ${artifactCompare.candidateCanonicalBytes}B, raw ${artifactCompare.championRawBytes}B -> ${artifactCompare.candidateRawBytes}B); prune actual rules/entries or reduce code LOC instead`,
          );
        }
        const canonicalShrunk = artifactCompare.shrunk;
        const codeShrunk = simplifyStats.codeNetLoc < 0;
        const allowNeutral =
          Boolean(values["allow-neutral-loc"]) &&
          simplifyStats.codeNetLoc === 0 &&
          artifactCompare.canonicalBytesDelta <= 0 &&
          !artifactCompare.whitespaceOnlyChange &&
          Boolean(values.hypothesis?.trim());
        if (!canonicalShrunk && !codeShrunk && !allowNeutral) {
          throw new RunError(
            `--simplify requires canonical artifact shrinkage or code LOC reduction vs Champion (artifact canonical ${artifactCompare.championCanonicalBytes}B -> ${artifactCompare.candidateCanonicalBytes}B [${artifactCompare.canonicalBytesDelta >= 0 ? "+" : ""}${artifactCompare.canonicalBytesDelta}B], code net ${simplifyStats.codeNetLoc >= 0 ? "+" : ""}${simplifyStats.codeNetLoc} LOC); pass --allow-neutral-loc with -m "<explanation>" for neutral simplifications`,
          );
        }
      } else if (simplifyStats.netLoc >= 0) {
        const allowNeutral = Boolean(values["allow-neutral-loc"]) && simplifyStats.netLoc === 0 && Boolean(values.hypothesis?.trim());
        if (!allowNeutral) {
          throw new RunError(
            `--simplify requires net LOC reduction vs Champion (got +${simplifyStats.insertions}/-${simplifyStats.deletions}, net ${simplifyStats.netLoc >= 0 ? "+" : ""}${simplifyStats.netLoc} LOC); pass --allow-neutral-loc with -m "<explanation>" for neutral-LOC simplifications`,
          );
        }
      }
    }

    // Check run-level maxRounds budget before executing.
    const roundCountBudget = checkBudgets({
      runTotals: emptyQuotaTotals(),
      roundsCount: previous.length,
      budgets: { perRun: { maxRounds: config.budgets?.perRun?.maxRounds } },
      budgetUsd: null,
      neededCalls: 0,
      neededUsd: 0,
    });
    if (!roundCountBudget.ok) {
      const budgetResult = {
        round: number,
        id: roundId,
        mode: config.mode,
        at: new Date().toISOString(),
        sha: tree.commit,
        dirty: tree.dirty,
        hypothesis,
        structural: Boolean(values.structural),
        simplify: isSimplify,
        stage: "budget",
        verdict: "budget",
        pass: false,
        champion: { ...champion, promoted: false },
        gates: evaluateGates({}),
        pairwise: null,
        jobChecks: [],
        costUSD: 0,
        note: roundCountBudget.reason,
      };
      writeJsonAtomic(join(run.dir, "rounds", `${roundId}.json`), budgetResult);
      appendJsonl(roundsPath(run), budgetResult);
      appendDecisionRow(decisionPath(run), decisionRowFor(config, budgetResult), {
        columns: decisionColumnsFor(config),
      });
      printRound(budgetResult, config, run, values.json, null);
      return 3;
    }

    const { baseline, baselineRound, baselineResultPath } = await baselineVersions(config, run, { log });
    const champData = loadChampionData(config, run, champion, baseline, baselineRound, baselineResultPath);

    const gateFailVerdict = config.version === 2 ? "physics_fail" : "gate_fail";
    const configDir = dirname(config.file);
    const ckDir = config.adapter?.checkpoint?.enabled ? checkpointDirOf(config, run) : null;

    // Pre-flight 1: boundaryGuard ($0)
    const boundaryGuard = await runBoundaryGuard(config, config.rootDir, run.baseline.sha, run.baseline.rev, {
      dirty: tree.dirty,
      headRef: "HEAD",
    });

    let checks = null;
    let shots = [];
    let adapterRound = null;
    let distillGate = null;
    let envMismatchError = null;
    let gates = null;

    if (!boundaryGuard.ok) {
      gates = evaluateGates({ boundaryGuard, baseline, maxDefects: config.layer1?.maxDefects ?? 0 });
    } else if (config.adapter?.driver === "custom") {
      log(`Round ${number}: Layer 0/1 checks & custom adapter for ${short(tree.commit)}${tree.dirty ? " +dirty" : ""} ($0)…`);
      const outDir = versionDir(run, roundId);
      const outcome = await withSource(config, tree.dirty ? { root: config.rootDir } : { sha: tree.commit }, async (root) => {
        const chk = await runChecks(config, root);
        if (!chk.ok) return { chk, round: null, distillGate: null };
        const { round, resultPath } = await runCustomAdapter(config, {
          runId: run.id,
          roundId,
          role: isSimplify ? "simplify" : "candidate",
          rev: "HEAD",
          commit: tree.commit,
          dirty: tree.dirty,
          workDir: root,
          sourceRoot: config.rootDir,
          outDir,
          champion: champData.resultPath
            ? { roundId: champion.round === null ? "baseline" : `round-${champion.round}`, commit: champion.sha, resultPath: champData.resultPath }
            : null,
          baseline: baselineResultPath ? { commit: run.baseline.sha, resultPath: baselineResultPath } : null,
          checkpointDir: ckDir,
        });
        writeJsonAtomic(resultPath, round);
        const dg = config.distill
          ? await evaluateDistillGates(config, {
              workDir: root,
              adapterRound: round,
              history: fullPrevious,
              verifyReproducibility: true,
            })
          : null;
        return { chk, round, distillGate: dg };
      });
      if (!tree.dirty) await verifyCleanTree(config.rootDir, tree.commit);
      checks = outcome.chk;
      adapterRound = outcome.round;
      distillGate = outcome.distillGate;
      shots = adapterRound?.blindBundle?.assets ?? [];

      if (adapterRound && config.metric?.requireEnvMatch && baselineRound?.environmentFingerprint) {
        const fp = compareEnvFingerprints(baselineRound.environmentFingerprint, adapterRound.environmentFingerprint);
        if (!fp.ok) {
          envMismatchError = `environmentFingerprint mismatch vs baseline: ${fp.diffs.join("; ")}`;
        }
      }

      gates = evaluateGates({
        checks,
        boundaryGuard,
        layer0: adapterRound?.layer0 ?? null,
        layer0Enabled: Boolean(config.layer0?.enabled),
        adapterLayer1: adapterRound?.layer1 ?? null,
        distillGate,
        metric: adapterRound?.metric ?? null,
        maxDefects: config.layer1?.maxDefects ?? 0,
      });
    } else {
      log(`Round ${number}: Layer 1 checks & capture of ${short(tree.commit)}${tree.dirty ? " +dirty" : ""} ($0)…`);
      const outcome = await withSource(config, tree.dirty ? { root: config.rootDir } : { sha: tree.commit }, async (root) => {
        const chk = await runChecks(config, root);
        return { chk, capShots: chk.ok ? await candidateShots(config, run, roundId, root) : [] };
      });
      if (!tree.dirty) await verifyCleanTree(config.rootDir, tree.commit);
      checks = outcome.chk;
      shots = outcome.capShots;
      gates = evaluateGates({
        checks,
        boundaryGuard,
        candidate: shots,
        baseline,
        maxDefects: config.layer1?.maxDefects ?? 0,
      });
    }

    // Compute canonical artifact byte delta relative to Champion for distill runs.
    let artifactBytesDelta = null;
    if (config.distill?.artifactPath) {
      if (simplifyStats?.artifact?.canonicalBytesDelta !== undefined) {
        artifactBytesDelta = simplifyStats.artifact.canonicalBytesDelta;
      } else if (typeof distillGate?.summary?.canonicalBytes === "number" && Number.isFinite(distillGate.summary.canonicalBytes)) {
        const champCanonicalBytes = championCanonicalBytes(config, {
          champion,
          fullPrevious,
          repo,
          repoDistillArtifactPath,
        });
        if (typeof champCanonicalBytes === "number") {
          artifactBytesDelta = distillGate.summary.canonicalBytes - champCanonicalBytes;
        }
      }
    }
    const distillFields = config.distill
      ? {
          ...(distillGate?.summary ? { distill: distillGate.summary } : {}),
          artifact_bytes_delta: artifactBytesDelta,
        }
      : {};

    let result;
    const maybeAutoRevert = async (shouldRevert) => {
      const restoreCmd = shouldRevert ? restoreCommand(champion, config, repo) : null;
      let reverted = false;
      let revertSha = null;
      let revertError = null;
      if (shouldRevert && !values["no-auto-revert"] && !tree.dirty && champion.sha !== tree.commit) {
        const applied = await applyAutoRevert(champion, config, repo, { expectedCommit: tree.commit });
        if (applied.ok) {
          reverted = !applied.unchanged;
          revertSha = applied.sha;
        } else {
          revertError = applied.error;
        }
      }
      return { restoreCmd, reverted, revertSha, revertError };
    };

    if (envMismatchError) {
      result = {
        round: number,
        id: roundId,
        mode: config.mode,
        at: new Date().toISOString(),
        sha: tree.commit,
        dirty: tree.dirty,
        hypothesis,
        structural: Boolean(values.structural),
        simplify: isSimplify,
        ...(simplifyStats ? { simplifyStats } : {}),
        stage: "error",
        verdict: "error",
        pass: false,
        champion: { ...champion, promoted: false },
        gates,
        pairwise: null,
        jobChecks: [],
        costUSD: 0,
        error: envMismatchError,
        note: envMismatchError,
      };
    } else if (!gates.ok) {
      result = {
        round: number,
        id: roundId,
        mode: config.mode,
        at: new Date().toISOString(),
        sha: tree.commit,
        dirty: tree.dirty,
        hypothesis,
        structural: Boolean(values.structural),
        simplify: isSimplify,
        ...(simplifyStats ? { simplifyStats } : {}),
        stage: "gates",
        verdict: gateFailVerdict,
        pass: false,
        champion: { ...champion, promoted: false },
        gates,
        pairwise: null,
        jobChecks: [],
        costUSD: 0,
        note: `gates: ${firstLine(gates.failures[0])}`,
      };
    } else if (config.mode === "metric") {
      // Pure metric mode (0 LLM calls)
      const candPrimary = adapterRound?.metric?.primary;
      const champPrimary = champData.primaryMetric;
      const evalRes = evaluateMetricRound({
        candidate: candPrimary,
        champion: champPrimary,
        metricConfig: config.metric,
        simplify: isSimplify,
        eligible: !tree.dirty,
      });

      const provisional = {
        round: number,
        id: roundId,
        dirty: tree.dirty,
        stage: "metric",
        verdict: evalRes.verdict,
        champion: { ...champion, promoted: evalRes.promoteChampion },
        metric: { name: candPrimary?.name ?? config.metric.primary, ...evalRes, secondary: adapterRound?.metric?.secondary ?? {} },
      };
      const stopCheck = evaluateStopPredicate({
        rounds: fullPrevious,
        currentRound: provisional,
        baselineScore: baselineRound?.metric?.primary?.value ?? null,
        metricConfig: config.metric,
      });
      const finalVerdict = stopCheck.pass ? "pass" : evalRes.verdict;
      const finalPass = stopCheck.pass;
      const { restoreCmd, reverted, revertSha, revertError } = await maybeAutoRevert(evalRes.shouldAutoRevert);
      const simplifyDue = evalRes.promoteChampion ? (isSimplify ? false : Boolean(config.plateau?.simplifyAfterWin)) : false;

      const noteParts = [];
      if (isSimplify) noteParts.push(formatSimplifySummary(simplifyStats));
      if (finalPass) noteParts.push(`target ${config.metric.targetScore} met (best=${fmtMetric(stopCheck.bestPromotedScore)}, attempts=${stopCheck.attemptsLogged}/${stopCheck.minAttempts})`);
      else if (evalRes.promoteChampion) noteParts.push(`new champion vs ${championName(champion)}`);
      else if (reverted) noteParts.push(`auto-reverted to ${championName(champion)} (${short(revertSha)})`);
      else noteParts.push(`${evalRes.verdict} vs ${championName(champion)}`);
      if (revertError) noteParts.push(`auto-revert failed: ${firstLine(revertError)}`);

      result = {
        round: number,
        id: roundId,
        mode: config.mode,
        at: new Date().toISOString(),
        sha: tree.commit,
        dirty: tree.dirty,
        hypothesis,
        structural: Boolean(values.structural),
        simplify: isSimplify,
        simplifyDue,
        ...(simplifyStats ? { simplifyStats } : {}),
        stage: "metric",
        verdict: finalVerdict,
        pass: finalPass,
        champion: { ...champion, promoted: evalRes.promoteChampion },
        gates,
        metric: {
          name: candPrimary?.name ?? config.metric.primary,
          ...evalRes,
          secondary: adapterRound?.metric?.secondary ?? {},
          stopPredicate: stopCheck,
        },
        pairwise: null,
        jobChecks: [],
        costUSD: 0,
        ...(restoreCmd ? { restoreCommand: restoreCmd } : {}),
        ...(reverted ? { reverted: true, revertSha } : {}),
        ...(revertError ? { revertError } : {}),
        note: noteParts.join("; "),
      };
    } else if (config.mode === "text-pairwise" || config.mode === "metric+text-pairwise") {
      // Text-pairwise or Hybrid metric+text-pairwise
      let metricEval = null;
      if (config.mode === "metric+text-pairwise") {
        metricEval = evaluateMetricRound({
          candidate: adapterRound?.metric?.primary,
          champion: champData.primaryMetric,
          metricConfig: config.metric,
          simplify: isSimplify,
          eligible: !tree.dirty,
        });
      }

      // Deterministic $0 text-guard gating before needTextJudge, scrubber, and budget checks:
      // any kind === "guard" with hardPass === false rejects promotion at $0 even when
      // primaryMetric improved or quota/USD budgets are already exhausted.
      const candidateTextCases = adapterRound?.blindBundle?.textCases ?? [];
      const failedGuards = findFailedGuards(candidateTextCases);
      const hasFailedGuards = failedGuards.length > 0;

      const needTextJudge =
        !hasFailedGuards &&
        (config.mode === "text-pairwise" ||
          (metricEval &&
            metricEval.verdict !== "revert" &&
            candidateTextCases.length > 0 &&
            (metricEval.verdict === "inconclusive" ||
              metricEval.verdict === "tie" ||
              Boolean(values.pairwise) ||
              Boolean(config.judge?.alwaysPairwise))));

      let cost = 0;
      let textRes = hasFailedGuards
        ? buildGuardFailResult({ judge: roundJudge, candidateCases: candidateTextCases, failedGuards })
        : null;
      let stage = hasFailedGuards || needTextJudge ? "judges" : "metric";
      let error = null;
      let scrubberViolation = null;

      if (needTextJudge) {
        let candBundle = adapterRound?.blindBundle ?? { kind: "text", textCases: [] };
        let champBundle = champData.adapterRound?.blindBundle ?? { kind: "text", textCases: [] };
        if (config.layer2?.zeroLeakScrubber?.enabled) {
          try {
            candBundle = scrubBlindBundle(candBundle, config.layer2.zeroLeakScrubber, { configDir }).bundle;
            champBundle = scrubBlindBundle(champBundle, config.layer2.zeroLeakScrubber, { configDir }).bundle;
          } catch (err) {
            if (!(err instanceof LeakDetectedError)) throw err;
            scrubberViolation = err.message;
          }
        }

        if (!scrubberViolation) {
          const { roundUsdCap, runUsdCap } = effectiveUsdCaps(config);
          const hasUsdCap = roundUsdCap != null || runUsdCap != null;
          const effectiveBudgetUsd = hasUsdCap
            ? {
                ...(roundUsdCap != null ? { round: roundUsdCap } : {}),
                ...(runUsdCap != null ? { run: runUsdCap } : {}),
              }
            : null;
          const roundTotals = emptyQuotaTotals();
          const checkTextRoundBudget = (neededCalls) =>
            checkBudgets({
              runTotals: ledgerTotals(run),
              roundTotals,
              roundsCount: previous.length,
              budgets: config.budgets,
              budgetUsd: effectiveBudgetUsd,
              neededCalls,
              neededUsd: hasUsdCap ? neededCalls * config.budgetUsd.call : 0,
            });
          const champCases = champBundle.textCases ?? [];
          const candCases = candBundle.textCases ?? [];
          const estimate = estimateTextPairwiseCalls({
            judge: roundJudge,
            championCases: champCases,
            candidateCases: candCases,
            config,
            checkpointDir: ckDir,
            shortCircuit: true,
          });
          const budgetCheck = estimate.neededCalls > 0 ? checkTextRoundBudget(estimate.neededCalls) : { ok: true };
          if (!budgetCheck.ok) {
            stage = "budget";
            error = budgetCheck.reason;
          } else {
            try {
              textRes = await runTextPairwise({
                judge: roundJudge,
                championCases: champCases,
                candidateCases: candCases,
                config,
                checkpointDir: ckDir,
                roundDir: join(run.dir, "rounds"),
                roundId,
                budgetUsd: config.budgetUsd.call,
                room: () =>
                  Math.min(
                    roundUsdCap != null ? roundUsdCap - roundTotals.usd : Infinity,
                    runUsdCap != null ? runUsdCap - spent(run) : Infinity,
                  ),
                beforePair: ({ neededCalls }) => checkTextRoundBudget(neededCalls),
                spend: (usd, telemetry) => {
                  cost += usd ?? 0;
                  addQuotaTotals(roundTotals, usd, telemetry);
                  record(run, `${roundId} ${judgeKey(roundJudge)}`, usd, telemetry);
                },
                ...(call ? { call } : {}),
              });
            } catch (err) {
              if (err instanceof BudgetExceededError) {
                stage = "budget";
                error = err.message;
              } else if (err instanceof JudgeFailedError) {
                stage = "error";
                error = err.message;
              } else {
                throw err;
              }
            }
          }
        }
      }

      if (scrubberViolation) {
        result = {
          round: number,
          id: roundId,
          mode: config.mode,
          at: new Date().toISOString(),
          sha: tree.commit,
          dirty: tree.dirty,
          hypothesis,
          structural: Boolean(values.structural),
          simplify: isSimplify,
          stage: "gates",
          verdict: "gate_fail",
          pass: false,
          champion: { ...champion, promoted: false },
          gates: { ...gates, ok: false, failures: [...gates.failures, scrubberViolation] },
          pairwise: null,
          jobChecks: [],
          costUSD: 0,
          note: firstLine(scrubberViolation),
        };
      } else if (stage === "budget" || stage === "error") {
        result = {
          round: number,
          id: roundId,
          mode: config.mode,
          at: new Date().toISOString(),
          sha: tree.commit,
          dirty: tree.dirty,
          hypothesis,
          structural: Boolean(values.structural),
          simplify: isSimplify,
          stage,
          verdict: stage === "budget" ? "budget" : "error",
          pass: false,
          champion: { ...champion, promoted: false },
          gates,
          pairwise: null,
          jobChecks: [],
          costUSD: cost,
          ...(error ? { error } : {}),
          note: firstLine(error),
        };
      } else {
        let verdict;
        let promoteChampion = false;
        let shouldRevert = false;
        const eligible = !tree.dirty;

        if (config.mode === "text-pairwise") {
          if (textRes.guardFailed || textRes.guardRegressed || textRes.pairwiseVerdict === "champion") {
            verdict = "revert";
            shouldRevert = eligible;
          } else if (textRes.pairwiseVerdict === "candidate" || (isSimplify && textRes.pairwiseVerdict === "tie")) {
            verdict = eligible ? "pass" : "keep";
            promoteChampion = eligible;
          } else {
            verdict = "tie";
          }
        } else {
          // Hybrid metric+text-pairwise
          if (metricEval.verdict === "revert") {
            verdict = "revert";
            shouldRevert = eligible;
          } else if (textRes && (textRes.guardFailed || textRes.guardRegressed || textRes.pairwiseVerdict === "champion")) {
            verdict = "revert";
            shouldRevert = eligible;
          } else if (textRes && (textRes.pairwiseVerdict === "candidate" || (isSimplify && textRes.pairwiseVerdict === "tie"))) {
            verdict = "keep";
            promoteChampion = eligible;
          } else if (metricEval.verdict === "keep") {
            verdict = "keep";
            promoteChampion = eligible;
          } else {
            verdict = metricEval.verdict;
            shouldRevert = metricEval.shouldAutoRevert;
          }
        }

        let stopCheck = null;
        let finalPass = config.mode === "text-pairwise" && verdict === "pass";
        if (config.mode === "metric+text-pairwise") {
          const provisional = {
            round: number,
            id: roundId,
            dirty: tree.dirty,
            stage,
            verdict,
            champion: { ...champion, promoted: promoteChampion },
            metric: { name: adapterRound?.metric?.primary?.name ?? config.metric.primary, ...metricEval },
          };
          stopCheck = evaluateStopPredicate({
            rounds: fullPrevious,
            currentRound: provisional,
            baselineScore: baselineRound?.metric?.primary?.value ?? null,
            metricConfig: config.metric,
          });
          if (stopCheck.pass) {
            verdict = "pass";
            finalPass = true;
          }
        }

        const { restoreCmd, reverted, revertSha, revertError } = await maybeAutoRevert(shouldRevert);
        const simplifyDue = promoteChampion ? (isSimplify ? false : Boolean(config.plateau?.simplifyAfterWin)) : false;
        const noteParts = [];
        if (isSimplify) noteParts.push(formatSimplifySummary(simplifyStats));
        if (textRes?.guardFailed) noteParts.push(`guard hard-fail (${textRes.failedGuards.map((g) => g.caseId).join(", ")})`);
        else if (textRes?.guardRegressed) noteParts.push("guard regression");
        else if (promoteChampion) noteParts.push(`new champion vs ${championName(champion)}`);
        else if (reverted) noteParts.push(`auto-reverted to ${championName(champion)} (${short(revertSha)})`);
        else noteParts.push(`${verdict} vs ${championName(champion)}`);
        if (textRes?.verbosityBias?.biased) noteParts.push("verbosity-bias-warning");
        if (revertError) noteParts.push(`auto-revert failed: ${firstLine(revertError)}`);

        result = {
          round: number,
          id: roundId,
          mode: config.mode,
          at: new Date().toISOString(),
          sha: tree.commit,
          dirty: tree.dirty,
          hypothesis,
          structural: Boolean(values.structural),
          simplify: isSimplify,
          simplifyDue,
          ...(simplifyStats ? { simplifyStats } : {}),
          stage,
          verdict,
          pass: finalPass,
          champion: { ...champion, promoted: promoteChampion },
          gates,
          ...(metricEval
            ? {
                metric: {
                  name: adapterRound?.metric?.primary?.name ?? config.metric.primary,
                  ...metricEval,
                  secondary: adapterRound?.metric?.secondary ?? {},
                  ...(stopCheck ? { stopPredicate: stopCheck } : {}),
                },
              }
            : {}),
          pairwise: textRes,
          jobChecks: [],
          costUSD: cost,
          ...(restoreCmd ? { restoreCommand: restoreCmd } : {}),
          ...(reverted ? { reverted: true, revertSha } : {}),
          ...(revertError ? { revertError } : {}),
          note: noteParts.join("; "),
        };
      }
    } else {
      // visual-pairwise (v2 ui-climb OR v3 visual-pairwise playwright/native-ui/custom)
      let candShotsForJudge = shots;
      let champShotsForJudge = champData.shots;
      let candTelemetry = adapterRound?.blindBundle?.telemetry ?? {};
      let champTelemetry = champData.telemetry ?? {};
      let referenceAssets = adapterRound?.blindBundle?.referenceAssets ?? champData.referenceAssets ?? [];
      let scrubberViolation = null;

      if (config.layer2?.zeroLeakScrubber?.enabled) {
        try {
          const candScrub = scrubBlindBundle(
            adapterRound?.blindBundle ?? { kind: "visual", assets: candShotsForJudge, referenceAssets, telemetry: candTelemetry },
            config.layer2.zeroLeakScrubber,
            { configDir },
          );
          const champScrub = scrubBlindBundle(
            champData.adapterRound?.blindBundle ?? { kind: "visual", assets: champShotsForJudge, referenceAssets: champData.referenceAssets, telemetry: champTelemetry },
            config.layer2.zeroLeakScrubber,
            { configDir },
          );
          candShotsForJudge = candScrub.bundle.assets ?? candShotsForJudge;
          champShotsForJudge = champScrub.bundle.assets ?? champShotsForJudge;
          candTelemetry = candScrub.bundle.telemetry ?? {};
          champTelemetry = champScrub.bundle.telemetry ?? {};
          referenceAssets = candScrub.bundle.referenceAssets ?? referenceAssets;
        } catch (err) {
          if (!(err instanceof LeakDetectedError)) throw err;
          scrubberViolation = err.message;
        }
      }

      if (scrubberViolation) {
        result = {
          round: number,
          id: roundId,
          mode: config.mode,
          at: new Date().toISOString(),
          sha: tree.commit,
          dirty: tree.dirty,
          hypothesis,
          structural: Boolean(values.structural),
          simplify: isSimplify,
          stage: "gates",
          verdict: gateFailVerdict,
          pass: false,
          champion: { ...champion, promoted: false },
          gates: { ...gates, ok: false, failures: [...gates.failures, scrubberViolation] },
          pairwise: null,
          jobChecks: [],
          costUSD: 0,
          note: firstLine(scrubberViolation),
        };
      } else {
        const need = 2 * config.budgetUsd.call;
        const { roundUsdCap, runUsdCap } = effectiveUsdCaps(config);
        const hasUsdCap = roundUsdCap != null || runUsdCap != null;
        const effectiveBudgetUsd = hasUsdCap
          ? {
              ...(roundUsdCap != null ? { round: roundUsdCap } : {}),
              ...(runUsdCap != null ? { run: runUsdCap } : {}),
            }
          : null;
        const runTotalsNow = ledgerTotals(run);
        const quotaBudget = checkBudgets({
          runTotals: runTotalsNow,
          roundsCount: previous.length,
          budgets: config.budgets,
          budgetUsd: effectiveBudgetUsd,
          neededCalls: 2,
          neededUsd: hasUsdCap ? need : 0,
        });
        const exceedsRound = config.version === 2 && need > config.budgetUsd.round;
        const exceedsRun = config.version === 2 && spent(run) + need > config.budgetUsd.run;

        if (exceedsRound || exceedsRun || !quotaBudget.ok) {
          result = {
            round: number,
            id: roundId,
            mode: config.mode,
            at: new Date().toISOString(),
            sha: tree.commit,
            dirty: tree.dirty,
            hypothesis,
            structural: Boolean(values.structural),
            simplify: isSimplify,
            stage: "budget",
            verdict: "budget",
            pass: false,
            champion: { ...champion, promoted: false },
            gates,
            pairwise: null,
            jobChecks: [],
            costUSD: 0,
            note: exceedsRound
              ? `2-pass round needs ${money(need)} > budgetUsd.round (${money(config.budgetUsd.round)})`
              : exceedsRun
                ? `budget spent (${money(spent(run))} of ${money(config.budgetUsd.run)})`
                : quotaBudget.reason,
          };
        } else {
          log(`Round ${number}: Layer 3 2-pass swapped pairwise A/B + binary jobChecks (${judgeKey(roundJudge)})…`);
          let cost = 0;
          let pairwise = null;
          let stage = "judges";
          let error = null;
          try {
            pairwise = await runSwappedPairwise({
              judge: roundJudge,
              championVersion: { key: "champion", shots: champShotsForJudge, telemetry: champTelemetry },
              candidateVersion: { key: "candidate", shots: candShotsForJudge, telemetry: candTelemetry },
              config,
              budgetUsd: config.budgetUsd.call,
              room: () =>
                Math.min(
                  roundUsdCap != null ? roundUsdCap - cost : Infinity,
                  runUsdCap != null ? runUsdCap - spent(run) : Infinity,
                ),
              spend: (usd, telemetry) => {
                cost += usd;
                record(run, `${roundId} ${judgeKey(roundJudge)}`, usd, telemetry);
              },
              settled,
              championJobChecks,
              referenceAssets,
              ...(call ? { call } : {}),
            });
          } catch (err) {
            if (!(err instanceof JudgeFailedError)) throw err;
            stage = "error";
            error = err.message;
          }

          if (stage === "error") {
            result = {
              round: number,
              id: roundId,
              mode: config.mode,
              at: new Date().toISOString(),
              sha: tree.commit,
              dirty: tree.dirty,
              hypothesis,
              structural: Boolean(values.structural),
              simplify: isSimplify,
              stage: "error",
              verdict: "error",
              pass: false,
              champion: { ...champion, promoted: false },
              gates,
              pairwise: null,
              jobChecks: [],
              costUSD: cost,
              error,
              note: `judge error: ${firstLine(error)}`,
            };
          } else {
            const decision = decideRound({
              pairwiseVerdict: pairwise.pairwiseVerdict,
              candidatePassed: pairwise.candidatePassed,
              championPassed: pairwise.championPassed,
              totalChecks: pairwise.totalChecks,
              eligible: !tree.dirty,
              simplify: isSimplify,
            });
            const markedChecks = markJobChecks(pairwise.jobChecks, entries);
            const { restoreCmd, reverted, revertSha, revertError } = await maybeAutoRevert(decision.verdict === "revert");
            const simplifyDue = decision.promoteChampion ? (isSimplify ? false : Boolean(config.plateau?.simplifyAfterWin)) : false;

            const noteParts = [];
            if (values.structural) noteParts.push("structural");
            if (isSimplify) noteParts.push(formatSimplifySummary(simplifyStats));
            if (decision.promoteChampion) noteParts.push(`new champion vs ${championName(champion)}`);
            else if (decision.verdict === "revert") {
              noteParts.push(
                reverted
                  ? `auto-reverted to ${championName(champion)} (${short(revertSha)})`
                  : `regression vs ${championName(champion)}`,
              );
            } else if (pairwise.shortCircuited) {
              noteParts.push(`pixel-identical to ${championName(champion)} (0 judge calls)`);
            } else if (pairwise.orderFlip) {
              noteParts.push("order flip -> tie");
            } else {
              noteParts.push(`no gain vs ${championName(champion)}`);
            }
            if (revertError) noteParts.push(`auto-revert failed: ${firstLine(revertError)}`);

            result = {
              round: number,
              id: roundId,
              ...(config.version === 3 ? { mode: config.mode } : {}),
              at: new Date().toISOString(),
              sha: tree.commit,
              dirty: tree.dirty,
              hypothesis,
              structural: Boolean(values.structural),
              ...(isSimplify ? { simplify: true, simplifyStats } : {}),
              ...(config.version === 3 ? { simplifyDue } : {}),
              ...(referenceAssets.length ? { referenceAssets } : {}),
              stage: "judges",
              verdict: decision.verdict,
              pass: decision.pass,
              champion: { ...champion, promoted: decision.promoteChampion },
              gates,
              pairwise,
              jobChecks: markedChecks,
              settled,
              costUSD: cost,
              ...(restoreCmd ? { restoreCommand: restoreCmd } : {}),
              ...(reverted ? { reverted: true, revertSha } : {}),
              ...(revertError ? { revertError } : {}),
              note: noteParts.join("; "),
            };
          }
        }
      }
    }

    if (config.distill) {
      result = { ...result, ...distillFields };
    }

    writeJsonAtomic(join(run.dir, "rounds", `${roundId}.json`), result);
    const { pairwise: pw, jobChecks: jc, settled: _, ...restSummary } = result;
    appendJsonl(roundsPath(run), {
      ...restSummary,
      gates: {
        ok: gates.ok,
        physicsDefects: gates.physicsDefects,
        runtimeErrors: gates.runtimeErrors,
        captureErrors: gates.captureErrors,
        failures: gates.failures,
        totals: gates.totals,
      },
      pairwise: pw
        ? {
            judge: pw.judge,
            pairwiseVerdict: pw.pairwiseVerdict,
            orderFlip: pw.orderFlip,
            shortCircuited: Boolean(pw.shortCircuited),
            ...(pw.pass1Winner !== undefined ? { pass1Winner: pw.pass1Winner } : {}),
            ...(pw.pass2Winner !== undefined ? { pass2Winner: pw.pass2Winner } : {}),
            ...(typeof pw.candidatePassed === "number" ? { candidatePassed: pw.candidatePassed } : {}),
            ...(typeof pw.championPassed === "number" ? { championPassed: pw.championPassed } : {}),
            ...(typeof pw.totalChecks === "number" ? { totalChecks: pw.totalChecks } : {}),
            ...(typeof pw.calls === "number" ? { calls: pw.calls } : {}),
            ...(typeof pw.durationMs === "number" ? { durationMs: pw.durationMs } : {}),
            ...(pw.usage ? { usage: pw.usage } : {}),
            ...(pw.verbosityBias ? { verbosityBias: pw.verbosityBias } : {}),
          }
        : null,
    });
    appendDecisionRow(decisionPath(run), decisionRowFor(config, result), {
      columns: decisionColumnsFor(config),
    });

    if (config.hooks?.postRound) {
      await runPostRoundHook(config, run, result);
    }

    const pub = await refreshObservatory(config, run, { baseline, sync: values["no-sync"] ? false : "background" });

    printRound(result, config, run, values.json, pub);
    if (result.stage === "budget") return 3;
    if (result.stage === "error") return 2;
    return result.pass || result.champion?.promoted ? 0 : 1;
  } finally {
    unlock();
  }
}

async function tournamentCommand(config, values, { call = undefined } = {}) {
  if (!values.candidates) {
    throw new UsageError("tournament requires --candidates <ref1,ref2,...>");
  }
  const candidates = values.candidates.split(",").map((s) => s.trim()).filter(Boolean);
  const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : undefined;
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4)) {
    throw new UsageError("--concurrency must be an integer from 1 to 4");
  }
  const baselineArg = normalizeBaselineArg(values.baseline);
  const roundJudge = resolveRoundJudge(config, { structural: Boolean(values.structural), effort: values.effort });
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    const previous = rounds(run);
    const fullPrevious = fullRounds(run, previous);
    const champion = championOf(previous, run);
    const { baseline, baselineRound, baselineResultPath } = await baselineVersions(config, run, { log });
    const championData = loadChampionData(config, run, champion, baseline, baselineRound, baselineResultPath);

    const tIndex = previous.filter((r) => r.tournament).length + 1;
    const tournamentId = `tournament-${tIndex}`;
    const outcome = await runTournament({
      config,
      run,
      candidates,
      champion,
      championData,
      baseline,
      baselineRound,
      baselineResultPath,
      roundJudge,
      concurrency,
      history: fullPrevious,
      call,
      log,
      tournamentId,
    });

    const cols = decisionColumnsFor(config);
    let champCanonicalBytes = null;
    if (config.distill?.artifactPath) {
      const repo = await repoRoot(config.rootDir);
      const repoDistillArtifactPath = prefixRepoPath(repoPrefixFor(repo, config.rootDir), config.distill.artifactPath);
      champCanonicalBytes = championCanonicalBytes(config, {
        champion,
        fullPrevious,
        repo,
        repoDistillArtifactPath,
      });
    }
    const isBudgetStop = outcome.stage === "budget" || Boolean(outcome.budgetExceeded);
    const eliminatedRefs = new Set(
      (outcome.matches ?? []).flatMap((m) =>
        [m.left?.ref, m.right?.ref].filter((ref) => ref && ref !== m.winner?.ref),
      ),
    );
    for (const branch of outcome.branches) {
      const isWinner = !isBudgetStop && outcome.winner?.sha === branch.sha;
      const isEliminated = eliminatedRefs.has(branch.ref);
      const isBudgetBranch = isBudgetStop && branch.ok && !isEliminated;
      const verdict = !branch.ok
        ? (branch.verdict ?? "gate_fail")
        : isBudgetBranch
          ? "budget"
          : isWinner
            ? "keep"
            : "tie";
      const branchBytesDelta =
        typeof champCanonicalBytes === "number" &&
        typeof branch.distill?.canonicalBytes === "number" &&
        Number.isFinite(branch.distill.canonicalBytes)
          ? branch.distill.canonicalBytes - champCanonicalBytes
          : null;
      const row = {
        id: branch.branchId,
        hypothesis: `tournament branch ${branch.ref}`,
        commit: short(branch.sha),
        mode: config.mode,
        hard_gates: branch.ok ? "pass" : "fail",
        physics_defects: branch.gates?.physicsDefects ?? 0,
        job_checks_passed: "-",
        primary_metric: branch.primaryMetric?.name ?? "-",
        primary_before: championData.primaryMetric ? fmtMetric(championData.primaryMetric.value) : "-",
        primary_after: branch.primaryMetric ? fmtMetric(branch.primaryMetric.value) : "-",
        primary_delta:
          branch.primaryMetric && championData.primaryMetric
            ? `${branch.primaryMetric.value - championData.primaryMetric.value >= 0 ? "+" : ""}${fmtMetric(branch.primaryMetric.value - championData.primaryMetric.value)}`
            : "-",
        ...(config.distill ? { artifact_bytes_delta: formatArtifactBytesDelta(branchBytesDelta) } : {}),
        pairwise_verdict: isWinner ? "candidate" : isBudgetBranch || !branch.ok ? "skipped" : "eliminated",
        verdict,
        note: isWinner
          ? `tournament winner (${tournamentId})`
          : isBudgetBranch
            ? `budget exhausted: ${outcome.budgetReason ?? outcome.note ?? "run budget reached"}`
            : (branch.note ?? "eliminated in tournament"),
      };
      appendDecisionRow(decisionPath(run), row, { columns: cols });
    }
    writeJsonAtomic(join(run.dir, "rounds", `${tournamentId}.json`), outcome);

    if (values.json) {
      console.log(JSON.stringify(outcome, null, 2));
    } else {
      console.log(`Tournament ${tournamentId} (${config.mode}) · ${outcome.branches.length} branches · ${outcome.matches.length} bracket match(es)`);
      if (isBudgetStop) {
        console.log(`Budget exhausted: ${outcome.budgetReason ?? outcome.note ?? "run budget reached"}.`);
      } else if (outcome.promoted && outcome.winner) {
        console.log(`Winner beating Champion: ${outcome.winner.ref} (${short(outcome.winner.sha)})`);
        if (outcome.promoteCommand) console.log(`Promote with:\n  ${outcome.promoteCommand}`);
      } else {
        console.log(`No branch beat current Champion (${championName(champion)}).`);
      }
    }
    if (isBudgetStop) return 3;
    return outcome.promoted ? 0 : 1;
  } finally {
    unlock();
  }
}

function printRound(result, config, run, json, pub = null) {
  if (json) {
    const observatory = pub ? { reportFile: pub.reportFile, manifestFile: pub.manifestFile, indexFile: pub.indexFile, publicUrl: pub.publicUrl } : null;
    console.log(JSON.stringify({ ...result, scoreLine: scoreLine(result), ...(observatory ? { observatory } : {}) }, null, 2));
    return;
  }
  console.log(
    `Round ${result.round} (${result.id}) of run ${run.id} · ${short(result.sha)}${result.dirty ? " +dirty" : ""} · hypothesis: ${result.hypothesis}`,
  );
  printPhysics(result.gates, versionDir(run, result.id), config);
  if (result.stage === "gates") {
    console.log(
      config.version === 2
        ? "\nLayer 1 UX physics floor failed — 0 LLM judge calls spent. Fix the defects above and run again."
        : "\nLayer 0/1 gate failed — 0 LLM judge calls spent. Fix the defects above and run again.",
    );
  }
  if (result.distill) {
    const d = result.distill;
    const deltaStr =
      typeof result.artifact_bytes_delta === "number"
        ? ` (${result.artifact_bytes_delta >= 0 ? "+" : ""}${result.artifact_bytes_delta}B vs champion)`
        : "";
    console.log(
      `\nDistill (${d.artifactPath}): ${d.canonicalBytes ?? "-"}B canonical${deltaStr} · sha256=${d.sha256 ? d.sha256.slice(0, 12) : "-"} · reproducible=${d.reproducible ?? "n/a"}`,
    );
    for (const w of d.warnings ?? []) console.log(`  WARN ${w}`);
  }
  if (result.metric) {
    const m = result.metric;
    console.log(
      `\nMetric (${m.name}): ${fmtMetric(m.before)} -> ${fmtMetric(m.after)} (delta ${m.delta >= 0 ? "+" : ""}${fmtMetric(m.delta)}, gain ${m.gain >= 0 ? "+" : ""}${fmtMetric(m.gain)}, band ±${fmtMetric(m.noiseBand)}) -> ${result.verdict.toUpperCase()}`,
    );
  }
  if (result.pairwise) {
    const p = result.pairwise;
    if (p.shortCircuited) {
      console.log(`\nPairwise A/B (${p.judge}): TIE (pixel-identical to Champion — 0 judge calls spent)`);
    } else if (p.cases) {
      console.log(
        `\nText Pairwise A/B (${p.judge}): ${p.pairwiseVerdict.toUpperCase()} (cand=${p.candidateWins}, champ=${p.championWins}, tie=${p.ties}, cacheHits=${p.cacheHits})`,
      );
      if (p.verbosityBias?.warning) console.log(`  WARNING: ${p.verbosityBias.warning}`);
    } else {
      console.log(
        `\nPairwise A/B (${p.judge}): ${p.orderFlip ? "TIE (order flip)" : p.pairwiseVerdict.toUpperCase()} ` +
          `[Pass 1 A=champion/B=candidate -> ${p.pass1Winner}; Pass 2 A=candidate/B=champion -> ${p.pass2Winner}]` +
          (p.omittedShots?.length ? ` · omitted ${p.omittedShots.length} pixel-identical shot${p.omittedShots.length === 1 ? "" : "s"}` : ""),
      );
      if (p.passes?.[0]?.rationale) console.log(`  Pass 1 rationale: ${p.passes[0].rationale}`);
      if (p.passes?.[1]?.rationale) console.log(`  Pass 2 rationale: ${p.passes[1].rationale}`);
      const telemetry = [];
      if (typeof p.durationMs === "number") telemetry.push(formatDuration(p.durationMs));
      const usage = sumTokenUsage((p.passes ?? []).map((pass) => pass?.usage)) ?? p.usage;
      if (usage) telemetry.push(formatTokens(usage));
      const passTimes = (p.passes ?? [])
        .filter((pass) => typeof pass?.durationMs === "number")
        .map((pass) => `pass${pass.pass} ${formatDuration(pass.durationMs)}`)
        .join(", ");
      if (telemetry.length) {
        console.log(`  Judge telemetry: ${telemetry.join(" · ")}${passTimes ? ` (${passTimes})` : ""}`);
      }
    }
  }
  printJobChecks(result.jobChecks);
  if (result.champion?.promoted) {
    console.log(`\nChampion updated: ${result.id} (${short(result.sha)}) replaces ${championName(result.champion)}.`);
    if (result.simplifyDue) {
      console.log("Next: consider running a simplification pass with `climb round --simplify -m \"simplify champion\"`.");
    }
  } else if (result.verdict === "revert" || result.reverted || result.revertError || result.restoreCommand) {
    if (result.reverted) {
      const reasonWord = result.verdict === "revert" ? "regression" : result.verdict;
      console.log(`\nREVERTED: ${reasonWord} vs ${championName(result.champion)} was auto-reverted in commit ${short(result.revertSha)}.`);
    } else {
      if (result.revertError) {
        console.log(`\nAuto-revert skipped: ${result.revertError}`);
      }
      if (result.restoreCommand) {
        const reasonWord = result.verdict === "revert" ? "regression" : result.verdict;
        console.log(`\nREVERT: ${reasonWord} vs ${championName(result.champion)}. Restore Champion with:\n  ${result.restoreCommand}`);
      }
    }
  }
  if (result.stage === "budget") console.log(`\nBudget exhausted (${money(spent(run))} of ${money(config.budgetUsd.run)}).`);
  if (result.stage === "error") console.log(`\nRound failed (${result.error}).`);
  console.log(`\nCaptures: ${versionDir(run, result.id)}`);
  console.log(`Ledger: ${decisionPath(run)}`);
  if (pub) console.log(`Observatory: ${pub.publicUrl ?? pub.reportFile}`);
  const totals = ledgerTotals(run);
  const spendLine =
    spent(run) === 0 && (totals.calls > 0 || totals.uncachedInputTokens > 0)
      ? `${totals.calls} calls / ${shortTokenCount(totals.uncachedInputTokens)} uncached tok`
      : `Spent this round ${money(result.costUSD)}; run total ${money(spent(run))} of ${money(config.budgetUsd.run)}`;
  console.log(`${spendLine}.`);
  console.log(`\n${scoreLine(result)}`);
}

async function statusForConfig(config, values) {
  const run = findRun(config, values.run);
  if (!run) {
    return {
      name: config.name,
      config: config.file,
      mode: config.mode,
      run: null,
      status: "no_runs",
    };
  }
  const list = rounds(run);
  const fullList = fullRounds(run, list);
  const decisions = readDecisions(decisionPath(run));
  const champion = championOf(list, run);
  const spentUSD = spent(run);
  const totals = ledgerTotals(run);
  const plat = plateau(list, config.plateau?.stalledRounds ?? 2);
  const structural = structuralTried(list, plat.lastPromotedAt);
  const repo = await repoRoot(config.rootDir);
  const restore = champion.round === null ? null : restoreCommand(champion, config, repo);
  const judgeDurationMs = fullList.reduce(
    (sum, r) => sum + (typeof r.pairwise?.durationMs === "number" ? r.pairwise.durationMs : 0),
    0,
  );
  const hasJudgeTiming = fullList.some(
    (r) => typeof r.pairwise?.durationMs === "number" && !r.pairwise?.shortCircuited,
  );
  const judgeUsage = sumTokenUsage(
    fullList.map((r) => sumTokenUsage((r.pairwise?.passes ?? []).map((p) => p?.usage)) ?? r.pairwise?.usage),
  );
  const lastPromoted = [...fullList].reverse().find((r) => r.champion?.promoted);
  return {
    name: config.name,
    config: config.file,
    mode: config.mode,
    run: run.id,
    baseline: run.baseline,
    judge: judgeKey(config.judge),
    spentUSD,
    budgetUSD: config.budgetUsd.run,
    quotaTotals: totals,
    ...(hasJudgeTiming ? { judgeDurationMs } : {}),
    ...(judgeUsage ? { judgeUsage } : {}),
    champion: { ...champion, restore },
    passed: list.some((r) => r.pass && !r.dirty),
    simplifyDue: Boolean(lastPromoted?.simplifyDue),
    plateau: plat,
    structural,
    decisionFile: decisionPath(run),
    decisions,
    rounds: list.map((r) => ({ ...r, scoreLine: scoreLine(r) })),
  };
}

async function statusCommand(config, values) {
  if (values.effort !== undefined) throw new UsageError("--effort is only supported with `round`, `tournament`, and `verify-judge`");
  if (values.compact) throw new UsageError("--compact is only supported with `report`");
  const run = existingRun(config, values);
  const status = await statusForConfig(config, { ...values, run: run.id });
  if (values.json) {
    console.log(JSON.stringify(status, null, 2));
    return 0;
  }
  const judgeStats = [];
  if (typeof status.judgeDurationMs === "number") judgeStats.push(`judge ${formatDuration(status.judgeDurationMs)}`);
  if (status.judgeUsage) judgeStats.push(formatTokens(status.judgeUsage));
  console.log(
    `Run ${status.run} · baseline ${short(status.baseline.sha)} · judge ${status.judge} · spent ${money(status.spentUSD)} of ${money(status.budgetUSD)}` +
      (judgeStats.length ? ` · ${judgeStats.join(" · ")}` : ""),
  );
  console.log(
    status.champion.round === null
      ? "Champion: baseline (main). No round has promoted yet."
      : `Champion: round ${status.champion.round} (${short(status.champion.sha)}). Restore if HEAD differs:\n  ${status.champion.restore}`,
  );
  if (status.decisions.length) {
    const cols = Object.keys(status.decisions[0]);
    console.log(`\n| ${cols.join(" | ")} |\n|${cols.map(() => "---").join("|")}|`);
    for (const d of status.decisions) {
      console.log(`| ${cols.map((c) => d[c] ?? "").join(" | ")} |`);
    }
  } else {
    console.log("No rounds yet.");
  }
  if (status.simplifyDue) {
    console.log("\nSimplification due: run `climb round --simplify -m \"simplify champion\"` to compress the Champion.");
  }
  if (status.plateau.plateau && !status.passed) {
    if (status.structural && !status.structural.followed) {
      console.log(`\nPlateau: structural round ${status.structural.round} has no follow-up fix round yet. Fix its failing job checks on a new commit.`);
    } else if (status.structural) {
      console.log(`\nPlateau: structural round ${status.structural.round} and its follow-up did not promote a new Champion. Stop climbing and hand over the Champion.`);
    } else {
      console.log("\nPlateau: last 2 judged rounds did not promote a Champion. Try an unrestricted `--structural` round or `climb tournament --candidates <r1,r2,...>`.");
    }
  }
  return 0;
}

async function statusAllCommand(values) {
  const files = discoverConfigs(process.cwd());
  if (!files.length) {
    if (values.json) console.log(JSON.stringify({ configs: [] }, null, 2));
    else console.log("No climb.json, climb.<target>.json, or ui-climb.json configs found in this directory.");
    return 0;
  }
  const results = [];
  for (const file of files) {
    const cfg = loadConfig(file);
    results.push(await statusForConfig(cfg, values));
  }
  if (values.json) {
    console.log(JSON.stringify({ configs: results }, null, 2));
    return 0;
  }
  for (const item of results) {
    if (!item.run) {
      console.log(`${item.name} (${item.mode}) · ${item.config} · no runs yet`);
    } else {
      console.log(
        `${item.name} (${item.mode}) · run ${item.run} · rounds=${item.rounds.length} · champion=${item.champion.round === null ? "baseline" : `round-${item.champion.round}`} (${short(item.champion.sha)})${item.passed ? " · PASSED" : ""}`,
      );
    }
  }
  return 0;
}

async function reportCommand(config, values) {
  if (values.effort !== undefined) throw new UsageError("--effort is only supported with `round`, `tournament`, and `verify-judge`");
  const run = existingRun(config, values);
  const list = fullRounds(run);
  const decisions = readDecisions(decisionPath(run));
  const champion = championOf(list, run);
  const versions = loadRunVersions(run, list);
  const out = values.out || join(run.dir, "report.html");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    renderReport({
      config,
      run,
      rounds: list,
      decisions,
      spentUSD: spent(run),
      versions,
      champion,
      mode: "inline",
      championsOnly: Boolean(values["champions-only"]),
      compact: Boolean(values.compact),
    }),
    "utf8",
  );
  console.log(out);
  return 0;
}

async function publishTsvCommand(values) {
  if (!values.project || !values.run || !values.kind || !values.tsv) {
    throw new UsageError("publish-tsv requires --project <name> --run <id> --kind <eval|bench|game> --tsv <path>");
  }
  const res = await publishTsvRun({
    project: values.project,
    runId: values.run,
    kind: values.kind,
    tsvPath: values.tsv,
    direction: values.direction ?? "higher",
    title: values.title ?? null,
    status: values.status ?? null,
    metricCol: values.metric ?? null,
    sync: !values["no-sync"],
    log,
  });
  if (values.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(res.publicUrl ? `${res.reportFile}\n${res.publicUrl}` : res.reportFile);
  }
  return 0;
}

export async function run(argv, { alias = "climb", call = undefined } = {}) {
  const usage = alias === "ui" ? UI_USAGE : CLIMB_USAGE;
  if (argv[0] === "post-round") {
    return runPostRoundCli(argv.slice(1));
  }
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }));
  } catch (error) {
    console.error(`${error.message}\n\n${usage}`);
    return 2;
  }
  const [command, ...extra] = positionals;
  if (values.help || !command) {
    console.log(usage);
    return values.help ? 0 : 2;
  }
  if (extra.length) {
    console.error(`Unexpected argument: ${extra.join(" ")}\n\n${usage}`);
    return 2;
  }

  warnLegacyStateEnv(process.env, log);

  if (command === "publish-tsv") {
    try {
      return await publishTsvCommand(values);
    } catch (error) {
      if (error instanceof HubError || error instanceof UsageError) {
        console.error(error.message);
        return 2;
      }
      throw error;
    }
  }
  if (command === "status" && values.all) {
    try {
      return await statusAllCommand(values);
    } catch (error) {
      if (error instanceof ConfigError || error instanceof RunError || error instanceof UsageError) {
        console.error(error.message);
        return 2;
      }
      throw error;
    }
  }

  const handlers = {
    capture: captureCommand,
    distill: distillCommand,
    round: (cfg, vals) => roundCommand(cfg, vals, { call }),
    tournament: (cfg, vals) => tournamentCommand(cfg, vals, { call }),
    "verify-judge": (cfg, vals) => verifyJudgeCommand(cfg, vals, { call }),
    status: statusCommand,
    report: reportCommand,
  };
  const handler = handlers[command];
  if (!handler) {
    console.error(`Unknown ${alias} subcommand: ${command}\n\n${usage}`);
    return 2;
  }
  try {
    const configPath = values.config ?? resolveDefaultConfigPath(process.cwd(), { preferUi: alias === "ui" });
    const config = loadConfig(configPath, command === "capture" && values.only !== undefined ? { only: values.only } : {});
    warnIfRawShaBaseline(config);
    return await handler(config, values);
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof CaptureError ||
      error instanceof AdapterError ||
      error instanceof DistillError ||
      error instanceof RunError ||
      error instanceof UsageError ||
      error instanceof JudgeFailedError ||
      error instanceof HubError ||
      error instanceof TournamentError
    ) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}
