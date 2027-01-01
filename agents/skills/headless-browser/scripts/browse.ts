#!/usr/bin/env bun
// Drive a headless Chromium: open a page, run steps in order, save screenshots,
// and report what the page logged. Prints one JSON object on stdout.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const HELP = `usage: browse.ts <url> [options] [steps...]
       browse.ts --session

options
  --width N          viewport width (default 1280)
  --height N         viewport height (default 900)
  --scale N          device scale factor (default 1)
  --scheme S         prefers-color-scheme: light or dark
  --reduced-motion   emulate prefers-reduced-motion: reduce
  --timeout MS       timeout for navigation and each step (default 15000)
  --strict           exit 1 when the page threw or logged an error
  --dir DIR          base folder for numbered and relative-PATH screenshots (default $TMPDIR/headless-browser)
  --session          keep one browser open and run newline-delimited JSON argv arrays from stdin

steps, run in the order given
  --click SEL        click an element (CSS or Playwright selector)
  --hover SEL        hover an element
  --fill SEL=TEXT    fill an input
  --press KEY        press a key, e.g. Enter, ArrowRight, Meta+k
  --scroll Y         scroll the window to Y pixels
  --wait MS          sleep
  --wait-for SEL     wait until an element is visible
  --goto URL         navigate again
  --eval JS          evaluate an expression; its value is reported
  --shot [PATH]      screenshot the viewport
  --full [PATH]      screenshot the whole page
  --element SEL[=PATH]  screenshot one element

