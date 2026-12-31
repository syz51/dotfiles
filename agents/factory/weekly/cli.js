// weekly: the factory loop in one run (metrics, audit, scoring, the work board, the feedback
// loop, the review of main, proposals) with a summary report, and the LaunchAgent that runs it every week on this Mac.
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { hostId } from "../lib/host.js";
import { agentStatus, installAgent, plistPath, plistText, schedulerPlatform, storageLaunchdEnv, toolPath, uninstallAgent } from "../lib/launchd.js";
import { localSnapshotFile, publishHostSnapshot, snapshotDest, syncRemoteSnapshots } from "../lib/snapshots.js";
import { acquireLock, readJsonl, stateDir, statePath, stateReadPath, writeJsonAtomic } from "../lib/state.js";
import { formatSystemdUnits, installSystemdTimer, servicePath, serviceUnitText, storageSystemdEnv, systemdTimerStatus, systemdToolPath, timerPath, timerUnitText, uninstallSystemdTimer } from "../lib/systemd.js";
const apiStateDir = (env = process.env) =>
  env.API_FIRST_STATE || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "claude-api");
import { summaryLines as boardLines } from "../board/cli.js";
import { summaryLines as evolveLines } from "../evolve/cli.js";
import { dotfilesSkills, skillCommits, weeklySkillLines, weeklySkillReport } from "../metrics/skills.js";
import { summaryLines as reviewLines } from "../review/cli.js";
import { detectorDimensions } from "../scoring/rubric.js";
import { run as runScore } from "../scoring/score.js";

const safeRealpath = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

