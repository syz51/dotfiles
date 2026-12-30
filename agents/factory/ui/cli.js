// UI Hill-Climb v2 CLI:
//   capture       $0 screenshots + multi-step journey filmstrips + UX physics floor check
//   round         Layer 1 UX physics floor -> Layer 3 binary jobChecks + 2-pass swapped A/B
//                 -> decision.tsv + Champion tracking + auto-revert on regression
//   verify-judge  Optional lightweight judge schema & symmetry sanity check
//   status        Champion, decision.tsv summary, spending, plateau & --structural advice
//   report        Self-contained HTML filmstrip comparison report
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { runProcess } from "../../tests/lib/process.js";
import { appendJsonl, writeJsonAtomic } from "../lib/state.js";
import { CaptureError, commitSubject, repoRoot, resolveRev, runChecks, treeState } from "./capture.js";
import { ConfigError, EFFORTS, isRawCommitSha, loadConfig, selectCaptureTargets } from "./config.js";
import {
  decideRound,
  formatDuration,
  formatTokens,
  JudgeFailedError,
  judgeKey,
  money,
  runSwappedPairwise,
  sumTokenUsage,
} from "./council.js";
import { evaluateGates } from "./gates.js";
import { HubError, publishTsvRun, publishUiRun } from "./hub.js";
import { appendDecisionRow, jobLedger, markJobChecks, readDecisions, sanitizeTsv, settledFixes } from "./ledger.js";
import { renderReport } from "./report.js";
import {
  baselineVersions,
  candidateShots,
  capturedShots,
  decisionPath,
  findRun,
  fullRounds,
  lockRun,
  openRun,
  record,
  roundShots,
  rounds,
  roundsPath,
  RunError,
  spent,
  versionDir,
  withSource,
} from "./run.js";

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js ui <subcommand> [options]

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
  --effort LEVEL      round, verify-judge: override judge effort (low|medium|high|xhigh|max)
  --allow-dirty       round: judge uncommitted changes (never replaces Champion / no auto-revert)
  --no-auto-revert    round: print revert command on regression instead of applying it
  --out PATH          report: output HTML path (default <runDir>/report.html)
  --champions-only    report: embed only Baseline + Champion-promoting rounds (skips physics_fail/revert clutter and redundant step frames)
  --compact           report: omit redundant individual step frames when composited journey filmstrips are embedded
  --project NAME      publish-tsv: project name
  --kind eval|bench   publish-tsv: climb kind ("eval" or "bench")
  --tsv PATH          publish-tsv: path to decision.tsv
  --title TEXT        publish-tsv: custom report title
  --status STATUS     publish-tsv: override live status (running|ready|plateaued)
  --metric COL        publish-tsv: primary numeric metric column to plot first
  --no-sync           capture, round, publish-tsv: skip incremental rsync to configured hub target
  --json              status, round, verify-judge, publish-tsv: print JSON

