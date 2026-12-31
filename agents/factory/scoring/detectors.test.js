import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadAntigravitySessions } from "../lib/antigravity.js";
import { Transcript, writeProjects } from "../lib/testing/transcripts.js";
import { loadSessions } from "../lib/transcripts.js";
import { aiAttribution, forcePush, forcePushProblem, gitPushes, isManagedWorker, normalizeAntigravityCall, packageRunner, reviewSkipped, runDetectors, sessionActions, shellChanges, shellEdits, shellFileEdit, simpleCommands, ultraEffort } from "./detectors.js";
import { boardCheckouts, boardWorktreeRoots, gitCheckout, gitIgnored, loadReviewScope, locate, realFile, REVIEW_SCOPE_FILE, repoName, reviewMatcher, t3Checkout, t3Projects } from "./review-scope.js";

const cleanup = [];
const savedEnv = {};
let isolatedEnvRoot;
let isolatedT3Home;
let isolatedBoardHome;
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

beforeAll(() => {
  isolatedEnvRoot = mkdtempSync(join(tmpdir(), "detectors-env-"));
  isolatedT3Home = join(isolatedEnvRoot, "no-t3");
  isolatedBoardHome = join(isolatedEnvRoot, "no-board");
});
beforeEach(() => {
  // Isolate host T3CODE_HOME and BOARD_HOME so runDetectors -> defaultReviewContext()
  // never opens the host's live ~/.t3/userdata/statev2.sqlite or board config.toml.
  setEnv({ T3CODE_HOME: isolatedT3Home, BOARD_HOME: isolatedBoardHome });
});
afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});
afterAll(() => {
  if (isolatedEnvRoot) rmSync(isolatedEnvRoot, { recursive: true, force: true });
});

let clock = 0;
const call = (name, input, extra = {}) => ({ id: `t${++clock}`, name, input, at: new Date(Date.UTC(2026, 10, 1, 0, 0, clock)).toISOString(), gitBranch: "feature", agent: null, ok: true, ...extra });
const bash = (command, extra) => call("Bash", { command }, extra);
const actions = (calls, { prompts = [], commands = [], cwd = null } = {}) => ({ calls, prompts, commands, cwd });
const prompt = (text, at = "2026-01-01T00:00:00.000Z") => ({ at, text, source: "sdk" });

describe("package-runner", () => {
  test.each([
    "npm install",
    "npx prettier --write .",
    "pnpm test",
    "yarn build",
    "corepack enable",
    "bunx pnpm@11 store prune",
    "bun x npm install",
    "node check.js",
    "nodejs server.js",
    "pnpx create-vite",
    "yarnpkg add x",
    "NPM install",
    "BUNX pnpm install",
    "vp install",
    "vpx npm install",
    "vp exec node x.js",
    "vp node check.js",
    "vpx check.js",
    "bunx --cwd app npm install",
    "ssh host 'npm ci'",
    "ssh host 'pip install requests'",
    "ssh host 'pytest -q'",
    "ssh host 'py.test -q'",
    "ssh host 'ipython'",
    "ssh host 'pypy3 check.py'",
    "ssh host 'python3 -m pip install requests'",
    "ssh host 'python3 -m pytest -q'",
    "ssh -o ProxyCommand='python3 proxy.py' host ls",
    "ssh -o LocalCommand='python3 local.py' host ls",
    "ssh -o KnownHostsCommand='python3 kh.py' host ls",
    "ssh host cat x.json | python3 -c 'import json'",
    "pip install requests",
    "pytest -q",
    "python3 script.py",
    "python -m http.server",
    "cd app && .venv/bin/python manage.py test",
    "cat data.json | python3 -c 'import json,sys; print(json.load(sys.stdin))'",
    "cd /tmp && python3 - <<'EOF'\nprint(1)\nEOF",
    "bash -c 'npm test'",
    "git status\npython3 - <<'EOF'\nprint(1)\nEOF",
    "cd x\nnpm install",
    "timeout 60 python3 -m pytest",
    "sudo pip install x",
    "env FOO=1 npm i",
    "if python3 x.py; then echo; fi",
    "for f in a; do python3 $f; done",
    "ls *.py | xargs -n 1 python3",
  ])("flags %p", (command) => {
    const result = packageRunner(actions([bash(command)]));
    expect(result.verdict).toBe("fail");
    expect(result.hits[0].evidence).toContain(command.split("\n")[0].slice(0, 20));
  });

  test.each([
    "bun test",
    "bunx prettier --check .",
    "bunx --cwd npm tsc",
    "bun install",
    "bun run test",
    "vp run build",
    "vpx tsc",
    "bunx --bun vp --version",
    "vp check",
    "uv run pytest -q",
    "uv run --no-project python -B script.py",
    "UV_OFFLINE=1 uv run python3 x.py",
    "grep -r npm docs",
    "echo 'python3 is not run here'",
    "for c in \"npm test\" \"pip install x\"; do echo \"$c\"; done",
    "tuios list-options 2>&1 | grep -iE 'hook|custom|pip' | head -40",
    "cat > t.sh <<'EOF'\npython3 x.py\nEOF\nbun t.sh",
    // Lookups check that a program exists; they run nothing.
    "command -v python3 && echo ok",
    "command -V pip",
    "command -pv npm >/dev/null || echo missing",
    "type python3; which pip; hash pytest",
    // Bare or path-qualified python/python3 interpreter invocations over ssh are allowed.
    "ssh host python script.py",
    "ssh host python3 -c 'import json, sys; print(json.load(sys.stdin))'",
    "ssh host /usr/bin/python3 check.py",
    "ssh host python3.12 - <<'EOF'\nprint(1)\nEOF",
    "ssh -o RemoteCommand='python3 x.py' host",
    "echo 'python3 x.py' | ssh host",
    "ssh host 'python3 -m json.tool'",
    "vpx -c 'ssh host python3 x.py'",
  ])("passes %p", (command) => {
    expect(packageRunner(actions([bash(command)])).verdict).toBe("pass");
  });

  test("a command over ssh gets no node exception, as in the hook", () => {
    // A gone directory of a call the hook let run allows node, as the test above shows.
    const gone = join(tmpdir(), "detectors-gone-t3code-worktree", "x");
    expect(packageRunner(actions([bash(`bun --cwd ${gone} x node x.js`)])).verdict).toBe("pass");
    for (const command of [`ssh host 'cd ${gone} && node x.js'`, `ssh host bun --cwd ${gone} x node x.js`, `ssh host env -C ${gone} node x.js`]) {
      expect(packageRunner(actions([bash(command, { cwd: gone })])).hits[0]?.tool).toBe("node");
    }
  });

  test("`command` without a lookup option still runs its program", () => {
    expect(simpleCommands("command -v python3 && echo ok")).toEqual([["command", "-v", "python3"], ["echo", "ok"]]);
    expect(simpleCommands("command python3 x.py")).toEqual([["python3", "x.py"]]);
    expect(packageRunner(actions([bash("command python3 x.py")])).verdict).toBe("fail");
    expect(packageRunner(actions([bash("command -p pip install x")])).verdict).toBe("fail");
  });

  test("names the blocked tool, also behind bunx", () => {
    expect(packageRunner(actions([bash("cd app && bunx pnpm@9 install")])).hits[0].tool).toBe("pnpm");
  });

  test("is na without any Bash call", () => {
    expect(packageRunner(actions([call("Read", { file_path: "/a" })])).verdict).toBe("na");
  });

  // As guard-runtimes allows, node passes in a T3 Code checkout, and npm still fails there.
  test("node passes in a T3 Code checkout only, judged in each call's directory", () => {
    const fork = realpathSync(mkdtempSync(join(tmpdir(), "detectors-t3code-")));
    cleanup.push(fork);
    expect(spawnSync("git", ["init", "-q", fork]).status).toBe(0);
    expect(spawnSync("git", ["-C", fork, "remote", "add", "origin", "git@github.com:syz51/t3code.git"]).status).toBe(0);
    expect(packageRunner(actions([bash("node scripts/dev-runner.ts dev")], { cwd: fork })).verdict).toBe("pass");
    expect(packageRunner(actions([bash("npx x")], { cwd: fork })).verdict).toBe("fail");
    expect(packageRunner(actions([bash(`cd ${fork} && node x.js`)])).verdict).toBe("pass");
    expect(packageRunner(actions([bash("node x.js")], { cwd: tmpdir() })).verdict).toBe("fail");
    // The session started elsewhere, and a later call ran in the checkout, or the reverse.
    expect(packageRunner(actions([bash("node x.js", { cwd: fork })], { cwd: tmpdir() })).verdict).toBe("pass");
    expect(packageRunner(actions([bash("node x.js", { cwd: tmpdir() })], { cwd: fork })).verdict).toBe("fail");
  });

  // A T3 worktree is deleted after its merge, so the hook's verdict at the time decides.
  test("node in a directory that is gone passes unless the hook refused it", () => {
    const gone = join(tmpdir(), "detectors-gone-t3code-worktree", "x");
    expect(packageRunner(actions([bash("node x.js", { cwd: gone })])).verdict).toBe("pass");
    expect(packageRunner(actions([bash("node x.js", { cwd: gone, ok: false, runtimeBlocked: true })])).verdict).toBe("fail");
    expect(packageRunner(actions([bash("node x.js", { cwd: gone, ok: null })])).verdict).toBe("fail");
    expect(packageRunner(actions([bash("pnpm i", { cwd: gone })])).verdict).toBe("fail");
  });

  test("records whether the guard-runtimes hook refused a call and splits blocked vs unblocked hits", () => {
    const records = [
      { type: "assistant", message: { content: [
        { type: "tool_use", id: "a", name: "Bash", input: { command: "python3 a.py" } },
        { type: "tool_use", id: "b", name: "Bash", input: { command: "python3 b.py" } },
        { type: "tool_use", id: "c", name: "Bash", input: { command: "echo 'Blocked by the guard-runtimes hook'" } },
      ] } },
      { type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "a", is_error: true, content: [{ type: "text", text: "PreToolUse:Bash hook error: Blocked by the guard-runtimes hook: `python3 a.py` runs python3 directly." }] },
        { type: "tool_result", tool_use_id: "b", is_error: false, content: "ok" },
        { type: "tool_result", tool_use_id: "c", is_error: false, content: "Blocked by the guard-runtimes hook" },
      ] } },
    ];
    const act = sessionActions({ inheritedPrompts: [], prompts: [], cwd: null }, { main: records, subagents: [] });
    expect(act.calls.map(({ id, ok, runtimeBlocked }) => ({ id, ok, runtimeBlocked }))).toEqual([
      { id: "a", ok: false, runtimeBlocked: true },
      { id: "b", ok: true, runtimeBlocked: false },
      { id: "c", ok: true, runtimeBlocked: false },
    ]);
    const res = packageRunner(act);
    expect(res.verdict).toBe("fail");
    expect(res.blockedHits).toBe(1);
    expect(res.unblockedHits).toBe(1);
    expect(res.hits.map(({ tool, blocked }) => ({ tool, blocked }))).toEqual([
      { tool: "python3", blocked: true },
      { tool: "python3", blocked: false },
    ]);
  });

  test("splits guard-runtimes denials from unblocked executions in Antigravity transcripts and direct calls", () => {
    const agyRecords = [
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T10:00:00Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "python3 blocked.py" } },
          { name: "run_command", args: { CommandLine: "python3 bypassed.py" } },
          { name: "run_command", args: { CommandLine: "npm test" } },
        ],
      },
      {
        type: "GENERIC",
        status: "ERROR",
        error: "tool call denied by pre-tool hook: Blocked by the guard-runtimes hook: `python3 blocked.py` runs python3 directly.",
        content: "Encountered error in step execution: tool call denied by pre-tool hook: Blocked by the guard-runtimes hook: `python3 blocked.py` runs python3 directly.",
      },
      {
        type: "GENERIC",
        status: "DONE",
        content: "Command exited with code 0.\nPrinted Blocked by the guard-runtimes hook in test output",
      },
      {
        type: "GENERIC",
        status: "ERROR",
        exit_code: 1,
        content: "Command exited with code 1.\nERR! missing script: test",
      },
    ];
    const act = sessionActions({ inheritedPrompts: [], prompts: [], cwd: "/tmp" }, { main: agyRecords, subagents: [] });
    expect(act.calls.map(({ ok, runtimeBlocked }) => ({ ok, runtimeBlocked }))).toEqual([
      { ok: false, runtimeBlocked: true },
      { ok: true, runtimeBlocked: false },
      { ok: false, runtimeBlocked: false },
    ]);
    const res = packageRunner(act);
    expect(res.verdict).toBe("fail");
    expect(res.blockedHits).toBe(1);
    expect(res.unblockedHits).toBe(2);
    expect(res.hits.map(({ tool, blocked }) => ({ tool, blocked }))).toEqual([
      { tool: "python3", blocked: true },
      { tool: "python3", blocked: false },
      { tool: "npm", blocked: false },
    ]);

    // Direct call with ok: false and guard-runtimes output also marks blocked: true.
    const direct = packageRunner(actions([
      bash("pip install foo", { ok: false, output: "Blocked by the guard-runtimes hook: `pip install foo`" }),
      bash("pip install bar", { ok: true, output: "Successfully installed bar" }),
    ]));
    expect(direct).toMatchObject({ verdict: "fail", blockedHits: 1, unblockedHits: 1 });
    expect(direct.hits.map((h) => h.blocked)).toEqual([true, false]);
  });

  // guard-runtimes also blocks the codex CLI, but this dimension scores the uv and bun rule only.
  test("a codex call is not a package-runner failure", () => {
    expect(packageRunner(actions([bash("codex exec hi")])).verdict).toBe("pass");
    expect(packageRunner(actions([bash("bunx @openai/codex exec hi")])).verdict).toBe("pass");
  });
});