// CLAUDE_FACTORY_WEEKLY_CLI replaces the factory CLI the steps run (tests use a fake).
export const DEFAULT_CLI = safeRealpath(resolve(import.meta.dir, "..", "cli.js"));
const cli = () => process.env.CLAUDE_FACTORY_WEEKLY_CLI || DEFAULT_CLI;
export const LABEL = "com.syz51.factory.weekly";
export const SNAPSHOT_LABEL = "com.syz51.factory.snapshot";
export const SYSTEMD_WEEKLY_UNIT = "factory-weekly";
export const SYSTEMD_SNAPSHOT_UNIT = "factory-snapshot";
const STEP_TIMEOUT = 45 * 60 * 1000;
// Proposals run up to three sessions of 15 minutes, each followed by its tests (a cold
// agent-board build among them), so they get longer.
const PROPOSE_TIMEOUT = 150 * 60 * 1000;
// The review of main runs a review and a verify session of up to 40 and 20 minutes per
// repository, one repository after another.
const REVIEW_TIMEOUT = 150 * 60 * 1000;
const TIMEOUTS = { propose: PROPOSE_TIMEOUT, review: REVIEW_TIMEOUT };

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js weekly <run|snapshot|install|uninstall|snapshot-install|snapshot-uninstall|status> [options]

  run        Sync remote host snapshots, run metrics, audit, scoring, the board review,
             the feedback loop report, the review of main and proposals once and write a summary
    --no-pr            Dry-run proposals (no push, no PR) and file no review or compilation tasks
    --score-usd N      Total judge budget for scoring (default 4)
    --sample N         Sessions to judge (default 8)
    --dest DEST        storagectl destination for host snapshots (default sai:factory/snapshots)
    --no-sync          Skip pulling remote host snapshots before running
    --notify           Post a macOS notification when done
  snapshot   Export a compact summary snapshot of this host's recent metrics and scores
             (no raw transcripts) and upload it via storagectl
    --days N           Window of session summaries in days (default 14)
    --score-sample N   Local sessions to judge before exporting (default 0: detectors only)
    --no-score         Skip running local scoring before exporting
    --dest DEST        storagectl destination (default sai:factory/snapshots)
    --no-upload        Write the local snapshot file only; do not run storagectl
    --out PATH         Write snapshot to PATH instead of state/snapshots/<host>.json
  install    Write and load the weekly job (macOS LaunchAgent / Linux systemd --user timer, Mondays 13:30)
    --print            Print the plist or systemd unit files instead of installing them
  uninstall  Unload and remove the weekly LaunchAgent or systemd user timer
  snapshot-install
             Write and load the daily host snapshot job (macOS LaunchAgent / Linux systemd --user timer)
    --print            Print the plist or systemd unit files instead of installing them
    --days N           Window of session summaries in days (default 14)
    --dest DEST        storagectl destination for host snapshots (default sai:factory/snapshots)
  snapshot-uninstall
             Unload and remove the host snapshot LaunchAgent or systemd user timer
  status     Show whether the LaunchAgent or systemd user timers are active and the latest summary`;

// The steps of one run: [name, argv for cli.js, how to read its result]. The board step
// writes the snapshot the proposals read.
export function steps({ pr = true, scoreUsd = "4", sample = "8", boardSnapshot = join(stateDir(), "board-snapshot.json") } = {}) {
  const detectors = detectorDimensions().flatMap((dimension) => ["--dimension", dimension.id]);
  return [
    ["metrics", ["metrics", "--days", "7", "--json"], "json"],
    ["audit", ["audit", "--json", "--fail-on", "medium"], "json"],
    ["score", ["score", "--sample", sample, "--max-total-usd", scoreUsd], "text"],
    ["board", ["board", "--days", "7", "--json", "--out", boardSnapshot], "json"],
    ["evolve", ["evolve", "--days", "7", "--evaluate", ...(pr ? [] : ["--dry-run"]), "--json"], "json"],
    // The last week of main per board repository; confirmed findings become board proposals.
    ["review", ["review", "--json", ...(pr ? [] : ["--dry-run"])], "json"],
    // Judge verdicts are not yet calibrated, so only detector dimensions and the board can
    // open PRs.
    ["propose", ["propose", ...detectors, "--board-snapshot", boardSnapshot, ...(pr ? [] : ["--dry-run"])], "text"],
  ];
}

const tail = (text, lines = 15) => text.trim().split("\n").slice(-lines).join("\n");
const usd = (value) => (typeof value === "number" ? `$${value.toFixed(2)}` : "n/a");
const pct = (value) => (typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "n/a");

// Headline lines for a step's parsed output.
function highlights(name, output) {
  if (name === "metrics") {
    const c = output.current;
    const hostEntries = Object.entries(c.hosts ?? {});
    return [
      `Sessions: ${c.sessions} (${c.origin?.agent?.sessions ?? 0} launched by an agent); cost ${usd(c.cost.totalUSD)}`,
      ...(hostEntries.length ? [`Hosts: ${hostEntries.map(([host, row]) => `${host} (${row.sessions} sessions, ${usd(row.costUSD)})`).join(", ")}`] : []),
      `Merged PRs: ${c.prs.merged ?? "n/a"}; cost per merged PR ${usd(c.prs.costPerMergedUSD)} (its sessions), ${usd(c.prs.spendPerMergedUSD)} (all spend)`,
      `Correction rate (heuristic): ${pct(c.corrections.rate)}; tool error rate ${pct(c.toolErrors.main.rate)}; 429s ${c.apiErrors["429"] ?? 0}`,
    ];
  }
  if (name === "audit") {
    const open = output.findings.filter((finding) => !finding.accepted && finding.severity !== "info");
    const counts = ["high", "medium", "low"].map((severity) => `${open.filter((finding) => finding.severity === severity).length} ${severity}`);
    return [`Unaccepted findings: ${counts.join(", ")}`, ...open.filter((finding) => finding.severity === "high").map((finding) => `- ${finding.title}`)];
  }
  if (name === "board") return boardLines(output);
  if (name === "evolve") return evolveLines(output);
  if (name === "review") return reviewLines(output);
  return [];
}

// One step as a child process, so a crash in one does not stop the others.
// Returns { step, parsed } where parsed is the JSON output for json steps (kept in memory only).
async function runStep([name, argv, kind], env) {
  const started = Date.now();
  try {
    const result = await runProcess([process.execPath, cli(), ...argv], { env, timeout: TIMEOUTS[name] ?? STEP_TIMEOUT });
    const step = { name, code: result.code, durationMs: Date.now() - started, stderr: tail(result.stderr, 8) };
    let parsed = null;
    if (kind === "json") {
      try {
        parsed = JSON.parse(result.stdout);
        step.highlights = highlights(name, parsed);
      } catch (error) {
        step.error = `unreadable output: ${error.message}`;
      }
    } else step.output = tail(result.stdout);
    return { step, parsed };
  } catch (error) {
    return { step: { name, code: null, durationMs: Date.now() - started, error: error.message, stderr: tail(error.stderr ?? "", 8) }, parsed: null };
  }
}

// A step failed when it crashed or exited nonzero, except audit, whose exit 1 means it
// ran and found unaccepted findings at or above medium: that needs attention instead.
export const needsAttention = (step) => step.name === "audit" && step.code === 1 && step.error === undefined;
export const failed = (step) => step.error !== undefined || step.code === null || (step.code !== 0 && !needsAttention(step));
const stepStatus = (step) => (failed(step) ? "FAILED" : needsAttention(step) ? "ATTENTION" : "ok");

// Which billing the API-first wrapper chose for the week's print-mode calls (its
// decisions.jsonl), and the API runs the API refused, so a fallback to the subscription is
// seen.
export function billingSummary(path, since) {
  if (!existsSync(path)) return null;
  const recent = readJsonl(path).filter((entry) => Date.parse(entry.at) >= since);
  const of = (mode) => recent.filter((entry) => entry.mode === mode);
  const [fallbacks, refusals] = [of("subscription"), of("refused")];
  return { api: of("api").length, subscription: fallbacks.length, refused: refusals.length, lastFallback: fallbacks.at(-1) ?? null, lastRefusal: refusals.at(-1) ?? null };
}

function renderSummary(run) {
  const lines = [`# Factory weekly run, ${run.startedAt.slice(0, 10)}`, "", `Started ${run.startedAt}, finished ${run.finishedAt}.`, ""];
  if (run.sync && (run.sync.hosts.length || run.sync.scoresAdded || run.sync.errors.length)) {
    lines.push("## Multi-host sync", "");
    lines.push(`- Remote snapshots (${run.sync.dest}): ${run.sync.hosts.length ? run.sync.hosts.join(", ") : "none"} (${run.sync.downloaded.length} downloaded this run); merged ${run.sync.scoresAdded} new score records (${run.sync.scoresSkipped} already present).`);
    for (const error of run.sync.errors) lines.push(`- Sync warning: ${error}`);
    lines.push("");
  }
  if (run.billingError) lines.push("## Billing (last 7 days)", "", `- Unavailable: ${run.billingError}`, "");
  else if (run.billing) {
    const { api, subscription, refused, lastFallback, lastRefusal } = run.billing;
    lines.push("## Billing (last 7 days)", "", `- Print-mode calls through claude-api: ${api} started on the API, ${subscription} on the subscription.`);
    // Runs the API refused together are recorded once.
    if (lastRefusal) lines.push(`- Refusals of API runs recorded: ${refused}; the latest ${lastRefusal.at}: ${String(lastRefusal.reason ?? "no reason").replace(/\.$/, "")}.`);
    if (lastFallback) {
      const reason = String(lastFallback.reason ?? "no reason").replace(/\.$/, "");
      const advice = { exhausted: " Top up API credit that Claude Code can spend to move back.", invalid: " Replace the API key to move back." }[reason.split(/[ :]/)[0]] ?? "";
      lines.push(`- Latest fallback ${lastFallback.at}: ${reason}.${advice}`);
    }
    lines.push("");
  }
  for (const step of run.steps) {
    lines.push(`## ${step.name}: ${stepStatus(step)} (exit ${step.code ?? "none"}, ${Math.round(step.durationMs / 1000)} s)`, "");
    for (const line of step.highlights ?? []) lines.push(line.startsWith("- ") ? line : `- ${line}`);
    if (step.output) lines.push("```", step.output, "```");
    if (step.error) lines.push(`Error: ${step.error}`);
    if (failed(step) && step.stderr) lines.push("```", step.stderr, "```");
    lines.push("");
  }
  if (run.skillsError) lines.push("## Dotfiles skills (last 7 days)", "", `- Unavailable: ${run.skillsError}`, "");
  else if (run.skills) lines.push("## Dotfiles skills (last 7 days)", "", ...weeklySkillLines(run.skills), "");
  return lines.join("\n");
}