Exit codes: 0 pass/ok, 1 fail/regression/tie, 2 usage/setup/judge error, 3 budget spent.`;

class UsageError extends Error {}

const OPTIONS = {
  config: { type: "string", default: "ui-climb.json" },
  run: { type: "string" },
  "new-run": { type: "boolean", default: false },
  baseline: { type: "string" },
  "skip-baseline": { type: "boolean", default: false },
  only: { type: "string" },
  rev: { type: "string" },
  checks: { type: "boolean", default: false },
  hypothesis: { type: "string", short: "m" },
  structural: { type: "boolean", default: false },
  effort: { type: "string" },
  "allow-dirty": { type: "boolean", default: false },
  "no-auto-revert": { type: "boolean", default: false },
  out: { type: "string" },
  "champions-only": { type: "boolean", default: false },
  compact: { type: "boolean", default: false },
  project: { type: "string" },
  kind: { type: "string" },
  tsv: { type: "string" },
  title: { type: "string" },
  status: { type: "string" },
  metric: { type: "string" },
  "no-sync": { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

const log = (message) => console.error(message);
const short = (sha) => sha.slice(0, 12);
const firstLine = (text) => String(text ?? "").split("\n")[0].replace(/:$/, "").slice(0, 120);

export function championOf(list, run) {
  let champion = { round: null, sha: run.baseline.sha };
  for (const round of list) {
    if (round.champion?.promoted) champion = { round: round.round, sha: round.sha };
  }
  return champion;
}

// Extracts known Champion binary jobCheck pass/fail outcomes from prior judged rounds so
// pixel-identical screen-scoped checks can be carried forward without re-judging unchanged PNGs.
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
  // Champion is baseline: walk judged rounds compared against baseline newest-first,
  // skipping unjudged short-circuited placeholders and preserving citations across carried-forward rounds.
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
      `Warning: ${config.file} pins raw 40-char commit SHA "${config.baseline}" in "baseline". Raw SHAs become dangling after squash-merge; keep "baseline": "origin/main" in ui-climb.json and pass --baseline <ref> on the CLI instead.`,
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

// Non-destructive auto-revert commit back to Champion while keeping tracked ui-climb.json
// & ui-brief.md. Re-verifies clean HEAD against expectedCommit before touching the working
// tree or index, and rolls back cleanly to HEAD if any step fails.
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

  // Only restore preserved files present in HEAD (gitignored or external config/brief files are omitted).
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

export function scoreLine(round) {
  const parts = [`score: round ${round.round} ${round.verdict}`];
  parts.push(`physics=${round.gates?.physicsDefects ?? 0}`);
  if (round.pairwise) {
    const p = round.pairwise;
    parts.push(`jobs=${p.candidatePassed}/${p.totalChecks}`);
    parts.push(`pairwise=${p.orderFlip ? "tie(flip)" : p.pairwiseVerdict}`);
  } else if (round.stage === "gates") {
    parts.push(`gates: ${firstLine(round.gates?.failures?.[0])}`);
  }
  if (round.champion?.promoted) parts.push("new champion");
  else if (round.verdict === "revert") parts.push(round.reverted ? `auto-reverted to ${championName(round.champion)}` : `champion ${championName(round.champion)}`);
  if (round.structural) parts.push("structural");
  if (round.stage === "budget") parts.push("budget spent");
  if (round.stage === "error") parts.push(`error: ${firstLine(round.error)}`);
  parts.push(money(round.costUSD), `${short(round.sha)}${round.dirty ? "+dirty" : ""}`);
  return parts.join(" · ");
}

// Plateau: last 2 judged rounds did not promote a new champion (and did not pass).
export function plateau(list) {
  const judged = list.filter((r) => r.pairwise);
  if (judged.length < 2) return { plateau: false, judged: judged.length, lastPromotedAt: null };
  let lastPromotedAt = null;
  for (const r of judged) if (r.champion?.promoted) lastPromotedAt = r.round;
  const recent = judged.slice(-2);
  const stuck = recent.every((r) => !r.champion?.promoted && !r.pass);
  return { plateau: stuck, judged: judged.length, lastPromotedAt };
}

export function structuralTried(list, lastPromotedAt) {
  const since = lastPromotedAt ?? -Infinity;
  const structural = list.findLast((r) => r.pairwise && r.structural && r.round > since);
  if (!structural) return null;
  return {
    round: structural.round,
    followed: list.some((r) => r.pairwise && r.round > structural.round && r.sha !== structural.sha),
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
    const isNative = config?.driver === "native";
    console.log(isNative ? `  Capture log: ${join(dir, "capture.log")}` : `  App server log: ${join(dir, "server.log")}`);
  }
}

function existingRun(config, values) {
  const run = findRun(config, values.run);
  if (!run) throw new RunError(`no runs yet for ${config.name}: run \`ui capture\` or \`ui round\` first`);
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
  const list = fullRounds(run);
  const decisions = readDecisions(decisionPath(run));
  const champion = championOf(list, run);
  const versions = loadRunVersions(run, list, baseline);
  return publishUiRun({
    config,
    run,
    rounds: list,
    decisions,
    spentUSD: spent(run),
    versions,
    champion,
    preview,
    decisionFile: decisionPath(run),
    sync,
    log: logger,
  });
}

