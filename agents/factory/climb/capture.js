// Captures versions of a UI or prepares revisions for custom adapters:
// - Prepares a source (the working tree, clean-head-reuse for clean non-sparse HEAD,
//   or a git revision extracted with git archive + setup[])
// - Serves web apps on a free port and captures single-shot screens & multi-step journeys
//   (composited into clean filmstrips) with Layer 1 UX physics checks (including optional minFontPx)
// - Runs pre-flight boundaryGuard (immutablePaths + scriptFromBase from origin/<base>)
// - Computes diff complexity stats for --simplify shrinkage verification
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { childEnv, descendants, runProcess } from "../../tests/lib/process.js";
import { extractCommit } from "../bench/cases.js";
import {
  aggregateJourneyChecks,
  escRestoreCheckExpression,
  evaluateScrollStability,
  focusProbeInitExpression,
  focusRingCheckExpression,
  MIN_MOBILE_TAP_PX,
  pageChecksExpression,
} from "./checks.js";
import { NARROW_WIDTH, STEP_FLAGS } from "./config.js";
import { compositeFilmstrip } from "./filmstrip.js";
import { globToRegExp, hasGlobWildcard } from "./glob.js";
import { captureNative } from "./native-capture.js";

const FETCH_TIMEOUT_MS = 10_000;

const LOCAL_BROWSE = join(import.meta.dir, "..", "..", "skills", "headless-browser", "scripts", "browse.ts");
const CONFIG_BROWSE = join(homedir(), ".config", "agents", "skills", "headless-browser", "scripts", "browse.ts");
const SETUP_SCRIPT = join(import.meta.dir, "..", "..", "skills", "headless-browser", "scripts", "setup.sh");

export function BROWSE() {
  if (process.env.CLAUDE_FACTORY_BROWSE) return process.env.CLAUDE_FACTORY_BROWSE;
  if (existsSync(LOCAL_BROWSE)) return LOCAL_BROWSE;
  if (existsSync(CONFIG_BROWSE)) return CONFIG_BROWSE;
  return LOCAL_BROWSE;
}

export class CaptureError extends Error {}

const tail = (value, size = 1500) => (value.length > size ? `…${value.slice(-size)}` : value);

async function git(cwd, args) {
  const result = await runProcess(["git", "-C", cwd, ...args], { cwd, env: process.env, timeout: 60_000 });
  if (result.code !== 0) throw new CaptureError(`git ${args.join(" ")} failed: ${tail(result.stderr.trim())}`);
  return result.stdout.trim();
}

export async function repoRoot(dir) {
  return git(dir, ["rev-parse", "--show-toplevel"]);
}

export function repoPrefixFor(repo, rootDir) {
  if (!repo || !rootDir) return "";
  const realRepo = existsSync(repo) ? realpathSync(repo) : repo;
  const realRoot = existsSync(rootDir) ? realpathSync(rootDir) : rootDir;
  const rel = relative(realRepo, realRoot).replaceAll("\\", "/").replace(/\/+$/, "");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../")) return "";
  return rel;
}

export function prefixRepoPath(prefix, relPath) {
  if (!relPath) return relPath;
  const clean = relPath.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return prefix ? `${prefix}/${clean}` : clean;
}

function stripRepoPrefix(prefix, repoRelPath) {
  if (!prefix) return null;
  const norm = String(repoRelPath ?? "").replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  const head = `${prefix}/`;
  return norm.startsWith(head) ? norm.slice(head.length) : null;
}

export async function resolveRev(dir, rev) {
  return git(dir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).catch(() => {
    throw new CaptureError(`${rev} is not a commit in ${dir}: fetch it, or set "baseline" in the config to a ref that exists`);
  });
}

export async function commitSubject(dir, rev = "HEAD") {
  return git(dir, ["log", "-1", "--format=%s", rev]).catch(() => "");
}