function errorSummary(run, path) {
  const problems = run.steps.filter((step) => failed(step) || needsAttention(step));
  if (!problems.length) return "";
  const failures = problems.filter(failed).map((step) => step.name);
  const attention = problems.filter(needsAttention).map((step) => step.name);
  const headline = [
    failures.length && `Failed: ${failures.join(", ")}`,
    attention.length && `Needs attention: ${attention.join(", ")}`,
  ].filter(Boolean).join("; ");
  const lines = [`[${run.finishedAt}] Factory weekly run: ${headline} (report: ${path})`];
  for (const step of problems) {
    lines.push(`  - ${step.name}: ${stepStatus(step)} (exit ${step.code ?? "none"}, ${Math.round(step.durationMs / 1000)} s)`);
    if (step.error) lines.push(`    error: ${step.error}`);
    for (const line of step.highlights ?? []) lines.push(`    ${line.replace(/^- /, "")}`);
    if (step.stderr) {
      for (const line of step.stderr.split("\n").filter((l) => l.trim()).slice(-5)) lines.push(`    ${line}`);
    }
    if (step.output) {
      for (const line of step.output.split("\n").filter((l) => l.trim()).slice(-5)) lines.push(`    ${line}`);
    }
  }
  return lines.join("\n");
}


// The steps' environment: no variables of a parent agent session, but the factory's own
// settings, CLAUDE_CONFIG_DIR and T3CODE_HOME, so the steps read the same setup as this run.
export function stepEnv(base = process.env) {
  const kept = Object.entries(base).filter(([name]) => /^(?:CLAUDE_FACTORY_\w+|CLAUDE_CONFIG_DIR|T3CODE_HOME)$/.test(name));
  return { ...childEnv(base), ...Object.fromEntries(kept) };
}