async function captureCommand(config, values) {
  if (values.effort !== undefined) throw new UsageError("--effort is only supported with `ui round` and `ui verify-judge`");
  if (values.compact) throw new UsageError("--compact is only supported with `ui report`");
  const baselineArg = normalizeBaselineArg(values.baseline);
  const onlyTargets = values.only !== undefined ? selectCaptureTargets(config, values.only) : null;
  const skipBaseline = Boolean(values["skip-baseline"]) || Boolean(onlyTargets);
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    let baseline = [];
    if (skipBaseline) {
      const existing = capturedShots(run, "baseline") ?? [];
      if (onlyTargets) {
        const selectedIds = new Set(onlyTargets.map((t) => t.id));
        baseline = existing.filter((shot) => selectedIds.has(shot.id));
      } else {
        baseline = existing;
      }
    } else {
      ({ baseline } = await baselineVersions(config, run, { log }));
    }
    const stampStr = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
    const name = `${onlyTargets ? "only" : "preview"}-${stampStr}`;
    const source = values.rev ? { sha: await resolveRev(config.rootDir, values.rev) } : { root: config.rootDir };
    log(
      `Capturing ${onlyTargets ? `${onlyTargets.length} target${onlyTargets.length === 1 ? "" : "s"} (--only ${values.only}) of ` : ""}${values.rev ? short(source.sha) : "the working tree"} ($0)…`,
    );
    const { shots, checks } = await withSource(config, source, async (root) => ({
      checks: values.checks ? await runChecks(config, root) : null,
      shots: await candidateShots(config, run, name, root, onlyTargets ? { targets: onlyTargets } : {}),
    }));
    const gates = evaluateGates({ checks, candidate: shots, baseline });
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
  write(
    `Judge verify (${payload.judge}): pairwise=${payload.orderFlip ? "tie(flip)" : payload.pairwiseVerdict}` +
      ` (pass1=${payload.pass1Winner}, pass2=${payload.pass2Winner}) · jobChecks=${payload.candidatePassed}/${payload.totalChecks} · ${money(payload.costUSD)}` +
      (telemetry.length ? ` · ${telemetry.join(" · ")}` : ""),
  );
  printJobChecks(payload.jobChecks, write);
  if (payload.resultFile) write(`\nResult: ${payload.resultFile}`);
  if (!payload.ok) {
    write(`Warning: ${payload.warning || "judge did not call identical baseline copies a tie across swapped passes."}`);
  }
}

