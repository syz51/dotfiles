import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  chromiumLaunchOptions,
  defaultFallbackSkillDirs,
  ensurePlaywrightSynced,
  findMatchingFallbackSkillDir,
  findSelectorDelimiter,
  findWorktreeMainSkillDir,
  firstErrorLine,
  formatMissingBrowserError,
  formatStepError,
  isMissingBrowserError,
  launchBrowser,
  MissingBrowserError,
  parseElementArg,
  parseFillArg,
  readDeclaredPlaywrightVersion,
  readInstalledPlaywrightVersion,
  readPlaywrightVersionDrift,
  resolvePlaywrightInstall,
  resolveShotPath,
  runSetupScript,
  sanitizePlaywrightError,
  splitFillArg,
} from "../skills/headless-browser/scripts/browse.ts";

const SKILL_DIR = join(import.meta.dir, "..", "skills", "headless-browser");
const SCRIPT = join(SKILL_DIR, "scripts", "browse.ts");
const HAS_PLAYWRIGHT =
  existsSync(join(SKILL_DIR, "node_modules", "playwright")) ||
  findMatchingFallbackSkillDir(SKILL_DIR) !== null;

describe("browse.ts --fill selector/value splitting", () => {
  test.each([
    ["plain id selector", "#search=hello", "#search", "hello"],
    ["plain class selector", ".query=world", ".query", "world"],
    ["plain tag selector with '=' in value", "input=a=b=c", "input", "a=b=c"],
    ["unquoted attribute selector", "input[name=q]=tuios", "input[name=q]", "tuios"],
    ["unquoted attribute selector with '=' in value", "input[data-x=1]=a=b", "input[data-x=1]", "a=b"],
    ["double-quoted attribute selector", 'input[name="q"]=hello', 'input[name="q"]', "hello"],
    ["double-quoted attribute selector with '=' in both", 'textarea[aria-label="a=b"]=x=y', 'textarea[aria-label="a=b"]', "x=y"],
    ["single-quoted attribute selector", "[data-testid='team-invite-email']=alex@example.com", "[data-testid='team-invite-email']", "alex@example.com"],
    ["single-quoted attribute with '=' in value", "input[data-expr='a=1']=b=2", "input[data-expr='a=1']", "b=2"],
    ["multiple attribute selectors", 'input[type="text"][name="q"]=hello', 'input[type="text"][name="q"]', "hello"],
    ["CSS attribute operators (^=, *=, ~=)", 'input[name^="user_"][aria-label*="a=b" i]=alice', 'input[name^="user_"][aria-label*="a=b" i]', "alice"],
    ["closing bracket inside double-quoted attribute", 'input[aria-label="a]b=c"]=hello', 'input[aria-label="a]b=c"]', "hello"],
    ["opening bracket inside double-quoted attribute", 'input[aria-label="a[b=c"]=hello', 'input[aria-label="a[b=c"]', "hello"],
    ["single quote inside double-quoted attribute", 'input[aria-label="it\'s=fine"]=ok', 'input[aria-label="it\'s=fine"]', "ok"],
    ["double quote inside single-quoted attribute", "input[aria-label='say \"hi\"=1']=ok", "input[aria-label='say \"hi\"=1']", "ok"],
    ["escaped double quotes inside double quotes", 'input[aria-label="say \\"hi\\"=1"]=val', 'input[aria-label="say \\"hi\\"=1"]', "val"],
    ["escaped single quotes inside single quotes", "input[aria-label='it\\'s=1']=val", "input[aria-label='it\\'s=1']", "val"],
    ["escaped backslash before closing quote", 'input[aria-label="path\\\\"]=val', 'input[aria-label="path\\\\"]', "val"],
    ["escaped '=' outside brackets", "input\\#a\\=b=val", "input\\#a\\=b", "val"],
    ["escaped '[' outside quotes", "\\#a\\[b=val", "\\#a\\[b", "val"],
    ["escaped quote outside quotes", '\\#a\\"b=val', '\\#a\\"b', "val"],
    ["escaped backslash right before delimiter", "input\\\\=val", "input\\\\", "val"],
    ["nested brackets", "div[data-x=[1=2]]=val", "div[data-x=[1=2]]", "val"],
    ["functional pseudo-class :has() with attribute selector", 'form:has(input[name="a=b"]) input[name="q"]=hello', 'form:has(input[name="a=b"]) input[name="q"]', "hello"],
    ["functional pseudo-class with quoted '='", 'label:has-text("a=b") + input=hello', 'label:has-text("a=b") + input', "hello"],
    ["functional pseudo-class with unquoted '='", "label:has-text(a=b) + input=hello", "label:has-text(a=b) + input", "hello"],
    ["empty value clears input", 'input[name="q"]=', 'input[name="q"]', ""],
    ["empty value on plain selector", "#email=", "#email", ""],
    ["value preserves spaces, quotes, and unmatched brackets", 'input[name="q"]=  don\'t [break  ', 'input[name="q"]', "  don't [break  "],
    ["URL query string in value", 'input[name="url"]=https://example.com/?a=1&b=2', 'input[name="url"]', "https://example.com/?a=1&b=2"],
    ["Playwright data-testid engine selector", "data-testid=team-invite-email=alex@example.com", "data-testid=team-invite-email", "alex@example.com"],
    ["Playwright css engine selector with attribute", "css=input[name=q]=tuios", "css=input[name=q]", "tuios"],
    ["Playwright xpath engine selector with attribute", 'xpath=//input[@name="q"]=tuios', 'xpath=//input[@name="q"]', "tuios"],
    ["Playwright role engine selector with attribute", 'role=textbox[name="Email"]=alex@example.com', 'role=textbox[name="Email"]', "alex@example.com"],
    ["Playwright chained >> selector with engine prefixes", "form >> nth=0 >> data-testid=team-invite-email=alex@example.com", "form >> nth=0 >> data-testid=team-invite-email", "alex@example.com"],
    ["plain tag selector whose value looks like engine prefix", "input=data-testid=foo", "input", "data-testid=foo"],
  ])("parses %s", (_label, input, selector, value) => {
    expect(parseFillArg(input)).toEqual({ selector, value });
    expect(splitFillArg(input)).toEqual({ selector, value });
  });

  test.each([
    ["missing '=' on plain selector", "#search"],
    ["only '=' inside unquoted attribute selector", "input[name=q]"],
    ["only '=' inside quoted attribute selector", 'textarea[aria-label="a=b"]'],
    ["Playwright engine selector missing '=TEXT'", "data-testid=team-invite-email"],
    ["Playwright css engine selector missing '=TEXT'", "css=input[name=q]"],
    ["unclosed bracket", "input[name=q=hello"],
    ["unclosed quote", 'input[name="q]=hello'],
    ["unclosed paren", "label:has-text(a=b=hello"],
    ["escaped '=' with no delimiter", "input\\=hello"],
    ["trailing backslash with no delimiter", "input\\"],
    ["empty selector", "=hello"],
    ["whitespace-only selector", "   =hello"],
    ["empty string", ""],
  ])("rejects %s", (_label, input) => {
    expect(splitFillArg(input)).toBeNull();
    expect(() => parseFillArg(input)).toThrow("--fill takes SEL=TEXT");
  });
});