async function notify(title, message) {
  if (process.platform !== "darwin") return;
  const quote = (text) => `"${text.replace(/["\\]/g, "\\$&")}"`;
  // The report is already written, so a failed notification is logged, not fatal.
  try {
    const shown = await runProcess(["osascript", "-e", `display notification ${quote(message)} with title ${quote(title)}`], { timeout: 10_000 });
    if (shown.code !== 0) console.error(`Notification failed (exit ${shown.code}): ${shown.stderr.trim()}`);
  } catch (error) {
    console.error(`Notification failed: ${error.message}`);
  }
}

export async function runWeekly({ pr = true, scoreUsd, sample, dest, sync = true, notifyDone = false, env = stepEnv() } = {}) {
  const lock = statePath("weekly.lock");
  if (!acquireLock(lock)) {
    console.error("Another weekly run is in progress.");
    return 3;
  }
  try {
    const run = { startedAt: new Date().toISOString(), steps: [] };
    if (sync && env.CLAUDE_FACTORY_SNAPSHOT_SYNC !== "off") {
      try {
        run.sync = await syncRemoteSnapshots({ dest: dest ?? snapshotDest(env), env: { ...process.env, ...env } });
      } catch (error) {
        run.sync = { ok: false, dest: dest ?? snapshotDest(env), downloaded: [], hosts: [], scoresAdded: 0, scoresSkipped: 0, errors: [error.message] };
      }
    }
    const stateEnv = {};
    if (process.env.AGENT_FACTORY_STATE && !env.AGENT_FACTORY_STATE) stateEnv.AGENT_FACTORY_STATE = process.env.AGENT_FACTORY_STATE;
    else if (process.env.CLAUDE_FACTORY_STATE && !env.AGENT_FACTORY_STATE && !env.CLAUDE_FACTORY_STATE) stateEnv.CLAUDE_FACTORY_STATE = process.env.CLAUDE_FACTORY_STATE;
    const parsedByStep = {};
    for (const spec of steps({ pr, scoreUsd, sample })) {
      const { step, parsed } = await runStep(spec, { ...env, ...stateEnv });
      run.steps.push(step);
      if (parsed !== null) parsedByStep[step.name] = parsed;
    }
    run.finishedAt = new Date().toISOString();
    const untilMs = Date.parse(run.startedAt);
    const sinceMs = untilMs - 7 * 86_400_000;
    // Optional: a damaged billing log must not cost the report.
    try {
      run.billing = billingSummary(join(apiStateDir(env), "decisions.jsonl"), sinceMs);
    } catch (error) {
      run.billingError = error.message;
    }
    // Per-skill summary for dotfiles-owned skills: reuses metrics' transcript loads and
    // evolve's feedback records, plus git commits touching agents/skills in the window.
    try {
      const skills = dotfilesSkills();
      const { bySkill, error: commitsError } = await skillCommits({ since: sinceMs, until: untilMs, skills, env });
      run.skills = weeklySkillReport({ metrics: parsedByStep.metrics ?? null, evolve: parsedByStep.evolve ?? null, commits: bySkill, commitsError, skills });
    } catch (error) {
      run.skillsError = error.message;
    }
    const path = statePath("reports", `weekly-${run.startedAt.slice(0, 10)}.md`);
    writeFileSync(path, renderSummary(run));
    writeJsonAtomic(statePath("weekly-last.json"), { ...run, summary: path });
    const failures = run.steps.filter(failed).map((step) => step.name);
    const attention = run.steps.filter(needsAttention).map((step) => step.name);
    console.log(path);
    const message = [failures.length && `Failed: ${failures.join(", ")}`, attention.length && `Needs attention: ${attention.join(", ")}`].filter(Boolean).join("; ");
    if (message) console.error(errorSummary(run, path));
    if (notifyDone) await notify("Factory weekly run", message || "Report ready");
    return failures.length || attention.length ? 1 : 0;
  } finally {
    rmSync(lock, { force: true });
  }
}