export async function treeState(dir) {
  const [commit, status] = await Promise.all([
    git(dir, ["rev-parse", "HEAD"]),
    git(dir, ["status", "--porcelain", "--untracked-files=normal"]),
  ]);
  return { commit, dirty: status.length > 0 };
}

export function stepEnv(config, root) {
  return {
    ...childEnv(process.env),
    ...(config?.adapter?.env ?? {}),
    ...(config?.capture?.env ?? {}),
    ...(root ? { UI_CLIMB_ROOT: root, CLIMB_ROOT: root } : {}),
    ...(config?.rootDir ? { UI_CLIMB_SOURCE_ROOT: config.rootDir, CLIMB_SOURCE_ROOT: config.rootDir } : {}),
  };
}

async function runSteps(commands, cwd, what, { env = childEnv(process.env), timeout = 900_000 } = {}) {
  const results = [];
  for (const argv of commands) {
    const started = Date.now();
    const result = await runProcess(argv, { cwd, env, timeout }).catch((error) => ({
      code: null,
      stdout: "",
      stderr: error.message,
    }));
    results.push({ argv, code: result.code, ms: Date.now() - started, output: tail(`${result.stdout}\n${result.stderr}`.trim()) });
    if (result.code !== 0)
      return { ok: false, results, failed: `${what} \`${argv.join(" ")}\` exited ${result.code ?? "without finishing"}` };
  }
  return { ok: true, results };
}

function expandArgvSourceRoot(argv, sourceRoot) {
  if (!sourceRoot) return argv;
  return argv.map((part) => part.replaceAll("{sourceRoot}", () => sourceRoot));
}

function expandSourceRoot(commands, sourceRoot) {
  if (!sourceRoot) return commands;
  return commands.map((argv) => expandArgvSourceRoot(argv, sourceRoot));
}

export const runSetup = (config, root) =>
  runSteps(expandSourceRoot(config.setup ?? [], config?.rootDir), root, "setup", { env: stepEnv(config, root) });
export const runChecks = (config, root = config.rootDir) =>
  runSteps(expandSourceRoot(config.checks ?? [], config?.rootDir), root, "check", { env: stepEnv(config, root) });

