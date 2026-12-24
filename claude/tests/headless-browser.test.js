import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findSelectorDelimiter,
  parseElementArg,
  parseFillArg,
  splitFillArg,
} from "../skills/headless-browser/scripts/browse.ts";

const SCRIPT = join(import.meta.dir, "..", "skills", "headless-browser", "scripts", "browse.ts");
const HAS_PLAYWRIGHT = existsSync(join(import.meta.dir, "..", "skills", "headless-browser", "node_modules", "playwright"));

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

describe("browse.ts CLI", () => {
  test("--help prints usage and exits 0", () => {
    const result = Bun.spawnSync(["bun", SCRIPT, "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    const out = result.stdout.toString();
    expect(out).toContain("--fill SEL=TEXT");
    expect(out).toContain("--element SEL[=PATH]");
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

  async function runBrowse(args) {
    const proc = Bun.spawn(["bun", SCRIPT, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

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
    expect(report.error).toBe("--fill takes SEL=TEXT");
  }, 30_000);
});