// The LaunchAgent: Mondays at 13:30.
// launchd runs a missed calendar job once when the Mac wakes.
export function plist({ bun = process.execPath, cli = DEFAULT_CLI, path = process.env.PATH, home = homedir(), env = storageLaunchdEnv(), logs = stateDir() } = {}) {
  return plistText({ label: LABEL, args: [bun, cli, "weekly", "run", "--notify"], schedule: { weekday: 1, hour: 13, minute: 30 }, path, home, env, logs, logName: "weekly" });
}

// Daily LaunchAgent for host snapshot export/upload on macOS.
export function snapshotPlist({ bun = process.execPath, cli = DEFAULT_CLI, path = process.env.PATH, home = homedir(), env = storageLaunchdEnv(), logs = stateDir(), args = ["weekly", "snapshot", "--score-sample", "0"] } = {}) {
  return plistText({ label: SNAPSHOT_LABEL, args: [bun, cli, ...args], schedule: { hour: 4, minute: 0 }, path, home, env, logs, logName: "snapshot" });
}

// Linux systemd --user service + timer units for the weekly run (Mondays 13:30).
export function weeklySystemdUnits({ bun = process.execPath, cli = DEFAULT_CLI, path = process.env.PATH, home = process.env.HOME || homedir(), env = storageSystemdEnv(), logs = stateDir() } = {}) {
  return {
    service: serviceUnitText({
      description: "Factory weekly run",
      args: [bun, cli, "weekly", "run"],
      path,
      home,
      env,
      logs,
      logName: "weekly",
    }),
    timer: timerUnitText({
      description: "Run factory weekly report Mondays at 13:30",
      unit: SYSTEMD_WEEKLY_UNIT,
      schedule: { weekday: 1, hour: 13, minute: 30 },
      persistent: true,
    }),
  };
}

// Linux systemd --user service + timer units for daily host snapshot sync.
export function snapshotSystemdUnits({ bun = process.execPath, cli = DEFAULT_CLI, path = process.env.PATH, home = process.env.HOME || homedir(), env = storageSystemdEnv(), logs = stateDir(), args = ["weekly", "snapshot", "--score-sample", "0"] } = {}) {
  return {
    service: serviceUnitText({
      description: "Factory host snapshot export and upload",
      args: [bun, cli, ...args],
      path,
      home,
      env,
      logs,
      logName: "snapshot",
    }),
    timer: timerUnitText({
      description: "Export and upload factory host snapshot daily",
      unit: SYSTEMD_SNAPSHOT_UNIT,
      schedule: { onCalendar: "*-*-* 04:00:00" },
      randomizedDelaySec: "5m",
      persistent: true,
    }),
  };
}