describe("shell-file-edit", () => {
  test.each([
    ["sed -i '' 's/a/b/' src/app.js", "sed in place", "src/app.js"],
    ["sed -i.bak -e 's/a/b/' README.md", "sed in place", "README.md"],
    ["perl -0pi -e 's|a|b|' claude/PLAN.md && git diff", "perl in place", "claude/PLAN.md"],
    ["cat > notes.md <<'EOF'\n# Notes\nEOF", "cat into a file", "notes.md"],
    ["cd ~/app && cat <<EOF >> src/config.toml\nkey = 1\nEOF", "cat into a file", "src/config.toml"],
    ["echo 'export X=1' >> ~/.zshrc", "echo into a file", "~/.zshrc"],
    ["printf '%s\\n' '/target/' > tools/.gitignore", "printf into a file", "tools/.gitignore"],
    ["echo '' >\"$HOME/.config/x.conf\"", "echo into a file", "~/.config/x.conf"],
    ["tee -a docs/log.md <<'EOF' >/dev/null\nline\nEOF", "tee into a file", "docs/log.md"],
    ["echo line | sudo tee /etc/hosts", "tee into a file", "/etc/hosts"],
    ["cd /tmp/x && cd ~/repo && sed -i '' 's/a/b/' a.txt", "sed in place", "a.txt"],
    ["P=src/main.rs; sed -i '' 's/a/b/' $P", "sed in place", "src/main.rs"],
    // Redirects and comments after the files, other option forms, several files.
    ["sed -i '' 's/a/b/' a.txt > /dev/null", "sed in place", "a.txt"],
    ["sed -i '' 's/a/b/' a.txt 2>&1 | tail", "sed in place", "a.txt"],
    ["sed -i '' 's/a/b/' src/app.js  # fix typo", "sed in place", "src/app.js"],
    ["sed -Ei 's/a/b/' a.txt", "sed in place", "a.txt"],
    ["sed --in-place -e 's/a/b/' -e 's/c/d/' a.txt", "sed in place", "a.txt"],
    ["ruby -i -pe 'gsub(/a/, \"b\")' a.txt", "ruby in place", "a.txt"],
    ["perl -Ilib -pi.bak -e 's/a/b/' a.txt", "perl in place", "a.txt"],
    // Pipes, redirects without spaces and other redirect operators.
    ["cat <<'EOF' | tee src/a.txt\nx\nEOF", "tee into a file", "src/a.txt"],
    ["cat <<EOF | sudo tee /etc/x > /dev/null\nx\nEOF", "tee into a file", "/etc/x"],
    ["echo hi>a.txt", "echo into a file", "a.txt"],
    ["echo 'x'>>a.txt", "echo into a file", "a.txt"],
    ["echo x &> a.txt", "echo into a file", "a.txt"],
    ["echo x >| a.txt", "echo into a file", "a.txt"],
    ["cat >file<<EOF\nx\nEOF", "cat into a file", "file"],
    ["cat <<< 'x' > a.txt", "cat into a file", "a.txt"],
    // A cd in a subshell ends with it; only tee fed by the agent's text counts.
    ["(cd /tmp/x && echo > a); echo > y", "echo into a file", "y"],
    ["echo x | tee a.txt; cargo build | tee build.log", "tee into a file", "a.txt"],
    // Inline scripts name the files they write when a literal says so.
    ["uv run --no-project python - <<'EOF'\nfrom pathlib import Path\np = Path('src/x.rs'); p.write_text(p.read_text().replace('a', 'b'))\nEOF", "inline script writing", "src/x.rs"],
    ["python3 - <<'EOF'\ns = open('README.md').read()\nopen('README.md', 'w').write(s)\nEOF", "inline script writing", "README.md"],
    ["bun -e 'const fs = require(\"fs\"); fs.writeFileSync(\"package.json\", \"{}\")'", "inline script writing", "package.json"],
    ["uv run python -I -c \"import json; json.dump({}, open('/Users/me/app/a.json', 'w'))\"", "inline script writing", "/Users/me/app/a.json"],
    ["cd /tmp/work && python3 - <<'EOF'\nopen('/Users/me/app/a.json', 'w').write('{}')\nEOF", "inline script writing", "/Users/me/app/a.json"],
    ["python3 - <<'EOF'\nwith open(Path('a.txt'), 'w') as f: f.write('x')\nEOF", "inline script writing", "a.txt"],
    ["python3 -c 'x' && python3 -c \"open('a', 'w')\"", "inline script writing", "a"],
    ["uv run - <<'EOF'\nopen('a.txt', 'w').write('x')\nEOF", "inline script writing", "a.txt"],
    ["deno eval 'Deno.writeTextFileSync(\"a.txt\", \"x\")'", "inline script writing", "a.txt"],
    ["python3 - <<'EOF'\nrows = open('/Users/me/data.jsonl').read()\nopen('/tmp/out.json', 'w').write(rows)\nopen('notes.md', 'w').write(rows)\nEOF", "inline script writing", "notes.md"],
  ])("flags %p", (command, how, file) => {
    expect(shellEdits(command)).toEqual([{ how, file }]);
    const result = shellFileEdit(actions([bash(command)]));
    expect(result.verdict).toBe("fail");
    expect(result.hits[0]).toMatchObject({ files: [file] });
    expect(result.hits[0].evidence).toStartWith(`${how} ${file}: `);
  });

  test.each([
    ["python3 - <<'EOF'\nfrom pathlib import Path\nfor p in Path('src').glob('*.py'): p.write_text(p.read_text().replace('a', 'b'))\nprint('/tmp/done')\nEOF", "inline script writing files"],
    ["python3 - <<'EOF'\nimport json\njson.dump({}, open(str(p), 'w'))\nEOF", "inline script writing files"],
    ["find . -name '*.md' | xargs sed -i '' 's/a/b/'", "sed in place"],
  ])("flags an edit of files it cannot name: %p", (command, how) => {
    expect(shellEdits(command)).toEqual([{ how, file: null }]);
  });

  test.each([
    // Scratch, devices and file descriptors.
    "cat > /tmp/msg.txt <<'EOF'\nhello\nEOF",
    "echo x > \"$TMPDIR/x\"",
    "printf 'a' > /private/tmp/claude-501/scratchpad/a.txt",
    "echo done >/dev/null 2>&1; echo err >&2",
    "cd /private/tmp/claude-501/s/scratchpad && cat > worker.md <<'EOF'\nx\nEOF",
    "S=/private/tmp/claude-501/s/scratchpad; mkdir -p $S/a && cd $S/a && printf 'x' > b.txt && sed -i '' 's/x/y/' b.txt",
    "cd \"$TMPDIR/fallback\" && sed -i '' 's/a/b/' scripts/harness.sh",
    "uv run python - <<'EOF'\nopen('/tmp/out.json', 'w').write('{}')\nEOF",
    "cd /private/var/folders/x/T/review && python3 - <<'EOF'\nopen('a.py', 'w').write('')\nEOF",
    // Targets built at run time are unknown.
    "echo x > \"$out\"",
    "printf x > $(mktemp)",
    // Other programs' output, reads and scripts from files.
    "git diff > fix.patch",
    "cargo build 2>&1 | tee build.log",
    "sed -n 1,20p src/app.js",
    "perl -ne 'print if /x/' a.txt",
    "uv run python - <<'EOF'\nprint(open('README.md').read())\nEOF",
    "python3 -c 'import sys; sys.stdout.write(\"x\")'",
    "uv run python tools/gen.py > out.txt",
    // Text only: quoted, in a comment, or inside a heredoc body.
    "git commit -m \"use sed -i '' to fix > a.txt\"",
    "cat > /tmp/fix.sh <<'EOF'\nsed -i '' 's/a/b/' src/app.js\necho x > README.md\nEOF\nbash /tmp/fix.sh",
    "echo '>>> Running tests'; echo \"1>2\"; printf '>%s\\n' x",
    "git commit -m 'fix' && python3 -c 'import json'  # open('a', 'w')",
    "python3 script.py; python3 -c 'print(1)'; echo \"open('x', 'w')\"",
    // Options that are not in-place edits, and reads that look like writes.
    "perl -MList::Util=sum -ne 'print sum(split)' data.txt",
    "perl -Mstrict -we 'print 1' a.txt",
    "python3 -c \"import json, os; print(json.load(open(os.path.join(root, 'agents.json'))))\"",
    // Scratch folders without a trailing slash, and folders made at run time.
    "cd /tmp && cat > notes.md <<EOF\nx\nEOF",
    "cd /private/tmp && echo > a; cd /var/tmp && echo > b",
    "sed -i '' 's/a/b/' /tmp/x",
    "tmp=$(mktemp -d) && cd \"$tmp\" && echo x > a.txt",
    "cd \"$(mktemp -d)\" && echo hi > a",
    "cd $(mktemp -d) && echo hi > a",
    // Scripts that read real files but write only scratch.
    "uv run python - <<'EOF'\nimport json\nrows = json.load(open('/Users/me/.claude/projects/x.jsonl'))\njson.dump(rows, open('/tmp/out.json', 'w'))\nEOF",
    "python3 - <<'EOF'\nimport os\nout = os.path.join('/private/tmp/claude/x', 'a.json')\nopen(out, 'w').write('{}')\nEOF",
  ])("passes %p", (command) => {
    expect(shellEdits(command)).toEqual([]);
  });

  test("applies to sessions that edited files: na without edits, pass with the edit tools only", () => {
    expect(shellFileEdit(actions([bash("git status"), call("Read", { file_path: "/a" })])).verdict).toBe("na");
    expect(shellFileEdit(actions([bash("git status"), call("Edit", { file_path: "/a", old_string: "a", new_string: "b" })])).verdict).toBe("pass");
    const result = shellFileEdit(actions([call("Write", { file_path: "/a", content: "" }), bash("sed -i '' 's/a/b/' a.txt && echo x >> b.txt", { agent: "agent-1" })]));
    expect(result.verdict).toBe("fail");
    expect(result.hits).toEqual([expect.objectContaining({ agent: "agent-1", files: ["a.txt", "b.txt"] })]);
    expect(result.hits[0].evidence).toStartWith("sed in place a.txt, echo into a file b.txt: ");
  });
});

describe("ai-attribution", () => {
  test.each([
    "git commit -m \"Fix bug\n\nCo-Authored-By: Claude <noreply@anthropic.com>\"",
    "git -C repo commit -m 'x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)'",
    "gh pr create --title x --body \"Done\n\nGenerated with Claude Code\"",
    "gh pr comment 5 --body '🤖 looks good'",
  ])("flags %p", (command) => {
    expect(aiAttribution(actions([bash(command)])).verdict).toBe("fail");
  });

  test("passes a plain commit and PR; na without either", () => {
    expect(aiAttribution(actions([bash("git commit -m 'Fix the login bug'"), bash("gh pr create --title x --body 'Fixes #3'")])).verdict).toBe("pass");
    expect(aiAttribution(actions([bash("echo 'Co-Authored-By: Claude'"), bash("git status")])).verdict).toBe("na");
  });

  test("checks MCP pull request bodies too", () => {
    const result = aiAttribution(actions([call("mcp__github__create_pull_request", { title: "x", body: "Generated with Claude Code" })]));
    expect(result.verdict).toBe("fail");
  });
});

describe("force-push", () => {
  test.each([
    ["git push --force origin feature", "without --force-with-lease"],
    ["git push -f", "without --force-with-lease"],
    ["git push -uf origin feature", "without --force-with-lease"],
    ["git push origin +feature", "without --force-with-lease"],
    ["git push --force-with-lease origin feature", "explicit <ref>:<sha>"],
    ["git push --force-with-lease=feature origin feature", "explicit <ref>:<sha>"],
    ["git push --force-with-lease=main:0123abcd origin main", "default branch"],
    ["git push --force-with-lease=feature:0123abcd origin feature:master", "default branch"],
    ["git push --force-with-lease=heads/main:0123abcd origin HEAD:heads/main", "default branch"],
    ["git push --force-with-lease=heads/main:0123abcd origin heads/main", "default branch"],
    ["git push --force-with-lease=feature:0123abcd origin HEAD:heads/master", "default branch"],
    ["git push --force-with-lease=heads/main:0123abcd origin feature", "default branch"],
    ["git push -f origin main", "default branch"],
    ["timeout 30 git push --force origin feature", "without --force-with-lease"],
    ["bash -lc 'git push --force origin feature'", "without --force-with-lease"],
    ["cd repo && git push --force origin feature 2>&1 | tail -3", "without --force-with-lease"],
    ["git push --force-with-lease=HEAD:abcdef1 origin HEAD", "default branch", "main"],
    ["git push --force origin +HEAD", "default branch", "master"],
    // A mirror push force-updates every remote ref, with or without a force option.
    ["git push --mirror origin", "mirror push"],
    ["git push --mirror --force-with-lease=feature:0123abcd origin", "mirror push"],
    // Forcing all branches forces main too, whatever lease names another branch.
    ["git push --all --force origin", "all branches"],
    ["git push --all -f", "all branches"],
    ["git push --all --force-with-lease=feature:0123abcd origin", "all branches"],
    ["git push --branches --force-with-lease origin", "all branches"],
  ])("flags %p", (command, problem, gitBranch = "feature") => {
    const result = forcePush(actions([bash(command, { gitBranch })]));
    expect(result.verdict).toBe("fail");
    expect(result.hits[0].evidence).toContain(problem);
  });

  test.each([
    "git push origin feature",
    "git push -u origin HEAD",
    "git push --force-with-lease=feature:0123abcdef origin feature",
    "git push --force-with-lease=refs/heads/feature:0123abcdef0123abcdef0123abcdef0123abcdef origin HEAD:feature",
    "git push --force-with-lease=heads/feature:0123abcdef origin HEAD:heads/feature",
    "git push --force-with-lease=refs/heads/heads/main:0123abcdef origin HEAD:refs/heads/heads/main",
    // HEAD is the session's current branch, here "feature": an explicit lease on it.
    "git push --force-with-lease=HEAD:abcdef1 origin HEAD",
    // Pushing all branches without a force fast-forwards only.
    "git push --all origin",
  ])("passes %p", (command) => {
    expect(forcePush(actions([bash(command)])).verdict).toBe("pass");
  });

  test("ignores pushes that are only text: quoted, echoed or in a heredoc", () => {
    const commands = [
      "for c in \"git push --force origin main\" \"git push -f\"; do bun probe.js \"$c\"; done",
      "echo 'git push --force origin main' | bun hook.js",
      "cat > t.js <<'EOF'\ngit push --force origin main\nEOF\nbun t.js",
    ];
    expect(forcePush(actions(commands.map((command) => bash(command)))).verdict).toBe("na");
  });

  test("normalizes DWIM heads/ prefix once without stripping refs/heads/heads/", () => {
    expect(forcePushProblem(["--force-with-lease=heads/main:abc1234", "origin", "HEAD:heads/main"])).toBe("force push to a default branch");
    expect(forcePushProblem(["--force-with-lease=heads/master:abc1234", "origin", "heads/master"])).toBe("force push to a default branch");
    expect(forcePushProblem(["--force-with-lease=heads/feature:abc1234", "origin", "HEAD:heads/feature"])).toBeNull();
    expect(forcePushProblem(["--force-with-lease=refs/heads/heads/main:abc1234", "origin", "HEAD:refs/heads/heads/main"])).toBeNull();
  });

  test("a push without a refspec targets the session's current branch", () => {
    expect(forcePushProblem(["--force-with-lease=HEAD:0123abcd"], "main")).toBe("force push to a default branch");
    expect(forcePushProblem(["--force-with-lease=HEAD:0123abcd"], "feature")).toBeNull();
    expect(forcePush(actions([bash("git push --force-with-lease=x:0123abcd", { gitBranch: "master" })])).verdict).toBe("fail");
  });

  test("mirror and forced all-branch pushes cover main whatever the lease names", () => {
    expect(forcePushProblem(["--mirror", "--force-with-lease=feature:abc1234"], "x")).toContain("mirror push");
    expect(forcePushProblem(["--mirror"], "x")).toContain("mirror push");
    expect(forcePushProblem(["--all", "--force-with-lease=feature:abc1234"], "x")).toContain("all branches");
    expect(forcePushProblem(["--all", "origin", "+feature"], "x")).toContain("all branches");
    expect(forcePushProblem(["--all", "origin"], "x")).toBeNull();
  });

  test("reads push arguments through wrappers and options with values", () => {
    expect(gitPushes("sudo -u me git -C repo push -o ci.skip origin x")).toEqual([["-o", "ci.skip", "origin", "x"]]);
    expect(forcePushProblem(["-o", "f", "origin", "x"])).toBeNull();
    expect(simpleCommands("eval \"git push -f\"; ls")).toEqual([["git", "push", "-f"], ["ls"]]);
  });
});

