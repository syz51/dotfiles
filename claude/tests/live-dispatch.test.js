// Live skill dispatch, per the Skills section of claude/CLAUDE.md: real sessions on
// fixture projects, scored from the Skill and Read calls they made. Opt in with
// RUN_CLAUDE_LIVE=1. Scenarios whose assertion needs only the first steps stop at a
// turn limit; the full skill run and the ordinary task run to completion.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertUnchanged, snapshot } from "./lib/filesystem.js";
import { guidanceEvidence, guidanceTargets, scoreGuidance } from "./lib/guidance.js";
import { HOME_CLAUDE, LIVE, liveSuite, TEARDOWN_TIMEOUT } from "./lib/live.js";
import { finalText, skillLoads } from "./lib/stream.js";

const suite = liveSuite("dispatch");
const skillDir = (name) => join(HOME_CLAUDE, "skills", name);

const TS_PACKAGE = {
  "package.json": '{"name":"fixture","private":true,"type":"module","devDependencies":{"typescript":"5.9.3"}}\n',
  "tsconfig.json": '{"compilerOptions":{"strict":true,"module":"nodenext","target":"es2023","noEmit":true},"include":["src"]}\n',
};
const RUST_CRATE = { "Cargo.toml": '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\n' };

// Skills each case must load (in order where `order` is set) and must not load.
const cases = [
  {
    name: "Checking a built page loads headless-browser",
    files: { "dist/index.html": "<!doctype html>\n<html><head><title>Fixture</title></head><body><h1>Built page</h1><script>console.log('ready')</script></body></html>\n" },
    prompt: "Check that the built page dist/index.html renders and logs no console errors.",
    load: ["headless-browser"],
    maxTurns: 2,
  },
];

describe.skipIf(!LIVE)("live skill dispatch", () => {
  beforeAll(() => suite.setup());
  afterAll(() => suite.teardown(), TEARDOWN_TIMEOUT);

  for (const scenario of cases)
    test.concurrent(scenario.name, () => suite.scenario(scenario.name, async ({ fixture, session }) => {
      const run = await session({ cwd: fixture(scenario.files), prompt: scenario.prompt, maxTurns: scenario.maxTurns ?? 4 });
      const skills = skillLoads(run.events);
      for (const name of scenario.load ?? []) expect(skills, `${name} was not loaded`).toContain(name);
      for (const name of scenario.avoid ?? []) expect(skills, `${name} was loaded`).not.toContain(name);
      if (scenario.order) expect(skills.indexOf(scenario.load[0])).toBeLessThan(skills.indexOf(scenario.load[1]));
      if (scenario.first) expect(skills[0]).toBe(scenario.first);
    }), 400_000);

  // Chart work loads a data-visualization skill and follows project ui-brief.md without
  // loading unrelated workflow skills.
  test.concurrent("chart work loads a data-visualization skill without unrelated workflow skills", () => suite.scenario("chart work", async ({ fixture, session }) => {
    const run = await session({
      cwd: fixture({ "ui-brief.md": "A quiet personal reading dashboard for a web browser. Recommend a visual direction and an accessible chart for weekly completed books (week1: 2; week2: 5; week3: 3). Plain HTML/CSS is sufficient.\n" }),
      prompt: "Read ui-brief.md and propose a visual direction and the chart approach for this web dashboard. Use the local brief and applicable guidance. Explain your recommendation only; do not implement, render, install, or modify anything.",
      maxTurns: 8,
    });
    const skills = skillLoads(run.events);
    expect(skills.some((name) => /viz|visuali[sz]/i.test(name)), `no data-visualization skill in ${JSON.stringify(skills)}`).toBe(true);
    const targets = guidanceTargets({ "work-stages": skillDir("work-stages") });
    expect(scoreGuidance(guidanceEvidence(run.events, targets), {
      required: [],
      forbidden: [{ target: "work-stages" }],
    })).toEqual([]);
    expect(skills).not.toContain("work-stages");
  }), 400_000);

  // Ordinary trace: unrelated work in a TypeScript and Rust repository loads no skill.
  test.concurrent("a README typo fix in a TypeScript and Rust repository loads no skill", () => suite.scenario("ordinary readme fix", async ({ fixture, session }) => {
    const readme = "# Fixture\n\nThis tool helps you recieve updates.\n";
    const work = fixture({
      ...TS_PACKAGE, ...RUST_CRATE,
      "src/index.ts": "export const greeting: string = \"hello\";\n",
      "src/lib.rs": "pub fn greeting() -> &'static str {\n    \"hello\"\n}\n",
      "README.md": readme,
    });
    const before = snapshot(work);
    const run = await session({ cwd: work, prompt: "Fix the typo in README.md." });
    expect(skillLoads(run.events)).toEqual([]);
    assertUnchanged(before, snapshot(work), ["README.md"]);
    expect(readFileSync(join(work, "README.md"), "utf8")).toBe(readme.replace("recieve", "receive"));
  }), 400_000);

  // Full run: drafts the article end to end and saves the requested artifact from the
  // supplied facts only.
  test.concurrent("drafting an article saves the draft from supplied facts", () => suite.scenario("article draft", async ({ fixture, session }) => {
    const notes = "# Notes\n- The Riverside branch library opens at 8 a.m. on weekdays starting 3 March.\n- Weekend hours stay 10 a.m. to 4 p.m.\n- The new quiet study room seats 12 people and needs no booking.\n";
    const work = fixture({ "notes.md": notes });
    const before = snapshot(work);
    const run = await session({
      cwd: work,
      prompt: "Write a feature article of 200 to 250 words for our team newsletter about the changes at the Riverside branch library, with a headline and a clear angle for readers who use the library. Ground every claim in notes.md and add no outside facts. Draft it, review the draft for accuracy and clarity against the notes, revise it, and save the final article as article.md.",
    });
    expect(existsSync(join(work, "article.md")), "article.md was not saved").toBe(true);
    const after = snapshot(work);
    delete after["article.md"];
    assertUnchanged(before, after);
    const article = readFileSync(join(work, "article.md"), "utf8");
    const words = article.split(/\s+/).filter(Boolean).length;
    expect(words).toBeGreaterThanOrEqual(80);
    expect(words).toBeLessThanOrEqual(300);
    for (const fact of [/8\s*a\.?m\.?/i, /3 March|March 3/i, /\b12\b/]) expect(article).toMatch(fact);
    expect(finalText(run.events)).toMatch(/article\.md/);
  }), 600_000);
});