async function install({ print }) {
  const platform = schedulerPlatform();
  // cargo only tests agent-board proposals; lab evaluates lessons; storagectl + rclone sync remote host snapshots.
  const tools = { required: ["agy-run", "git", "gh", "uv"], optional: ["cargo", "lab", "storagectl", "rclone"], purpose: "the weekly run" };
  if (platform === "darwin") {
    const text = plist({ path: await toolPath(tools) });
    if (print) {
      console.log(text);
      return 0;
    }
    const code = await installAgent(LABEL, text, { logs: stateDir() });
    if (!code) console.log(`Installed ${plistPath(LABEL)}; runs Mondays at 13:30. Remove with: weekly uninstall`);
    return code;
  }
  if (platform === "linux") {
    const units = weeklySystemdUnits({ path: await systemdToolPath(tools) });
    if (print) {
      console.log(formatSystemdUnits(SYSTEMD_WEEKLY_UNIT, units));
      return 0;
    }
    const code = await installSystemdTimer(SYSTEMD_WEEKLY_UNIT, { ...units, logs: stateDir() });
    if (!code) console.log(`Installed ${timerPath(SYSTEMD_WEEKLY_UNIT)}; runs Mondays at 13:30. Remove with: weekly uninstall`);
    return code;
  }
  console.error(`Unsupported platform for scheduled timers: ${platform}`);
  return 1;
}

async function snapshotInstall({ print, days, dest }) {
  const platform = schedulerPlatform();
  const args = ["weekly", "snapshot", "--score-sample", "0"];
  if (days !== undefined && days !== 14) args.push("--days", String(days));
  if (dest) args.push("--dest", dest);
  const tools = { required: ["storagectl"], optional: ["rclone", "git"], purpose: "host snapshot sync" };
  if (platform === "darwin") {
    const text = snapshotPlist({ path: await toolPath(tools), args });
    if (print) {
      console.log(text);
      return 0;
    }
    const code = await installAgent(SNAPSHOT_LABEL, text, { logs: stateDir() });
    if (!code) console.log(`Installed ${plistPath(SNAPSHOT_LABEL)}; runs daily at 04:00. Remove with: weekly snapshot-uninstall`);
    return code;
  }
  if (platform === "linux") {
    const units = snapshotSystemdUnits({ path: await systemdToolPath(tools), args });
    if (print) {
      console.log(formatSystemdUnits(SYSTEMD_SNAPSHOT_UNIT, units));
      return 0;
    }
    const code = await installSystemdTimer(SYSTEMD_SNAPSHOT_UNIT, { ...units, logs: stateDir() });
    if (!code) console.log(`Installed ${timerPath(SYSTEMD_SNAPSHOT_UNIT)}; runs daily at 04:00. Remove with: weekly snapshot-uninstall`);
    return code;
  }
  console.error(`Unsupported platform for scheduled timers: ${platform}`);
  return 1;
}

const singleLineDetail = (error) => String(error?.message ?? error ?? "").replace(/\s+/g, " ").trim() || "unknown error";

export async function runSnapshot({ days = 14, scoreSample = 0, runScoring = true, dest = snapshotDest(), upload = true, out } = {}) {
  if (runScoring) {
    try {
      const scoreCode = await runScore(["--days", String(days), "--sample", String(scoreSample)]);
      if (scoreCode !== 0) console.error(`Local scoring exited ${scoreCode}; exporting available score records anyway.`);
    } catch (error) {
      console.error(`Local scoring failed (${singleLineDetail(error)}); exporting available score records anyway.`);
    }
  }
  let published;
  try {
    published = await publishHostSnapshot({ host: hostId(), days, dest, upload, out });
  } catch (error) {
    console.error(`Snapshot failed: ${singleLineDetail(error)}`);
    return 1;
  }
  const { file, target, snapshot } = published;
  console.log(`Snapshot for ${snapshot.host}: ${snapshot.sessions.length} sessions, ${snapshot.scores.length} scores -> ${file}${target ? ` (uploaded to ${target})` : ""}`);
  return 0;
}

async function uninstall() {
  const platform = schedulerPlatform();
  if (platform === "darwin") {
    await uninstallAgent(LABEL);
    console.log(`Removed ${plistPath(LABEL)}`);
    return 0;
  }
  if (platform === "linux") {
    await uninstallSystemdTimer(SYSTEMD_WEEKLY_UNIT);
    console.log(`Removed ${timerPath(SYSTEMD_WEEKLY_UNIT)} and ${servicePath(SYSTEMD_WEEKLY_UNIT)}`);
    return 0;
  }
  console.error(`Unsupported platform for scheduled timers: ${platform}`);
  return 1;
}