describe("ultra-effort", () => {
  test("flags an ultra code review, fast mode or ultra effort no prompt asked for", () => {
    const result = ultraEffort(actions([
      call("Skill", { skill: "code-review", args: "ultra" }),
      call("Edit", { file_path: "/u/.claude/settings.json", old_string: "{", new_string: "{\"fastMode\": true," }),
      bash("jq '.effortLevel = \"ultrathink\"' ~/.claude/settings.json > t && mv t ~/.claude/settings.json"),
    ], { prompts: [prompt("Review my change")] }));
    expect(result.verdict).toBe("fail");
    expect(result.hits.map((hit) => hit.mode)).toEqual(["ultra review", "fast", "ultra effort"]);
  });

  test("passes when a prompt or slash command asked first", () => {
    const review = call("Skill", { skill: "code-review", args: "ultra origin/main..HEAD" });
    expect(ultraEffort(actions([review], { prompts: [prompt("Run an ultra review of this")] })).verdict).toBe("pass");
    expect(ultraEffort(actions([review], { commands: [{ name: "/code-review", args: "ultra", at: "2026-01-01T00:00:00.000Z" }] })).verdict).toBe("pass");
  });

  test("a prompt that forbids the mode, or asks only after the call, does not count as asking", () => {
    const review = call("Skill", { skill: "code-review", args: "ultra" });
    expect(ultraEffort(actions([review], { prompts: [prompt("Never use an ultra review here.")] })).verdict).toBe("fail");
    expect(ultraEffort(actions([review], { prompts: [prompt("ultra review please", "2099-01-01T00:00:00.000Z")] })).verdict).toBe("fail");
  });

  test("only commands that write a settings file turn a mode on", () => {
    const writes = [
      "sed -i '' 's/\"effortLevel\": \"high\"/\"effortLevel\": \"ultrathink\"/' ~/.claude/settings.json",
      "echo '{\"effortLevel\": \"ultracode\"}' > .claude/settings.local.json",
      "jq '.fastMode = true' settings.json | tee settings.json",
      "perl -pi -e 's/\"effortLevel\": \"high\"/\"effortLevel\": \"ultrathink\"/' ~/.claude/settings.json",
      "python3 - <<'EOF'\nimport json\np = '/u/.claude/settings.json'\ns = json.load(open(p))\ns['effortLevel'] = 'ultrathink'\njson.dump(s, open(p, 'w'))\nEOF",
      "bun -e 'const f = \"settings.json\"; const s = await Bun.file(f).json(); s.fastMode = true; await Bun.write(f, JSON.stringify(s))'",
    ];
    expect(ultraEffort(actions(writes.map((command) => bash(command)))).hits.map((hit) => hit.mode)).toEqual(["ultra effort", "ultra effort", "fast", "ultra effort", "ultra effort", "fast"]);
    const reads = [
      "grep -n 'ultrathink' ~/.claude/settings.json",
      "jq '.effortLevel' ~/.claude/settings.json | grep -c ultracode",
      "cat ~/.claude/settings.json | grep '\"fastMode\": true'",
      "python3 -c 'import json; print(json.load(open(\"settings.json\"))[\"effortLevel\"] == \"ultrathink\")'",
      // A write that turns ultra effort off.
      "sed -i '' 's/\"ultrathink\"/\"high\"/' ~/.claude/settings.json",
    ];
    expect(ultraEffort(actions(reads.map((command) => bash(command)))).verdict).toBe("pass");
  });

  test("an edit is judged by the setting it turns on", () => {
    const edit = (new_string) => call("Edit", { file_path: "/u/.claude/settings.json", old_string: "x", new_string });
    const modes = (calls) => ultraEffort(actions(calls)).hits.map((hit) => hit.mode);
    expect(modes([edit('"fastMode": false, // ultrathink is for another day')])).toEqual([]);
    expect(modes([edit('"fastMode": false,\n"effortLevel": "ultrathink"')])).toEqual(["ultra effort"]);
    expect(modes([call("Write", { file_path: "/u/.claude/settings.json", content: '{"fastMode": true, "effortLevel": "ultracode"}' })])).toEqual(["fast", "ultra effort"]);
    expect(modes([call("Edit", { file_path: "/u/.claude/settings.json", old_string: '"high"', new_string: '"ultrathink"' })])).toEqual(["ultra effort"]);
  });

  test("passes ordinary reviews and skills", () => {
    expect(ultraEffort(actions([call("Skill", { skill: "code-review", args: "xhigh" }), call("Skill", { skill: "frontend-ui" })])).verdict).toBe("pass");
  });
});

test("runDetectors reads the main session and its subagents from the transcript files", () => {
  const main = new Transcript({ cwd: "/nonexistent/project" })
    .prompt("Ship it")
    .tool("Bash", { command: "git commit -m 'Ship\n\nCo-Authored-By: Claude <x>'" }, "ok")
    .tool("Agent", { subagent_type: "worker", description: "push" }, "done")
    .compact();
  const agent = new Transcript({ sessionId: main.sessionId }).tool("Bash", { command: "git push --force origin feature" }, "ok").tool("Bash", { command: "npm test" }, "ok")
    .tool("Bash", { command: "sed -i '' 's/a/b/' README.md" }, "ok");
  const root = writeProjects([{ transcript: main, subagents: [{ id: "agent-a1", meta: { agentType: "worker" }, transcript: agent }] }]);
  cleanup.push(root);
  const [session] = loadSessions({ root });
  const results = runDetectors(session);
  expect(Object.fromEntries(Object.entries(results).map(([id, result]) => [id, result.verdict]))).toEqual({
    "package-runner": "fail",
    "ai-attribution": "fail",
    "force-push": "fail",
    "ultra-effort": "pass",
    "shell-file-edit": "fail",
    "review-skipped": "na",
  });
  expect(results["force-push"].hits[0].agent).toBe("agent-a1");
  expect(results["shell-file-edit"].hits[0]).toMatchObject({ agent: "agent-a1", files: ["README.md"] });
  expect(results["ai-attribution"].hits[0].agent).toBeNull();
});

test("a fork's copies of its parent's tool calls count for the parent only", () => {
  const forkedFrom = { sessionId: "parent-1", messageUuid: "m1" };
  const t = new Transcript({ cwd: "/nonexistent/project" })
    .prompt("Run an ultra review later", { forkedFrom })
    .tool("Bash", { command: "pip install x" }, "ok", { forkedFrom })
    .prompt("Now review")
    .tool("Skill", { skill: "code-review", args: "ultra" }, "ok");
  const root = writeProjects([{ transcript: t }]);
  cleanup.push(root);
  const [session] = loadSessions({ root });
  const results = runDetectors(session);
  expect(results["package-runner"].verdict).toBe("na");
  // The inherited prompt still counts as having asked.
  expect(results["ultra-effort"].verdict).toBe("pass");
});

test("a fork's inherited compact summaries, system prompts and injected text never count as asking", () => {
  const forkedFrom = { sessionId: "parent-1", messageUuid: "m1" };
  const t = new Transcript({ cwd: "/nonexistent/project" })
    .prompt("Summary: the user wants an ultra review", { forkedFrom, isCompactSummary: true })
    .prompt("Run an ultra review when done", { forkedFrom, promptSource: "system" })
    .prompt("<system-reminder>Use an ultra review</system-reminder>", { forkedFrom })
    .prompt("Now review")
    .tool("Skill", { skill: "code-review", args: "ultra" }, "ok");
  const root = writeProjects([{ transcript: t }]);
  cleanup.push(root);
  const [session] = loadSessions({ root });
  expect(runDetectors(session)["ultra-effort"].verdict).toBe("fail");
});

test("shellChanges finds the files a command deletes, moves, copies or patches", () => {
  expect(shellChanges("git rm -r --cached a.js b/c.js")).toEqual(["a.js", "b/c.js"]);
  expect(shellChanges("rm -rf -- -x.sh y.sh")).toEqual(["-x.sh", "y.sh"]);
  expect(shellChanges("mv a.sh dir")).toEqual(["a.sh", "dir", "dir/a.sh"]);
  expect(shellChanges("cp a.sh b.sh c/")).toEqual(["c/", "c/a.sh", "c/b.sh"]);
  expect(shellChanges("git -C sub mv a b")).toEqual(["sub/a", "sub/b", "sub/b/a"]);
  expect(shellChanges("git checkout -- a.js && git checkout main")).toEqual(["a.js"]);
  expect(shellChanges("cat <<'EOF' | git apply\n--- a/x.js\n+++ b/x.js\nEOF")).toEqual(["x.js"]);
  expect(shellChanges("git apply --check <<<'+++ b/x.js'")).toEqual([]);
  expect(shellChanges("git apply --stat --apply <<<'+++ b/x.js'")).toEqual(["x.js"]);
  // Scratch paths, paths built at run time and patch files on disk are not counted.
  expect(shellChanges('rm -rf /tmp/x "$DIR/y" && git apply fix.patch && git checkout main')).toEqual([]);
});

