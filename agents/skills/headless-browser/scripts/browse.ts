#!/usr/bin/env bun
// Drive a headless Chromium: open a page, run steps in order, save screenshots,
// and report what the page logged. Prints one JSON object on stdout.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const HELP = `usage: browse.ts <url> [options] [steps...]

options
  --width N          viewport width (default 1280)
  --height N         viewport height (default 900)
  --scale N          device scale factor (default 1)
  --scheme S         prefers-color-scheme: light or dark
  --reduced-motion   emulate prefers-reduced-motion: reduce
  --timeout MS       timeout for navigation and each step (default 15000)
  --strict           exit 1 when the page threw or logged an error
  --dir DIR          base folder for numbered and relative-PATH screenshots (default $TMPDIR/headless-browser)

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

export function readPlaywrightVersionDrift(skillDir: string): { declared: string; installed: string } | null {
  const readObject = (file: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const pkg = readObject(join(skillDir, 'package.json'));
  const deps = pkg && typeof pkg.dependencies === 'object' && pkg.dependencies !== null && !Array.isArray(pkg.dependencies)
    ? (pkg.dependencies as Record<string, unknown>)
    : null;
  const declared = typeof deps?.playwright === 'string' ? deps.playwright.trim() : '';
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(declared)) return null;
  const installedPkg = readObject(join(skillDir, 'node_modules', 'playwright', 'package.json'));
  const installed = typeof installedPkg?.version === 'string' ? installedPkg.version.trim() : '';
  if (!installed || installed === declared) return null;
  return { declared, installed };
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === '-h' || args[0] === '--help') {
    console.log(HELP);
    process.exit(args.length ? 0 : 2);
  }

  const skillDir = resolve(import.meta.dir, '..');
  const setupScript = join(import.meta.dir, 'setup.sh');

  // Check for the pinned install first: without node_modules, Bun would quietly
  // auto-install an unpinned Playwright whose browser build may not be present.
  if (!existsSync(join(skillDir, 'node_modules', 'playwright'))) {
    console.error(`playwright is not installed. Run: sh ${setupScript}`);
    process.exit(3);
  }

  const opts = { width: 1280, height: 900, scale: 1, scheme: undefined as 'light' | 'dark' | undefined, reducedMotion: false, timeout: 15000, strict: false, dir: join(process.env.TMPDIR ?? tmpdir(), 'headless-browser') };
  const steps: Step[] = [];
  let url = '';
  const takesArg = new Set(['click', 'hover', 'fill', 'press', 'scroll', 'wait', 'wait-for', 'goto', 'eval', 'element']);
  const optionalArg = new Set(['shot', 'full']);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) {
      if (url) fail(`unexpected argument: ${a}`);
      url = a;
      continue;
    }
    const name = a.slice(2);
    const next = () => {
      const v = args[++i];
      if (v === undefined) fail(`--${name} needs a value`);
      return v;
    };
    switch (name) {
      case 'width': opts.width = Number(next()); break;
      case 'height': opts.height = Number(next()); break;
      case 'scale': opts.scale = Number(next()); break;
      case 'scheme': {
        const v = next();
        if (v !== 'light' && v !== 'dark') fail('--scheme takes light or dark');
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
        } else fail(`unknown option: ${a}`);
    }
  }
  if (!url) fail('missing url');
  if (!/^[a-z]+:/i.test(url)) url = /^(localhost|127\.|\[::1\])/.test(url) ? `http://${url}` : `https://${url}`;
  if (!steps.some((s) => ['shot', 'full', 'element'].includes(s.kind))) steps.push({ kind: 'shot' });

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  let shotCount = 0;
  const shotPath = (p?: string) => {
    const out = resolveShotPath(opts.dir, p, `${stamp}-${++shotCount}.png`);
    mkdirSync(dirname(out), { recursive: true });
    return out;
  };

  const report = {
    url: '',
    title: '',
    status: null as number | null,
    screenshots: [] as string[],
    evals: [] as { expression: string; value: unknown }[],
    pageErrors: [] as string[],
    consoleErrors: [] as string[],
    consoleWarnings: [] as string[],
    failedRequests: [] as string[],
    error: null as string | null,
    failedStep: null as FailedStep | null,
  };

  const autoSetup = process.env.HEADLESS_BROWSER_NO_AUTO_SETUP !== '1';
  const preSync = ensurePlaywrightSynced(skillDir, setupScript, { autoSetup });
  const playwright = await import('playwright');

  let browser;
  try {
    browser = await launchBrowser(() => playwright.chromium.launch(), {
      setupScript,
      autoSetup,
      setupAlreadyAttempted: preSync.attempted,
      priorSetupDetail: preSync.detail,
    });
  } catch (e) {
    if (e instanceof MissingBrowserError) {
      console.error(e.message);
      process.exit(3);
    }
    console.error(sanitizePlaywrightError(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }
  try {
    const page = await browser.newPage({
      viewport: { width: opts.width, height: opts.height },
      deviceScaleFactor: opts.scale,
      colorScheme: opts.scheme,
      reducedMotion: opts.reducedMotion ? 'reduce' : undefined,
    });
    page.setDefaultTimeout(opts.timeout);
    page.on('pageerror', (e) => report.pageErrors.push(e.stack ?? String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') report.consoleErrors.push(m.text());
      else if (m.type() === 'warning') report.consoleWarnings.push(m.text());
    });
    page.on('requestfailed', (r) => report.failedRequests.push(`${r.failure()?.errorText ?? 'failed'} ${r.url()}`));
    page.on('response', (r) => {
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
          case 'scroll': await page.evaluate((y) => window.scrollTo(0, y), Number(arg)); break;
          case 'wait': await page.waitForTimeout(Number(arg)); break;
          case 'wait-for': await page.waitForSelector(arg, { state: 'visible' }); break;
          case 'goto': await page.goto(arg, { waitUntil: 'load' }); break;
          case 'eval': {
            const value = await page.evaluate((src) => {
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
    await browser.close();
  }

  console.log(JSON.stringify(report, null, 2));
  const broken = report.pageErrors.length + report.consoleErrors.length > 0;
  process.exit(report.error ? 1 : opts.strict && broken ? 1 : 0);
}

function fail(msg: string): never {
  console.error(`${msg}\n\n${HELP}`);
  process.exit(2);
}

if (import.meta.main) {
  await main();
}