async function verifyJudgeCommand(config, values) {
  if (values.compact) throw new UsageError("--compact is only supported with `ui report`");
  const baselineArg = normalizeBaselineArg(values.baseline);
  const judge = resolveRoundJudge(config, { structural: Boolean(values.structural), effort: values.effort });
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    const need = 2 * config.budgetUsd.call;
    if (spent(run) + need > config.budgetUsd.run) {
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              run: run.id,
              stage: "budget",
              ok: false,
              neededUSD: need,
              remainingUSD: config.budgetUsd.run - spent(run),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`Budget check: verify-judge needs up to ${money(need)}; ${money(config.budgetUsd.run - spent(run))} left.`);
      }
      return 3;
    }
    const { baseline } = await baselineVersions(config, run, { log });
    log(`Verifying judge ${judgeKey(judge)} on a baseline-vs-baseline swapped pair…`);
    let cost = 0;
    const version = { key: "baseline", shots: baseline };
    const result = await runSwappedPairwise({
      judge,
      championVersion: version,
      candidateVersion: version,
      config,
      budgetUsd: config.budgetUsd.call,
      shortCircuit: false,
      room: () => config.budgetUsd.run - spent(run),
      spend: (usd) => {
        cost += usd;
        record(run, `verify-judge ${judgeKey(judge)}`, usd);
      },
    });
    const ok = result.pairwiseVerdict === "tie";
    const resultFile = join(run.dir, "verify-judge.json");
    const payload = {
      run: run.id,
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

async function roundCommand(config, values) {
  if (values.only !== undefined) throw new UsageError("--only is only supported with `ui capture`");
  if (values["skip-baseline"]) throw new UsageError("--skip-baseline is only supported with `ui capture`");
  if (values.compact) throw new UsageError("--compact is only supported with `ui report`");
  const baselineArg = normalizeBaselineArg(values.baseline);
  const roundJudge = resolveRoundJudge(config, { structural: Boolean(values.structural), effort: values.effort });
  const run = await openRun(config, { id: values.run, fresh: values["new-run"], baseline: baselineArg });
  const unlock = lockRun(run);
  try {
    const tree = await treeState(config.rootDir);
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
    const settled = settledFixes(entries);

    const { baseline } = await baselineVersions(config, run, { log });
    log(`Round ${number}: Layer 1 checks & capture of ${short(tree.commit)}${tree.dirty ? " +dirty" : ""} ($0)…`);
    // When HEAD is clean and non-sparse, prepareRevision reuses config.rootDir directly without
    // git archive; re-verify treeState afterwards so mutations during checks/capture never taint
    // a clean round or get overwritten by auto-revert.
    const { checks, shots } = await withSource(config, tree.dirty ? { root: config.rootDir } : { sha: tree.commit }, async (root) => {
      const checks = await runChecks(config, root);
      return { checks, shots: checks.ok ? await candidateShots(config, run, roundId, root) : [] };
    });
    if (!tree.dirty) await verifyCleanTree(config.rootDir, tree.commit);
    const gates = evaluateGates({ checks, candidate: shots, baseline });
    const repo = await repoRoot(config.rootDir);

    let result;
    if (!gates.ok) {
      // Layer 1 refusal: zero LLM judge calls when deterministic checks or UX physics defects > 0.
      result = {
        round: number,
        id: roundId,
        at: new Date().toISOString(),
        sha: tree.commit,
        dirty: tree.dirty,
        hypothesis,
        structural: Boolean(values.structural),
        stage: "gates",
        verdict: "physics_fail",
        pass: false,
        champion: { ...champion, promoted: false },
        gates,
        pairwise: null,
        jobChecks: [],
        costUSD: 0,
        note: `gates: ${firstLine(gates.failures[0])}`,
      };
    } else {
      const need = 2 * config.budgetUsd.call;
      const exceedsRound = need > config.budgetUsd.round;
      const exceedsRun = spent(run) + need > config.budgetUsd.run;
      if (exceedsRound || exceedsRun) {
        result = {
          round: number,
          id: roundId,
          at: new Date().toISOString(),
          sha: tree.commit,
          dirty: tree.dirty,
          hypothesis,
          structural: Boolean(values.structural),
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
            : `budget spent (${money(spent(run))} of ${money(config.budgetUsd.run)})`,
        };
      } else {
        const champShots = champion.round === null ? baseline : roundShots(config, run, champion.round);
        if (!champShots)
          throw new RunError(`champion round ${champion.round} has no complete captures in ${versionDir(run, `round-${champion.round}`)}`);

        log(`Round ${number}: Layer 3 2-pass swapped pairwise A/B + binary jobChecks (${judgeKey(roundJudge)})…`);
        let cost = 0;
        let pairwise = null;
        let stage = "judges";
        let error = null;
        try {
          pairwise = await runSwappedPairwise({
            judge: roundJudge,
            championVersion: { key: "champion", shots: champShots },
            candidateVersion: { key: "candidate", shots },
            config,
            budgetUsd: config.budgetUsd.call,
            room: () => Math.min(config.budgetUsd.round - cost, config.budgetUsd.run - spent(run)),
            spend: (usd) => {
              cost += usd;
              record(run, `${roundId} ${judgeKey(roundJudge)}`, usd);
            },
            settled,
            championJobChecks,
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
            at: new Date().toISOString(),
            sha: tree.commit,
            dirty: tree.dirty,
            hypothesis,
            structural: Boolean(values.structural),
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
          });
          const markedChecks = markJobChecks(pairwise.jobChecks, entries);
          const restoreCmd = decision.verdict === "revert" ? restoreCommand(champion, config, repo) : null;
          let reverted = false;
          let revertSha = null;
          let revertError = null;
          if (decision.verdict === "revert" && !values["no-auto-revert"] && !tree.dirty && champion.sha !== tree.commit) {
            const applied = await applyAutoRevert(champion, config, repo, { expectedCommit: tree.commit });
            if (applied.ok) {
              reverted = !applied.unchanged;
              revertSha = applied.sha;
            } else {
              revertError = applied.error;
            }
          }

          const noteParts = [];
          if (values.structural) noteParts.push("structural");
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
            at: new Date().toISOString(),
            sha: tree.commit,
            dirty: tree.dirty,
            hypothesis,
            structural: Boolean(values.structural),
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

    writeJsonAtomic(join(run.dir, "rounds", `${roundId}.json`), result);
    const { pairwise: pw, jobChecks: jc, settled: _, ...restSummary } = result;
    appendJsonl(roundsPath(run), {
      ...restSummary,
      gates: { ok: gates.ok, physicsDefects: gates.physicsDefects, runtimeErrors: gates.runtimeErrors, captureErrors: gates.captureErrors, failures: gates.failures, totals: gates.totals },
      pairwise: pw
        ? {
            judge: pw.judge,
            pairwiseVerdict: pw.pairwiseVerdict,
            orderFlip: pw.orderFlip,
            shortCircuited: Boolean(pw.shortCircuited),
            pass1Winner: pw.pass1Winner,
            pass2Winner: pw.pass2Winner,
            candidatePassed: pw.candidatePassed,
            championPassed: pw.championPassed,
            totalChecks: pw.totalChecks,
            ...(typeof pw.durationMs === "number" ? { durationMs: pw.durationMs } : {}),
            ...(pw.usage ? { usage: pw.usage } : {}),
          }
        : null,
    });
    appendDecisionRow(decisionPath(run), {
      id: result.id,
      hypothesis: result.hypothesis,
      commit: `${short(result.sha)}${result.dirty ? "+dirty" : ""}`,
      physics_defects: result.gates.physicsDefects,
      job_checks_passed: result.pairwise ? `${result.pairwise.candidatePassed}/${result.pairwise.totalChecks}` : "-",
      pairwise_verdict: result.pairwise ? (result.pairwise.orderFlip ? "tie(flip)" : result.pairwise.pairwiseVerdict) : "skipped",
      verdict: result.verdict,
      note: result.note,
    });

    const pub = await refreshObservatory(config, run, { baseline, sync: values["no-sync"] ? false : "background" });

    printRound(result, config, run, values.json, pub);
    if (result.stage === "budget") return 3;
    if (result.stage === "error") return 2;
    return result.pass ? 0 : 1;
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
    console.log("\nLayer 1 UX physics floor failed — 0 LLM judge calls spent. Fix the defects above and run again.");
  }
  if (result.pairwise) {
    const p = result.pairwise;
    if (p.shortCircuited) {
      console.log(`\nPairwise A/B (${p.judge}): TIE (pixel-identical to Champion — 0 judge calls spent)`);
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
  } else if (result.verdict === "revert") {
    if (result.reverted) {
      console.log(`\nREVERTED: regression vs ${championName(result.champion)} was auto-reverted in commit ${short(result.revertSha)}.`);
    } else {
      if (result.revertError) {
        console.log(`\nAuto-revert skipped: ${result.revertError}`);
      }
      console.log(`\nREVERT: regression vs ${championName(result.champion)}. Restore Champion with:\n  ${result.restoreCommand}`);
    }
  }
  if (result.stage === "budget") console.log(`\nBudget exhausted (${money(spent(run))} of ${money(config.budgetUsd.run)}).`);
  if (result.stage === "error") console.log(`\nJudge failed (${result.error}). Re-run this round.`);
  console.log(`\nCaptures: ${versionDir(run, result.id)}`);
  console.log(`Ledger: ${decisionPath(run)}`);
  if (pub) console.log(`Observatory: ${pub.publicUrl ?? pub.reportFile}`);
  console.log(`Spent this round ${money(result.costUSD)}; run total ${money(spent(run))} of ${money(config.budgetUsd.run)}.`);
  console.log(`\n${scoreLine(result)}`);
}

async function statusCommand(config, values) {
  if (values.effort !== undefined) throw new UsageError("--effort is only supported with `ui round` and `ui verify-judge`");
  if (values.compact) throw new UsageError("--compact is only supported with `ui report`");
  const run = existingRun(config, values);
  const list = rounds(run);
  const fullList = fullRounds(run, list);
  const decisions = readDecisions(decisionPath(run));
  const champion = championOf(list, run);
  const spentUSD = spent(run);
  const plat = plateau(list);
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
  const status = {
    run: run.id,
    baseline: run.baseline,
    judge: judgeKey(config.judge),
    spentUSD,
    budgetUSD: config.budgetUsd.run,
    ...(hasJudgeTiming ? { judgeDurationMs } : {}),
    ...(judgeUsage ? { judgeUsage } : {}),
    champion: { ...champion, restore },
    passed: list.some((r) => r.pass && !r.dirty),
    plateau: plat,
    structural,
    decisionFile: decisionPath(run),
    decisions,
    rounds: list.map((r) => ({ ...r, scoreLine: scoreLine(r) })),
  };
  if (values.json) {
    console.log(JSON.stringify(status, null, 2));
    return 0;
  }
  const judgeStats = [];
  if (hasJudgeTiming) judgeStats.push(`judge ${formatDuration(judgeDurationMs)}`);
  if (judgeUsage) judgeStats.push(formatTokens(judgeUsage));
  console.log(
    `Run ${run.id} · baseline ${short(run.baseline.sha)} · judge ${status.judge} · spent ${money(spentUSD)} of ${money(config.budgetUsd.run)}` +
      (judgeStats.length ? ` · ${judgeStats.join(" · ")}` : ""),
  );
  console.log(
    champion.round === null
      ? "Champion: baseline (main). No round has promoted yet."
      : `Champion: round ${champion.round} (${short(champion.sha)}). Restore if HEAD differs:\n  ${restore}`,
  );
  if (decisions.length) {
    console.log("\n| id | hypothesis | commit | physics | jobs | pairwise | verdict | note |\n|---|---|---|---|---|---|---|---|");
    for (const d of decisions) {
      console.log(`| ${d.id} | ${d.hypothesis} | ${d.commit} | ${d.physics_defects} | ${d.job_checks_passed} | ${d.pairwise_verdict} | ${d.verdict} | ${d.note} |`);
    }
  } else {
    console.log("No rounds yet.");
  }
  if (plat.plateau && !status.passed) {
    if (structural && !structural.followed) {
      console.log(`\nPlateau: structural round ${structural.round} has no follow-up fix round yet. Fix its failing job checks on a new commit.`);
    } else if (structural) {
      console.log(`\nPlateau: structural round ${structural.round} and its follow-up did not promote a new Champion. Stop climbing and hand over the Champion.`);
    } else {
      console.log("\nPlateau: last 2 judged rounds did not promote a Champion. Try an unrestricted `--structural` round rethinking layout/visual system against ui-brief.md.");
    }
  }
  return 0;
}

async function reportCommand(config, values) {
  if (values.effort !== undefined) throw new UsageError("--effort is only supported with `ui round` and `ui verify-judge`");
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
    throw new UsageError("publish-tsv requires --project <name> --run <id> --kind <eval|bench> --tsv <path>");
  }
  const res = await publishTsvRun({
    project: values.project,
    runId: values.run,
    kind: values.kind,
    tsvPath: values.tsv,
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

export async function run(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const [command, ...extra] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  if (extra.length) {
    console.error(`Unexpected argument: ${extra.join(" ")}\n\n${USAGE}`);
    return 2;
  }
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
  const handlers = {
    capture: captureCommand,
    round: roundCommand,
    "verify-judge": verifyJudgeCommand,
    status: statusCommand,
    report: reportCommand,
  };
  const handler = handlers[command];
  if (!handler) {
    console.error(`Unknown ui subcommand: ${command}\n\n${USAGE}`);
    return 2;
  }
  try {
    const config = loadConfig(values.config, command === "capture" && values.only !== undefined ? { only: values.only } : {});
    warnIfRawShaBaseline(config);
    return await handler(config, values);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof CaptureError || error instanceof RunError || error instanceof UsageError || error instanceof JudgeFailedError || error instanceof HubError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}