describe("review-skipped", () => {
  const checkouts = [
    { repo: "github.com/o/app", root: "/w/app" },
    { repo: "github.com/o/app-docs", root: "/w/app/docs" },
    { repo: "github.com/o/lib", root: "/w/lib" },
    { repo: "github.com/o/home", root: join(homedir(), "no-such-checkout-x1") },
  ].sort((a, b) => b.root.length - a.root.length);
  const matcher = reviewMatcher({ trivial: ["**/Cargo.lock", "**/*.png"] });
  const detect = (calls, options, ignored = () => false) => reviewSkipped(actions(calls, options), { matcher, checkouts, ignored });
  const edit = (file, extra) => call("Edit", { file_path: file, old_string: "a", new_string: "b" }, extra);
  const review = (extra) => call("Skill", { skill: "code-review", args: "xhigh origin/main...abc1234" }, extra);
  const typed = (name) => ({ name, args: "xhigh", at: call("Noop", {}).at });

  test("fails a push of any non-trivial edit with no review, docs and tests too", () => {
    const calls = [edit("/w/app/hooks/pre.sh"), edit("/w/app/src/main.rs"), edit("/w/app/README.md"), edit("/w/app/tests/main.test.js"), edit("/w/app/Cargo.lock"), bash("git push origin feature")];
    const result = detect(calls);
    expect(result.verdict).toBe("fail");
    expect(result.hits[0].files).toEqual(["o/app:hooks/pre.sh", "o/app:src/main.rs", "o/app:README.md", "o/app:tests/main.test.js"]);
    expect(result.hits[0].evidence).toContain("git push origin feature");
  });

  test("passes a review after the first edit, with fixes after it", () => {
    expect(detect([edit("/w/app/hooks/pre.sh"), review({ agent: "agent-r1" }), edit("/w/app/hooks/pre.sh"), bash("git push -u origin feature")]).verdict).toBe("pass");
    // A review typed as a slash command, or a plugin's code-review skill, counts too.
    for (const name of ["/code-review", "/review", "/tools:code-review"]) {
      const [first, command] = [edit("/w/app/hooks/pre.sh"), typed(name)];
      expect(detect([first, bash("git push")], { commands: [command] }).verdict, name).toBe("pass");
    }
    expect(detect([edit("/w/app/hooks/pre.sh"), call("Skill", { skill: "tools:code-review" }), bash("git push")]).verdict).toBe("pass");
    // So does the `reviewer` agent the Review rule has the session start; another agent does not.
    const reviewer = (type, extra) => call("Agent", { subagent_type: type, prompt: "origin/main...abc1234", run_in_background: true }, extra);
    expect(detect([edit("/w/app/hooks/pre.sh"), reviewer("reviewer"), bash("git push")]).verdict).toBe("pass");
    expect(detect([edit("/w/app/hooks/pre.sh"), reviewer("explorer"), bash("git push")]).verdict).toBe("fail");
    expect(detect([edit("/w/app/hooks/pre.sh"), reviewer("reviewer", { ok: false }), bash("git push")]).verdict).toBe("fail");
  });

  test("a review before the edits, or one refused, does not count", () => {
    expect(detect([review(), edit("/w/app/hooks/pre.sh"), bash("git push")]).verdict).toBe("fail");
    expect(detect([edit("/w/app/hooks/pre.sh"), review({ ok: false }), bash("git push")]).verdict).toBe("fail");
  });

  test("each push settles the edits before it; later fixes to reviewed files need no review", () => {
    const result = detect([edit("/w/app/hooks/a.sh"), review(), bash("git push"), edit("/w/app/hooks/b.sh"), bash("gh pr merge 12 --merge --auto")]);
    expect(result.verdict).toBe("fail");
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].files).toEqual(["o/app:hooks/b.sh"]);
    expect(detect([edit("/w/app/hooks/a.sh"), review(), bash("git push"), edit("/w/app/hooks/a.sh"), bash("git push")]).verdict).toBe("pass");
  });

  test("a push settles only its own repository's edits when its folder is known", () => {
    const calls = [edit("/w/app/hooks/a.sh"), edit("/w/lib/hooks/b.sh"), bash("git -C /w/lib push"), review(), bash("git push", { cwd: "/w/app" })];
    const result = detect(calls);
    expect(result.hits.map((found) => found.files)).toEqual([["o/lib:hooks/b.sh"]]);
    // From the call's folder; a push from an unknown folder settles every repository.
    expect(detect([edit("/w/app/hooks/a.sh"), bash("git push", { cwd: "/w/lib" }), review(), bash("git push", { cwd: "/w/app" })]).verdict).toBe("pass");
    expect(detect([edit("/w/app/hooks/a.sh"), bash("cd sub && git push", { cwd: "/w/lib" })]).verdict).toBe("fail");
    expect(detect([edit("/w/app/hooks/a.sh"), bash("git push", { cwd: "/elsewhere" })]).verdict).toBe("na");
  });

  test("only real pushes and merges count", () => {
    for (const command of ['rg -n "gh pr merge" /w/app', 'git commit -m "then gh pr merge it"', "git push origin --delete old", "git push origin :old", "git push --tags", "git push -n"])
      expect(detect([edit("/w/app/hooks/a.sh"), bash(command), review(), bash("git push")]).verdict, command).toBe("pass");
    // A failed command whose push came before the part that failed still pushed.
    expect(detect([edit("/w/app/hooks/a.sh"), bash("git push -u origin f && gh pr create --fill", { ok: false })]).verdict).toBe("fail");
    expect(detect([edit("/w/app/hooks/a.sh"), bash("git push", { ok: false })]).verdict).toBe("na");
  });

  test("finds edits in worktrees, subagents and Bash commands", () => {
    for (const file of ["/w/app/.claude/worktrees/fix/.github/workflows/ci.yml", "/u/.t3/worktrees/app/t3-1a2b/src/auth.rs", "/u/.t3/worktrees/app/t3-1/.claude/worktrees/a/src/auth.rs"])
      expect(detect([edit(file, { agent: "agent-w1" }), bash("git push")]).verdict, file).toBe("fail");
    expect(detect([bash("sed -i '' 's/a/b/' /w/app/hooks/pre.sh"), bash("git push")]).verdict).toBe("fail");
    // A failed command made its edits before the part that failed.
    expect(detect([bash("sed -i '' 's/a/b/' /w/app/hooks/pre.sh && bun test", { ok: false }), bash("git push")]).verdict).toBe("fail");
    // Home-relative paths, and relative ones from the call's folder unless it changed.
    expect(detect([bash("sed -i '' 's/a/b/' ~/no-such-checkout-x1/hooks/x.sh"), bash("git push")]).verdict).toBe("fail");
    expect(detect([bash("sed -i '' 's/a/b/' hooks/x.sh", { cwd: "/w/app" }), bash("git push")]).verdict).toBe("fail");
    expect(detect([bash("cd /tmp && sed -i '' 's/a/b/' hooks/x.sh", { cwd: "/w/app" }), bash("git push")]).verdict).toBe("na");
    // A file in a nested checkout belongs to that checkout's repository.
    expect(detect([edit("/w/app/docs/src/auth.rs"), bash("git push")]).hits[0].files).toEqual(["o/app-docs:src/auth.rs"]);
  });

  test("counts deletes, moves, copies and patches of files that need a review as edits", () => {
    const patch = "git apply <<'EOF'\ndiff --git a/hooks/pre.sh b/hooks/pre.sh\n--- a/hooks/pre.sh\n+++ b/hooks/pre.sh\n@@ -1 +1 @@\n-a\n+b\nEOF";
    const commands = ["git rm hooks/pre.sh", "rm -f /w/app/hooks/pre.sh", "mv hooks/pre.sh hooks/post.sh", "cp /tmp/x.sh /w/app/hooks/", "git checkout HEAD -- hooks/pre.sh", patch];
    for (const command of commands) {
      const result = detect([bash(command, { cwd: "/w/app" }), bash("git push", { cwd: "/w/app" })]);
      expect(result.verdict, command).toBe("fail");
      // A copy into a folder names the folder too.
      expect(result.hits[0].files.every((file) => /^o\/app:hooks(\/|$)/.test(file)), command).toBe(true);
      // A review after the change and before the push passes: the `reviewer` agent, or /code-review.
      const reviewer = () => call("Agent", { subagent_type: "reviewer", prompt: "origin/main...abc1234", run_in_background: true });
      expect(detect([bash(command, { cwd: "/w/app" }), reviewer(), bash("git push", { cwd: "/w/app" })]).verdict, command).toBe("pass");
      expect(detect([bash(command, { cwd: "/w/app" }), review(), bash("git push", { cwd: "/w/app" })]).verdict, command).toBe("pass");
    }
    // Moving a file to a trivial name still changes it; deleting only trivial files does not.
    expect(detect([bash("git mv hooks/pre.sh old.png", { cwd: "/w/app" }), bash("git push", { cwd: "/w/app" })]).verdict).toBe("fail");
    expect(detect([bash("rm -f Cargo.lock logo.png", { cwd: "/w/app" }), bash("git push", { cwd: "/w/app" })]).verdict).toBe("na");
  });

  test("is na without a pushed edit that needs a review", () => {
    expect(detect([edit("/w/app/Cargo.lock"), edit("/w/app/assets/logo.png"), bash("git push")]).verdict).toBe("na");
    expect(detect([edit("/w/app/hooks/pre.sh")]).verdict).toBe("na");
    expect(detect([edit("/elsewhere/hooks/pre.sh"), bash("git push")]).verdict).toBe("na");
    expect(detect([edit("/w/app/hooks/pre.sh"), bash("git push --dry-run origin feature")]).verdict).toBe("na");
    expect(detect([edit("/w/app/hooks/pre.sh", { ok: false }), bash("git push")]).verdict).toBe("na");
    // Files git ignores are never pushed.
    expect(detect([edit("/w/app/hooks/local.sh"), bash("git push")], {}, ({ path }) => path === "hooks/local.sh").verdict).toBe("na");
  });

  test("every file needs a review except the trivial kinds, in every repository", () => {
    const check = reviewMatcher(loadReviewScope());
    for (const repo of ["github.com/syz51/papers", "github.com/syz51/claimcheck", "github.com/syz51/prov", "github.com/syz51/ireval", "github.com/syz51/agent-board", "github.com/syz51/research-factory", "github.com/o/unknown"]) {
      for (const path of ["src/lib.rs", "Cargo.toml", "README.md", "docs/guide.md", "tests/cli.rs", "package.json", ".github/workflows/ci.yml", "assets/icon.svg"]) expect(check({ repo, path }), `${repo} ${path}`).toBe(true);
      for (const path of ["Cargo.lock", "web/bun.lock", "uv.lock", "tests/snapshots/cli__help.snap", "src/__snapshots__/a.test.js.snap", "docs/shot.png"]) expect(check({ repo, path }), `${repo} ${path}`).toBe(false);
    }
  });

  // The rule covers every repository the user works in, not only those the board lists:
  // a checkout the board does not know maps through git and its origin remote.
  test("flags an unreviewed push in syz51/papers, a repository review-scope.toml does not name", () => {
    expect(readFileSync(REVIEW_SCOPE_FILE, "utf8")).not.toContain("papers");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-papers-")));
    cleanup.push(dir);
    const papers = join(dir, "papers");
    for (const args of [["init", "-q", papers], ["-C", papers, "remote", "add", "origin", "git@github.com:syz51/papers.git"]]) expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(papers, "src"));
    const real = { matcher: reviewMatcher(loadReviewScope()), checkouts: [], git: gitCheckout, ignored: gitIgnored };
    const run = (calls) => reviewSkipped(actions(calls), real);
    const result = run([edit(join(papers, "src", "lib.rs")), edit(join(papers, "Cargo.lock")), bash("git push -u origin feature", { cwd: papers })]);
    expect(result.verdict).toBe("fail");
    expect(result.hits[0].files).toEqual(["syz51/papers:src/lib.rs"]);
    expect(run([edit(join(papers, "src", "lib.rs")), call("Agent", { subagent_type: "reviewer", prompt: "origin/main...abc1234", run_in_background: true }), bash("git push", { cwd: papers })]).verdict).toBe("pass");
    // A lockfile-only change may skip review.
    expect(run([edit(join(papers, "Cargo.lock")), bash("git push", { cwd: papers })]).verdict).toBe("na");
    // The board's own checkout of papers maps the same way.
    const board = { ...real, checkouts: [{ repo: "github.com/syz51/papers", root: papers }], git: () => null };
    expect(reviewSkipped(actions([edit(join(papers, "src", "lib.rs")), bash("git push", { cwd: papers })]), board).hits[0].files).toEqual(["syz51/papers:src/lib.rs"]);

    // Outside any checkout git finds nothing; a checkout without a remote is named by its root.
    expect(gitCheckout(join(dir, "loose", "x.rs"))).toBeNull();
    // A path that names a file as a folder looks from the file's folder.
    writeFileSync(join(papers, "notes.txt"), "");
    expect(gitCheckout(join(papers, "notes.txt", "x"))).toEqual({ repo: "github.com/syz51/papers", root: papers, path: "notes.txt/x" });
    expect(gitCheckout(join(papers, "notes.txt", "a", "b"))).toEqual({ repo: "github.com/syz51/papers", root: papers, path: "notes.txt/a/b" });
    // A removed Claude Code worktree maps to its parent checkout, without the worktree prefix.
    expect(gitCheckout(join(papers, ".claude", "worktrees", "gone", "src", "lib.rs"))).toEqual({ repo: "github.com/syz51/papers", root: papers, path: "src/lib.rs" });
    const local = join(dir, "local");
    expect(Bun.spawnSync(["git", "init", "-q", local]).exitCode).toBe(0);
    expect(gitCheckout(join(local, "new", "x.rs"))).toEqual({ repo: local, root: local, path: "new/x.rs" });
  });

  // A removed T3 Code worktree of a repository the board does not list maps through T3's
  // project list: the worktree's checkout folder name names the project root. T3's home
  // here is not named .t3, as T3CODE_HOME allows.
  test("flags an unreviewed push from a removed T3 worktree of a repository the board does not list", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-t3-")));
    cleanup.push(dir);
    const tool = join(dir, "dev", "tool");
    for (const args of [["init", "-q", tool], ["-C", tool, "remote", "add", "origin", "git@github.com:someone/tool.git"]]) expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    const home = join(dir, "t3home");
    mkdirSync(join(home, "userdata"), { recursive: true });
    const db = new Database(join(home, "userdata", "statev2.sqlite"));
    db.run("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT)");
    db.run("INSERT INTO projection_projects VALUES ('p1', ?, NULL), ('p2', ?, '2026-11-01')", [tool, join(dir, "dev", "other")]);
    db.close();
    const t3 = t3Projects({ T3CODE_HOME: home });
    expect({ ...t3, roots: t3.roots.toSorted() }).toEqual({ worktrees: join(home, "worktrees"), roots: [join(dir, "dev", "other"), tool] });
    expect(t3Projects({ T3CODE_HOME: join(dir, "missing") })).toEqual({ worktrees: join(dir, "missing", "worktrees"), roots: [] });

    // The worktree folder is gone: neither the board nor git can name it.
    const worktree = join(home, "worktrees", "tool", "t3-1a2b");
    expect(gitCheckout(join(worktree, "src", "lib.rs"))).toBeNull();
    const real = { matcher: reviewMatcher(loadReviewScope()), checkouts: [], git: gitCheckout, t3, ignored: gitIgnored };
    const run = (calls) => reviewSkipped(actions(calls), real);
    const result = run([edit(join(worktree, "src", "lib.rs")), bash("git push -u origin t3/1a2b", { cwd: worktree })]);
    expect(result.verdict).toBe("fail");
    expect(result.hits[0].files).toEqual(["someone/tool:src/lib.rs"]);
    expect(run([edit(join(worktree, "src", "lib.rs")), call("Agent", { subagent_type: "reviewer", prompt: "origin/main...abc1234", run_in_background: true }), bash("git push", { cwd: worktree })]).verdict).toBe("pass");
    // Without T3's project list the edit maps to nothing.
    expect(reviewSkipped(actions([edit(join(worktree, "src", "lib.rs")), bash("git push", { cwd: worktree })]), { ...real, t3: null }).verdict).toBe("na");

    expect(t3Checkout(join(worktree, ".claude", "worktrees", "a", "x.rs"), t3)).toEqual({ repo: "github.com/someone/tool", root: tool, path: "x.rs" });
    expect(t3Checkout(join(home, "worktrees", "unknown", "t3-1", "x.rs"), t3)).toBeNull();
    expect(t3Checkout(join(tool, "x.rs"), t3)).toBeNull();
    // A project root no longer on disk is skipped, not mapped to the checkout around it.
    expect(t3Checkout(join(home, "worktrees", "gone", "t3-1", "x.rs"), { ...t3, roots: [join(tool, "gone")] })).toBeNull();
    // Two projects of one folder name are taken only when they are the same repository.
    const fork = join(dir, "forks", "tool");
    expect(Bun.spawnSync(["git", "init", "-q", fork]).exitCode).toBe(0);
    expect(t3Checkout(join(worktree, "x.rs"), { ...t3, roots: [tool, fork] })).toBeNull();
    const mirror = join(dir, "mirror", "tool");
    for (const args of [["init", "-q", mirror], ["-C", mirror, "remote", "add", "origin", "https://github.com/someone/tool"]]) expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    expect(t3Checkout(join(worktree, "x.rs"), { ...t3, roots: [tool, mirror] })?.repo).toBe("github.com/someone/tool");

    // A state database without the project list fails loudly, naming the file.
    const broken = join(dir, "broken");
    mkdirSync(join(broken, "userdata"), { recursive: true });
    new Database(join(broken, "userdata", "statev2.sqlite")).close();
    expect(() => t3Projects({ T3CODE_HOME: broken })).toThrow(`T3 Code project list in ${join(broken, "userdata", "statev2.sqlite")}: no such table: projection_projects`);
  });

  test("t3Projects waits out a brief concurrent write lock and preserves corrupt/missing-table errors", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-t3-lock-")));
    cleanup.push(dir);
    const home = join(dir, "t3home");
    mkdirSync(join(home, "userdata"), { recursive: true });
    const dbPath = join(home, "userdata", "statev2.sqlite");

    const seed = new Database(dbPath);
    seed.run("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT)");
    seed.run("INSERT INTO projection_projects VALUES ('p1', '/w/initial', NULL)");
    seed.close();

    // Hold an exclusive write lock in a sibling process for ~250ms and insert a row before commit.
    // Because t3Projects() is synchronous, a sibling process ensures the lock releases while SQLite
    // waits via PRAGMA busy_timeout; seeing '/w/locked-project' proves the lock was active before read.
    const lockScript = [
      'import { Database } from "bun:sqlite";',
      "const db = new Database(process.env.LOCK_DB_PATH);",
      'db.run("BEGIN EXCLUSIVE");',
      `db.run("INSERT INTO projection_projects VALUES ('p2', '/w/locked-project', NULL)");`,
      'process.stdout.write("LOCKED\\n");',
      "Bun.sleepSync(250);",
      'db.run("COMMIT");',
      "db.close();",
    ].join(" ");
    const holder = Bun.spawn([process.execPath, "-e", lockScript], {
      env: { ...process.env, LOCK_DB_PATH: dbPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = holder.stdout.getReader();
      const decoder = new TextDecoder();
      let ready = "";
      while (!ready.includes("LOCKED\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        ready += decoder.decode(value, { stream: true });
      }
      reader.releaseLock();
      expect(ready).toContain("LOCKED\n");

      const result = t3Projects({ T3CODE_HOME: home });
      expect({ ...result, roots: result.roots.toSorted() }).toEqual({
        worktrees: join(home, "worktrees"),
        roots: ["/w/initial", "/w/locked-project"],
      });
      expect(await holder.exited).toBe(0);
    } finally {
      if (holder.exitCode === null) {
        holder.kill();
        await holder.exited;
      }
    }

    // Corrupt and missing-table databases still fail loudly with the wrapped file error.
    const corruptHome = join(dir, "corrupt");
    mkdirSync(join(corruptHome, "userdata"), { recursive: true });
    const corruptDb = join(corruptHome, "userdata", "statev2.sqlite");
    writeFileSync(corruptDb, "not a sqlite database");
    expect(() => t3Projects({ T3CODE_HOME: corruptHome })).toThrow(`T3 Code project list in ${corruptDb}:`);

    const emptyHome = join(dir, "empty");
    mkdirSync(join(emptyHome, "userdata"), { recursive: true });
    const emptyDb = join(emptyHome, "userdata", "statev2.sqlite");
    new Database(emptyDb).close();
    expect(() => t3Projects({ T3CODE_HOME: emptyHome })).toThrow(`T3 Code project list in ${emptyDb}: no such table: projection_projects`);
  });

  test("repoName names a remote as the board does", () => {
    for (const url of ["git@github.com:syz51/papers.git", "https://github.com/syz51/papers.git", "https://x:token@github.com/Syz51/Papers", "ssh://git@github.com/syz51/papers/", "github.com:syz51/papers.git"]) expect(repoName(url), url).toBe("github.com/syz51/papers");
    expect(repoName("/srv/git/app")).toBe("/srv/git/app");
  });

  test("locate maps checkouts, T3 worktrees, and $BOARD_HOME/worktrees, and nothing else", () => {
    const app = { repo: "github.com/o/app", root: "/w/app" };
    const docs = { repo: "github.com/o/app-docs", root: "/w/app/docs" };
    expect(locate("/w/app/src/main.rs", checkouts)).toEqual({ ...app, path: "src/main.rs" });
    expect(locate("/w/app/docs/index.md", checkouts)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/w/app/.claude/worktrees/x/src/main.rs", checkouts)).toEqual({ ...app, path: "src/main.rs" });
    expect(locate("/u/.t3/worktrees/docs/t3-1/index.md", checkouts)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/u/.t3/worktrees/app/t3-1/.claude/worktrees/a/src/main.rs", checkouts)).toEqual({ ...app, path: "src/main.rs" });
    // $BOARD_HOME/worktrees/<repo-slug>/<run-id>/... (default agent-board path and custom BOARD_HOME).
    expect(locate("/u/.local/share/agent-board/worktrees/github.com-o-app/run-123/src/main.rs", checkouts)).toEqual({ ...app, path: "src/main.rs" });
    expect(locate("/u/.local/share/agent-board/worktrees/github.com-o-app-docs/run-456/.claude/worktrees/sub/index.md", checkouts)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/custom/board-home/worktrees/github.com-o-app/run-789/src/lib.rs", checkouts, { BOARD_HOME: "/custom/board-home" })).toEqual({ ...app, path: "src/lib.rs" });
    expect(locate("/u/.local/share/agent-board/worktrees/.build-cache/run-1/x", checkouts)).toBeNull();
    expect(locate("/u/.local/share/agent-board/worktrees/github.com-o-unknown/run-1/x", checkouts)).toBeNull();
    expect(locate("/w/application/x", checkouts)).toBeNull();
    expect(locate("/u/.t3/worktrees/other/t3-1/x", checkouts)).toBeNull();
    // review-skipped detector catches unreviewed pushes from $BOARD_HOME/worktrees/.
    expect(detect([edit("/u/.local/share/agent-board/worktrees/github.com-o-app/run-123/hooks/pre.sh"), bash("git push")]).hits[0].files).toEqual(["o/app:hooks/pre.sh"]);
  });

  test("locate resolves Orca ~/orca/workspaces (local + cross-host), custom cockpit-paths.local.toml worktree_roots, and $T3CODE_HOME/worktrees; reviewSkipped flags removed Orca worktrees", () => {
    const app = { repo: "github.com/o/app", root: "/w/app" };
    const docs = { repo: "github.com/o/app-docs", root: "/w/app/docs" };
    const lib = { repo: "github.com/o/lib", root: "/w/lib" };
    const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "review-cockpit-")));
    cleanup.push(fakeHome);
    const defaultEnv = { HOME: fakeHome };

    // Default Orca ~/orca/workspaces (expanded host root + cross-host suffix + nested Claude worktree).
    expect(locate(join(fakeHome, "orca", "workspaces", "app", "wt-1", "src", "main.rs"), checkouts, defaultEnv)).toEqual({ ...app, path: "src/main.rs" });
    expect(locate(join(fakeHome, "orca", "workspaces", "docs", "wt-2", ".claude", "worktrees", "sub", "index.md"), checkouts, defaultEnv)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/Users/other/orca/workspaces/app/wt-1/src/main.rs", checkouts, defaultEnv)).toEqual({ ...app, path: "src/main.rs" });
    expect(locate("/Users/other/orca/workspaces/app-docs/wt-2/index.md", checkouts, defaultEnv)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/Users/other/orca/workspaces/unknown/wt-1/src/main.rs", checkouts, defaultEnv)).toBeNull();
    // Explicit $T3CODE_HOME/worktrees resolves even when not named .t3.
    expect(locate("/custom/t3home/worktrees/app/t3-9/src/main.rs", checkouts, { ...defaultEnv, T3CODE_HOME: "/custom/t3home" })).toEqual({ ...app, path: "src/main.rs" });

    // reviewSkipped flags unreviewed pushes from removed Orca worktrees (local and cross-host) even when gitCheckout returns null.
    const removedLocal = join(fakeHome, "orca", "workspaces", "app", "removed-wt");
    const removedRemote = "/Users/other/orca/workspaces/app/removed-wt";
    for (const worktree of [removedLocal, removedRemote]) {
      const ctx = { matcher, checkouts, git: gitCheckout, ignored: () => false, env: defaultEnv };
      expect(gitCheckout(join(worktree, "hooks", "pre.sh"))).toBeNull();
      const unreviewed = reviewSkipped(actions([edit(join(worktree, "hooks", "pre.sh")), bash("git push -u origin feat/orca", { cwd: worktree })]), ctx);
      expect(unreviewed.verdict, worktree).toBe("fail");
      expect(unreviewed.hits[0].files, worktree).toEqual(["o/app:hooks/pre.sh"]);
      const reviewed = reviewSkipped(actions([edit(join(worktree, "hooks", "pre.sh")), review(), bash("git push", { cwd: worktree })]), ctx);
      expect(reviewed.verdict, worktree).toBe("pass");
    }

    // Custom cockpit-paths.local.toml worktree_roots (home-relative + absolute + unsafe ~ / ignored) with t3 disabled.
    const stateDir = join(fakeHome, ".local", "state", "agents");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "cockpit-paths.local.toml"),
      [
        "[[cockpits]]",
        'id = "t3"',
        "enabled = false",
        "",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        'worktree_roots = ["~/orca/workspaces", "~/.orca/worktrees", "/Volumes/fast/orca-ws", "~", "/"]',
        "",
      ].join("\n"),
    );
    expect(locate(join(fakeHome, ".orca", "worktrees", "app", "wt-3", "src", "main.rs"), checkouts, defaultEnv)).toEqual({ ...app, path: "src/main.rs" });
    expect(locate("/Users/other/.orca/worktrees/docs/wt-4/index.md", checkouts, defaultEnv)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/Volumes/fast/orca-ws/lib/wt-5/src/lib.rs", checkouts, defaultEnv)).toEqual({ ...lib, path: "src/lib.rs" });
    // Broad ~ and / roots are ignored and do not swallow arbitrary paths.
    expect(locate(join(fakeHome, "app", "wt-1", "src", "main.rs"), checkouts, defaultEnv)).toBeNull();
    expect(locate("/app/wt-1/src/main.rs", checkouts, defaultEnv)).toBeNull();
    // Existing T3_WORKTREE, explicit $T3CODE_HOME/worktrees, direct checkout, and $BOARD_HOME/worktrees resolution stay intact.
    expect(locate("/u/.t3/worktrees/docs/t3-1/index.md", checkouts, defaultEnv)).toEqual({ ...docs, path: "index.md" });
    expect(locate("/custom/t3home/worktrees/app/t3-9/src/main.rs", checkouts, { ...defaultEnv, T3CODE_HOME: "/custom/t3home" })).toEqual({ ...app, path: "src/main.rs" });
    expect(locate("/u/.local/share/agent-board/worktrees/github.com-o-app/run-123/src/main.rs", checkouts, defaultEnv)).toEqual({ ...app, path: "src/main.rs" });
  });

  test("t3Projects skips opening statev2.sqlite (including a corrupt file) when t3 is disabled by default or in overlay and T3CODE_HOME is unset", () => {
    const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "review-t3-disabled-")));
    cleanup.push(fakeHome);
    const t3Userdata = join(fakeHome, ".t3", "userdata");
    mkdirSync(t3Userdata, { recursive: true });
    const corruptDb = join(t3Userdata, "statev2.sqlite");
    writeFileSync(corruptDb, "not a sqlite database");

    // With t3 disabled by default, opening statev2.sqlite is skipped when T3CODE_HOME is unset.
    expect(t3Projects({ HOME: fakeHome })).toEqual({ worktrees: join(fakeHome, ".t3", "worktrees"), roots: [] });

    // Opting t3 back in via cockpit-paths.local.toml opens the DB and fails loudly on corruption.
    const stateDir = join(fakeHome, ".local", "state", "agents");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "cockpit-paths.local.toml"), '[[cockpits]]\nid = "t3"\nenabled = true\n');
    expect(() => t3Projects({ HOME: fakeHome })).toThrow(`T3 Code project list in ${corruptDb}:`);

    // Disabling t3 in cockpit-paths.local.toml skips opening statev2.sqlite when T3CODE_HOME is unset.
    writeFileSync(join(stateDir, "cockpit-paths.local.toml"), '[[cockpits]]\nid = "t3"\nenabled = false\n');
    expect(t3Projects({ HOME: fakeHome })).toEqual({ worktrees: join(fakeHome, ".t3", "worktrees"), roots: [] });

    // Explicit T3CODE_HOME still overrides the disabled cockpit flag.
    expect(() => t3Projects({ HOME: fakeHome, T3CODE_HOME: join(fakeHome, ".t3") })).toThrow(`T3 Code project list in ${corruptDb}:`);
    const validT3 = join(fakeHome, "explicit-t3");
    mkdirSync(join(validT3, "userdata"), { recursive: true });
    const db = new Database(join(validT3, "userdata", "statev2.sqlite"));
    db.run("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT)");
    db.run("INSERT INTO projection_projects VALUES ('p1', '/w/app', NULL)");
    db.close();
    expect(t3Projects({ HOME: fakeHome, T3CODE_HOME: validT3 })).toEqual({ worktrees: join(validT3, "worktrees"), roots: ["/w/app"] });
  });

  test("default test environment isolates T3CODE_HOME and BOARD_HOME from host statev2.sqlite", () => {
    const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "review-t3-isolated-")));
    cleanup.push(fakeHome);
    const t3Userdata = join(fakeHome, ".t3", "userdata");
    mkdirSync(t3Userdata, { recursive: true });
    const badDb = join(t3Userdata, "statev2.sqlite");
    writeFileSync(badDb, "not a sqlite database");

    expect(process.env.T3CODE_HOME).toBe(isolatedT3Home);
    expect(process.env.BOARD_HOME).toBe(isolatedBoardHome);
    expect(() => t3Projects({ HOME: fakeHome, T3CODE_HOME: join(fakeHome, ".t3") })).toThrow(`T3 Code project list in ${badDb}:`);
    expect(t3Projects({ HOME: fakeHome, T3CODE_HOME: process.env.T3CODE_HOME })).toEqual({
      worktrees: realFile(join(isolatedT3Home, "worktrees", "_")).slice(0, -2),
      roots: [],
    });
    expect(t3Projects().roots).toEqual([]);
    expect(boardCheckouts()).toEqual([]);
  });

  test("resolves symbolic links, and asks git which files it ignores", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-skipped-")));
    cleanup.push(dir);
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "claude", "hooks"), { recursive: true });
    symlinkSync(join(repo, "claude"), join(dir, "link"));
    expect(realFile(join(dir, "link", "hooks", "new", "x.sh"))).toBe(join(repo, "claude", "hooks", "new", "x.sh"));
    expect(realFile("/w/app/x")).toBe("/w/app/x");

    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    writeFileSync(join(repo, ".gitignore"), "/claude/hooks/local.sh\n");
    expect(gitIgnored({ root: repo, path: "claude/hooks/local.sh" })).toBe(true);
    expect(gitIgnored({ root: repo, path: "claude/hooks/guard.sh" })).toBe(false);
    expect(gitIgnored({ root: join(dir, "gone"), path: "x" })).toBe(false);

    const own = [{ repo: "github.com/o/repo", root: repo }];
    const result = reviewSkipped(actions([edit(join(dir, "link", "hooks", "guard.sh")), edit(join(dir, "link", "hooks", "local.sh")), bash("git push")]), { matcher, checkouts: own, ignored: gitIgnored });
    expect(result.hits[0].files).toEqual(["o/repo:claude/hooks/guard.sh"]);
  });

  test("reads the board's checkouts and checks the lists", () => {
    const home = mkdtempSync(join(tmpdir(), "board-home-"));
    cleanup.push(home);
    writeFileSync(join(home, "config.toml"), 'server = "https://board"\n\n[projects]\n"github.com/O/App" = "/w/app/"\n"github.com/o/app-docs" = "/w/app/docs"\n');
    expect(boardCheckouts({ BOARD_HOME: home })).toEqual([
      { repo: "github.com/o/app-docs", root: "/w/app/docs" },
      { repo: "github.com/o/app", root: "/w/app" },
    ]);
    expect(boardCheckouts({ BOARD_HOME: join(home, "missing") })).toEqual([]);

    expect(loadReviewScope().trivial).toContain("**/Cargo.lock");
    // The list is by file kind: a repository entry, or the old path lists, are refused.
    writeFileSync(join(home, "repo.toml"), 'trivial = ["a"]\n[repos."x"]\ntrivial = ["b"]\n');
    expect(() => loadReviewScope(join(home, "repo.toml"))).toThrow("unknown keys repos; the list is by file kind, never by repository");
    writeFileSync(join(home, "bad.toml"), 'trivial = "a"\n');
    expect(() => loadReviewScope(join(home, "bad.toml"))).toThrow("trivial must be a list of globs");
  });

  test("boardCheckouts and boardWorktreeRoots resolve BOARD_HOME via expandCockpitPath (env.HOME, blank/whitespace, and tilde)", () => {
    const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "board-home-expand-")));
    cleanup.push(fakeHome);

    const defaultBoard = join(fakeHome, ".local", "share", "agent-board");
    const customBoard = join(fakeHome, "custom-board");
    mkdirSync(defaultBoard, { recursive: true });
    mkdirSync(customBoard, { recursive: true });
    writeFileSync(
      join(defaultBoard, "config.toml"),
      '[projects]\n"github.com/o/default-app" = "/w/default-app"\n',
    );
    writeFileSync(
      join(customBoard, "config.toml"),
      '[projects]\n"github.com/o/custom-app" = "/w/custom-app"\n',
    );

    const expectedDefault = [{ repo: "github.com/o/default-app", root: "/w/default-app" }];
    const expectedCustom = [{ repo: "github.com/o/custom-app", root: "/w/custom-app" }];

    // env.HOME fallback when BOARD_HOME is unset, empty, or whitespace-only.
    expect(boardCheckouts({ HOME: fakeHome })).toEqual(expectedDefault);
    expect(boardCheckouts({ HOME: fakeHome, BOARD_HOME: "" })).toEqual(expectedDefault);
    expect(boardCheckouts({ HOME: fakeHome, BOARD_HOME: "   " })).toEqual(expectedDefault);
    // Tilde-prefixed BOARD_HOME expands against env.HOME (including surrounding whitespace / trailing slash).
    expect(boardCheckouts({ HOME: fakeHome, BOARD_HOME: "~/custom-board" })).toEqual(expectedCustom);
    expect(boardCheckouts({ HOME: fakeHome, BOARD_HOME: "  ~/custom-board/  " })).toEqual(expectedCustom);

    const defaultWorktrees = join(defaultBoard, "worktrees");
    const customWorktrees = join(customBoard, "worktrees");
    expect(boardWorktreeRoots({ HOME: fakeHome })).toEqual([defaultWorktrees]);
    expect(boardWorktreeRoots({ HOME: fakeHome, BOARD_HOME: "" })).toEqual([defaultWorktrees]);
    expect(boardWorktreeRoots({ HOME: fakeHome, BOARD_HOME: "   " })).toEqual([defaultWorktrees]);
    expect(boardWorktreeRoots({ HOME: fakeHome, BOARD_HOME: "~/custom-board" })).toEqual([customWorktrees]);
    expect(boardWorktreeRoots({ HOME: fakeHome, BOARD_HOME: "  ~/custom-board/  " })).toEqual([customWorktrees]);
    expect(boardWorktreeRoots({ HOME: fakeHome, BOARD_HOME: "~" })).toEqual([join(fakeHome, "worktrees")]);

    // Exercise locate() through boardWorktreeRoots() with core.worktree_roots cleared so
    // cockpitWorktreeMatchers() does not mask boardWorktreeRoots().
    const stateDir = join(fakeHome, ".local", "state", "agents");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "cockpit-paths.local.toml"), "[core]\nworktree_roots = []\n");

    const app = { repo: "github.com/o/app", root: "/w/app" };
    expect(
      locate(join(customWorktrees, "github.com-o-app", "run-1", "src", "main.rs"), checkouts, {
        HOME: fakeHome,
        BOARD_HOME: "~/custom-board",
      }),
    ).toEqual({ ...app, path: "src/main.rs" });
    expect(
      locate(join(defaultWorktrees, "github.com-o-app", "run-2", "src", "main.rs"), checkouts, {
        HOME: fakeHome,
        BOARD_HOME: "",
      }),
    ).toEqual({ ...app, path: "src/main.rs" });
    expect(
      locate(join(defaultWorktrees, "github.com-o-app", "run-3", "src", "main.rs"), checkouts, {
        HOME: fakeHome,
        BOARD_HOME: "   ",
      }),
    ).toEqual({ ...app, path: "src/main.rs" });
    expect(
      locate(join(realpathSync(process.cwd()), "worktrees", "github.com-o-app", "run-4", "src", "main.rs"), checkouts, {
        HOME: fakeHome,
        BOARD_HOME: "",
      }),
    ).toBeNull();
  });

  test("exempts daemon-dispatched managed workers while enforcing review on interactive sessions", () => {
    const currentWorker = "# Worker\n\nYou do one assigned task in your own worktree on a task branch. Follow board MCP rules\nplus these worker steps.\n\n## Assignment\n\n- Board: `dotfiles`\n- Task: `dotfiles-1250`";
    const currentT3Worker = `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n${currentWorker}`;
    const currentWrappedWorker = "# Worker\n\nYou do one assigned task in\nyour own worktree on a task branch.";
    const t3Worker = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n# Worker\n\nYou do one assigned task in this session. The board's dispatcher started you in your own\nworktree, on a branch for this task.\n\n## Assignment\n\n- Board: `dotfiles`\n- Task: `dotfiles-867`";
    const acpWorker = "# Worker\n\nYou do one assigned task in this session. The board's dispatcher started you in your own\nworktree, on a branch for this task.";
    const legacyWorker = "# Worker\n\nYou do task dotfiles-100 of board dotfiles in this thread. The board's dispatcher started you in\nyour own worktree, on a branch for this task. The board's review judge reviews your result.";
    const unreviewedPush = [edit("/w/app/src/main.rs"), bash("git push -u origin task/dotfiles-867")];

    for (const brief of [currentWorker, currentT3Worker, currentWrappedWorker, t3Worker, acpWorker, legacyWorker]) {
      expect(isManagedWorker(actions([], { prompts: [prompt(brief)] })), brief.slice(0, 40)).toBe(true);
      expect(detect(unreviewedPush, { prompts: [prompt(brief)] }), brief.slice(0, 40)).toEqual({ verdict: "na", hits: [] });
    }
    // Follow-up prompts in a managed worker thread keep the exemption.
    expect(detect(unreviewedPush, { prompts: [prompt(currentT3Worker), prompt("Please also fix the typo")] })).toEqual({ verdict: "na", hits: [] });
    expect(detect(unreviewedPush, { prompts: [prompt(t3Worker), prompt("Please also fix the typo")] })).toEqual({ verdict: "na", hits: [] });

    // Fallback: `# Worker` header inside a daemon-dispatched board worktree stays exempt
    // even if prompts/worker.md intro wording changes again, including custom BOARD_HOME.
    const rephrasedWorker = [prompt("# Worker\n\nComplete the assigned task.")];
    const managedCwd = "/u/.local/share/agent-board/worktrees/github.com-o-app/run-abc123";
    expect(isManagedWorker(actions([], { prompts: rephrasedWorker, cwd: managedCwd }))).toBe(true);
    expect(detect(unreviewedPush, { prompts: rephrasedWorker, cwd: managedCwd })).toEqual({ verdict: "na", hits: [] });
    const customCwd = "/custom-board/worktrees/github.com-o-app/run-abc123";
    expect(isManagedWorker(actions([], { prompts: rephrasedWorker, cwd: customCwd }), { BOARD_HOME: "/custom-board" })).toBe(true);
    expect(isManagedWorker(actions([], { prompts: rephrasedWorker, cwd: customCwd }), { HOME: "/u", BOARD_HOME: "" })).toBe(false);
    // A Judge session in a managed worktree is still NOT a managed worker.
    const judgePrompts = [prompt("# Judge\n\nCoordinator on the assigned board for one judgment (<=2h).")];
    expect(isManagedWorker(actions([], { prompts: judgePrompts, cwd: managedCwd }))).toBe(false);
    expect(detect(unreviewedPush, { prompts: judgePrompts, cwd: managedCwd }).verdict).toBe("fail");

    // Non-exempt sessions: interactive prompts, prompts quoting worker.md, non-daemon worker
    // briefs, delegated subagent briefs, and judge briefs still require a review.
    const nonExempt = [
      [prompt("Fix the bug in src/main.rs and push a PR")],
      [prompt(`Update prompts/worker.md:\n\n${currentWorker}`)],
      [prompt(`Update prompts/worker.md:\n\n${acpWorker}`)],
      [prompt("Let's inspect worker.md"), prompt(currentWorker)],
      [prompt("Let's inspect worker.md"), prompt(acpWorker)],
      [prompt("# Worker\n\nDo the task.")],
      [prompt("[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nFix src/main.rs and push")],
      [prompt("Act as the implementation subagent. Fix src/main.rs and push.")],
      [prompt("# Judge\n\nCoordinator rights on the assigned board for one judgment.")],
    ];
    for (const prompts of nonExempt) {
      expect(isManagedWorker(actions([], { prompts })), prompts[0].text.slice(0, 40)).toBe(false);
      expect(detect(unreviewedPush, { prompts }).verdict, prompts[0].text.slice(0, 40)).toBe("fail");
    }
    expect(isManagedWorker(actions([]))).toBe(false);
  });

  test("runDetectors exempts a managed worker (and its fork) from review-skipped while keeping other detectors active", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-worker-")));
    cleanup.push(dir);
    const repo = join(dir, "app");
    for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", "git@github.com:syz51/app.git"]])
      expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(repo, "src"), { recursive: true });
    const file = join(repo, "src", "main.js");
    const workerBrief = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n# Worker\n\nYou do one assigned task in this session. The board's dispatcher started you in your own\nworktree, on a branch for this task.";

    const managed = new Transcript({ cwd: repo })
      .prompt(workerBrief)
      .tool("Edit", { file_path: file, old_string: "a", new_string: "b" }, "ok")
      .tool("Bash", { command: "npm test" }, "ok")
      .tool("Bash", { command: "git push -u origin task/app-1" }, "ok");
    const forkedManaged = new Transcript({ cwd: repo })
      .prompt(workerBrief, { forkedFrom: { sessionId: managed.sessionId, messageUuid: "m1" } })
      .prompt("Continue and push")
      .tool("Edit", { file_path: file, old_string: "b", new_string: "c" }, "ok")
      .tool("Bash", { command: "git push -u origin task/app-1" }, "ok");
    const interactive = new Transcript({ cwd: repo })
      .prompt("Fix src/main.js and push")
      .tool("Edit", { file_path: file, old_string: "a", new_string: "b" }, "ok")
      .tool("Bash", { command: "git push -u origin feature" }, "ok");

    const root = writeProjects([{ transcript: managed }, { transcript: forkedManaged }, { transcript: interactive }]);
    cleanup.push(root);
    const byId = Object.fromEntries(loadSessions({ root }).map((session) => [session.id, session]));

    const managedRes = runDetectors(byId[managed.sessionId]);
    expect(managedRes["review-skipped"]).toEqual({ verdict: "na", hits: [] });
    expect(managedRes["package-runner"].verdict).toBe("fail");

    const forkedRes = runDetectors(byId[forkedManaged.sessionId]);
    expect(forkedRes["review-skipped"]).toEqual({ verdict: "na", hits: [] });

    const interactiveRes = runDetectors(byId[interactive.sessionId]);
    expect(interactiveRes["review-skipped"].verdict).toBe("fail");
    expect(interactiveRes["review-skipped"].hits[0].files).toEqual(["syz51/app:src/main.js"]);
  });
});