describe("browse.ts --element selector/path splitting", () => {
  test.each([
    ["plain selector without path", "main", { selector: "main" }],
    ["plain selector with path", "main=out.png", { selector: "main", path: "out.png" }],
    ["case-insensitive .PNG suffix", "main=OUT.PNG", { selector: "main", path: "OUT.PNG" }],
    ["attribute selector containing .png without path", 'img[src="logo.png"]', { selector: 'img[src="logo.png"]' }],
    ["unquoted attribute selector containing .png without path", "img[src=logo.png]", { selector: "img[src=logo.png]" }],
    ["attribute selector with '=' and output path", 'div[data-id="a=b"]=shot.png', { selector: 'div[data-id="a=b"]', path: "shot.png" }],
    ["Playwright text selector without path", "text=Save", { selector: "text=Save" }],
    ["Playwright text selector with output path", "text=Save=shot.png", { selector: "text=Save", path: "shot.png" }],
    ["Playwright text selector with unquoted apostrophe and path", "text=Don't save=shot.png", { selector: "text=Don't save", path: "shot.png" }],
    ["Playwright text selector with unclosed paren and path", "text=Step (1=shot.png", { selector: "text=Step (1", path: "shot.png" }],
    ["Playwright css engine selector with attribute and path", "css=div[a=1]=shot.png", { selector: "css=div[a=1]", path: "shot.png" }],
    ["empty selector before .png does not split", "=shot.png", { selector: "=shot.png" }],
    ["whitespace-only selector before .png does not split", "   =shot.png", { selector: "   =shot.png" }],
  ])("parses %s", (_label, input, expected) => {
    expect(parseElementArg(input)).toEqual(expected);
  });

  test("findSelectorDelimiter skips Playwright engine prefixes and finds the delimiter", () => {
    expect(findSelectorDelimiter("css=div[a=1]=value")).toBe(12);
    expect(findSelectorDelimiter("data-testid=email=a=b")).toBe(17);
  });
});

describe("browse.ts screenshot path resolution", () => {
  test("resolves relative paths under --dir, keeps absolute paths, and falls back to numbered name", () => {
    const dir = "/tmp/scratch/shots";
    expect(resolveShotPath(dir, "nav.png", "20260101-000000-1.png")).toBe("/tmp/scratch/shots/nav.png");
    expect(resolveShotPath(dir, "sub/nav.png", "20260101-000000-1.png")).toBe("/tmp/scratch/shots/sub/nav.png");
    expect(resolveShotPath(dir, "./nav.png", "20260101-000000-1.png")).toBe("/tmp/scratch/shots/nav.png");
    expect(resolveShotPath(dir, "/var/out/abs.png", "20260101-000000-1.png")).toBe("/var/out/abs.png");
    expect(resolveShotPath(dir, undefined, "20260101-000000-1.png")).toBe("/tmp/scratch/shots/20260101-000000-1.png");
    expect(resolveShotPath(dir, "", "20260101-000000-1.png")).toBe("/tmp/scratch/shots/20260101-000000-1.png");
  });
});