With no --shot, --full or --element step, one viewport screenshot is taken at
the end. Omitting PATH writes a numbered PNG in --dir; a relative PATH is
resolved under --dir, and an absolute PATH is written as given.`;

type Step = { kind: string; arg?: string };
export type FailedStep = { index: number; total: number; kind: string; arg: string | null };

const PLAYWRIGHT_ENGINE_RE = /^(?:css|xpath|text|id|data-testid|data-test-id|data-test|role|nth|internal:[a-z-]+)(?::light)?=/i;

export function findSelectorDelimiter(arg: string): number {
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: "'" | '"' | null = null;
  let atSegmentStart = true;

  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === '\\') {
      atSegmentStart = false;
      i++;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (atSegmentStart && bracketDepth === 0 && parenDepth === 0) {
      if (/\s/.test(ch)) continue;
      const match = PLAYWRIGHT_ENGINE_RE.exec(arg.slice(i));
      if (match) {
        i += match[0].length - 1;
        atSegmentStart = false;
        continue;
      }
      atSegmentStart = false;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[') {
      bracketDepth++;
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
    } else if (ch === '>' && arg[i + 1] === '>' && bracketDepth === 0 && parenDepth === 0) {
      i++;
      atSegmentStart = true;
    } else if (ch === '=' && bracketDepth === 0 && parenDepth === 0) {
      return i;
    }
  }
  return -1;
}

export function splitFillArg(arg: string): { selector: string; value: string } | null {
  const at = findSelectorDelimiter(arg);
  if (at <= 0 || !arg.slice(0, at).trim()) return null;
  return { selector: arg.slice(0, at), value: arg.slice(at + 1) };
}

export function parseFillArg(arg: string): { selector: string; value: string } {
  const parsed = splitFillArg(arg);
  if (!parsed) throw new Error('--fill takes SEL=TEXT');
  return parsed;
}

export function parseElementArg(arg: string): { selector: string; path?: string } {
  const at = arg.lastIndexOf('=');
  const hasPath = at > 0 && Boolean(arg.slice(0, at).trim()) && /\.png$/i.test(arg.slice(at + 1));
  return hasPath
    ? { selector: arg.slice(0, at), path: arg.slice(at + 1) }
    : { selector: arg };
}

export function resolveShotPath(dir: string, pathArg: string | undefined, fallbackName: string): string {
  return pathArg ? resolve(dir, pathArg) : resolve(dir, fallbackName);
}

export type SetupResult = { ok: boolean; exitCode: number | null; detail: string };
export type SetupRunner = (setupScript: string) => SetupResult;

export class MissingBrowserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingBrowserError';
  }
}

export function sanitizePlaywrightError(message: string): string {
  return message.replace(/\bnpx(\s+playwright\b)/gi, 'bunx$1');
}

export function firstErrorLine(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const first = raw.split('\n').find((line) => line.trim().length > 0) ?? raw;
  return sanitizePlaywrightError(first.trim());
}

export function formatStepError(step: FailedStep, error: unknown): string {
  const detail = firstErrorLine(error);
  const label = step.arg === null
    ? `--${step.kind}`
    : `--${step.kind} '${step.arg.replace(/[\r\n]+/g, ' ')}'`;
  return `step ${step.index}/${step.total} ${label}: ${detail}`;
}

export function isMissingBrowserError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    /Executable doesn't exist/i.test(msg) ||
    /No chromium-based browser found/i.test(msg) ||
    /Please run the following command to download/i.test(msg)
  );
}

export function formatMissingBrowserError(
  setupScript: string,
  opts: { cause?: unknown; setupDetail?: string } = {},
): string {
  const skillDir = resolve(dirname(setupScript), '..');
  const lines = [
    `Playwright Chromium browser binary is missing. Run: sh ${setupScript}`,
    `Or run in ${skillDir}: bunx playwright install chromium-headless-shell`,
  ];
  if (opts.setupDetail) {
    lines.push(`Auto-setup failed: ${sanitizePlaywrightError(opts.setupDetail)}`);
  }
  if (opts.cause !== undefined) {
    const firstLine = (opts.cause instanceof Error ? opts.cause.message : String(opts.cause))
      .split('\n')
      .map((line) => line.replace(/[╔╗╚╝═║]/g, '').trim())
      .find(Boolean);
    if (firstLine) lines.push(`Launch error: ${sanitizePlaywrightError(firstLine)}`);
  }
  return lines.join('\n');
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readDeclaredPlaywrightVersion(skillDir: string): string | null {
  const pkg = readJsonObject(join(skillDir, 'package.json'));
  const deps = pkg && typeof pkg.dependencies === 'object' && pkg.dependencies !== null && !Array.isArray(pkg.dependencies)
    ? (pkg.dependencies as Record<string, unknown>)
    : null;
  const declared = typeof deps?.playwright === 'string' ? deps.playwright.trim() : '';
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(declared) ? declared : null;
}

export function readInstalledPlaywrightVersion(skillDir: string): string | null {
  const installedPkg = readJsonObject(join(skillDir, 'node_modules', 'playwright', 'package.json'));
  const installed = typeof installedPkg?.version === 'string' ? installedPkg.version.trim() : '';
  return installed || null;
}

export function readPlaywrightVersionDrift(skillDir: string): { declared: string; installed: string } | null {
  const declared = readDeclaredPlaywrightVersion(skillDir);
  if (!declared) return null;
  const installed = readInstalledPlaywrightVersion(skillDir);
  if (!installed || installed === declared) return null;
  return { declared, installed };
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function findWorktreeMainSkillDir(skillDir: string): string | null {
  const absSkillDir = resolve(skillDir);
  let dir = absSkillDir;
  while (true) {
    const dotGit = join(dir, '.git');
    let st;
    try {
      st = statSync(dotGit);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    if (!st.isFile()) return null;
    try {
      const gitFile = readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(gitFile);
      if (!match) return null;
      const gitDir = resolve(dir, match[1].trim());
      const commonDirRel = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      if (!commonDirRel) return null;
      const commonGitDir = resolve(gitDir, commonDirRel);
      if (basename(commonGitDir) !== '.git') return null;
      const mainRoot = dirname(commonGitDir);
      const rel = relative(dir, absSkillDir);
      if (rel.startsWith('..') || isAbsolute(rel)) return null;
      return rel ? join(mainRoot, rel) : mainRoot;
    } catch {
      return null;
    }
  }
}

export function defaultFallbackSkillDirs(skillDir: string, homeDir?: string): string[] {
  const selfReal = safeRealpath(skillDir);
  const candidates: string[] = [];
  const worktreeMain = findWorktreeMainSkillDir(skillDir);
  if (worktreeMain) candidates.push(worktreeMain);
  const home = homeDir !== undefined ? homeDir : (process.env.HOME || homedir());
  if (home) {
    candidates.push(
      join(home, '.config', 'agents', 'skills', 'headless-browser'),
      join(home, '.gemini', 'config', 'skills', 'headless-browser'),
    );
  }
  const seen = new Set<string>([selfReal]);
  const out: string[] = [];
  for (const candidate of candidates) {
    const key = safeRealpath(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

export function resolvePlaywrightEntry(skillDir: string): string {
  const pwDir = safeRealpath(join(skillDir, 'node_modules', 'playwright'));
  const entry = Bun.resolveSync('playwright', skillDir);
  const entryReal = safeRealpath(entry);
  if (entryReal !== pwDir && !entryReal.startsWith(pwDir + sep)) {
    throw new Error(`Resolved playwright outside ${pwDir}: ${entry}`);
  }
  return entry;
}

function tryResolvePlaywrightEntry(skillDir: string): string | null {
  if (!existsSync(join(skillDir, 'node_modules', 'playwright'))) return null;
  try {
    return resolvePlaywrightEntry(skillDir);
  } catch {
    return null;
  }
}

export function findMatchingFallbackSkillDir(
  skillDir: string,
  fallbackDirs: string[] = defaultFallbackSkillDirs(skillDir),
): string | null {
  const declared = readDeclaredPlaywrightVersion(skillDir);
  if (!declared) return null;
  const selfReal = safeRealpath(skillDir);
  for (const candidate of fallbackDirs) {
    if (safeRealpath(candidate) === selfReal) continue;
    if (readInstalledPlaywrightVersion(candidate) !== declared) continue;
    if (tryResolvePlaywrightEntry(candidate)) return candidate;
  }
  return null;
}

export type PlaywrightResolution =
  | {
      ok: true;
      skillDir: string;
      entry: string;
      source: 'local' | 'fallback' | 'installed';
      setupScript: string;
      setupAttempted: boolean;
      setupDetail?: string;
    }
  | {
      ok: false;
      message: string;
    };

export function resolvePlaywrightInstall(
  skillDir: string,
  setupScript: string,
  opts: {
    autoSetup?: boolean;
    fallbackDirs?: string[];
    runSetup?: SetupRunner;
  } = {},
): PlaywrightResolution {
  if (existsSync(join(skillDir, 'node_modules', 'playwright'))) {
    const preSync = ensurePlaywrightSynced(skillDir, setupScript, {
      autoSetup: opts.autoSetup,
      runSetup: opts.runSetup,
    });
    const localEntry = tryResolvePlaywrightEntry(skillDir);
    if (localEntry) {
      return {
        ok: true,
        skillDir,
        entry: localEntry,
        source: 'local',
        setupScript,
        setupAttempted: preSync.attempted,
        setupDetail: preSync.detail,
      };
    }
    if (preSync.attempted) {
      const detail = sanitizePlaywrightError(
        preSync.detail || 'setup.sh completed, but playwright could not be resolved',
      );
      return {
        ok: false,
        message: `playwright is not installed. Run: sh ${setupScript}\nAuto-setup failed: ${detail}`,
      };
    }
  }

  const fallbackDirs = opts.fallbackDirs ?? defaultFallbackSkillDirs(skillDir);
  const fallbackDir = findMatchingFallbackSkillDir(skillDir, fallbackDirs);
  if (fallbackDir) {
    const fallbackEntry = tryResolvePlaywrightEntry(fallbackDir);
    if (fallbackEntry) {
      const declared = readDeclaredPlaywrightVersion(skillDir);
      const fallbackSetup = join(fallbackDir, 'scripts', 'setup.sh');
      const effectiveSetupScript =
        declared && existsSync(fallbackSetup) && readDeclaredPlaywrightVersion(fallbackDir) === declared
          ? fallbackSetup
          : setupScript;
      return {
        ok: true,
        skillDir: fallbackDir,
        entry: fallbackEntry,
        source: 'fallback',
        setupScript: effectiveSetupScript,
        setupAttempted: false,
      };
    }
  }

  if (opts.autoSetup === false) {
    return {
      ok: false,
      message: `playwright is not installed. Run: sh ${setupScript}`,
    };
  }

  const runSetup = opts.runSetup ?? runSetupScript;
  const setup = runSetup(setupScript);
  if (!setup.ok) {
    const detail = sanitizePlaywrightError(setup.detail || `exit ${setup.exitCode ?? 'unknown'}`);
    return {
      ok: false,
      message: `playwright is not installed. Run: sh ${setupScript}\nAuto-setup failed: ${detail}`,
    };
  }

  const installedEntry = tryResolvePlaywrightEntry(skillDir);
  if (!installedEntry) {
    return {
      ok: false,
      message: `playwright is not installed. Run: sh ${setupScript}\nAuto-setup failed: setup.sh completed, but playwright is still not installed`,
    };
  }

  return {
    ok: true,
    skillDir,
    entry: installedEntry,
    source: 'installed',
    setupScript,
    setupAttempted: true,
  };
}

export function runSetupScript(setupScript: string, timeoutMs = 90_000): SetupResult {
  const res = spawnSync('sh', [setupScript], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
  if (res.error) {
    return { ok: false, exitCode: res.status, detail: sanitizePlaywrightError(res.error.message) };
  }
  if (res.status === 0) {
    return { ok: true, exitCode: 0, detail: '' };
  }
  const stderr = (res.stderr ?? '').trim();
  const stdout = (res.stdout ?? '').trim();
  const output = stderr || stdout;
  const detail = output ? output.slice(-300) : `exit ${res.status ?? 'unknown'}`;
  return { ok: false, exitCode: res.status, detail: sanitizePlaywrightError(detail) };
}

export function ensurePlaywrightSynced(
  skillDir: string,
  setupScript: string,
  opts: { autoSetup?: boolean; runSetup?: SetupRunner } = {},
): { attempted: boolean; detail?: string } {
  if (opts.autoSetup === false) return { attempted: false };
  const drift = readPlaywrightVersionDrift(skillDir);
  if (!drift) return { attempted: false };
  const runSetup = opts.runSetup ?? runSetupScript;
  const setup = runSetup(setupScript);
  if (setup.ok) return { attempted: true };
  return { attempted: true, detail: setup.detail || `exit ${setup.exitCode ?? 'unknown'}` };
}

export async function launchBrowser<T>(
  launch: () => Promise<T>,
  opts: {
    setupScript: string;
    autoSetup?: boolean;
    setupAlreadyAttempted?: boolean;
    priorSetupDetail?: string;
    runSetup?: SetupRunner;
  },
): Promise<T> {
  try {
    return await launch();
  } catch (firstError) {
    if (!isMissingBrowserError(firstError)) {
      const raw = firstError instanceof Error ? firstError.message : String(firstError);
      throw new Error(sanitizePlaywrightError(raw), { cause: firstError });
    }
    if (opts.autoSetup === false) {
      throw new MissingBrowserError(formatMissingBrowserError(opts.setupScript, { cause: firstError }));
    }
    if (opts.setupAlreadyAttempted) {
      throw new MissingBrowserError(
        formatMissingBrowserError(opts.setupScript, {
          cause: firstError,
          setupDetail: opts.priorSetupDetail ?? 'setup.sh completed, but the browser binary is still missing',
        }),
      );
    }
    const runSetup = opts.runSetup ?? runSetupScript;
    const setup = runSetup(opts.setupScript);
    if (!setup.ok) {
      throw new MissingBrowserError(
        formatMissingBrowserError(opts.setupScript, {
          cause: firstError,
          setupDetail: setup.detail || `exit ${setup.exitCode ?? 'unknown'}`,
        }),
      );
    }
    try {
      return await launch();
    } catch (retryError) {
      if (isMissingBrowserError(retryError)) {
        throw new MissingBrowserError(
          formatMissingBrowserError(opts.setupScript, {
            cause: retryError,
            setupDetail: 'setup.sh completed, but the browser binary is still missing',
          }),
        );
      }
      const raw = retryError instanceof Error ? retryError.message : String(retryError);
      throw new Error(sanitizePlaywrightError(raw), { cause: retryError });
    }
  }
}

// On macOS, chrome-headless-shell runs AppKit's state-restoration open() on
// ~/Library/Autosave Information during launch, which can stall for ~5-6s per
// browser startup. Redirecting CoreFoundation's home via CFFIXED_USER_HOME to
// an isolated empty temp directory avoids the stall without mutating user state.
export function chromiumLaunchOptions(
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; tempRoot?: string } = {},
): { launchOptions: { env?: Record<string, string> }; cleanup: () => void } {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform !== 'darwin' || env.CFFIXED_USER_HOME) {
    return { launchOptions: {}, cleanup: () => {} };
  }
  const baseTmp = opts.tempRoot ?? env.TMPDIR ?? tmpdir();
  mkdirSync(baseTmp, { recursive: true });
  const cfHome = mkdtempSync(join(baseTmp, 'headless-browser-cfhome-'));
  const launchEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) launchEnv[k] = v;
  }
  launchEnv.CFFIXED_USER_HOME = cfHome;
  return {
    launchOptions: { env: launchEnv },
    cleanup: () => rmSync(cfHome, { recursive: true, force: true }),
  };
}

type ParsedBrowseArgs = {
  url: string;
  opts: {
    width: number;
    height: number;
    scale: number;
    scheme: 'light' | 'dark' | undefined;
    reducedMotion: boolean;
    timeout: number;
    strict: boolean;
    dir: string;
  };
  steps: Step[];
};

type BrowseReport = {
  url: string;
  title: string;
  status: number | null;
  screenshots: string[];
  evals: { expression: string; value: unknown }[];
  pageErrors: string[];
  consoleErrors: string[];
  consoleWarnings: string[];
  failedRequests: string[];
  error: string | null;
  failedStep: FailedStep | null;
};

function emptyReport(error: string | null = null): BrowseReport {
  return {
    url: '',
    title: '',
    status: null,
    screenshots: [],
    evals: [],
    pageErrors: [],
    consoleErrors: [],
    consoleWarnings: [],
    failedRequests: [],
    error,
    failedStep: null,
  };
}

export function parseBrowseArgs(args: string[]): ParsedBrowseArgs {
  const opts = {
    width: 1280,
    height: 900,
    scale: 1,
    scheme: undefined as 'light' | 'dark' | undefined,
    reducedMotion: false,
    timeout: 15000,
    strict: false,
    dir: join(process.env.TMPDIR ?? tmpdir(), 'headless-browser'),
  };
  const steps: Step[] = [];
  let url = '';
  const takesArg = new Set(['click', 'hover', 'fill', 'press', 'scroll', 'wait', 'wait-for', 'goto', 'eval', 'element']);
  const optionalArg = new Set(['shot', 'full']);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) {
      if (url) throw new Error(`unexpected argument: ${a}`);
      url = a;
      continue;
    }
    const name = a.slice(2);
    const next = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`--${name} needs a value`);
      return v;
    };
    switch (name) {
      case 'width': opts.width = Number(next()); break;
      case 'height': opts.height = Number(next()); break;
      case 'scale': opts.scale = Number(next()); break;
      case 'scheme': {
        const v = next();
        if (v !== 'light' && v !== 'dark') throw new Error('--scheme takes light or dark');
        opts.scheme = v;
        break;
      }
      case 'reduced-motion': opts.reducedMotion = true; break;
      case 'timeout': opts.timeout = Number(next()); break;
      case 'strict': opts.strict = true; break;
      case 'dir': opts.dir = resolve(next()); break;
      default:
        if (takesArg.has(name)) steps.push({ kind: name, arg: next() });
        else if (optionalArg.has(name)) {
          const v = args[i + 1];
          steps.push({ kind: name, arg: v !== undefined && !v.startsWith('--') ? args[++i] : undefined });
        } else throw new Error(`unknown option: ${a}`);
    }
  }
  if (!url) throw new Error('missing url');
  if (!/^[a-z]+:/i.test(url)) url = /^(localhost|127\.|\[::1\])/.test(url) ? `http://${url}` : `https://${url}`;
  if (!steps.some((s) => ['shot', 'full', 'element'].includes(s.kind))) steps.push({ kind: 'shot' });
  return { url, opts, steps };
}