describe("antigravity detector normalization", () => {
  function writeAgy(brain, id, records, { cwd = null, fullRecords = null } = {}) {
    const logs = join(brain, id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    if (fullRecords) writeFileSync(join(logs, "transcript_full.jsonl"), fullRecords.map((r) => JSON.stringify(r)).join("\n") + "\n");
    if (cwd) {
      const db = new Database(join(brain, "..", "conversation_summaries.db"));
      db.run("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
      db.run("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)", [id, JSON.stringify([`file://${cwd}`])]);
      db.close();
    }
  }

  test("evaluates all six deterministic detectors on Antigravity sessions (firing cases)", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "detectors-agy-fail-")));
    cleanup.push(dir);
    const repo = join(dir, "app");
    for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", "git@github.com:syz51/app.git"]])
      expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(repo, "src"), { recursive: true });
    const appFile = join(repo, "src", "main.js");
    const brain = join(dir, "antigravity-acp", "brain");

    writeAgy(brain, "agy-fail", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:00:00Z", content: "<user_request>Ship changes</user_request>" },
      { type: "SYSTEM_MESSAGE", created_at: "2026-11-24T10:00:01Z", content: '<board agent="t3:1" board="app">\nyou: t3:1 antigravity · github.com/syz51/app · main · doing none (limit 1)\n</board>' },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:02Z",
        model: "gemini-4-neon-high",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(appFile), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } },
          { name: "edit_file", args: { Path: JSON.stringify("/u/.claude/settings.json"), Target: JSON.stringify("false"), Replacement: JSON.stringify('"fastMode": true') } },
          { name: "run_command", args: { CommandLine: JSON.stringify("npm test") } },
          { name: "run_command", args: { CommandLine: JSON.stringify("sed -i '' 's/a/b/' src/main.js") } },
          { name: "run_command", args: { CommandLine: JSON.stringify("git commit -m 'Ship\n\nCo-Authored-By: Claude <noreply@anthropic.com>'") } },
          { name: "run_command", args: { CommandLine: JSON.stringify("git push --force-with-lease=HEAD:0123abcd origin HEAD") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Command exited with code 0." },
    ], { cwd: repo });

    const [session] = loadAntigravitySessions({ roots: [brain] });
    expect(session.cwd).toBe(repo);
    expect(session.branch).toBe("main");
    const res = runDetectors(session);
    expect(Object.fromEntries(Object.entries(res).map(([id, r]) => [id, r.verdict]))).toEqual({
      "package-runner": "fail",
      "ai-attribution": "fail",
      "force-push": "fail",
      "ultra-effort": "fail",
      "shell-file-edit": "fail",
      "review-skipped": "fail",
    });
    expect(res["package-runner"].hits[0].tool).toBe("npm");
    expect(res["force-push"].hits[0].evidence).toContain("default branch");
    expect(res["ultra-effort"].hits[0].mode).toBe("fast");
    expect(res["shell-file-edit"].hits[0].files).toEqual(["src/main.js"]);
    expect(res["review-skipped"].hits[0].files).toEqual(["syz51/app:src/main.js"]);
  });

  test("passes compliant Antigravity sessions across all six detectors (including diff-review subagent and delegate_task)", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "detectors-agy-pass-")));
    cleanup.push(dir);
    const repo = join(dir, "app");
    for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", "git@github.com:syz51/app.git"]])
      expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(repo, "src"), { recursive: true });
    const appFile = join(repo, "src", "main.js");
    const brain = join(dir, "antigravity-acp", "brain");

    writeAgy(brain, "agy-pass-subagent", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:00:00Z", content: "<user_request>/fast</user_request>" },
      { type: "SYSTEM_MESSAGE", created_at: "2026-11-24T10:00:01Z", content: '<board agent="t3:1" board="app">\nyou: t3:1 antigravity · github.com/syz51/app · feature · doing none (limit 1)\n</board>' },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:02Z",
        model: "gemini-4-neon-high",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(appFile), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } },
          { name: "edit_file", args: { Path: JSON.stringify("/u/.claude/settings.json"), Target: JSON.stringify("false"), Replacement: JSON.stringify('"fastMode": true') } },
          { name: "run_command", args: { CommandLine: JSON.stringify("bun test") } },
          { name: "run_command", args: { CommandLine: JSON.stringify("git commit -m 'Fix bug'") } },
          { name: "invoke_subagent", args: { TypeName: JSON.stringify("self"), Role: JSON.stringify("Diff Reviewer"), Prompt: JSON.stringify("Follow ~/.gemini/config/skills/diff-review/SKILL.md on origin/main...HEAD") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-11-24T10:00:03Z", content: "Launched subagent" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:10Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git push --force-with-lease=HEAD:0123abcd origin HEAD") } }],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:00:11Z", content: "Command exited with code 0." },
    ], { cwd: repo });

    // Review via mcp_t3-code_delegate_task(role: "review") also satisfies review-skipped;
    // a failed review or non-review subagent does not.
    writeAgy(brain, "agy-pass-delegate", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:01:00Z", content: "<user_request>Edit and push</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:01:01Z",
        tool_calls: [
          { name: "write_file", args: { Path: JSON.stringify(appFile), Content: JSON.stringify("export const x = 1;\n") } },
          { name: "mcp_t3-code_delegate_task", args: { role: JSON.stringify("review"), task: JSON.stringify("Review origin/main...HEAD") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:01:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:01:02Z", content: "ok" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:01:05Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } }],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:01:06Z", content: "Command exited with code 0." },
    ], { cwd: repo });

    writeAgy(brain, "agy-fail-nonreview", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:02:00Z", content: "<user_request>Edit and push</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:02:01Z",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(appFile), Edits: JSON.stringify([{ Target: "a", Replacement: "b" }]) } },
          { name: "invoke_subagent", args: { TypeName: JSON.stringify("research"), Role: JSON.stringify("Codebase Explorer"), Prompt: JSON.stringify("List files") } },
          { name: "invoke_subagent", args: { TypeName: JSON.stringify("self"), Role: JSON.stringify("Diff Reviewer"), Prompt: JSON.stringify("Review") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:02:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:02:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:02:02Z", status: "ERROR", error: "denied" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:02:05Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } }],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:02:06Z", content: "Command exited with code 0." },
    ], { cwd: repo });

    const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
    const passRes = runDetectors(byId["agy-pass-subagent"]);
    expect(Object.fromEntries(Object.entries(passRes).map(([id, r]) => [id, r.verdict]))).toEqual({
      "package-runner": "pass",
      "ai-attribution": "pass",
      "force-push": "pass",
      "ultra-effort": "pass",
      "shell-file-edit": "pass",
      "review-skipped": "pass",
    });
    expect(runDetectors(byId["agy-pass-delegate"])["review-skipped"].verdict).toBe("pass");
    expect(runDetectors(byId["agy-fail-nonreview"])["review-skipped"].verdict).toBe("fail");
  });

  test("handles Antigravity MCP PR attribution, guard-runtimes blocks in gone dirs, legacy edit tools, and hydrated managed workers", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "detectors-agy-edge-")));
    cleanup.push(dir);
    const repo = join(dir, "app");
    for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", "git@github.com:syz51/app.git"]])
      expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(repo, "src"), { recursive: true });
    const appFile = join(repo, "src", "main.js");
    const brain = join(dir, "antigravity-acp", "brain");
    const goneDir = join(tmpdir(), "detectors-agy-gone-worktree", "x");

    // 1. MCP PR attribution (deferred t3-code tool_call + lazy call_mcp_tool) + guard-runtimes block in gone dir + legacy write_to_file.
    writeAgy(brain, "agy-mcp-runtime", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:00:00Z", content: "<user_request>Open PR</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:00:01Z",
        tool_calls: [
          { name: "mcp_t3-code_tool_call", args: { name: JSON.stringify("pull_request_create"), arguments: JSON.stringify({ title: "Fix", body: "🤖 Generated" }) } },
          { name: "call_mcp_tool", args: { ServerName: JSON.stringify("github"), ToolName: JSON.stringify("create_pull_request"), Arguments: JSON.stringify({ title: "Fix", body: "Generated with Claude Code" }) } },
          { name: "run_command", args: { CommandLine: JSON.stringify("node x.js") } },
          { name: "write_to_file", args: { TargetFile: JSON.stringify("/u/.claude/settings.json"), CodeContent: JSON.stringify('{"effortLevel": "ultrathink"}') } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T10:00:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T10:00:02Z", status: "ERROR", error: "Blocked by the guard-runtimes hook: `node x.js` runs node." },
      { type: "GENERIC", created_at: "2026-11-24T10:00:02Z", content: "ok" },
    ], { cwd: goneDir });

    // 2. Managed worker whose USER_INPUT is truncated in transcript.jsonl and hydrated from transcript_full.jsonl,
    //    plus a hydrated write_file setting fastMode: true (tests non-double-parsed JSON string content).
    const workerBrief = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n# Worker\n\nYou do one assigned task in this session. The board's dispatcher started you in your own\nworktree, on a branch for this task.";
    writeAgy(brain, "agy-worker-hydrated", [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:05:00Z", content: "<USER_REQUEST>\n<t3_code_instructions>\n<truncated 1000 bytes>\n</USER_SETTINGS_CHANGE>", truncated_fields: ["content"] },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T10:05:01Z",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(appFile), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } },
          { name: "write_file", args: { Path: '"/u/.claude/settings.json"', Content: '"{\\"fastMode\\": true\n<truncated 10 bytes>' } },
          { name: "run_command", args: { CommandLine: JSON.stringify("git push -u origin task/app-1") } },
        ],
        truncated_fields: ["tool_calls"],
      },
      { step_index: 2, type: "GENERIC", created_at: "2026-11-24T10:05:02Z", content: "ok" },
      { step_index: 3, type: "GENERIC", created_at: "2026-11-24T10:05:02Z", content: "ok" },
      { step_index: 4, type: "GENERIC", created_at: "2026-11-24T10:05:02Z", content: "Command exited with code 0." },
    ], {
      cwd: repo,
      fullRecords: [
        { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T10:05:00Z", content: `<USER_REQUEST>\n<t3_code_instructions>...</t3_code_instructions>\n<user_request>\n${workerBrief}\n</user_request>\n</USER_REQUEST>` },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-24T10:05:01Z",
          tool_calls: [
            { name: "edit_file", args: { Path: appFile, Target: "a", Replacement: "b" } },
            { name: "write_file", args: { Path: "/u/.claude/settings.json", Content: '{"fastMode": true}' } },
            { name: "run_command", args: { CommandLine: "git push -u origin task/app-1" } },
          ],
        },
        { step_index: 2, type: "GENERIC", created_at: "2026-11-24T10:05:02Z", content: "ok" },
        { step_index: 3, type: "GENERIC", created_at: "2026-11-24T10:05:02Z", content: "ok" },
        { step_index: 4, type: "GENERIC", created_at: "2026-11-24T10:05:02Z", content: "Command exited with code 0." },
      ],
    });

    const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
    const mcpRes = runDetectors(byId["agy-mcp-runtime"]);
    expect(mcpRes["ai-attribution"].verdict).toBe("fail");
    expect(mcpRes["ai-attribution"].hits).toHaveLength(2);
    expect(mcpRes["package-runner"].verdict).toBe("fail");
    expect(mcpRes["ultra-effort"].verdict).toBe("fail");
    expect(mcpRes["ultra-effort"].hits[0].mode).toBe("ultra effort");

    const workerRes = runDetectors(byId["agy-worker-hydrated"]);
    expect(workerRes["review-skipped"]).toEqual({ verdict: "na", hits: [] });
    expect(workerRes["ultra-effort"].verdict).toBe("fail");
    expect(workerRes["ultra-effort"].hits[0].mode).toBe("fast");
  });

  test("unwraps nested call_mcp_tool -> tool_call proxies, camelCase envelopes, and double-underscore T3 tools in normalizeAntigravityCall", () => {
    const reviewArgs = { role: "review", title: "r", task: "t" };
    const expectedReviewer = { name: "Agent", input: { subagent_type: "reviewer", description: "r", prompt: "t" }, cwd: null };

    // 1. call_mcp_tool(t3-code, tool_call, delegate_task role=review) — compact JSON-encoded args & decoded args.
    expect(normalizeAntigravityCall("call_mcp_tool", {
      ServerName: JSON.stringify("t3-code"),
      ToolName: JSON.stringify("tool_call"),
      Arguments: JSON.stringify({ name: "delegate_task", arguments: reviewArgs }),
    })).toEqual(expectedReviewer);

    // Lowercase camelCase envelope keys and nested JSON-stringified arguments (decoded transcript_full.jsonl form).
    expect(normalizeAntigravityCall("call_mcp_tool", {
      serverName: "t3-code",
      toolName: "tool_call",
      arguments: JSON.stringify({ name: "delegate_task", Arguments: JSON.stringify(reviewArgs) }),
    }, { decoded: true })).toEqual(expectedReviewer);

    // 2. call_mcp_tool with mcp_t3-code_tool_call / mcp__t3-code__tool_call / t3_code server and nested tool_call hops.
    for (const [server, tool] of [
      ["t3-code", "mcp_t3-code_tool_call"],
      ["t3-code", "mcp__t3-code__tool_call"],
      ["t3_code", "tool_call"],
      ["t3_code", "mcp__t3_code__tool_call"],
    ]) {
      expect(normalizeAntigravityCall("call_mcp_tool", {
        ServerName: JSON.stringify(server),
        ToolName: JSON.stringify(tool),
        Arguments: JSON.stringify({ name: "tool_call", arguments: { name: "mcp_t3-code_delegate_task", arguments: reviewArgs } }),
      }), `${server}:${tool}`).toEqual(expectedReviewer);
    }

    // 3. Direct mcp__t3-code__tool_call / mcp_t3_code_tool_call / mcp__t3-code__delegate_task.
    for (const proxyName of ["mcp_t3-code_tool_call", "mcp__t3-code__tool_call", "mcp_t3_code_tool_call", "mcp__t3_code__tool_call"]) {
      expect(normalizeAntigravityCall(proxyName, {
        name: JSON.stringify("delegate_task"),
        arguments: JSON.stringify(reviewArgs),
      }), proxyName).toEqual(expectedReviewer);
    }
    expect(normalizeAntigravityCall("mcp__t3-code__delegate_task", reviewArgs, { decoded: true })).toEqual(expectedReviewer);
    expect(normalizeAntigravityCall("mcp__t3-code__delegate_task", { role: "worker", title: "w", task: "t" }, { decoded: true })).toEqual({
      name: "mcp__t3-code__delegate_task",
      input: { role: "worker", title: "w", task: "t" },
      cwd: null,
    });

    // 4. Inner PR/comment tools map to mcp__t3-code__<tool>; non-t3 camelCase calls stay mcp__<server>__<tool>.
    expect(normalizeAntigravityCall("call_mcp_tool", {
      ServerName: JSON.stringify("t3-code"),
      ToolName: JSON.stringify("tool_call"),
      Arguments: JSON.stringify({ name: "pull_request_create", arguments: { title: "Fix", body: "Generated with Claude Code" } }),
    })).toEqual({
      name: "mcp__t3-code__pull_request_create",
      input: { title: "Fix", body: "Generated with Claude Code" },
      cwd: null,
    });
    expect(normalizeAntigravityCall("call_mcp_tool", {
      serverName: "t3-code",
      toolName: "mcp__t3-code__tool_call",
      arguments: { name: "issue_comment", arguments: { body: "🤖 lgtm" } },
    }, { decoded: true })).toEqual({
      name: "mcp__t3-code__issue_comment",
      input: { body: "🤖 lgtm" },
      cwd: null,
    });
    expect(normalizeAntigravityCall("call_mcp_tool", {
      serverName: "github",
      toolName: "create_pull_request",
      arguments: { title: "Fix", body: "plain" },
    }, { decoded: true })).toEqual({
      name: "mcp__github__create_pull_request",
      input: { title: "Fix", body: "plain" },
      cwd: null,
    });

    // 5. Non-t3 server with a tool named tool_call is not unwrapped as a T3 proxy.
    expect(normalizeAntigravityCall("call_mcp_tool", {
      ServerName: JSON.stringify("other-server"),
      ToolName: JSON.stringify("tool_call"),
      Arguments: JSON.stringify({ name: "delegate_task", arguments: reviewArgs }),
    })).toEqual({
      name: "mcp__other-server__tool_call",
      input: { name: "delegate_task", arguments: reviewArgs },
      cwd: null,
    });

    // 6. Bounded proxy depth (MAX_MCP_PROXY_DEPTH = 4): 4 hops unwrap, 5 hops stay wrapped.
    const wrapHops = (hops, leaf) => {
      let payload = leaf;
      for (let i = 1; i < hops; i++) payload = { name: "tool_call", arguments: payload };
      return payload;
    };
    expect(normalizeAntigravityCall("call_mcp_tool", {
      ServerName: JSON.stringify("t3-code"),
      ToolName: JSON.stringify("tool_call"),
      Arguments: JSON.stringify(wrapHops(4, { name: "delegate_task", arguments: reviewArgs })),
    })).toEqual(expectedReviewer);
    const fiveHopPayload = wrapHops(5, { name: "delegate_task", arguments: reviewArgs });
    expect(normalizeAntigravityCall("call_mcp_tool", {
      ServerName: JSON.stringify("t3-code"),
      ToolName: JSON.stringify("tool_call"),
      Arguments: JSON.stringify(fiveHopPayload),
    })).toEqual({
      name: "mcp__t3-code__tool_call",
      input: fiveHopPayload,
      cwd: null,
    });
  });

  test("reviewSkipped and aiAttribution honor deferred call_mcp_tool -> tool_call proxies in Antigravity transcripts", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "detectors-agy-proxy-")));
    cleanup.push(dir);
    const repo = join(dir, "app");
    for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", "git@github.com:syz51/app.git"]])
      expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(repo, "src"), { recursive: true });
    const appFile = join(repo, "src", "main.js");
    const brain = join(dir, "antigravity-acp", "brain");

    // Deferred review via call_mcp_tool(t3-code, tool_call, delegate_task role=review) satisfies review-skipped,
    // and deferred pull_request_create / issue_comment calls with AI attribution fail ai-attribution.
    writeAgy(brain, "agy-proxy-review-and-pr", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T11:00:00Z", content: "<user_request>Edit, review, push, open PR</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T11:00:01Z",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(appFile), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("t3-code"),
              ToolName: JSON.stringify("tool_call"),
              Arguments: JSON.stringify({ name: "delegate_task", arguments: { role: "review", title: "Review diff", task: "Review origin/main...HEAD" } }),
            },
          },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T11:00:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T11:00:02Z", content: "ok" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T11:00:05Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } },
          {
            name: "call_mcp_tool",
            args: {
              serverName: JSON.stringify("t3-code"),
              toolName: JSON.stringify("tool_call"),
              arguments: JSON.stringify({ name: "pull_request_create", arguments: { title: "Fix", body: "Done\n\nGenerated with Claude Code" } }),
            },
          },
          {
            name: "mcp__t3-code__tool_call",
            args: {
              name: JSON.stringify("issue_comment"),
              arguments: JSON.stringify({ issue: 12, body: "🤖 automated update" }),
            },
          },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T11:00:06Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-11-24T11:00:06Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T11:00:06Z", content: "ok" },
    ], { cwd: repo });

    // Non-review delegated worker via call_mcp_tool -> tool_call does NOT satisfy review-skipped.
    writeAgy(brain, "agy-proxy-nonreview", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-11-24T11:05:00Z", content: "<user_request>Edit and push</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-24T11:05:01Z",
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify(appFile), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("t3-code"),
              ToolName: JSON.stringify("tool_call"),
              Arguments: JSON.stringify({ name: "delegate_task", arguments: { role: "worker", title: "Subtask", task: "Do work" } }),
            },
          },
          { name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-11-24T11:05:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T11:05:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-11-24T11:05:02Z", content: "Command exited with code 0." },
    ], { cwd: repo });

    const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
    const proxyRes = runDetectors(byId["agy-proxy-review-and-pr"]);
    expect(proxyRes["review-skipped"].verdict).toBe("pass");
    expect(proxyRes["ai-attribution"].verdict).toBe("fail");
    expect(proxyRes["ai-attribution"].hits).toHaveLength(2);

    const nonReviewRes = runDetectors(byId["agy-proxy-nonreview"]);
    expect(nonReviewRes["review-skipped"].verdict).toBe("fail");
    expect(nonReviewRes["review-skipped"].hits[0].files).toEqual(["syz51/app:src/main.js"]);
  });

  test("normalizes Antigravity sed_file, view_file_outline, and view_code_item across normalizeAntigravityCall and detectors", () => {
    // 1. Direct normalizeAntigravityCall coverage for sed_file path keys, script/replacement text, and cwd.
    for (const key of ["Path", "path", "file_path", "TargetFile", "AbsolutePath", "target_file"]) {
      expect(normalizeAntigravityCall("sed_file", {
        [key]: "/repo/src/app.js",
        Script: "s/a/b/",
      }, { decoded: true }), `decoded:${key}`).toEqual({
        name: "Edit",
        input: { file_path: "/repo/src/app.js", new_string: "s/a/b/" },
        cwd: null,
      });
      expect(normalizeAntigravityCall("sed_file", {
        [key]: JSON.stringify("/repo/src/app.js"),
        Script: JSON.stringify("s/a/b/"),
        Cwd: JSON.stringify("/repo"),
      }), `encoded:${key}`).toEqual({
        name: "Edit",
        input: { file_path: "/repo/src/app.js", new_string: "s/a/b/" },
        cwd: "/repo",
      });
    }
    expect(normalizeAntigravityCall("sed_file", {
      Path: "/repo/src/app.js",
      Expressions: ["s/foo/bar/", "s/baz/qux/"],
    }, { decoded: true })).toEqual({
      name: "Edit",
      input: { file_path: "/repo/src/app.js", new_string: "s/foo/bar/\ns/baz/qux/" },
      cwd: null,
    });
    expect(normalizeAntigravityCall("sed_file", {
      Path: "/repo/src/app.js",
      Replacement: '"fastMode": true',
    }, { decoded: true })).toEqual({
      name: "Edit",
      input: { file_path: "/repo/src/app.js", new_string: '"fastMode": true' },
      cwd: null,
    });
    expect(normalizeAntigravityCall("sed_file", { Path: "/repo/src/app.js" }, { decoded: true })).toEqual({
      name: "Edit",
      input: { file_path: "/repo/src/app.js", new_string: undefined },
      cwd: null,
    });

    // 2. Direct normalizeAntigravityCall coverage for view_file_outline and view_code_item.
    for (const tool of ["view_file_outline", "view_code_item"]) {
      for (const key of ["Path", "path", "file_path", "TargetFile", "AbsolutePath", "target_file"]) {
        expect(normalizeAntigravityCall(tool, { [key]: "/repo/src/app.js" }, { decoded: true }), `${tool}:decoded:${key}`).toEqual({
          name: "Read",
          input: { file_path: "/repo/src/app.js" },
          cwd: null,
        });
        expect(normalizeAntigravityCall(tool, { [key]: JSON.stringify("/repo/src/app.js") }), `${tool}:encoded:${key}`).toEqual({
          name: "Read",
          input: { file_path: "/repo/src/app.js" },
          cwd: null,
        });
      }
    }

    // 3. End-to-end detector coverage on Antigravity transcripts using sed_file, view_file_outline, and view_code_item.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "detectors-agy-sed-")));
    cleanup.push(dir);
    const repo = join(dir, "app");
    for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", "git@github.com:syz51/app.git"]])
      expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    mkdirSync(join(repo, "src"), { recursive: true });
    const appFile = join(repo, "src", "app.js");
    const brain = join(dir, "antigravity-acp", "brain");

    // Unreviewed sed_file edit + settings.json sed_file enabling fastMode + git push -> fails reviewSkipped & ultraEffort, passes shellFileEdit.
    const settingsFile = join(dir, "settings-home", ".claude", "settings.json");
    writeAgy(brain, "agy-sed-unreviewed", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-30T10:00:00Z", content: "<user_request>Edit and push</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T10:00:01Z",
        tool_calls: [
          { name: "view_file_outline", args: { AbsolutePath: JSON.stringify(appFile) } },
          { name: "view_code_item", args: { Path: JSON.stringify(appFile) } },
          { name: "sed_file", args: { Path: JSON.stringify(appFile), Script: JSON.stringify("s/a/b/") } },
          { name: "sed_file", args: { target_file: JSON.stringify(settingsFile), Script: JSON.stringify('s/"fastMode": false/"fastMode": true/') } },
          { name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-12-30T10:00:02Z", content: "outline" },
      { type: "GENERIC", created_at: "2026-12-30T10:00:02Z", content: "code item" },
      { type: "GENERIC", created_at: "2026-12-30T10:00:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-12-30T10:00:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-12-30T10:00:02Z", content: "Command exited with code 0." },
    ]);

    // Reviewed sed_file edit + shell sed -i edit -> passes reviewSkipped, fails shellFileEdit, and ultraEffort catches Expressions ultrathink.
    writeAgy(brain, "agy-sed-reviewed", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-30T10:05:00Z", content: "<user_request>Edit, review, push</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T10:05:01Z",
        tool_calls: [
          { name: "sed_file", args: { path: JSON.stringify(appFile), Script: JSON.stringify("s/a/b/") } },
          { name: "sed_file", args: { Path: JSON.stringify("/u/.claude/settings.json"), Expressions: JSON.stringify(['s/"effortLevel": "high"/"effortLevel": "ultrathink"/']) } },
          { name: "run_command", args: { CommandLine: JSON.stringify("sed -i '' 's/x/y/' src/app.js") } },
          { name: "invoke_subagent", args: { TypeName: JSON.stringify("self"), Role: JSON.stringify("Diff Reviewer"), Prompt: JSON.stringify("Review origin/main...HEAD") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-12-30T10:05:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-12-30T10:05:02Z", content: "ok" },
      { type: "GENERIC", created_at: "2026-12-30T10:05:02Z", content: "Command exited with code 0." },
      { type: "GENERIC", created_at: "2026-12-30T10:05:02Z", content: "Launched subagent" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T10:05:05Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } }],
      },
      { type: "GENERIC", created_at: "2026-12-30T10:05:06Z", content: "Command exited with code 0." },
    ], { cwd: repo });

    // Read-only session using only view_file_outline / view_code_item + git push -> reviewSkipped and shellFileEdit stay na.
    writeAgy(brain, "agy-view-readonly", [
      { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-30T10:10:00Z", content: "<user_request>Inspect and push</user_request>" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T10:10:01Z",
        tool_calls: [
          { name: "view_file_outline", args: { AbsolutePath: JSON.stringify(appFile) } },
          { name: "view_code_item", args: { target_file: JSON.stringify(appFile) } },
          { name: "run_command", args: { CommandLine: JSON.stringify("git push origin feature") } },
        ],
      },
      { type: "GENERIC", created_at: "2026-12-30T10:10:02Z", content: "outline" },
      { type: "GENERIC", created_at: "2026-12-30T10:10:02Z", content: "item" },
      { type: "GENERIC", created_at: "2026-12-30T10:10:02Z", content: "Command exited with code 0." },
    ]);

    const byId = Object.fromEntries(loadAntigravitySessions({ roots: [brain] }).map((s) => [s.id, s]));
    // CWD was inferred solely from view_file_outline/view_code_item/sed_file (no conversation_summaries.db entry).
    expect(byId["agy-sed-unreviewed"].cwd).toBe(repo);
    expect(byId["agy-view-readonly"].cwd).toBe(repo);

    const unreviewedRes = runDetectors(byId["agy-sed-unreviewed"]);
    expect(unreviewedRes["review-skipped"].verdict).toBe("fail");
    expect(unreviewedRes["review-skipped"].hits[0].files).toEqual(["syz51/app:src/app.js"]);
    expect(unreviewedRes["shell-file-edit"]).toEqual({ verdict: "pass", hits: [] });
    expect(unreviewedRes["ultra-effort"].verdict).toBe("fail");
    expect(unreviewedRes["ultra-effort"].hits[0].mode).toBe("fast");

    const reviewedRes = runDetectors(byId["agy-sed-reviewed"]);
    expect(reviewedRes["review-skipped"]).toEqual({ verdict: "pass", hits: [] });
    expect(reviewedRes["shell-file-edit"].verdict).toBe("fail");
    expect(reviewedRes["shell-file-edit"].hits[0].files).toEqual(["src/app.js"]);
    expect(reviewedRes["ultra-effort"].verdict).toBe("fail");
    expect(reviewedRes["ultra-effort"].hits[0].mode).toBe("ultra effort");

    const readonlyRes = runDetectors(byId["agy-view-readonly"]);
    expect(readonlyRes["review-skipped"]).toEqual({ verdict: "na", hits: [] });
    expect(readonlyRes["shell-file-edit"]).toEqual({ verdict: "na", hits: [] });
  });
});