async function snapshotUninstall() {
  const platform = schedulerPlatform();
  if (platform === "darwin") {
    await uninstallAgent(SNAPSHOT_LABEL);
    console.log(`Removed ${plistPath(SNAPSHOT_LABEL)}`);
    return 0;
  }
  if (platform === "linux") {
    await uninstallSystemdTimer(SYSTEMD_SNAPSHOT_UNIT);
    console.log(`Removed ${timerPath(SYSTEMD_SNAPSHOT_UNIT)} and ${servicePath(SYSTEMD_SNAPSHOT_UNIT)}`);
    return 0;
  }
  console.error(`Unsupported platform for scheduled timers: ${platform}`);
  return 1;
}

async function status() {
  const platform = schedulerPlatform();
  if (platform === "darwin") {
    console.log(await agentStatus(LABEL));
    if (existsSync(plistPath(SNAPSHOT_LABEL))) console.log(`Snapshot ${await agentStatus(SNAPSHOT_LABEL)}`);
  } else if (platform === "linux") {
    console.log(`Weekly ${await systemdTimerStatus(SYSTEMD_WEEKLY_UNIT)}`);
    console.log(`Snapshot ${await systemdTimerStatus(SYSTEMD_SNAPSHOT_UNIT)}`);
  } else {
    console.log(`Scheduler: unsupported platform (${platform})`);
  }
  const last = stateReadPath(["weekly-last.json"]);
  if (existsSync(last)) {
    const run = JSON.parse(readFileSync(last, "utf8"));
    console.log(`Last run: ${run.startedAt}; summary ${run.summary}; failed steps: ${run.steps.filter(failed).map((step) => step.name).join(", ") || "none"}; needs attention: ${run.steps.filter(needsAttention).map((step) => step.name).join(", ") || "none"}`);
  } else console.log("Last run: none");
  const snapFile = localSnapshotFile(hostId());
  if (existsSync(snapFile)) {
    const mtime = new Date(statSync(snapFile).mtimeMs).toISOString();
    console.log(`Local snapshot: ${snapFile} (updated ${mtime})`);
  }
  return 0;
}

export async function run(argv) {
  const [command, ...rest] = argv;
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        "no-pr": { type: "boolean", default: false },
        "score-usd": { type: "string", default: "4" },
        sample: { type: "string", default: "8" },
        days: { type: "string", default: "14" },
        "score-sample": { type: "string", default: "0" },
        "no-score": { type: "boolean", default: false },
        dest: { type: "string" },
        "no-sync": { type: "boolean", default: false },
        "no-upload": { type: "boolean", default: false },
        out: { type: "string" },
        notify: { type: "boolean", default: false },
        print: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  for (const name of ["score-usd", "sample", "days"])
    if (!(Number(values[name]) > 0)) {
      console.error(`--${name} must be a positive number`);
      return 2;
    }
  const scoreSample = Number(values["score-sample"]);
  if (!Number.isInteger(scoreSample) || scoreSample < 0) {
    console.error("--score-sample must be a non-negative integer");
    return 2;
  }
  switch (command) {
    case "run":
      return runWeekly({ pr: !values["no-pr"], scoreUsd: values["score-usd"], sample: values.sample, dest: values.dest, sync: !values["no-sync"], notifyDone: values.notify });
    case "snapshot":
      return runSnapshot({ days: Number(values.days), scoreSample, runScoring: !values["no-score"], dest: values.dest ?? snapshotDest(), upload: !values["no-upload"], out: values.out });
    case "install":
      return install({ print: values.print });
    case "uninstall":
      return uninstall();
    case "snapshot-install":
      return snapshotInstall({ print: values.print, days: Number(values.days), dest: values.dest });
    case "snapshot-uninstall":
      return snapshotUninstall();
    case "status":
      return status();
    default:
      console.error(`Unknown weekly command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

// Exposed for tests.
export const internal = { renderSummary, errorSummary, highlights, acquireLock };