async function runBrowseJob(browser: any, { url, opts, steps }: ParsedBrowseArgs): Promise<BrowseReport> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  let shotCount = 0;
  const shotPath = (p?: string) => {
    const out = resolveShotPath(opts.dir, p, `${stamp}-${++shotCount}.png`);
    mkdirSync(dirname(out), { recursive: true });
    return out;
  };

  const report = emptyReport();
  let page: any = null;
  try {
    page = await browser.newPage({
      viewport: { width: opts.width, height: opts.height },
      deviceScaleFactor: opts.scale,
      colorScheme: opts.scheme,
      reducedMotion: opts.reducedMotion ? 'reduce' : undefined,
    });
    page.setDefaultTimeout(opts.timeout);
    page.on('pageerror', (e: any) => report.pageErrors.push(e.stack ?? String(e)));
    page.on('console', (m: any) => {
      if (m.type() === 'error') report.consoleErrors.push(m.text());
      else if (m.type() === 'warning') report.consoleWarnings.push(m.text());
    });
    page.on('requestfailed', (r: any) => report.failedRequests.push(`${r.failure()?.errorText ?? 'failed'} ${r.url()}`));
    page.on('response', (r: any) => {
      if (r.status() >= 400) report.failedRequests.push(`${r.status()} ${r.url()}`);
    });

    const res = await page.goto(url, { waitUntil: 'load', timeout: opts.timeout });
    report.status = res?.status() ?? null;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const arg = s.arg ?? '';
      try {
        switch (s.kind) {
          case 'click': await page.click(arg); break;
          case 'hover': await page.hover(arg); break;
          case 'fill': {
            const { selector, value } = parseFillArg(arg);
            await page.fill(selector, value);
            break;
          }
          case 'press': await page.keyboard.press(arg); break;
          case 'scroll': await page.evaluate((y: number) => window.scrollTo(0, y), Number(arg)); break;
          case 'wait': await page.waitForTimeout(Number(arg)); break;
          case 'wait-for': await page.waitForSelector(arg, { state: 'visible' }); break;
          case 'goto': await page.goto(arg, { waitUntil: 'load' }); break;
          case 'eval': {
            const value = await page.evaluate((src: string) => {
              // eslint-disable-next-line no-eval
              const v = (0, eval)(src);
              return Promise.resolve(v).then((x) => JSON.parse(JSON.stringify(x ?? null)));
            }, arg);
            report.evals.push({ expression: arg, value });
            break;
          }
          case 'shot':
          case 'full': {
            const out = shotPath(s.arg);
            await page.screenshot({ path: out, fullPage: s.kind === 'full' });
            report.screenshots.push(out);
            break;
          }
          case 'element': {
            const { selector, path } = parseElementArg(arg);
            const out = shotPath(path);
            await page.locator(selector).first().screenshot({ path: out });
            report.screenshots.push(out);
            break;
          }
        }
      } catch (e) {
        const failedStep: FailedStep = {
          index: i + 1,
          total: steps.length,
          kind: s.kind,
          arg: s.arg ?? null,
        };
        report.failedStep = failedStep;
        report.error = formatStepError(failedStep, e);
        break;
      }
    }
    if (!report.error) {
      report.url = page.url();
      report.title = await page.title();
    }
  } catch (e) {
    report.error = firstErrorLine(e);
  } finally {
    await page?.close?.().catch(() => {});
  }
  return report;
}