describe("browse.ts missing-browser handling and npx sanitization", () => {
  const RAW_PLAYWRIGHT_ERROR = new Error(
    [
      "browserType.launch: Executable doesn't exist at /Users/test/Library/Caches/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell",
      "╔═════════════════════════════════════════════════════════════════════════╗",
      "║ Looks like Playwright was just installed or updated.                    ║",
      "║ Please run the following command to download new browsers:              ║",
      "║                                                                         ║",
      "║     npx playwright install                                              ║",
      "║                                                                         ║",
      "║ <3 Playwright Team                                                      ║",
      "╚═════════════════════════════════════════════════════════════════════════╝",
    ].join("\n"),
  );

  test("sanitizePlaywrightError replaces npx playwright with bunx playwright", () => {
    expect(sanitizePlaywrightError("Please run: npx playwright install")).toBe("Please run: bunx playwright install");
    expect(sanitizePlaywrightError("Install deps: sudo npx playwright install-deps chromium")).toBe(
      "Install deps: sudo bunx playwright install-deps chromium",
    );
    expect(sanitizePlaywrightError("normal error without command")).toBe("normal error without command");
  });

  test("isMissingBrowserError distinguishes missing browser binaries from other errors", () => {
    expect(isMissingBrowserError(RAW_PLAYWRIGHT_ERROR)).toBe(true);
    expect(isMissingBrowserError(new Error("No chromium-based browser found on the system."))).toBe(true);
    expect(isMissingBrowserError(new Error("Please run the following command to download one:\n  npx playwright install"))).toBe(true);
    expect(isMissingBrowserError(new Error("Target page, context or browser has been closed"))).toBe(false);
    expect(isMissingBrowserError(new Error("Missing system dependencies. Run sudo npx playwright install-deps"))).toBe(false);
  });

  test("formatMissingBrowserError points to setup.sh and bunx without leaking npx", () => {
    const setupScript = "/tmp/headless-browser/scripts/setup.sh";
    const msg = formatMissingBrowserError(setupScript, {
      cause: new Error("Executable doesn't exist; run npx playwright install"),
      setupDetail: "failed after npx playwright install",
    });
    expect(msg).toContain(`Run: sh ${setupScript}`);
    expect(msg).toContain("bunx playwright install chromium-headless-shell");
    expect(msg).toContain("Auto-setup failed: failed after bunx playwright install");
    expect(msg).not.toMatch(/\bnpx\b/i);

    const boxedMsg = formatMissingBrowserError(setupScript, {
      cause: new Error(
        "\n╔══════════════════════════════════════════════╗\n║ No chromium-based browser found on the system. ║\n║     npx playwright install chromium          ║\n╚══════════════════════════════════════════════╝",
      ),
    });
    expect(boxedMsg).toContain("Launch error: No chromium-based browser found on the system.");
    expect(boxedMsg).not.toContain("╔");
    expect(boxedMsg).not.toMatch(/\bnpx\b/i);
  });

  test("runSetupScript prefers stderr over long stdout when setup fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-setup-stderr-"));
    try {
      const script = join(dir, "setup.sh");
      writeFileSync(
        script,
        "#!/bin/sh\nprintf 'real stderr failure reason\\n' >&2\nawk 'BEGIN { for (i=0; i<500; i++) printf \"x\" }'\nexit 1\n",
      );
      chmodSync(script, 0o755);
      const res = runSetupScript(script);
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.detail).toContain("real stderr failure reason");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readPlaywrightVersionDrift and ensurePlaywrightSynced detect version drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-drift-"));
    try {
      mkdirSync(join(dir, "node_modules", "playwright"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { playwright: "1.66.1" } }));
      writeFileSync(join(dir, "node_modules", "playwright", "package.json"), JSON.stringify({ version: "1.66.1" }));
      expect(readPlaywrightVersionDrift(dir)).toBeNull();

      let calls = 0;
      const noop = () => {
        calls++;
        return { ok: true, exitCode: 0, detail: "" };
      };
      expect(ensurePlaywrightSynced(dir, join(dir, "scripts", "setup.sh"), { runSetup: noop })).toEqual({ attempted: false });
      expect(calls).toBe(0);

      writeFileSync(join(dir, "node_modules", "playwright", "package.json"), JSON.stringify({ version: "1.65.2" }));
      expect(readPlaywrightVersionDrift(dir)).toEqual({ declared: "1.66.1", installed: "1.65.2" });

      expect(ensurePlaywrightSynced(dir, join(dir, "scripts", "setup.sh"), { autoSetup: false, runSetup: noop })).toEqual({
        attempted: false,
      });
      expect(calls).toBe(0);

      expect(ensurePlaywrightSynced(dir, join(dir, "scripts", "setup.sh"), { runSetup: noop })).toEqual({ attempted: true });
      expect(calls).toBe(1);

      const failing = () => ({ ok: false, exitCode: 1, detail: "offline: npx playwright install" });
      expect(ensurePlaywrightSynced(dir, join(dir, "scripts", "setup.sh"), { runSetup: failing })).toEqual({
        attempted: true,
        detail: "offline: npx playwright install",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("launchBrowser auto-runs setup.sh once and retries on missing browser", async () => {
    let launches = 0;
    let setups = 0;
    const fakeBrowser = { ok: true };
    const result = await launchBrowser(
      async () => {
        launches++;
        if (launches === 1) throw RAW_PLAYWRIGHT_ERROR;
        return fakeBrowser;
      },
      {
        setupScript: "/tmp/hb/scripts/setup.sh",
        runSetup: () => {
          setups++;
          return { ok: true, exitCode: 0, detail: "" };
        },
      },
    );
    expect(result).toBe(fakeBrowser);
    expect(launches).toBe(2);
    expect(setups).toBe(1);
  });

  async function captureError(fn) {
    try {
      await fn();
    } catch (err) {
      return err;
    }
    throw new Error("expected function to throw");
  }

  test("launchBrowser throws MissingBrowserError without npx when auto-setup is disabled or fails", async () => {
    let setups = 0;
    const disabledErr = await captureError(() =>
      launchBrowser(
        async () => {
          throw RAW_PLAYWRIGHT_ERROR;
        },
        {
          setupScript: "/tmp/hb/scripts/setup.sh",
          autoSetup: false,
          runSetup: () => {
            setups++;
            return { ok: true, exitCode: 0, detail: "" };
          },
        },
      ),
    );
    expect(disabledErr).toBeInstanceOf(MissingBrowserError);
    expect(disabledErr.message).toContain("sh /tmp/hb/scripts/setup.sh");
    expect(disabledErr.message).toContain("bunx playwright install chromium-headless-shell");
    expect(disabledErr.message).not.toMatch(/\bnpx\b/i);
    expect(setups).toBe(0);

    const failedErr = await captureError(() =>
      launchBrowser(
        async () => {
          throw RAW_PLAYWRIGHT_ERROR;
        },
        {
          setupScript: "/tmp/hb/scripts/setup.sh",
          runSetup: () => {
            setups++;
            return { ok: false, exitCode: 1, detail: "network down" };
          },
        },
      ),
    );
    expect(failedErr).toBeInstanceOf(MissingBrowserError);
    expect(failedErr.message).toContain("Auto-setup failed: network down");
    expect(failedErr.message).not.toMatch(/\bnpx\b/i);
    expect(setups).toBe(1);
  });

  test("launchBrowser does not re-run setup when already attempted or loop on persistent missing binary", async () => {
    let setups = 0;
    const alreadyErr = await captureError(() =>
      launchBrowser(
        async () => {
          throw RAW_PLAYWRIGHT_ERROR;
        },
        {
          setupScript: "/tmp/hb/scripts/setup.sh",
          setupAlreadyAttempted: true,
          priorSetupDetail: "offline",
          runSetup: () => {
            setups++;
            return { ok: true, exitCode: 0, detail: "" };
          },
        },
      ),
    );
    expect(alreadyErr).toBeInstanceOf(MissingBrowserError);
    expect(alreadyErr.message).toContain("Auto-setup failed: offline");
    expect(alreadyErr.message).not.toMatch(/\bnpx\b/i);
    expect(setups).toBe(0);

    const persistentErr = await captureError(() =>
      launchBrowser(
        async () => {
          throw RAW_PLAYWRIGHT_ERROR;
        },
        {
          setupScript: "/tmp/hb/scripts/setup.sh",
          runSetup: () => {
            setups++;
            return { ok: true, exitCode: 0, detail: "" };
          },
        },
      ),
    );
    expect(persistentErr).toBeInstanceOf(MissingBrowserError);
    expect(persistentErr.message).toContain("setup.sh completed, but the browser binary is still missing");
    expect(persistentErr.message).not.toMatch(/\bnpx\b/i);
    expect(setups).toBe(1);
  });

  test("launchBrowser sanitizes non-missing-browser launch errors without running setup", async () => {
    let setups = 0;
      const depErr = await captureError(() =>
      launchBrowser(
        async () => {
          throw new Error("Missing system deps. Run: sudo npx playwright install-deps chromium");
        },
        {
          setupScript: "/tmp/hb/scripts/setup.sh",
          runSetup: () => {
            setups++;
            return { ok: true, exitCode: 0, detail: "" };
          },
        },
      ),
    );
    expect(depErr).not.toBeInstanceOf(MissingBrowserError);
    expect(depErr.message).toContain("sudo bunx playwright install-deps chromium");
    expect(depErr.message).not.toMatch(/\bnpx\b/i);
    expect(setups).toBe(0);
  });
});

describe("browse.ts worktree fallback and missing-node_modules auto-setup", () => {
  function writeFakePlaywright(skillDir, version, title = "Fallback") {
    const pwDir = join(skillDir, "node_modules", "playwright");
    mkdirSync(pwDir, { recursive: true });
    writeFileSync(
      join(pwDir, "package.json"),
      JSON.stringify({ name: "playwright", version, type: "module", main: "index.js" }),
    );
    writeFileSync(
      join(pwDir, "index.js"),
      `import { writeFileSync } from "node:fs";
export const chromium = {
  async launch() {
    return {
      async newPage() {
        return {
          setDefaultTimeout() {},
          on() {},
          async goto() { return { status: () => 200 }; },
          async screenshot({ path }) { writeFileSync(path, "png"); },
          url() { return "http://127.0.0.1:1/"; },
          async title() { return ${JSON.stringify(title)}; },
        };
      },
      async close() {},
    };
  },
};
`,
    );
  }

  test("findWorktreeMainSkillDir resolves linked worktree main checkout and ignores main/submodule repos", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-wt-")));
    try {
      const mainRepo = join(root, "main-repo");
      const mainSkill = join(mainRepo, "agents", "skills", "headless-browser");
      const worktreeMeta = join(mainRepo, ".git", "worktrees", "task-1");
      const linkedRepo = join(root, "linked-wt");
      const linkedSkill = join(linkedRepo, "agents", "skills", "headless-browser");

      mkdirSync(mainSkill, { recursive: true });
      mkdirSync(worktreeMeta, { recursive: true });
      mkdirSync(linkedSkill, { recursive: true });
      writeFileSync(join(worktreeMeta, "commondir"), "../..\n");
      writeFileSync(join(linkedRepo, ".git"), `gitdir: ${worktreeMeta}\n`);

      expect(findWorktreeMainSkillDir(linkedSkill)).toBe(mainSkill);
      expect(findWorktreeMainSkillDir(mainSkill)).toBeNull();

      // Submodule-like .git file without commondir stops walking and returns null.
      const subRepo = join(linkedRepo, "sub");
      const subSkill = join(subRepo, "agents", "skills", "headless-browser");
      const subMeta = join(mainRepo, ".git", "modules", "sub");
      mkdirSync(subSkill, { recursive: true });
      mkdirSync(subMeta, { recursive: true });
      writeFileSync(join(subRepo, ".git"), `gitdir: ${subMeta}\n`);
      expect(findWorktreeMainSkillDir(subSkill)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("defaultFallbackSkillDirs deduplicates symlinks and excludes self", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-fb-dirs-")));
    try {
      const home = join(root, "home");
      const cfgSkill = join(home, ".config", "agents", "skills", "headless-browser");
      const gemSkillsDir = join(home, ".gemini", "config", "skills");
      const gemSkill = join(gemSkillsDir, "headless-browser");
      const otherSkill = join(root, "other", "headless-browser");

      mkdirSync(cfgSkill, { recursive: true });
      mkdirSync(gemSkillsDir, { recursive: true });
      mkdirSync(otherSkill, { recursive: true });
      symlinkSync(cfgSkill, gemSkill);

      expect(defaultFallbackSkillDirs(cfgSkill, home)).toEqual([]);
      expect(defaultFallbackSkillDirs(gemSkill, home)).toEqual([]);
      expect(defaultFallbackSkillDirs(otherSkill, home)).toEqual([cfgSkill]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolvePlaywrightInstall falls back on version match, skips on mismatch, and auto-runs setup.sh", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-resolve-")));
    try {
      const wtSkill = join(root, "wt-skill");
      const wtSetup = join(wtSkill, "scripts", "setup.sh");
      const installedSkill = join(root, "installed-skill");
      const installedSetup = join(installedSkill, "scripts", "setup.sh");

      mkdirSync(join(wtSkill, "scripts"), { recursive: true });
      mkdirSync(join(installedSkill, "scripts"), { recursive: true });
      writeFileSync(join(wtSkill, "package.json"), JSON.stringify({ dependencies: { playwright: "1.66.1" } }));
      writeFileSync(join(installedSkill, "package.json"), JSON.stringify({ dependencies: { playwright: "1.66.1" } }));
      writeFileSync(installedSetup, "#!/bin/sh\nexit 0\n");
      writeFakePlaywright(installedSkill, "1.66.1");

      expect(readDeclaredPlaywrightVersion(wtSkill)).toBe("1.66.1");
      expect(readInstalledPlaywrightVersion(installedSkill)).toBe("1.66.1");

      // 1. Version matches: falls back without calling setup even when autoSetup is false.
      let setupCalls = 0;
      const runSetup = () => {
        setupCalls++;
        return { ok: true, exitCode: 0, detail: "" };
      };
      const matched = resolvePlaywrightInstall(wtSkill, wtSetup, {
        autoSetup: false,
        fallbackDirs: [installedSkill],
        runSetup,
      });
      expect(matched.ok).toBe(true);
      if (matched.ok) {
        expect(matched.source).toBe("fallback");
        expect(matched.skillDir).toBe(installedSkill);
        expect(matched.setupScript).toBe(installedSetup);
        expect(matched.setupAttempted).toBe(false);
      }
      expect(setupCalls).toBe(0);

      // 2. Version mismatch: skips fallback; with autoSetup=false returns error naming setup.sh.
      writeFileSync(join(wtSkill, "package.json"), JSON.stringify({ dependencies: { playwright: "1.67.0" } }));
      expect(findMatchingFallbackSkillDir(wtSkill, [installedSkill])).toBeNull();
      const mismatchedNoAuto = resolvePlaywrightInstall(wtSkill, wtSetup, {
        autoSetup: false,
        fallbackDirs: [installedSkill],
        runSetup,
      });
      expect(mismatchedNoAuto.ok).toBe(false);
      if (!mismatchedNoAuto.ok) {
        expect(mismatchedNoAuto.message).toContain(`sh ${wtSetup}`);
      }
      expect(setupCalls).toBe(0);

      // 3. Auto-setup failure sanitizes npx and reports detail.
      const failedAuto = resolvePlaywrightInstall(wtSkill, wtSetup, {
        autoSetup: true,
        fallbackDirs: [installedSkill],
        runSetup: () => {
          setupCalls++;
          return { ok: false, exitCode: 1, detail: "failed: npx playwright install" };
        },
      });
      expect(failedAuto.ok).toBe(false);
      if (!failedAuto.ok) {
        expect(failedAuto.message).toContain(`sh ${wtSetup}`);
        expect(failedAuto.message).toContain("Auto-setup failed: failed: bunx playwright install");
        expect(failedAuto.message).not.toMatch(/\bnpx\b/i);
      }
      expect(setupCalls).toBe(1);

      // 4. Auto-setup exits 0 without installing playwright reports clear failure.
      const noopAuto = resolvePlaywrightInstall(wtSkill, wtSetup, {
        autoSetup: true,
        fallbackDirs: [installedSkill],
        runSetup: () => {
          setupCalls++;
          return { ok: true, exitCode: 0, detail: "" };
        },
      });
      expect(noopAuto.ok).toBe(false);
      if (!noopAuto.ok) {
        expect(noopAuto.message).toContain("setup.sh completed, but playwright is still not installed");
      }
      expect(setupCalls).toBe(2);

      // 5. Auto-setup installs playwright and succeeds with source='installed'.
      const installedAuto = resolvePlaywrightInstall(wtSkill, wtSetup, {
        autoSetup: true,
        fallbackDirs: [installedSkill],
        runSetup: () => {
          setupCalls++;
          writeFakePlaywright(wtSkill, "1.67.0", "Installed");
          return { ok: true, exitCode: 0, detail: "" };
        },
      });
      expect(installedAuto.ok).toBe(true);
      if (installedAuto.ok) {
        expect(installedAuto.source).toBe("installed");
        expect(installedAuto.skillDir).toBe(wtSkill);
        expect(installedAuto.setupAttempted).toBe(true);
      }
      expect(setupCalls).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI resolves fallback in a linked worktree and auto-installs via setup.sh when no fallback matches", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-wt-cli-")));
    try {
      const emptyHome = join(root, "empty-home");
      const mainRepo = join(root, "main-repo");
      const mainSkill = join(mainRepo, "agents", "skills", "headless-browser");
      const worktreeMeta = join(mainRepo, ".git", "worktrees", "task-wt");
      const linkedRepo = join(root, "linked-wt");
      const linkedSkill = join(linkedRepo, "agents", "skills", "headless-browser");
      const linkedBrowse = join(linkedSkill, "scripts", "browse.ts");
      const linkedSetup = join(linkedSkill, "scripts", "setup.sh");
      const setupLog = join(root, "setup.log");
      const shotDir = join(root, "shots");

      mkdirSync(emptyHome, { recursive: true });
      mkdirSync(join(mainSkill, "scripts"), { recursive: true });
      mkdirSync(worktreeMeta, { recursive: true });
      mkdirSync(join(linkedSkill, "scripts"), { recursive: true });
      writeFileSync(join(worktreeMeta, "commondir"), "../..\n");
      writeFileSync(join(linkedRepo, ".git"), `gitdir: ${worktreeMeta}\n`);

      copyFileSync(SCRIPT, linkedBrowse);
      writeFileSync(join(mainSkill, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));
      writeFileSync(join(linkedSkill, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));
      writeFakePlaywright(mainSkill, "1.66.1", "FromMainWorktree");

      // Setup script that installs local fake playwright if invoked.
      writeFileSync(
        linkedSetup,
        `#!/bin/sh
set -eu
echo "noisy install stdout"
echo "ran" >> ${JSON.stringify(setupLog)}
if [ "\${FAIL_SETUP:-0}" = "1" ]; then
  echo "network down: npx playwright install" >&2
  exit 1
fi
mkdir -p ${JSON.stringify(join(linkedSkill, "node_modules", "playwright"))}
cat > ${JSON.stringify(join(linkedSkill, "node_modules", "playwright", "package.json"))} <<'EOF'
{"name":"playwright","version":"1.67.0","type":"module","main":"index.js"}
EOF
cat > ${JSON.stringify(join(linkedSkill, "node_modules", "playwright", "index.js"))} <<'EOF'
import { writeFileSync } from "node:fs";
export const chromium = {
  async launch() {
    return {
      async newPage() {
        return {
          setDefaultTimeout() {},
          on() {},
          async goto() { return { status: () => 200 }; },
          async screenshot({ path }) { writeFileSync(path, "png"); },
          url() { return "http://127.0.0.1:1/"; },
          async title() { return "FromAutoSetup"; },
        };
      },
      async close() {},
    };
  },
};
EOF
`,
      );
      chmodSync(linkedSetup, 0o755);

      const isolatedEnv = { ...process.env, HOME: emptyHome };

      // 1. Linked worktree without local node_modules falls back to main checkout's matching node_modules
      //    without calling setup.sh, even when HEADLESS_BROWSER_NO_AUTO_SETUP=1.
      const wtFallback = Bun.spawnSync(["bun", linkedBrowse, "http://127.0.0.1:1", "--dir", shotDir], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...isolatedEnv, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      expect(wtFallback.exitCode).toBe(0);
      expect(JSON.parse(wtFallback.stdout.toString()).title).toBe("FromMainWorktree");
      expect(existsSync(setupLog)).toBe(false);
      expect(existsSync(join(linkedSkill, "node_modules"))).toBe(false);

      // 2. When worktree bumps Playwright version, mismatched main fallback is skipped:
      //    HEADLESS_BROWSER_NO_AUTO_SETUP=1 exits 3 without running setup.sh.
      writeFileSync(join(linkedSkill, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.67.0" } }));
      const mismatchedNoAuto = Bun.spawnSync(["bun", linkedBrowse, "http://127.0.0.1:1", "--dir", shotDir], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...isolatedEnv, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      expect(mismatchedNoAuto.exitCode).toBe(3);
      expect(mismatchedNoAuto.stderr.toString()).toContain(`sh ${linkedSetup}`);
      expect(existsSync(setupLog)).toBe(false);

      // 3. With auto-setup enabled and failing setup.sh, exits 3 with sanitized detail.
      const failAuto = Bun.spawnSync(["bun", linkedBrowse, "http://127.0.0.1:1", "--dir", shotDir], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...isolatedEnv, FAIL_SETUP: "1" },
      });
      expect(failAuto.exitCode).toBe(3);
      expect(failAuto.stderr.toString()).toContain("Auto-setup failed:");
      expect(failAuto.stderr.toString()).toContain("bunx playwright install");
      expect(failAuto.stderr.toString()).not.toMatch(/\bnpx\b/i);

      // 4. With auto-setup enabled and succeeding setup.sh, installs locally and prints clean JSON.
      rmSync(setupLog, { force: true });
      const autoInstalled = Bun.spawnSync(["bun", linkedBrowse, "http://127.0.0.1:1", "--dir", shotDir], {
        stdout: "pipe",
        stderr: "pipe",
        env: isolatedEnv,
      });
      expect(autoInstalled.exitCode).toBe(0);
      expect(JSON.parse(autoInstalled.stdout.toString()).title).toBe("FromAutoSetup");
      expect(readFileSync(setupLog, "utf8").trim().split("\n")).toEqual(["ran"]);

      // 5. Non-worktree checkout falls back to $HOME/.config/agents/skills/headless-browser when versions match.
      const homeWithInstall = join(root, "home-with-install");
      const homeSkill = join(homeWithInstall, ".config", "agents", "skills", "headless-browser");
      const standaloneSkill = join(root, "standalone");
      const standaloneBrowse = join(standaloneSkill, "scripts", "browse.ts");
      mkdirSync(join(standaloneSkill, "scripts"), { recursive: true });
      copyFileSync(SCRIPT, standaloneBrowse);
      writeFileSync(join(standaloneSkill, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));
      writeFakePlaywright(homeSkill, "1.66.1", "FromHomeConfig");

      const homeFallback = Bun.spawnSync(["bun", standaloneBrowse, "http://127.0.0.1:1", "--dir", shotDir], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: homeWithInstall, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      expect(homeFallback.exitCode).toBe(0);
      expect(JSON.parse(homeFallback.stdout.toString()).title).toBe("FromHomeConfig");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("browse.ts CLI", () => {
  test("--help prints usage and exits 0", () => {
    const result = Bun.spawnSync(["bun", SCRIPT, "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    const out = result.stdout.toString();
    expect(out).toContain("--fill SEL=TEXT");
    expect(out).toContain("--element SEL[=PATH]");
    expect(out).toMatch(/relative PATH is\s+resolved under --dir/i);
  });

  test("CLI resolves relative --shot, --full, and --element PATHs under --dir and leaves cwd clean", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-paths-")));
    try {
      const scriptsDir = join(root, "scripts");
      const pwDir = join(root, "node_modules", "playwright");
      const fakeBrowse = join(scriptsDir, "browse.ts");
      const repoCwd = join(root, "repo");
      const shotDir = join(root, "shots");
      const absDir = join(root, "explicit");
      const defaultTmp = join(root, "default-tmp");

      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(pwDir, { recursive: true });
      mkdirSync(repoCwd, { recursive: true });
      mkdirSync(defaultTmp, { recursive: true });
      copyFileSync(SCRIPT, fakeBrowse);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));
      writeFileSync(join(pwDir, "package.json"), JSON.stringify({ name: "playwright", version: "1.66.1", type: "module", main: "index.js" }));
      writeFileSync(
        join(pwDir, "index.js"),
        `import { writeFileSync } from "node:fs";
export const chromium = {
  async launch() {
    return {
      async newPage() {
        return {
          setDefaultTimeout() {},
          on() {},
          async goto() { return { status: () => 200 }; },
          async screenshot({ path, fullPage }) { writeFileSync(path, fullPage ? "full" : "shot"); },
          locator(selector) {
            return {
              first() {
                return {
                  async screenshot({ path }) { writeFileSync(path, "element:" + selector); },
                };
              },
            };
          },
          url() { return "http://127.0.0.1:1/"; },
          async title() { return "Paths"; },
        };
      },
      async close() {},
    };
  },
};
`,
      );

      const absShot = join(absDir, "shot-abs.png");
      const absFull = join(absDir, "full-abs.png");
      const absElem = join(absDir, "elem-abs.png");

      const res = Bun.spawnSync(
        [
          "bun",
          fakeBrowse,
          "http://127.0.0.1:1",
          "--dir",
          shotDir,
          "--shot",
          "nav.png",
          "--shot",
          "nested/view.png",
          "--full",
          "full-rel.png",
          "--element",
          "main=el-rel.png",
          "--shot",
          absShot,
          "--full",
          absFull,
          "--element",
          `main=${absElem}`,
        ],
        { cwd: repoCwd, stdout: "pipe", stderr: "pipe" },
      );

      expect(res.exitCode).toBe(0);
      const report = JSON.parse(res.stdout.toString());
      expect(report.error).toBeNull();
      const expected = [
        join(shotDir, "nav.png"),
        join(shotDir, "nested", "view.png"),
        join(shotDir, "full-rel.png"),
        join(shotDir, "el-rel.png"),
        absShot,
        absFull,
        absElem,
      ];
      expect(report.screenshots).toEqual(expected);
      for (const file of expected) {
        expect(existsSync(file)).toBe(true);
      }
      expect(readFileSync(join(shotDir, "nav.png"), "utf8")).toBe("shot");
      expect(readFileSync(join(shotDir, "full-rel.png"), "utf8")).toBe("full");
      expect(readFileSync(join(shotDir, "el-rel.png"), "utf8")).toBe("element:main");
      expect(readFileSync(absShot, "utf8")).toBe("shot");
      expect(readFileSync(absFull, "utf8")).toBe("full");
      expect(readFileSync(absElem, "utf8")).toBe("element:main");
      expect(readdirSync(repoCwd)).toEqual([]);

      // Without --dir, a relative PATH resolves under $TMPDIR/headless-browser, not cwd.
      const defaultRes = Bun.spawnSync(
        ["bun", fakeBrowse, "http://127.0.0.1:1", "--shot", "default-rel.png"],
        { cwd: repoCwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, TMPDIR: defaultTmp } },
      );
      expect(defaultRes.exitCode).toBe(0);
      const defaultReport = JSON.parse(defaultRes.stdout.toString());
      const expectedDefault = resolve(defaultTmp, "headless-browser", "default-rel.png");
      expect(defaultReport.screenshots).toEqual([expectedDefault]);
      expect(existsSync(expectedDefault)).toBe(true);
      expect(readdirSync(repoCwd)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI handles missing browser, auto-repair, and version drift with clean JSON stdout and no npx", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-cli-")));
    try {
      const scriptsDir = join(root, "scripts");
      const pwDir = join(root, "node_modules", "playwright");
      const marker = join(root, "browser-installed");
      const setupLog = join(root, "setup-calls.log");
      const fakeBrowse = join(scriptsDir, "browse.ts");
      const fakeSetup = join(scriptsDir, "setup.sh");

      const emptyHome = join(root, "empty-home");
      mkdirSync(emptyHome, { recursive: true });
      mkdirSync(scriptsDir, { recursive: true });
      copyFileSync(SCRIPT, fakeBrowse);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));

      // 1. Missing node_modules/playwright with no fallback and auto-setup disabled exits 3 naming setup.sh.
      const missingPkg = Bun.spawnSync(["bun", fakeBrowse, "http://127.0.0.1:1"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: emptyHome, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      expect(missingPkg.exitCode).toBe(3);
      expect(missingPkg.stderr.toString()).toContain(`sh ${fakeSetup}`);
      expect(missingPkg.stderr.toString()).not.toMatch(/\bnpx\b/i);

      // Install fake playwright module that throws Playwright's missing-browser error until marker exists.
      mkdirSync(pwDir, { recursive: true });
      writeFileSync(join(pwDir, "package.json"), JSON.stringify({ name: "playwright", version: "1.66.1", type: "module", main: "index.js" }));
      writeFileSync(
        join(pwDir, "index.js"),
        `import { existsSync, writeFileSync } from "node:fs";
export const chromium = {
  async launch() {
    if (!existsSync(${JSON.stringify(marker)})) {
      throw new Error("Executable doesn't exist at /cache/chromium_headless_shell-1260\\nPlease run the following command to download new browsers:\\n\\n    npx playwright install\\n");
    }
    return {
      async newPage() {
        return {
          setDefaultTimeout() {},
          on() {},
          async goto() { return { status: () => 200 }; },
          async screenshot({ path }) { writeFileSync(path, "png"); },
          url() { return "http://127.0.0.1:1/"; },
          async title() { return "Synthetic"; },
        };
      },
      async close() {},
    };
  },
};
`,
      );
      writeFileSync(
        fakeSetup,
        `#!/bin/sh
set -eu
echo "noisy setup stdout that must not corrupt browse.ts JSON"
echo "ran" >> ${JSON.stringify(setupLog)}
if [ "\${FAIL_SETUP:-0}" = "1" ]; then
  echo "simulated setup failure" >&2
  exit 1
fi
touch ${JSON.stringify(marker)}
cat > ${JSON.stringify(join(pwDir, "package.json"))} <<'EOF'
{"name":"playwright","version":"1.66.1","type":"module","main":"index.js"}
EOF
`,
      );
      chmodSync(fakeSetup, 0o755);

      // 2. With auto-setup disabled, exits 3 with setup.sh + bunx guidance and no npx.
      const noAuto = Bun.spawnSync(["bun", fakeBrowse, "http://127.0.0.1:1", "--dir", join(root, "shots")], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      expect(noAuto.exitCode).toBe(3);
      expect(noAuto.stdout.toString()).toBe("");
      expect(noAuto.stderr.toString()).toContain(`sh ${fakeSetup}`);
      expect(noAuto.stderr.toString()).toContain("bunx playwright install chromium-headless-shell");
      expect(noAuto.stderr.toString()).not.toMatch(/\bnpx\b/i);
      expect(existsSync(setupLog)).toBe(false);

      // 3. When setup.sh fails, exits 3 with setup failure detail and no npx.
      const failAuto = Bun.spawnSync(["bun", fakeBrowse, "http://127.0.0.1:1", "--dir", join(root, "shots")], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, FAIL_SETUP: "1" },
      });
      expect(failAuto.exitCode).toBe(3);
      expect(failAuto.stderr.toString()).toContain("Auto-setup failed:");
      expect(failAuto.stderr.toString()).toContain("simulated setup failure");
      expect(failAuto.stderr.toString()).not.toMatch(/\bnpx\b/i);

      // 4. Auto-setup succeeds on missing browser and stdout remains valid JSON.
      rmSync(setupLog, { force: true });
      const repaired = Bun.spawnSync(["bun", fakeBrowse, "http://127.0.0.1:1", "--dir", join(root, "shots")], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(repaired.exitCode).toBe(0);
      const report = JSON.parse(repaired.stdout.toString());
      expect(report.title).toBe("Synthetic");
      expect(report.status).toBe(200);
      expect(report.error).toBeNull();
      expect(report.failedStep).toBeNull();
      expect(readFileSync(setupLog, "utf8").trim().split("\n")).toEqual(["ran"]);

      // 5. Version drift triggers setup.sh once before import, even when browser marker exists.
      rmSync(setupLog, { force: true });
      writeFileSync(join(pwDir, "package.json"), JSON.stringify({ name: "playwright", version: "1.65.2", type: "module", main: "index.js" }));
      const drifted = Bun.spawnSync(["bun", fakeBrowse, "http://127.0.0.1:1", "--dir", join(root, "shots")], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(drifted.exitCode).toBe(0);
      expect(JSON.parse(drifted.stdout.toString()).title).toBe("Synthetic");
      expect(readFileSync(setupLog, "utf8").trim().split("\n")).toEqual(["ran"]);
      expect(JSON.parse(readFileSync(join(pwDir, "package.json"), "utf8")).version).toBe("1.66.1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("formatStepError includes 1-based step index, kind, selector, and sanitized first error line", () => {
    expect(
      formatStepError(
        { index: 4, total: 9, kind: "click", arg: "button.save" },
        new Error("click: Timeout 15000ms exceeded.\nCall log:\n  - waiting for locator('button.save')"),
      ),
    ).toBe("step 4/9 --click 'button.save': click: Timeout 15000ms exceeded.");

    expect(
      formatStepError(
        { index: 2, total: 2, kind: "shot", arg: null },
        new Error("\npage.screenshot: Target page closed\nmore detail"),
      ),
    ).toBe("step 2/2 --shot: page.screenshot: Target page closed");

    expect(
      formatStepError(
        { index: 1, total: 3, kind: "eval", arg: "(() => {\n  return x;\n})()" },
        new Error("Run npx playwright install\nsecond line"),
      ),
    ).toBe("step 1/3 --eval '(() => {   return x; })()': Run bunx playwright install");

    expect(firstErrorLine("  \nfirst real line\nsecond line")).toBe("first real line");
  });

  test("CLI step failures report index, kind, selector, and failedStep JSON against an offline data: page", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hb-step-err-")));
    try {
      const scriptsDir = join(root, "scripts");
      const pwDir = join(root, "node_modules", "playwright");
      const callsLog = join(root, "calls.log");
      const fakeBrowse = join(scriptsDir, "browse.ts");

      mkdirSync(scriptsDir, { recursive: true });
      copyFileSync(SCRIPT, fakeBrowse);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));
      mkdirSync(pwDir, { recursive: true });
      writeFileSync(join(pwDir, "package.json"), JSON.stringify({ name: "playwright", version: "1.66.1", type: "module", main: "index.js" }));
      writeFileSync(
        join(pwDir, "index.js"),
        `import { appendFileSync, writeFileSync } from "node:fs";
const LOG = ${JSON.stringify(callsLog)};
export const chromium = {
  async launch() {
    return {
      async newPage() {
        let currentUrl = "";
        return {
          setDefaultTimeout() {},
          on() {},
          async goto(u) {
            currentUrl = u;
            appendFileSync(LOG, "goto:" + u + "\\n");
            if (u.includes("fail-goto")) throw new Error("page.goto: net::ERR_FAILED\\nCall log:\\n  - navigating");
            return { status: () => 200 };
          },
          async click(sel) {
            appendFileSync(LOG, "click:" + sel + "\\n");
            if (sel === "#missing-btn") {
              throw new Error("page.click: Timeout 500ms exceeded.\\nCall log:\\n  - waiting for locator('#missing-btn')");
            }
          },
          async screenshot({ path }) {
            appendFileSync(LOG, "shot:" + path + "\\n");
            if (path.includes("fail-shot")) throw new Error("page.screenshot: disk full\\nstack");
            writeFileSync(path, "png");
          },
          url() { return currentUrl; },
          async title() { return "Offline Page"; },
        };
      },
      async close() {},
    };
  },
};
`,
      );

      const dataUrl = "data:text/html,<button id=one>1</button><button id=two>2</button>";

      // 1. Third step fails clicking a missing selector: exits 1, names step 3, click, selector, and sets failedStep.
      const failed = Bun.spawnSync(
        [
          "bun",
          fakeBrowse,
          dataUrl,
          "--dir",
          join(root, "shots"),
          "--click",
          "#one",
          "--click",
          "#two",
          "--click",
          "#missing-btn",
          "--click",
          "#never-reached",
          "--shot",
        ],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" } },
      );
      expect(failed.exitCode).toBe(1);
      const failedReport = JSON.parse(failed.stdout.toString());
      expect(failedReport.error).toBe("step 3/5 --click '#missing-btn': page.click: Timeout 500ms exceeded.");
      expect(failedReport.failedStep).toEqual({ index: 3, total: 5, kind: "click", arg: "#missing-btn" });
      expect(readFileSync(callsLog, "utf8")).not.toContain("#never-reached");

      // 2. Run with no failed step exits 0 and reports no failed step.
      const ok = Bun.spawnSync(
        ["bun", fakeBrowse, dataUrl, "--dir", join(root, "shots"), "--click", "#one", "--click", "#two", "--shot"],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" } },
      );
      expect(ok.exitCode).toBe(0);
      const okReport = JSON.parse(ok.stdout.toString());
      expect(okReport.error).toBeNull();
      expect(okReport.failedStep).toBeNull();

      // 3. Step with no argument (--shot) fails: arg is null and message omits quotes.
      const shotFail = Bun.spawnSync(
        ["bun", fakeBrowse, dataUrl, "--dir", join(root, "fail-shot"), "--click", "#one", "--shot"],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" } },
      );
      expect(shotFail.exitCode).toBe(1);
      const shotFailReport = JSON.parse(shotFail.stdout.toString());
      expect(shotFailReport.error).toBe("step 2/2 --shot: page.screenshot: disk full");
      expect(shotFailReport.failedStep).toEqual({ index: 2, total: 2, kind: "shot", arg: null });

      // 4. Initial navigation failure before steps leaves failedStep null.
      const gotoFail = Bun.spawnSync(
        ["bun", fakeBrowse, "data:text/html,fail-goto", "--dir", join(root, "shots"), "--click", "#one"],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" } },
      );
      expect(gotoFail.exitCode).toBe(1);
      const gotoFailReport = JSON.parse(gotoFail.stdout.toString());
      expect(gotoFailReport.error).toBe("page.goto: net::ERR_FAILED");
      expect(gotoFailReport.failedStep).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("chromiumLaunchOptions isolates CFFIXED_USER_HOME on darwin and cleans up temp dir", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "hb-cfhome-test-"));
    try {
      const darwin = chromiumLaunchOptions({
        platform: "darwin",
        env: { PATH: "/usr/bin", UNDEF: undefined },
        tempRoot,
      });
      const cfHome = darwin.launchOptions.env?.CFFIXED_USER_HOME;
      expect(cfHome).toBeTruthy();
      expect(cfHome.startsWith(tempRoot)).toBe(true);
      expect(existsSync(cfHome)).toBe(true);
      expect(darwin.launchOptions.env?.PATH).toBe("/usr/bin");
      expect("UNDEF" in darwin.launchOptions.env).toBe(false);
      darwin.cleanup();
      expect(existsSync(cfHome)).toBe(false);

      const preset = chromiumLaunchOptions({
        platform: "darwin",
        env: { CFFIXED_USER_HOME: "/custom/cfhome" },
        tempRoot,
      });
      expect(preset.launchOptions).toEqual({});
      preset.cleanup();

      const linux = chromiumLaunchOptions({
        platform: "linux",
        env: { PATH: "/usr/bin" },
        tempRoot,
      });
      expect(linux.launchOptions).toEqual({});
      linux.cleanup();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("--session reuses a single browser launch across JSONL jobs, isolates pages, and recovers from bad requests", async () => {
    const root = mkdtempSync(join(tmpdir(), "hb-session-cli-"));
    try {
      const scriptsDir = join(root, "scripts");
      const pwDir = join(root, "node_modules", "playwright");
      const fakeBrowse = join(scriptsDir, "browse.ts");
      const stateFile = join(root, "session-state.json");
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(pwDir, { recursive: true });
      copyFileSync(SCRIPT, fakeBrowse);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "hb", type: "module", dependencies: { playwright: "1.66.1" } }));
      writeFileSync(join(pwDir, "package.json"), JSON.stringify({ name: "playwright", version: "1.66.1", type: "module", main: "index.js" }));
      writeFileSync(
        join(pwDir, "index.js"),
        `import { writeFileSync } from "node:fs";
const state = { launches: 0, pages: [], pageCloses: 0, browserCloses: 0 };
const persist = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
export const chromium = {
  async launch() {
    state.launches++;
    persist();
    return {
      async newPage(opts) {
        state.pages.push(opts);
        persist();
        let currentUrl = "";
        return {
          setDefaultTimeout() {},
          on() {},
          async goto(u) { currentUrl = u; return { status: () => 200 }; },
          async screenshot({ path }) { writeFileSync(path, currentUrl); },
          url() { return currentUrl; },
          async title() { return "Title:" + opts.colorScheme; },
          async close() { state.pageCloses++; persist(); },
        };
      },
      async close() { state.browserCloses++; persist(); },
    };
  },
};
`,
      );

      // Extra args with --session fail with exit 2.
      const badArg = Bun.spawnSync(["bun", fakeBrowse, "--session", "extra"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      expect(badArg.exitCode).toBe(2);

      const shot1 = join(root, "shots", "one.png");
      const shot2 = join(root, "shots", "two.png");
      const input = [
        JSON.stringify(["http://127.0.0.1:1/a", "--width", "1280", "--height", "800", "--scheme", "light", "--shot", shot1]),
        "not-json",
        JSON.stringify(["--unknown-flag"]),
        JSON.stringify(["http://127.0.0.1:1/b", "--width", "390", "--height", "844", "--scheme", "dark", "--reduced-motion", "--shot", shot2]),
      ].join("\n") + "\n";

      const proc = Bun.spawn(["bun", fakeBrowse, "--session"], {
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HEADLESS_BROWSER_NO_AUTO_SETUP: "1" },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      const reports = stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(reports).toHaveLength(4);
      expect(reports[0]).toMatchObject({ error: null, status: 200, url: "http://127.0.0.1:1/a", title: "Title:light", screenshots: [shot1] });
      expect(reports[1].error).toBeTruthy();
      expect(reports[2].error).toContain("unknown option: --unknown-flag");
      expect(reports[3]).toMatchObject({ error: null, status: 200, url: "http://127.0.0.1:1/b", title: "Title:dark", screenshots: [shot2] });

      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      expect(state.launches).toBe(1);
      expect(state.pages).toEqual([
        { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "light", reducedMotion: undefined },
        { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, colorScheme: "dark", reducedMotion: "reduce" },
      ]);
      expect(state.pageCloses).toBe(2);
      expect(state.browserCloses).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

if (!HAS_PLAYWRIGHT) console.warn("headless-browser end to end: skipped, Playwright is not installed.");

describe.skipIf(!HAS_PLAYWRIGHT)("browse.ts end-to-end in headless Chromium", () => {
  let server;
  let baseUrl;
  let scratch;

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "headless-browser-test-"));
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Fill Selector Test</title></head>
<body>
  <form>
    <input name="q" type="text" />
    <textarea aria-label="Message a=b"></textarea>
    <input data-testid="team-invite-email" type="email" />
    <input data-testid="single-quoted" type="text" />
  </form>
</body>
</html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}/`;
  });

  afterAll(() => {
    server?.stop(true);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  async function runBrowse(args, opts = {}) {
    const proc = Bun.spawn(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe", ...opts });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

  test("writes relative --shot, --full, and --element PATHs under --dir and keeps absolute PATHs", async () => {
    const repoCwd = mkdtempSync(join(scratch, "repo-cwd-"));
    const outDir = join(scratch, "rel-shots");
    const absDir = join(scratch, "abs-shots");
    const absShot = join(absDir, "shot.png");
    const absFull = join(absDir, "full.png");
    const absElem = join(absDir, "form.png");

    const result = await runBrowse(
      [
        baseUrl,
        "--dir",
        outDir,
        "--shot",
        "nav.png",
        "--full",
        "page.png",
        "--element",
        "form=form.png",
        "--shot",
        absShot,
        "--full",
        absFull,
        "--element",
        `form=${absElem}`,
      ],
      { cwd: repoCwd },
    );

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.error).toBeNull();
    const expected = [
      join(outDir, "nav.png"),
      join(outDir, "page.png"),
      join(outDir, "form.png"),
      absShot,
      absFull,
      absElem,
    ];
    expect(report.screenshots).toEqual(expected);
    for (const file of expected) {
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).size).toBeGreaterThan(0);
    }
    expect(readdirSync(repoCwd)).toEqual([]);
  }, 30_000);

  test("fills elements targeted by CSS attribute and Playwright engine selectors and saves screenshots", async () => {
    const shotOut = join(scratch, "textarea.png");
    const result = await runBrowse([
      baseUrl,
      "--dir",
      scratch,
      "--fill",
      "input[name=q]=tuios",
      "--fill",
      'textarea[aria-label="Message a=b"]=hello=world',
      "--fill",
      "data-testid=team-invite-email=alex@example.com",
      "--fill",
      "[data-testid='single-quoted']=a=b",
      "--eval",
      `({
        q: document.querySelector('input[name=q]').value,
        msg: document.querySelector('textarea[aria-label="Message a=b"]').value,
        email: document.querySelector('[data-testid="team-invite-email"]').value,
        sq: document.querySelector('[data-testid="single-quoted"]').value,
      })`,
      "--element",
      `textarea[aria-label="Message a=b"]=${shotOut}`,
    ]);

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.error).toBeNull();
    expect(report.failedStep).toBeNull();
    expect(report.status).toBe(200);
    expect(report.evals).toHaveLength(1);
    expect(report.evals[0].value).toEqual({
      q: "tuios",
      msg: "hello=world",
      email: "alex@example.com",
      sq: "a=b",
    });
    expect(report.screenshots).toEqual([shotOut]);
    expect(existsSync(shotOut)).toBe(true);
    expect(statSync(shotOut).size).toBeGreaterThan(0);
  }, 30_000);

  test("reports a clear error when --fill omits '=TEXT' on an attribute selector", async () => {
    const result = await runBrowse([baseUrl, "--dir", scratch, "--fill", "input[name=q]"]);
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.error).toBe("step 1/2 --fill 'input[name=q]': --fill takes SEL=TEXT");
    expect(report.failedStep).toEqual({ index: 1, total: 2, kind: "fill", arg: "input[name=q]" });
  }, 30_000);

  test("names step 3, click kind, and missing selector on a local data: page and leaves failedStep null on success", async () => {
    const dataUrl =
      "data:text/html," +
      encodeURIComponent(
        '<!doctype html><html><head><title>Step Error E2E</title></head><body><button id="first">1</button><button id="second">2</button></body></html>',
      );
    const failed = await runBrowse([
      dataUrl,
      "--dir",
      scratch,
      "--timeout",
      "500",
      "--click",
      "#first",
      "--click",
      "#second",
      "--click",
      "button.missing-save",
      "--shot",
    ]);
    expect(failed.exitCode).toBe(1);
    const failedReport = JSON.parse(failed.stdout);
    expect(failedReport.error).toMatch(/^step 3\/4 --click 'button\.missing-save': .+Timeout 500ms exceeded/);
    expect(failedReport.failedStep).toEqual({
      index: 3,
      total: 4,
      kind: "click",
      arg: "button.missing-save",
    });

    const ok = await runBrowse([dataUrl, "--dir", scratch, "--timeout", "500", "--click", "#first", "--click", "#second", "--shot"]);
    expect(ok.exitCode).toBe(0);
    const okReport = JSON.parse(ok.stdout);
    expect(okReport.error).toBeNull();
    expect(okReport.failedStep).toBeNull();
  }, 30_000);

  test("catches real Playwright missing-browser launch error without leaking npx", async () => {
    const emptyBrowsers = mkdtempSync(join(tmpdir(), "hb-empty-browsers-"));
    try {
      const proc = Bun.spawn(["bun", SCRIPT, baseUrl, "--dir", scratch], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers,
          HEADLESS_BROWSER_NO_AUTO_SETUP: "1",
        },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(3);
      expect(stdout).toBe("");
      expect(stderr).toContain("setup.sh");
      expect(stderr).toContain("bunx playwright install chromium-headless-shell");
      expect(stderr).not.toMatch(/\bnpx\b/i);
    } finally {
      rmSync(emptyBrowsers, { recursive: true, force: true });
    }
  }, 30_000);

  test("--session captures multiple isolated views in one real Chromium instance", async () => {
    const shotLight = join(scratch, "session-light.png");
    const shotDark = join(scratch, "session-dark.png");
    const input = [
      JSON.stringify([
        baseUrl,
        "--width", "1280", "--height", "800", "--scheme", "light",
        "--eval", "({ w: innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches })",
        "--shot", shotLight,
      ]),
      JSON.stringify([
        baseUrl,
        "--width", "390", "--height", "844", "--scheme", "dark", "--reduced-motion",
        "--eval", "({ w: innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches })",
        "--shot", shotDark,
      ]),
    ].join("\n") + "\n";

    const proc = Bun.spawn(["bun", SCRIPT, "--session"], {
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    const [r1, r2] = stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(r1.error).toBeNull();
    expect(r1.evals[0].value).toEqual({ w: 1280, dark: false });
    expect(r2.error).toBeNull();
    expect(r2.evals[0].value).toEqual({ w: 390, dark: true, reduced: true });
    expect(existsSync(shotLight)).toBe(true);
    expect(existsSync(shotDark)).toBe(true);
  }, 30_000);
});