export function matchImmutablePath(changedPath, pattern) {
  const norm = String(changedPath ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  const pat = String(pattern ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!norm || !pat) return false;
  if (pat.endsWith("/")) {
    if (hasGlobWildcard(pat)) {
      const trimmed = pat.replace(/\/+$/, "");
      if (!trimmed) return false;
      const dirRe = new RegExp(`${globToRegExp(trimmed, { path: true }).source.slice(0, -1)}/.*$`);
      return dirRe.test(norm);
    }
    return norm.startsWith(pat);
  }
  if (hasGlobWildcard(pat)) {
    return globToRegExp(pat, { path: true }).test(norm);
  }
  return norm === pat || norm.startsWith(`${pat}/`);
}

// Pre-flight boundary guard: enforces immutablePaths against <baselineSha>...HEAD (plus working
// tree when dirty) and optionally runs `git show <baselineRef>:<scriptFromBase> | bash`.
export async function runBoundaryGuard(config, root, baselineSha, baselineRev, { dirty = false, headRef = "HEAD" } = {}) {
  const guard = config?.boundaryGuard;
  if (!guard || (!guard.immutablePaths?.length && !guard.scriptFromBase)) {
    return { ok: true, violations: [] };
  }
  const repo = await repoRoot(root);
  const prefix = repoPrefixFor(repo, root);
  const violations = [];

  if (guard.immutablePaths?.length) {
    const changed = new Set();
    const addPaths = (output) => {
      for (const line of output.split("\n").map((l) => l.trim()).filter(Boolean)) changed.add(line);
    };
    try {
      addPaths(await git(repo, ["diff", "--name-only", `${baselineSha}...${headRef}`]));
    } catch (err) {
      violations.push(`boundaryGuard failed to inspect committed changes (${baselineSha}...${headRef}): ${err.message}`);
    }
    if (dirty && headRef === "HEAD") {
      try {
        addPaths(await git(repo, ["diff", "--name-only", baselineSha]));
      } catch (err) {
        violations.push(`boundaryGuard failed to inspect working-tree changes (${baselineSha}): ${err.message}`);
      }
      try {
        addPaths(await git(repo, ["ls-files", "--others", "--exclude-standard"]));
      } catch (err) {
        violations.push(`boundaryGuard failed to inspect untracked files: ${err.message}`);
      }
    }
    for (const filePath of [...changed].sort()) {
      const subPath = stripRepoPrefix(prefix, filePath);
      for (const pat of guard.immutablePaths) {
        if ((subPath && matchImmutablePath(subPath, pat)) || matchImmutablePath(filePath, pat)) {
          violations.push(`immutable path modified: ${filePath} (matches ${pat})`);
          break;
        }
      }
    }
  }

  if (guard.scriptFromBase) {
    const prefixedScript = prefixRepoPath(prefix, guard.scriptFromBase);
    const fallbackScript = prefixRepoPath("", guard.scriptFromBase);
    const primaryShowRes = await runProcess(["git", "-C", repo, "show", `${baselineSha}:${prefixedScript}`], {
      cwd: repo,
      env: process.env,
      timeout: 30_000,
    });
    let showRes = primaryShowRes;
    if (showRes.code !== 0 && prefix && prefixedScript !== fallbackScript) {
      showRes = await runProcess(["git", "-C", repo, "show", `${baselineSha}:${fallbackScript}`], {
        cwd: repo,
        env: process.env,
        timeout: 30_000,
      });
    }
    if (showRes.code !== 0) {
      const checkedDetail =
        prefix && prefixedScript !== fallbackScript ? ` (checked ${prefixedScript} and ${fallbackScript})` : "";
      violations.push(
        `scriptFromBase ${guard.scriptFromBase} not found at ${baselineRev} (${baselineSha.slice(0, 12)})${checkedDetail}: ${tail(primaryShowRes.stderr.trim())}`,
      );
    } else {
      const script = showRes.stdout;
      const runRes = await runProcess(["bash", "-s"], {
        cwd: root,
        env: {
          ...stepEnv(config, root),
          CLIMB_BASE_SHA: baselineSha,
          CLIMB_BASE_REV: baselineRev,
          CLIMB_HEAD_REF: headRef,
        },
        input: script,
        timeout: 120_000,
      }).catch((err) => ({ code: null, stdout: "", stderr: err.message }));
      if (runRes.code !== 0) {
        violations.push(
          `scriptFromBase ${guard.scriptFromBase} exited ${runRes.code ?? "without finishing"}: ${tail(`${runRes.stdout}\n${runRes.stderr}`.trim())}`,
        );
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

// Reads raw bytes of a file at a git revision, or returns null if absent at that rev.
export function gitShowBuffer(repo, rev, relPath) {
  if (!relPath) return null;
  const gitPath = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const res = Bun.spawnSync(["git", "-C", repo, "show", `${rev}:${gitPath}`], {
    cwd: repo,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) return null;
  return Buffer.from(res.stdout);
}

// Computes diff line insertions/deletions between Champion SHA and HEAD for `--simplify` verification.
// Optional `excludePaths` computes `codeNetLoc` excluding artifact/manifest files so whitespace-only
// formatting changes to JSON artifacts cannot mask code growth or game LOC reduction.
export async function diffComplexityStats(repo, baseSha, headRef = "HEAD", { excludePaths = [] } = {}) {
  const numstat = await git(repo, ["diff", "--numstat", `${baseSha}..${headRef}`]);
  const excluded = new Set(excludePaths.filter(Boolean).map((p) => p.replaceAll("\\", "/").replace(/^\.\//, "")));
  let changedFiles = 0;
  let insertions = 0;
  let deletions = 0;
  let codeChangedFiles = 0;
  let codeInsertions = 0;
  let codeDeletions = 0;
  const changedPaths = [];
  for (const line of numstat.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    const [insRaw, delRaw, ...pathParts] = parts;
    const filePath = pathParts.join("\t").replaceAll("\\", "/").replace(/^\.\//, "");
    changedFiles++;
    if (filePath) changedPaths.push(filePath);
    const ins = insRaw === "-" ? 0 : Number(insRaw);
    const del = delRaw === "-" ? 0 : Number(delRaw);
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
    if (!excluded.has(filePath)) {
      codeChangedFiles++;
      if (Number.isFinite(ins)) codeInsertions += ins;
      if (Number.isFinite(del)) codeDeletions += del;
    }
  }
  return {
    changedFiles,
    insertions,
    deletions,
    netLoc: insertions - deletions,
    codeChangedFiles,
    codeInsertions,
    codeDeletions,
    codeNetLoc: codeInsertions - codeDeletions,
    changedPaths,
  };
}

export async function prepareRevision(config, sha, { forceExtract = false } = {}) {
  const [top, prefix, resolvedSha, tree, sparse] = await Promise.all([
    repoRoot(config.rootDir),
    git(config.rootDir, ["rev-parse", "--show-prefix"]).then((path) => path.replace(/\/$/, "")),
    resolveRev(config.rootDir, sha),
    treeState(config.rootDir).catch(() => null),
    git(config.rootDir, ["config", "--bool", "core.sparseCheckout"]).catch(() => "false"),
  ]);
  const allowReuse = !forceExtract && (config?.adapter?.worktreeMode ?? "clean-head-reuse") === "clean-head-reuse";
  if (allowReuse && tree && !tree.dirty && tree.commit === resolvedSha && sparse !== "true") {
    if (prefix) {
      const kind = await git(top, ["cat-file", "-t", `${resolvedSha}:${prefix}`]).catch(() => "");
      if (kind !== "tree") throw new CaptureError(`${prefix} does not exist at ${resolvedSha.slice(0, 12)}`);
    }
    const setup = await runSetup(config, config.rootDir);
    if (!setup.ok) throw new CaptureError(`${setup.failed} at ${resolvedSha.slice(0, 12)}:\n${setup.results.at(-1).output}`);
    return { root: config.rootDir, reused: true, dispose: () => {} };
  }
  const dir = mkdtempSync(join(tmpdir(), config?.version === 3 ? "agent-factory-climb-" : "claude-factory-ui-"));
  try {
    try {
      extractCommit(top, resolvedSha, dir);
    } catch (error) {
      throw new CaptureError(`could not extract ${resolvedSha.slice(0, 12)}: ${tail(error.message)}`);
    }
    const root = join(dir, prefix);
    if (!existsSync(root)) throw new CaptureError(`${prefix || "."} does not exist at ${resolvedSha.slice(0, 12)}`);
    const setup = await runSetup(config, root);
    if (!setup.ok) throw new CaptureError(`${setup.failed} at ${resolvedSha.slice(0, 12)}:\n${setup.results.at(-1).output}`);
    return { root, reused: false, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  await response.body?.cancel();
  return response;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function signalTree(leader, pids, name) {
  for (const pid of [...pids, -leader]) {
    try {
      process.kill(pid, name);
    } catch (error) {
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
    }
  }
}

const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function serve(config, root, logFile) {
  const port = await freePort();
  const argv = expandArgvSourceRoot(
    config.serve.command.map((part) => part.replaceAll("{port}", String(port))),
    config?.rootDir,
  );
  const log = openSync(logFile, "a");
  const child = spawn(argv[0], argv.slice(1), { cwd: root, env: stepEnv(config, root), detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  let exit = null;
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve((exit = { code, signal }))));
  child.on("error", (error) => (exit = { error }));
  let stopping = null;
  const stop = () =>
    (stopping ??= (async () => {
      if (exit?.error) return;
      const tree = exit ? [] : descendants(child.pid);
      signalTree(child.pid, tree, "SIGTERM");
      for (const deadline = Date.now() + 3000; (!exit || tree.some(running)) && Date.now() < deadline; ) await sleep(100);
      if (!exit || tree.some(running)) {
        signalTree(child.pid, tree, "SIGKILL");
        await exited;
      }
    })());
  const origins = [`http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  const deadline = Date.now() + config.serve.timeoutMs;
  while (true) {
    if (exit)
      throw new CaptureError(
        `\`${argv.join(" ")}\` exited before it was ready (${exit.error?.message ?? `code ${exit.code}`}): ${tail(readFileSync(logFile, "utf8"))}`,
      );
    for (const origin of origins)
      if (await get(`${origin}${config.serve.ready}`).then((response) => response.ok, () => false)) return { origin, stop };
    if (Date.now() > deadline) {
      await stop();
      throw new CaptureError(
        `\`${argv.join(" ")}\` did not answer ${config.serve.ready} on port ${port} within ${config.serve.timeoutMs} ms: ${tail(readFileSync(logFile, "utf8"))}`,
      );
    }
    await sleep(200);
  }
}

function appendFocusProbe(argv) {
  argv.push(
    "--eval", focusProbeInitExpression(),
    "--press", "Tab",
    "--eval", focusRingCheckExpression(),
    "--press", "Escape",
    "--eval", escRestoreCheckExpression(),
  );
}

function resolveStepArg(step, origin) {
  if (step.kind === "goto" && step.arg.startsWith("/")) return `${origin}${step.arg}`;
  return step.arg;
}

export function browseArgv(shot, { url, out, settleMs, minFontPx = null }) {
  const origin = new URL(url).origin;
  const argv = [
    "bun", BROWSE(), url,
    "--width", String(shot.width),
    "--height", String(shot.height),
    "--scheme", shot.scheme,
    "--reduced-motion",
    "--timeout", "20000",
  ];
  for (const step of shot.steps ?? []) argv.push(STEP_FLAGS[step.kind], resolveStepArg(step, origin));
  if (settleMs) argv.push("--wait", String(settleMs));
  argv.push("--eval", pageChecksExpression(NARROW_WIDTH, MIN_MOBILE_TAP_PX, minFontPx), "--shot", out);
  appendFocusProbe(argv);
  return argv;
}

export function journeyBrowseArgv(shot, { url, stepOuts, settleMs, minFontPx = null }) {
  const origin = new URL(url).origin;
  const argv = [
    "bun", BROWSE(), url,
    "--width", String(shot.width),
    "--height", String(shot.height),
    "--scheme", shot.scheme,
    "--reduced-motion",
    "--timeout", "20000",
  ];
  shot.journeySteps.forEach((step, idx) => {
    for (const action of step.actions ?? []) argv.push(STEP_FLAGS[action.kind], resolveStepArg(action, origin));
    if (settleMs) argv.push("--wait", String(settleMs));
    argv.push("--eval", pageChecksExpression(NARROW_WIDTH, MIN_MOBILE_TAP_PX, minFontPx), "--shot", stepOuts[idx]);
  });
  appendFocusProbe(argv);
  return argv;
}

const BROWSE_TIMEOUT_MS = 120_000;

async function browse(argv) {
  const result = await runProcess(argv, { env: childEnv(process.env), timeout: BROWSE_TIMEOUT_MS }).catch((error) => {
    throw new CaptureError(`the headless browser did not finish: ${error.message}`);
  });
  if (result.code === 3) {
    const detail = tail(result.stderr.trim());
    throw new CaptureError(detail || `Playwright is not installed for the headless-browser skill: run sh ${SETUP_SCRIPT}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new CaptureError(`the headless browser printed no report (exit ${result.code}): ${tail(result.stderr.trim())}`);
  }
}

function createBrowseSession() {
  let child = null;
  let exited = null;
  let exitInfo = null;
  let stderr = "";
  let stdoutBuf = "";
  let queuedLines = [];
  let pending = null;
  let completedAny = false;
  let fallbackSingleShot = false;
  let closing = null;

  const rejectPending = (err) => {
    if (!pending) return;
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  };

  const formatExitError = () => {
    if (exitInfo?.error) return new CaptureError(`the headless browser did not finish: ${exitInfo.error.message}`);
    if (exitInfo?.code === 3) {
      const detail = tail(stderr.trim());
      return new CaptureError(detail || `Playwright is not installed for the headless-browser skill: run sh ${SETUP_SCRIPT}`);
    }
    return new CaptureError(`the headless browser printed no report (exit ${exitInfo?.code ?? "null"}): ${tail(stderr.trim())}`);
  };

  const start = () => {
    if (child) return;
    child = spawn("bun", [BROWSE(), "--session"], {
      env: childEnv(process.env),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line.trim()) continue;
        if (pending) {
          const p = pending;
          pending = null;
          clearTimeout(p.timer);
          p.resolve(line);
        } else {
          queuedLines.push(line);
        }
      }
    });
    exited = new Promise((resolve) => {
      child.on("exit", (code, signal) => {
        exitInfo = { code, signal };
        rejectPending(formatExitError());
        resolve(exitInfo);
      });
    });
    child.on("error", (error) => {
      exitInfo = { error };
      rejectPending(formatExitError());
    });
  };

  const close = (force = false) => {
    if (!child) return Promise.resolve();
    if (closing && !force) return closing;
    closing = (async () => {
      const proc = child;
      try {
        if (!force) proc.stdin.end();
      } catch {}
      if (!force) {
        for (const deadline = Date.now() + 3000; !exitInfo && Date.now() < deadline; ) await sleep(25);
      }
      if (!exitInfo && !exitInfo?.error) {
        const tree = descendants(proc.pid);
        signalTree(proc.pid, tree, "SIGTERM");
        for (const deadline = Date.now() + 2000; (!exitInfo || tree.some(running)) && Date.now() < deadline; ) await sleep(50);
        if (!exitInfo || tree.some(running)) {
          signalTree(proc.pid, tree, "SIGKILL");
          await exited;
        }
      }
    })();
    return closing;
  };

  const run = async (argv) => {
    if (fallbackSingleShot) return browse(argv);
    start();
    if (exitInfo) throw formatExitError();
    const jobArgs = argv.slice(2);
    const linePromise =
      queuedLines.length > 0
        ? Promise.resolve(queuedLines.shift())
        : new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pending = null;
              close(true).catch(() => {});
              reject(new CaptureError(`the headless browser did not finish: timed out after ${BROWSE_TIMEOUT_MS} ms`));
            }, BROWSE_TIMEOUT_MS);
            pending = { resolve, reject, timer };
          });
    try {
      child.stdin.write(`${JSON.stringify(jobArgs)}\n`);
    } catch (error) {
      rejectPending(new CaptureError(`the headless browser did not finish: ${error.message}`));
    }
    let line;
    try {
      line = await linePromise;
    } catch (err) {
      if (!completedAny && exitInfo?.code === 2 && /unknown option:\s*--session/i.test(stderr)) {
        fallbackSingleShot = true;
        await close(true);
        return browse(argv);
      }
      throw err;
    }
    completedAny = true;
    try {
      return JSON.parse(line);
    } catch {
      throw new CaptureError(`the headless browser printed invalid JSON: ${tail(line)}`);
    }
  };

  return { run, close };
}

export async function captureShots(shots, { dir, origin, settleMs, minFontPx = null }) {
  mkdirSync(dir, { recursive: true });
  const records = [];
  const session = shots.length > 1 ? createBrowseSession() : null;
  const runShot = (argv) => (session ? session.run(argv) : browse(argv));
  try {
    for (const shot of shots) {
      const call = async (path) => {
        const response = await get(`${origin}${path}`).catch((error) => ({ ok: false, status: error.message }));
        if (!response.ok) throw new CaptureError(`GET ${path} for ${shot.id} failed: ${response.status}`);
      };
      for (const path of shot.before ?? []) await call(path);

      if (shot.kind === "journey") {
        const stepDir = join(dir, `${shot.id}.steps`);
        mkdirSync(stepDir, { recursive: true });
        const stepOuts = shot.journeySteps.map((step, idx) => join(stepDir, `${String(idx + 1).padStart(2, "0")}-${step.id}.png`));
        const report = await runShot(journeyBrowseArgv(shot, { url: `${origin}${shot.path}`, stepOuts, settleMs, minFontPx }));
        for (const path of shot.after ?? []) await call(path);

        const evals = report.evals ?? [];
        const n = shot.journeySteps.length;
        const stepRecords = shot.journeySteps.map((step, idx) => ({
          id: step.id,
          label: step.label,
          file: stepOuts[idx],
          checks: evals[idx]?.value ?? null,
        }));
        const focusRing = evals[n + 1]?.value ?? { tested: false, count: 0, samples: [] };
        const escRestore = evals[n + 2]?.value ?? { tested: false, count: 0, samples: [] };
        const scrollAnchor = evaluateScrollStability(stepRecords, shot.journeySteps);
        const out = join(dir, `${shot.id}.png`);

        let error = report.error ?? (stepOuts.every((f) => existsSync(f)) ? null : "one or more journey step screenshots were not written");
        if (!error && report.status >= 400) error = `HTTP ${report.status}`;
        if (!error) {
          try {
            compositeFilmstrip(stepOuts, out);
          } catch (err) {
            error = `filmstrip compositing failed: ${err.message}`;
          }
        }
        records.push({
          id: shot.id,
          kind: "journey",
          file: out,
          error,
          status: report.status,
          checks: error ? null : aggregateJourneyChecks(stepRecords, scrollAnchor, focusRing, escRestore),
          steps: stepRecords,
          pageErrors: report.pageErrors ?? [],
          consoleErrors: report.consoleErrors ?? [],
          failedRequests: report.failedRequests ?? [],
        });
      } else {
        const out = join(dir, `${shot.id}.png`);
        const report = await runShot(browseArgv(shot, { url: `${origin}${shot.path}`, out, settleMs, minFontPx }));
        for (const path of shot.after ?? []) await call(path);

        const evals = report.evals ?? [];
        let error = report.error ?? (existsSync(out) ? null : "no screenshot was written");
        if (!error && report.status >= 400) error = `HTTP ${report.status}`;
        const baseChecks = evals[0]?.value ?? null;
        const focusRing = evals[2]?.value ?? { tested: false, count: 0, samples: [] };
        const escRestore = evals[3]?.value ?? { tested: false, count: 0, samples: [] };
        const checks = baseChecks
          ? { ...baseChecks, scrollAnchor: { count: 0, samples: [] }, focusRing, escRestore }
          : null;
        records.push({
          id: shot.id,
          kind: "screen",
          file: out,
          error,
          status: report.status,
          checks,
          pageErrors: report.pageErrors ?? [],
          consoleErrors: report.consoleErrors ?? [],
          failedRequests: report.failedRequests ?? [],
        });
      }
    }
  } finally {
    await session?.close();
  }
  return records;
}

export async function withServer(config, root, dir, fn) {
  mkdirSync(dir, { recursive: true });
  const server = await serve(config, root, join(dir, "server.log"));
  try {
    return await fn(server.origin);
  } finally {
    await server.stop();
  }
}

export const captureServed = (config, root, shots, { dir }) =>
  withServer(config, root, dir, (origin) =>
    captureShots(shots, { dir, origin, settleMs: config.settleMs, minFontPx: config.layer1?.minFontPx ?? null }),
  );

export const captureVersion = (config, root, shots, { dir }) =>
  config.driver === "native" || config.adapter?.driver === "native-ui"
    ? captureNative(config, root, shots, { dir, ErrorClass: CaptureError })
    : captureServed(config, root, shots, { dir });