async function writeLine(line: string): Promise<void> {
  if (!process.stdout.write(`${line}\n`)) {
    await new Promise<void>((resolveWrite) => process.stdout.once('drain', resolveWrite));
  }
}

async function openBrowser(skillDir: string, setupScript: string): Promise<{ browser: any; cleanup: () => void }> {
  // Resolve the pinned install first (local node_modules, a version-matching
  // installed skill fallback, or auto-setup) so Bun never quietly auto-installs
  // an unpinned Playwright whose browser build may not be present.
  const autoSetup = process.env.HEADLESS_BROWSER_NO_AUTO_SETUP !== '1';
  const resolved = resolvePlaywrightInstall(skillDir, setupScript, { autoSetup });
  if (!resolved.ok) {
    console.error(resolved.message);
    process.exit(3);
  }
  const playwright = await import(pathToFileURL(resolved.entry).href);
  const { launchOptions, cleanup } = chromiumLaunchOptions();

  try {
    const browser = await launchBrowser(() => playwright.chromium.launch(launchOptions), {
      setupScript: resolved.setupScript,
      autoSetup,
      setupAlreadyAttempted: resolved.setupAttempted,
      priorSetupDetail: resolved.setupDetail,
    });
    return { browser, cleanup };
  } catch (e) {
    cleanup();
    if (e instanceof MissingBrowserError) {
      console.error(e.message);
      process.exit(3);
    }
    console.error(sanitizePlaywrightError(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === '-h' || args[0] === '--help') {
    console.log(HELP);
    process.exit(args.length ? 0 : 2);
  }

  const skillDir = resolve(import.meta.dir, '..');
  const setupScript = join(import.meta.dir, 'setup.sh');

  if (args[0] === '--session') {
    if (args.length > 1) fail(`unexpected argument: ${args[1]}`);
    const { browser, cleanup } = await openBrowser(skillDir, setupScript);
    const onSignal = () => {
      cleanup();
      process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) continue;
        let report: BrowseReport;
        try {
          const parsedJson: unknown = JSON.parse(line);
          if (!Array.isArray(parsedJson) || !parsedJson.every((v) => typeof v === 'string')) {
            throw new Error('session request must be a JSON array of strings');
          }
          const parsed = parseBrowseArgs(parsedJson);
          report = await runBrowseJob(browser, parsed);
        } catch (e) {
          report = emptyReport(firstErrorLine(e));
        }
        await writeLine(JSON.stringify(report));
      }
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await browser?.close?.().catch(() => {});
      cleanup();
    }
    process.exit(0);
  }

  let parsed: ParsedBrowseArgs;
  try {
    parsed = parseBrowseArgs(args);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  const { browser, cleanup } = await openBrowser(skillDir, setupScript);
  let report: BrowseReport;
  try {
    report = await runBrowseJob(browser, parsed);
  } finally {
    await browser?.close?.().catch(() => {});
    cleanup();
  }

  console.log(JSON.stringify(report, null, 2));
  const broken = report.pageErrors.length + report.consoleErrors.length > 0;
  process.exit(report.error ? 1 : parsed.opts.strict && broken ? 1 : 0);
}

function fail(msg: string): never {
  console.error(`${msg}\n\n${HELP}`);
  process.exit(2);
}

if (import.meta.main) {
  await main();
}
