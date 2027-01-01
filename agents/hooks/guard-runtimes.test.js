import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRuntimeViolation, rewriteLocalBarePython } from "./guard-runtimes.js";

const HOOK = join(import.meta.dir, "guard-runtimes.js");
const verdict = (command) => findRuntimeViolation(command, "/repo");

describe("blocks", () => {
  test.each([
    ["python script.py"],
    ["python3 -c 'print(1)'"],
    ["python3.11 -m venv .venv"],
    ["/usr/bin/python3 check.py"],
    [".venv/bin/python check.py"],
    ["pip install requests"],
    ["pip3 install -r requirements.txt"],
    ["pytest -q tests"],
    ["py.test tests"],
    ["node check.js"],
    ["node x.js"],
    ["nodejs server.js"],
    // a version flag beside any other word, through a launcher, or beside another runtime command
    ["python3 -c pass"],
    ["python3 -m pip"],
    ["python3 --version x.py"],
    ["python3 -V -c pass"],
    ["python3 -VV"],
    ["python3 --version; python3 x.py"],
    ["python3 --version && node x.js"],
    ["pip --version"],
    ["pytest --version"],
    ["node -p process.version"],
    ["node --version --require x.js"],
    ["bunx node --version"],
    ["vp node --version"],
    ["ssh host python3 -m pip install requests"],
    ["ssh host python3 -Im pytest -q"],
    ["ssh host 'python3 --version; pip list'"],
    ["ssh host node x.js"],
    // other JavaScript package managers, also through bunx, even where a lockfile selects them
    ["npx x"],
    ["pnpm i"],
    ["npm test"],
    ["npm install"],
    ["npx vitest run"],
    ["pnpm install"],
    ["pnpx create-vite"],
    ["yarn build"],
    ["yarnpkg add x"],
    ["corepack enable"],
    ["sudo npm i -g pnpm"],
    ["cd app && PNPM_HOME=x pnpm store prune"],
    ["bunx pnpm@11 store prune"],
    ["bunx --bun npm install"],
    ["bun x yarn"],
    ["bunx node@22 check.js"],
    ["bunx --cwd app npm install"],
    ["bunx --env-file .env pnpm i"],
    ["bunx --registry https://r.example yarn"],
    ["bunx -p left-pad npm install"],
    ["bunx --package=pnpm@9 pnpm"],
    ["bun --bun x npm install"],
    ["bun --cwd app x pnpm i"],
    ["BUNX pnpm install"],
    ["NPM install"],
    ["Node check.js"],
    ["ssh host 'cd app && npm ci'"],
    // Vite+ may run, but not as a way into the tools above: beside it, through its
    // launchers, as Node.js, or through the project's package manager
    ["vp lint && npm test"],
    ["bunx vp test; pnpm i"],
    ["vpx npm install"],
    ["vpx pnpm@11 i"],
    ["vpx -p left-pad npm install"],
    ["vpx --package=pnpm pnpm i"],
    ["vpx -c 'npm test'"],
    ["vpx check.js"],
    ["vpx --tsconfig tsconfig.json scripts/build.ts"],
    ["vp exec node x.js"],
    ["vp exec -- python3 x.py"],
    ["vp exec pytest"],
    ["vp env exec node x.js"],
    ["bunx vp exec npm test"],
    ["bunx vite-plus exec node x"],
    ["vite-plus exec npm test"],
    ["vp node check.js"],
    ["vp node -e 'console.log(1)'"],
    ["vp install"],
    ["vp i"],
    ["vp add left-pad"],
    ["vp remove left-pad"],
    ["vp update"],
    ["vp pm list"],
    ["vp why vite"],
    ["vp dlx create-vite"],
    ["vp dlx pnpm i"],
    ["vp --silent install"],
    ["bunx vp install"],
    ["cd app && vp install"],
    // shells, wrappers, substitutions and inputs
    ["cd src && python3 check.py"],
    ["FOO=1 python3 check.py"],
    ["env PYTHONPATH=. python3 check.py"],
    ["sudo pip install x"],
    ["timeout 30 node server.js"],
    ["nohup node server.js &"],
    ["exec node server.js"],
    ["ls *.py | xargs python3 -m py_compile"],
    ["bash -lc 'python3 check.py'"],
    ['eval "node check.js"'],
    ["out=$(python3 -c 'print(1)')"],
    ['echo "$(node -v x.js)"'],
    ["echo $(echo python3 x.py) | sh"],
    ["echo $(case a in a) python3 x.py;; esac)"],
    ["cat <<EOF\n$(node x.js)\nEOF"],
    ["python3 - <<'EOF'\nprint(1)\nEOF"],
    ["bash <<EOF\npytest\nEOF"],
    ["sh -c 'cd x && node y.js'"],
    ["command node check.js"],
    // quoting, escaping and case do not hide the name
    ['"no"de check.js'],
    ["n\\ode check.js"],
    ["PYTHON3 check.py"],
    // more wrappers
    ["env --unset FOO node check.js"],
    ["arch -arm64 python3 check.py"],
    ["arch -arch x86_64 node check.js"],
    // options with attached values, read as getopt reads them
    ["sudo -uubuntu python3 check.py"],
    ["xargs -IFILE python3 FILE"],
    ["env -uTMP python3 check.py"],
    ["ssh -lme host pip install x"],
    ["ssh host -t pytest -q"],
    ["ssh host -- ipython"],
    ["ssh host pypy3 check.py"],
    ["ssh host py.test -q"],
    ["ssh host bunx python3 x.py"],
    ["echo 'pip install x' | ssh -lme host"],
    ["ssh host 'cd app && bash -s' <<'EOF'\npytest -q\nEOF"],
    ["ssh -o ProxyCommand='python3 proxy.py' host ls"],
    ["ssh -o LocalCommand='python3 local.py' host ls"],
    ["ssh -o KnownHostsCommand='python3 kh.py' host ls"],
    ["ssh -o RemoteCommand='pip install x' host"],
    ["sshpass -p pw ssh host pip install x"],
    ["sshpass -e ssh host 'cd app && pytest -q'"],
    ["fish --command 'python3 x'"],
    ["fish -C 'node x.js'"],
    ["{ echo 'python3 x'; } | sh"],
    ["(echo 'python3 x') | sh"],
    ["sudo -iu me python3 check.py"],
    ["sudo -Eu me node check.js"],
    ["coproc python3 server.py"],
    ["coproc worker { node server.js; }"],
    // other Python programs
    ["ipython"],
    ["ipython3 -c 'print(1)'"],
    ["pypy3 check.py"],
    // find -exec, piped scripts and ssh
    ["find . -name '*.py' -exec python3 -m py_compile {} \\;"],
    ["find src -execdir node lint.js {} +"],
    ["echo 'python3 check.py' | sh"],
    ["printf 'node check.js\\n' | bash -s"],
    ["ssh host pip3 install requests"],
    ["ssh -o ConnectTimeout=5 -p 2222 host 'cd app && pytest -q'"],
    ["ssh -t host 'bash -lc \"node check.js\"'"],
    ["ssh host <<'EOF'\npytest -q\nEOF"],
    ["ssh host bash -s <<'EOF'\npip install x\nEOF"],
    // the Codex CLI: the user has only a Claude plan
    ["codex exec 'review this diff'"],
    ["codex -m gpt-6-luna exec hi"],
    ["/opt/homebrew/bin/codex review"],
    ["CODEX_HOME=/tmp/x codex app-server"],
    ["cd repo && codex"],
    ["bunx @openai/codex exec hi"],
    ["bunx @openai/codex@0.50 exec hi"],
    ["bun x codex exec hi"],
    ["vpx codex exec hi"],
    ["vpx @openai/codex exec hi"],
    ["vp exec codex exec hi"],
    ["ssh host 'codex exec hi'"],
    ["bash -lc 'codex exec hi'"],
    ["Codex exec hi"],
    // disallowed Claude models: opus, haiku, sonnet, fable (including 5.2), claude-*
    ["claude -p --model claude-sonnet-5-5 hi"],
    ["claude-api -p --model claude-sonnet-5-5 hi"],
    ["claude-api --model=sonnet hi"],
    ["claude-experiment --model claude-sonnet-5-5 hi"],
    ["/opt/homebrew/bin/claude --model=claude-sonnet-4-5-20250929 hi"],
    ["claude -p --model claude-3-5-sonnet-20241022 hi"],
    ["claude -p --model sonnet5 hi"],
    ["claude -p --model claude-fable-5-1 hi"],
    ["claude -p --model=fable-5.1 hi"],
    ["claude -p --model fable hi"],
    ["claude -p --model=claude-fable hi"],
    ["claude -p --model fable-6 hi"],
    ["claude -p --model fable-15-2 hi"],
    ["claude -p --model fable-5-20 hi"],
    ["claude -p --model fable-5.2.1 hi"],
    ["claude -p --model=CLAUDE-SONNET-5-5 hi"],
    ['claude -p --model="son"net hi'],
    ["claude -p --model=f\\able hi"],
    ["claude -p --model claude-haiku-5-5 --fallback-model claude-sonnet-5-5 hi"],
    ["claude -p --fallback-model=fable hi"],
    ["no-session-env claude -p --model claude-sonnet-5-5 hi"],
    ["no-session-env ANTHROPIC_MODEL=claude-sonnet-5-5 claude -p hi"],
    ["ANTHROPIC_MODEL=claude-sonnet-5-5 claude -p hi"],
    ["CLAUDE_MODEL=sonnet claude-api -p hi"],
    ["FOO=1 ANTHROPIC_MODEL=claude-fable-5-1 claude -p hi"],
    ["CLAUDE_CODE_SUBAGENT_MODEL=claude-sonnet-5-5 claude -p hi"],
    ["env ANTHROPIC_MODEL=claude-sonnet-5-5 claude -p hi"],
    ["env -S 'CLAUDE_MODEL=fable claude -p hi'"],
    ["ANTHROPIC_MODEL=claude-sonnet-5-5"],
    ["ANTHROPIC_MODEL=claude-sonnet-5-5; claude -p hi"],
    ["export ANTHROPIC_MODEL=claude-sonnet-5-5"],
    ["export -x CLAUDE_MODEL=claude-fable-5-1 && claude -p hi"],
    ["declare -x ANTHROPIC_MODEL=sonnet"],
    ["typeset -x CLAUDE_MODEL=fable"],
    ["bash -lc 'claude -p --model claude-sonnet-5-5 hi'"],
    ["ssh host 'claude-api --model=sonnet hi'"],
    ["ssh host 'ANTHROPIC_MODEL=claude-sonnet-5-5 claude -p hi'"],
    ["echo 'claude -p --model sonnet hi' | sh"],
    ["bunx @anthropic-ai/claude-code --model sonnet"],
    ["vp exec -- claude -p --model claude-sonnet-5-5 hi"],
    ["vpx -c 'claude -p --model sonnet hi'"],
    ["vpx -c 'ANTHROPIC_MODEL=sonnet claude -p hi'"],
    ["uv run python scripts/eval.py --model claude-sonnet-5-5"],
    ["bun scripts/eval.js --model=claude-fable-5-1"],
    // opus, haiku, fable 5.2, and arbitrary claude-* models are blocked too (dotfiles-1290)
    ["agy-run --model opus hi"],
    ["agy-run --model=haiku hi"],
    ["agy-run --model claude-opus-5-5 hi"],
    ["agy-run --model claude-haiku-5-5 hi"],
    ["agy-run --model claude-fable-5-2 hi"],
    ["agy-run --model=fable-5.2 hi"],
    ["agy-run --model claude-4 hi"],
    ["agy-run --model claude-instant-1.2 hi"],
    ["agy-run --fallback-model opus hi"],
    ["bun scripts/eval.js --model opus"],
    ["bun scripts/eval.js --model=haiku"],
    ["bun scripts/eval.js --model claude-fable-5-2"],
    ["uv run python scripts/eval.py --model=claude-4"],
    ["ANTHROPIC_MODEL=opus bun scripts/eval.js"],
    ["CLAUDE_MODEL=haiku bun scripts/eval.js"],
    ["export ANTHROPIC_MODEL=claude-fable-5-2"],
    ["export CLAUDE_MODEL=claude-4"],
    // disallowed OpenAI / gpt-* models and OPENAI*_MODEL / CODEX*_MODEL env vars (dotfiles-1299)
    ["agy-run --model gpt-5 hi"],
    ["agy-run --model=gpt-4o hi"],
    ["agy-run --fallback-model gpt-5.4 hi"],
    ["agy-run --fallback-model=gpt-5.4 hi"],
    ["agy-run --model gpt-5-codex hi"],
    ["agy-run --model gpt-4.1-mini hi"],
    ["agy-run --model=GPT-5 hi"],
    ["agy-run --model gpt4o hi"],
    ["agy-run --model gpt5 hi"],
    ["agy-run --model chatgpt-4o-latest hi"],
    ["agy-run --model openai/gpt-5 hi"],
    ['agy-run --model="gpt"-4o hi'],
    ["agy-run --model=g\\pt-5 hi"],
    ["bun scripts/eval.js --model gpt-5"],
    ["bun scripts/eval.js --model=gpt-4o"],
    ["uv run python scripts/eval.py --fallback-model gpt-5.4"],
    ["OPENAI_MODEL=gpt-5 bun scripts/eval.js"],
    ["OPENAI_API_MODEL=gpt-4o bun scripts/eval.js"],
    ["CODEX_MODEL=gpt-5.4 bun scripts/eval.js"],
    ["CODEX_SUBAGENT_MODEL=gpt-5.4 bun scripts/eval.js"],
    ["FOO=1 OPENAI_MODEL=gpt-5 bun scripts/eval.js"],
    ["no-session-env OPENAI_MODEL=gpt-5 bun scripts/eval.js"],
    ["env OPENAI_MODEL=gpt-5 bun scripts/eval.js"],
    ["env -S 'CODEX_MODEL=gpt-5.4 bun scripts/eval.js'"],
    ["OPENAI_MODEL=gpt-5"],
    ["CODEX_MODEL=gpt-5.4; bun scripts/eval.js"],
    ["export OPENAI_API_MODEL=gpt-4o"],
    ["export -x CODEX_MODEL=gpt-5.4 && bun scripts/eval.js"],
    ["declare -x OPENAI_MODEL=gpt-5"],
    ["typeset -x CODEX_MODEL=gpt-5.4"],
    ["bash -lc 'agy-run --model gpt-5 hi'"],
    ["bash -lc 'OPENAI_MODEL=gpt-5 bun scripts/eval.js'"],
    ["ssh host 'agy-run --model=gpt-4o hi'"],
    ["ssh host 'CODEX_MODEL=gpt-5.4 bun scripts/eval.js'"],
    ["echo 'agy-run --fallback-model gpt-5.4 hi' | sh"],
    ["bunx some-cli --model gpt-5"],
    ["vp exec -- tool --model gpt-5"],
    ["vpx -c 'tool --model=gpt-4o'"],
    ["vpx -c 'OPENAI_MODEL=gpt-5 tool'"],
  ])("%s", (command) => {
    expect(verdict(command)).toBeDefined();
  });
});

describe("allows", () => {
  test.each([
    // a bare version probe runs no user code, here or over ssh
    ["/usr/bin/python3 --version"],
    ["python3 -V"],
    ["python --version"],
    ["python3.11 -V"],
    ["PYTHON3 --version"],
    ["pypy3 --version"],
    ["node --version"],
    ["node -v"],
    ["nodejs --version"],
    ["/opt/homebrew/bin/node --version"],
    ["sudo python3 --version"],
    ["python3 --version 2>&1"],
    ["python3 --version && uv run python x.py"],
    ["echo $(python3 -V)"],
    ["ssh host python3 --version"],
    ["ssh host 'node --version'"],
    ["ssh host 'cd app && node -v'"],
    ["uv run python check.py"],
    ["uv run --no-project --python 3.11 python -B check.py"],
    ["uv run --no-cache --no-sync python -c 'print(1)'"],
    ["uv run --no-cache --no-project python -c 'print(1)'"],
    ['UV_CACHE_DIR="$TMPDIR/uv-cache" uv run --no-sync python -c "print(1)"'],
    ["uv pip list --no-cache"],
    ["uv run --with pytest pytest -q"],
    ["uv pip install requests"],
    ["uvx ruff check ."],
    ["bun check.js"],
    ["bunx tsc --noEmit"],
    ["bun install"],
    ["bun run test"],
    ["bunx vitest run"],
    ["bunx @vitejs/plugin-react"],
    ["bun x tsc"],
    ["bunx --cwd npm tsc"],
    ["bunx -p npm-check-updates ncu"],
    ["bun --cwd node x tsc"],
    ["grep -rn pnpm ."],
    ["cat pnpm-lock.yaml"],
    ["rm -rf ~/Library/pnpm"],
    ["brew uninstall pnpm yarn"],
    ["pipx list"],
    ["nodemon --version"],
    ["grep -rn python ."],
    ["rg 'node check.js' docs"],
    ["echo python3 check.py"],
    ["git commit -m 'Run checks with pytest, never node'"],
    ["which python3 node"],
    ["command -v node"],
    ["command -pv python3"],
    ["type node"],
    ["brew upgrade node python@3.12"],
    ["cat <<'EOF' > run.sh\npython3 check.py\nEOF"],
    ["git log --oneline # python3 check.py"],
    ["ls node_modules/.bin"],
    ["bun run node_modules/.bin/vite build"],
    // Vite+ is allowed: bare or through bunx, and its launchers when they start an allowed tool
    ["vp"],
    ["vp --version"],
    ["vp lint"],
    ["vp check --fix"],
    ["vp run build"],
    ["vpr build"],
    ["vp test"],
    ["vp build"],
    ["vp env use 24"],
    ["vpx tsc"],
    ["vpx -p typescript tsc --noEmit"],
    ["vpx -c 'tsc --noEmit'"],
    ["vp exec tsc"],
    ["vp exec -- eslint ."],
    ["bunx vp test"],
    ["bunx --bun vp --version"],
    ["bun x vp check"],
    ["bunx vite-plus"],
    ["ssh host 'cd app && vp test'"],
    ["ssh host 'uv run python check.py'"],
    // bare or path-qualified python/python3 interpreter invocations are allowed over ssh
    ["ssh host python script.py"],
    ["ssh host python3 -c pass"],
    ["ssh host 'python3 --version; python3 x.py'"],
    ["ssh host /usr/bin/python3 check.py"],
    ["ssh host python3.12 -c 'import json'"],
    ["ssh host PYTHON3 check.py"],
    ["ssh host python3 -m json.tool"],
    ["ssh host 'python3 script.py -m pip'"],
    ["ssh -lme host python3 check.py"],
    ["ssh host -t python3 check.py"],
    ["ssh host -- python3 check.py"],
    ["echo 'python3 x.py' | ssh -lme host"],
    ["ssh host <<'EOF'\npython3 check.py\nEOF"],
    ["ssh host 'cd app && bash -s' <<'EOF'\npython3 x.py\nEOF"],
    ["ssh -o RemoteCommand='python3 x.py' host"],
    ["sshpass -p pw ssh host python3 x.py"],
    ["vpx -c 'ssh host python3 x.py'"],
    ["ssh -i ~/.ssh/key host ls node_modules"],
    ["ssh host"],
    ["echo 'python3 x' | ssh -n host"],
    ["echo 'python3 x' | ssh -f host ls"],
    ["ssh -N host <<'EOF'\npython3 x.py\nEOF"],
    ["echo 'python3 check.py' > run.sh"],
    ["echo 'python3 check.py' | tee notes.txt"],
    ["find . -name '*.py' -exec grep -l python3 {} +"],
    ["find . -name node_modules -prune"],
    ["sudo -u me uv run python check.py"],
    ["pipenv --version"],
    // reading Codex's files, or tools that only share the name
    ["ls ~/.codex/sessions"],
    ["grep -rn 'codex exec' ."],
    ["cat codex/AGENTS.md"],
    ["codex-skills daily --config c.json"],
    ["which codex"],
    ["bun claude/factory/metrics/cli.js --codex-home ~/.codex"],
    // allowed non-Claude commands and benign mentions of Claude / models in text, search, git, tests, or after `--`
    ["ls ~/.claude/projects"],
    ["grep -rn 'claude -p' ."],
    ["which claude"],
    ["agy-run --model gemini-4-neon hi"],
    ["export ANTHROPIC_MODEL=gemini-4-neon"],
    ["unset ANTHROPIC_MODEL"],
    ["echo claude -p --model claude-sonnet-5-5 hi"],
    ["echo ANTHROPIC_MODEL=claude-sonnet-5-5"],
    ["printf '%s\\n' --model sonnet"],
    ["grep -rn sonnet claude/"],
    ["grep -F -e --model=sonnet claude/"],
    ["rg -- '--model=sonnet' claude/"],
    ["rg -e --model=sonnet claude/"],
    ["git grep -e --model=sonnet"],
    ["git commit -m 'Refuse --model claude-sonnet-5-5'"],
    ['bun test claude/hooks/guard-runtimes.test.js -t "--model=sonnet"'],
    ['agy-run "Explain why --model claude-sonnet-5-5 is banned"'],
    ["agy-run -- --model claude-sonnet-5-5"],
    ["cat <<'EOF' > run.sh\nclaude -p --model claude-sonnet-5-5 hi\nEOF"],
    ["agy-run --model fabled hi"],
    ["agy-run --model corpus hi"],
    ["agy-run --model octopus hi"],
    // bare GPT partition table tokens and benign mentions of gpt-* / OPENAI_MODEL / CODEX_MODEL (dotfiles-1299)
    ["diskutil partitionDisk disk2 GPT APFS Work 0b"],
    ["diskutil eraseDisk APFS Work GPT disk2"],
    ["fdisk -l /dev/sda"],
    ["gdisk -l /dev/sda"],
    ["sgdisk -p /dev/sda"],
    ["parted -s /dev/sda mklabel gpt"],
    ["parted /dev/sda --model gpt"],
    ["export OPENAI_MODEL=gemini-4-neon"],
    ["export CODEX_MODEL=gemini-4-neon"],
    ["unset OPENAI_MODEL CODEX_MODEL"],
    ["echo agy-run --model gpt-5 hi"],
    ["echo OPENAI_MODEL=gpt-5"],
    ["echo CODEX_MODEL=gpt-5.4"],
    ["printf '%s\\n' --model gpt-4o"],
    ["grep -rn gpt-5 agents/"],
    ["grep -F -e --model=gpt-4o agents/"],
    ["rg -- '--model=gpt-5' agents/"],
    ["rg -e OPENAI_MODEL=gpt-5 agents/"],
    ["git grep -e --fallback-model=gpt-5.4"],
    ["git commit -m 'Block --model gpt-5 and OPENAI_MODEL=gpt-4o'"],
    ['bun test agents/hooks/guard-runtimes.test.js -t "--model=gpt-4o"'],
    ['agy-run "Explain why --model gpt-5 is banned"'],
    ["agy-run -- --model gpt-5"],
    ["cat <<'EOF' > run.sh\nOPENAI_MODEL=gpt-5 agy-run --model gpt-5 hi\nEOF"],
    ["agy-run --model gpt hi"],
    ["agy-run --model gpt_table hi"],
    ["agy-run --model libgpt-1 hi"],
  ])("%s", (command) => {
    expect(verdict(command)).toBeUndefined();
  });
});

test("scripts nested too deeply to follow are skipped, not blocked", () => {
  let command = "echo node_modules";
  for (let i = 0; i < 10; i++) command = `bash -c ${JSON.stringify(command)}`;
  expect(verdict(command)).toBeUndefined();
  expect(verdict(`${command}; python3 check.py`)).toBeDefined();
});

test("the reason names the command and the replacement", () => {
  expect(verdict("python3 check.py")).toContain("`uv run --no-project python …`");
  expect(verdict("python3 check.py")).not.toContain("`uv run python");
  expect(verdict("node check.js")).toContain("`bun <file>`");
  expect(verdict("node check.js")).not.toContain("lockfile");
  expect(verdict("pnpm install")).toContain("`bun install`");
  expect(verdict("bunx pnpm@11 store prune")).toContain("runs pnpm through bunx");
  expect(verdict("vpx npm install")).toContain("runs npm through vpx");
  expect(verdict("vp exec python3 x.py")).toContain("runs python3 through vp exec");
  expect(verdict("vp node check.js")).toContain("`bun <file>`");
  expect(verdict("vp install")).toContain("pnpm when no lockfile names one");
  expect(verdict("vp install")).toContain("`bun install`");
  expect(verdict("vp dlx create-vite")).toContain("through `vp dlx`");
  expect(verdict("codex exec hi")).toContain("no Codex subscription");
  expect(verdict("codex exec hi")).toContain("Gemini 4 Neon");
  expect(verdict("codex exec hi")).not.toContain("bun");
  expect(verdict("bunx @openai/codex exec hi")).toContain("runs @openai/codex through bunx");
  for (const command of [
    "claude -p hi",
    "claude-api -p hi",
    "bunx @anthropic-ai/claude-code hi",
  ]) {
    const reason = verdict(command);
    expect(reason, command).toContain("no Claude plan");
    expect(reason, command).toContain("Gemini 4 Neon");
    expect(reason, command).toContain("agy-run");
  }
  for (const command of [
    "agy-run --model claude-sonnet-5-5 hi",
    "agy-run --model opus hi",
    "agy-run --model haiku hi",
    "agy-run --model claude-fable-5-2 hi",
    "agy-run --model claude-4 hi",
    "bun scripts/eval.js --model=sonnet",
    "uv run python scripts/eval.py --model claude-fable-5-1",
    "ANTHROPIC_MODEL=claude-sonnet-5-5 bun scripts/eval.js",
    "export CLAUDE_MODEL=fable",
  ]) {
    const reason = verdict(command);
    const guidance = reason.slice(reason.indexOf("which is a disallowed Claude model."));
    expect(reason, command).toContain("no Claude plan");
    expect(reason, command).toContain("gemini-4-neon");
    expect(guidance, command).not.toContain("claude-opus-5-5");
    expect(guidance, command).not.toContain("claude-haiku-5-5");
    expect(guidance, command).not.toContain("claude-fable-5-2");
    expect(reason, command).toContain("correct the brief");
  }
  for (const command of [
    "agy-run --model gpt-5 hi",
    "agy-run --model=gpt-4o hi",
    "agy-run --fallback-model gpt-5.4 hi",
    "bun scripts/eval.js --model=gpt-4o",
    "OPENAI_MODEL=gpt-5 bun scripts/eval.js",
    "export OPENAI_API_MODEL=gpt-4o",
    "CODEX_MODEL=gpt-5.4 bun scripts/eval.js",
    "vp exec -- tool --model gpt-5",
  ]) {
    const reason = verdict(command);
    expect(reason, command).toContain("disallowed OpenAI/Codex model");
    expect(reason, command).toContain("no Codex subscription");
    expect(reason, command).toContain("gemini-4-neon");
    expect(reason, command).toContain("~/.local/bin/agy-run");
    expect(reason, command).toContain("correct the brief");
  }
  expect(verdict('printf "gpt-5\\n" | xargs -I{} agy-run --model {} hi')).toContain("disallowed OpenAI/Codex model");
});

test("local python refusal leads with uv run --no-project python, names -I, sandbox --no-cache flags, and the Edit tool", () => {
  const guidance = "Run Python through uv instead: `uv run --no-project python …`, "
    + "`uv run --no-project python -I …` for reading downloaded or untrusted files, "
    + "`uv run --with pytest pytest …` or `uv pip …` "
    + "(in a read-only sandbox where uv's cache is read-only, add `--no-cache --no-sync` or `--no-cache --no-project` to `uv run`, or `--no-cache` to `uv pip`). "
    + "Use the Edit tool for file edits.";
  for (const [command, shown] of [
    ["python3 -c 'print(1)'", "`python3 -c print(1)`"],
    ["python3 -I -c 'print(1)'", "`python3 -I -c print(1)`"],
    ["python3 - <<EOF\nprint(1)\nEOF", "`python3 -`"],
    [".venv/bin/python -c 'print(1)'", "`.venv/bin/python -c print(1)`"],
  ]) {
    const reason = verdict(command);
    const expectedTool = command.startsWith(".venv/") ? "python" : "python3";
    expect(reason).toBe(`${shown} runs ${expectedTool} directly. ${guidance}`);
    expect(reason).not.toContain("`uv run python");
  }
});

// Bare/path-qualified python/python3 interpreter invocations are allowed over ssh, while
// pip, pytest/py.test, ipython, pypy (and `python3 -m pip`/`pytest`/`ipython`), JS tools,
// codex, disallowed models, and local ssh options stay blocked. A python3 that runs here
// keeps the local reason, also beside an ssh command.
test("python/python3 over ssh is allowed while remote python tools and local python stay blocked", () => {
  const allowedRemote = [
    "ssh host python -c 'import json'",
    "ssh host python3 -c 'import json'",
    "ssh host /usr/bin/python3 -c 'import json'",
    "ssh host python3.12 - <<'EOF'\nprint(1)\nEOF",
    "ssh host 'sudo python3 -c \"print(1)\"'",
    "ssh -p 22 host 'cd app && python3 check.py'",
    "echo 'python3 x.py' | ssh host",
    "ssh host bash -s <<'EOF'\npython3 x.py\nEOF",
    "sudo ssh host 'echo $(python3 -V x.py)'",
    "vpx -c 'ssh host python3 x.py'",
    "ssh -o RemoteCommand='python3 x' host",
    "sshpass -p pw ssh host python3 x",
  ];
  for (const command of allowedRemote) {
    expect(verdict(command), command).toBeUndefined();
  }
  const blockedRemoteTools = [
    "ssh host pip install requests",
    "ssh host pip3 install -r requirements.txt",
    "ssh host pytest -q",
    "ssh host py.test -q",
    "ssh host ipython",
    "ssh host pypy3 check.py",
    "ssh host 'bash -c \"pytest -q\"'",
    "ssh host python3 -m pip install requests",
    "ssh host python3 -Im pytest -q",
    "ssh host python3 -W ignore -m pip list",
    "ssh host python3 --check-hash-based-pycs always -m pip list",
    "ssh host python3 -m IPython",
    "echo 'pip install requests' | ssh host",
    "ssh host bash -s <<'EOF'\npip install x\nEOF",
    "vpx -c 'ssh host pip install requests'",
    "vpx -c 'ssh host python3 -m pytest -q'",
    "ssh -o RemoteCommand='pytest -q' host",
    "sshpass -p pw ssh host pip install x",
  ];
  for (const command of blockedRemoteTools) {
    const reason = verdict(command);
    expect(reason, command).toContain("on the remote host over ssh");
    expect(reason, command).toContain("`uv pip …`");
    expect(reason, command).toContain("`uv run --no-project --with pytest pytest …`");
  }
  expect(verdict("ssh host 'cd app && npm ci'")).toContain("`bun install`");
  expect(verdict("ssh host 'python3 -c pass && codex exec hi'")).toContain("no Codex subscription");
  expect(verdict("ssh host 'python3 -c pass && claude -p hi'")).toContain("no Claude plan");
  expect(verdict("ssh host 'python3 -c pass --model claude-sonnet-5-5'")).toContain("gemini-4-neon");
  for (const command of [
    "python3 -c 'import json'",
    "ssh host ls; python3 check.py",
    "ssh -o ProxyCommand='python3 proxy.py' host ls",
    "ssh -o LocalCommand='python3 local.py' host ls",
    "ssh -o KnownHostsCommand='python3 kh.py' host ls",
    "ssh host cat x.json | python3 -c 'import json'",
    "python3 -c \"$(ssh host cat x.py)\"",
    "vpx -c 'python3 x.py; ssh host ls'",
  ]) {
    expect(verdict(command), command).toContain("Run Python through uv instead: `uv run --no-project python …`");
    expect(verdict(command), command).not.toContain("remote host");
  }
});

// node may run in a checkout of a repository node-repos.json lists, such as T3 Code, whose
// server needs Node.js; real git repositories stand in for the checkouts, so the remote
// lookup runs as in the hook. They are built in beforeAll, after the cleanup is registered.
const dirs = {};
const CHECKOUTS = ["fork", "worktree", "scp", "port", "gitSsh", "insteadOf", "upstream", "upstreamClone"];
const OTHERS = ["dotfiles", "lookalike", "stranger", "otherRemote", "noRepo"];
let root;
afterAll(() => root && rmSync(root, { recursive: true, force: true }));
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "guard-runtimes-")));
  const git = (...args) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  const repo = (name, remotes) => {
    dirs[name] = join(root, name);
    git("init", "-q", dirs[name]);
    for (const [remote, url] of Object.entries(remotes)) git("-C", dirs[name], "remote", "add", remote, url);
  };
  repo("fork", { origin: "https://github.com/syz51/t3code.git" });
  mkdirSync(join(dirs.fork, "apps", "server"), { recursive: true });
  git("-C", dirs.fork, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
    "commit", "-q", "--allow-empty", "--no-verify", "-m", "init");
  dirs.worktree = join(root, "worktree");
  git("-C", dirs.fork, "-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", dirs.worktree);
  repo("scp", { origin: "git@github.com:syz51/t3code" });
  repo("port", { origin: "ssh://git@ssh.github.com:443/syz51/t3code.git" });
  repo("gitSsh", { origin: "git+ssh://git@github.com/SYZ51/T3Code.git" });
  repo("insteadOf", { origin: "gh:syz51/t3code" });
  git("-C", dirs.insteadOf, "config", "url.https://github.com/.insteadOf", "gh:");
  repo("upstream", { origin: "https://github.com/someone/elsewhere.git", upstream: "ssh://git@github.com/pingdotgg/t3code.git" });
  repo("upstreamClone", { origin: "https://github.com/pingdotgg/t3code" });
  repo("dotfiles", { origin: "https://github.com/syz51/dotfiles.git" });
  repo("lookalike", { origin: "https://github.com/syz51/t3code-notes.git" });
  repo("stranger", { origin: "https://github.com/someone/t3code.git" });
  repo("otherRemote", { origin: "https://github.com/syz51/dotfiles.git", mirror: "https://github.com/syz51/t3code.git" });
  dirs.noRepo = mkdtempSync(join(root, "plain-"));
});
const verdictIn = (name, command) => findRuntimeViolation(command, dirs[name]);

describe("node in a checkout of a repository node-repos.json lists", () => {
  describe.each(CHECKOUTS)("allowed in %s", (name) => {
    test.each([
      ["node scripts/dev-runner.ts dev:server"],
      ["node --version"],
      ["vp node x.js"],
      ["bunx node@22 x.js"],
      ["vpx scripts/build.ts"],
      ["vp exec node x.js"],
      ["timeout 30 node server.js"],
      ["BUN_OPTIONS= bun run dev"],
      ["vp run dev"],
      ["mkdir -p out && cd out && node ../build.js"],
    ])("%s", (command) => {
      expect(verdictIn(name, command)).toBeUndefined();
    });
  });

  test.each([
    ["npx x"],
    ["pnpm i"],
    ["npm test"],
    ["yarn build"],
    ["corepack enable"],
    ["bunx pnpm i"],
    ["vp install"],
    ["vpx npm install"],
    ["python3 x.py"],
    ["codex exec hi"],
    ["ssh host node x.js"],
    ["node x.js && pnpm i"],
    // node starting a banned package manager's script
    ["node $(which pnpm) install"],
    ["node `command -v npm` ci"],
    ["node node_modules/pnpm/bin/pnpm.cjs i"],
    ["node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js install"],
    ["node ~/.bun/bin/yarn"],
    ["vp node $(which corepack) enable"],
  ])("still blocks %s there", (command) => {
    expect(verdictIn("fork", command)).toBeDefined();
  });

  test("a script that only mentions a lockfile is no package manager", () => {
    expect(verdictIn("fork", "node scripts/check.js pnpm-lock.yaml")).toBeUndefined();
  });

  describe.each(OTHERS)("refused in %s", (name) => {
    test.each([["node x.js"], ["vp node x.js"], ["vpx check.js"], ["bunx node x.js"]])("%s", (command) => {
      expect(verdictIn(name, command)).toBeDefined();
    });
  });

  test("follows cd, sudo -D and bun --cwd into and out of a checkout", () => {
    const { fork, dotfiles } = dirs;
    expect(verdictIn("dotfiles", `cd ${fork} && node x.js`)).toBeUndefined();
    expect(verdictIn("fork", "cd apps/server && node x.js")).toBeUndefined();
    expect(verdictIn("fork", `cd ${dotfiles} && node x.js`)).toBeDefined();
    expect(verdictIn("dotfiles", `(cd ${fork} && node x.js); node y.js`)).toContain("`node y.js`");
    expect(verdictIn("fork", `vpx -c 'cd ${dotfiles} && node x.js'`)).toBeDefined();
    expect(verdictIn("dotfiles", `vpx -c 'cd ${fork} && node x.js'`)).toBeUndefined();
    expect(verdictIn("fork", `sudo -D ${dotfiles} node x.js`)).toBeDefined();
    expect(verdictIn("dotfiles", `sudo -D ${fork} node x.js`)).toBeUndefined();
    expect(verdictIn("fork", `bunx --cwd ${dotfiles} node x.js`)).toBeDefined();
    expect(verdictIn("fork", `bunx --cwd=${dotfiles} node x.js`)).toBeDefined();
    expect(verdictIn("fork", `bun --cwd ${dotfiles} x node x.js`)).toBeDefined();
    expect(verdictIn("dotfiles", `bun --cwd ${fork} x node x.js`)).toBeUndefined();
    expect(verdictIn("dotfiles", `bun --cwd ${fork} x --cwd apps/server node x.js`)).toBeUndefined();
  });

  test("a command over ssh gets no exception, whatever local checkout it names", () => {
    const { fork } = dirs;
    for (const command of [
      `ssh host 'cd ${fork} && node x.js'`,
      `ssh host 'pushd ${fork} && node x.js'`,
      `ssh host bun --cwd ${fork} x node x.js`,
      `ssh host bunx --cwd ${fork} node x.js`,
      `ssh host sudo -D ${fork} node x.js`,
      `ssh host env -C ${fork} node x.js`,
      `ssh host bash -s <<'EOF'\ncd ${fork}\nnode x.js\nEOF`,
      `ssh host "vpx -c 'cd ${fork} && node x.js'"`,
    ]) {
      // also when the session itself runs in the checkout
      for (const where of ["dotfiles", "fork"]) {
        const reason = verdictIn(where, command);
        expect(reason).toContain("on the remote host over ssh");
        expect(reason).toContain("covers only checkouts on this machine");
      }
    }
    expect(verdictIn("fork", "ssh host 'npm ci'")).toContain("`bun install`");
    // node in the local checkout beside an ssh command keeps its exception
    expect(verdictIn("dotfiles", `cd ${fork} && ssh host ls && node x.js`)).toBeUndefined();
  });

  test("a command whose directory is unknown gets no exception", () => {
    expect(findRuntimeViolation("node x.js", undefined)).toBeDefined();
    expect(verdictIn("fork", "cd $DIR && node x.js")).toBeDefined();
  });

  test("GIT_DIR in the hook's environment does not decide the checkout", () => {
    const run = (cwd) => Bun.spawnSync({
      cmd: [process.execPath, HOOK], env: { ...process.env, GIT_DIR: join(dirs.fork, ".git") },
      stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command: "node x.js" }, cwd })),
    }).exitCode;
    expect(run(dirs.dotfiles)).toBe(2);
    expect(run(dirs.scp)).toBe(0);
  });

  test("the reason names the exception and its list", () => {
    expect(verdictIn("dotfiles", "node x.js")).toContain("~/.config/agents/hooks/node-repos.json lists, such as T3 Code");
  });
});

describe("hook process", () => {
  const run = (stdin) => {
    const result = Bun.spawnSync({ cmd: [process.execPath, HOOK], stdin: Buffer.from(stdin) });
    return { code: result.exitCode, stderr: result.stderr.toString() };
  };
  const bash = (command, cwd = "/tmp") => run(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd }));

  test("allows node in a T3 Code fork checkout and blocks it elsewhere", () => {
    expect(bash("node x.js", dirs.fork)).toEqual({ code: 0, stderr: "" });
    expect(bash("node x.js", dirs.dotfiles).code).toBe(2);
  });

  test("allows version probes anywhere and remote python/python3 over ssh, while blocking local python and remote tools", () => {
    for (const command of [
      "/usr/bin/python3 --version",
      "python3 -V",
      "node --version",
      "ssh host node --version",
      "ssh host python3 -c pass",
      "ssh host /usr/bin/python3 script.py",
    ]) {
      expect(bash(command, dirs.dotfiles), command).toEqual({ code: 0, stderr: "" });
    }
    for (const command of [
      "python3 -c pass",
      "python3 script.py",
      "python3 -m pip",
      "node x.js",
      "python3 --version; python3 x.py",
      "ssh host python3 -m pip",
      "ssh host pip install requests",
      "ssh host pytest -q",
      "ssh host node x.js",
      "ssh -o ProxyCommand='python3 proxy.py' host ls",
    ]) {
      expect(bash(command, dirs.dotfiles).code, command).toBe(2);
    }
    expect(bash("pnpm i", dirs.fork).code).toBe(2);
  });

  test("blocks a runtime inside a function body", () => {
    for (const command of ["function f { python3 x.py; }; f", "function f() { npm install; }; f"]) {
      expect(bash(command).code).toBe(2);
    }
  });

  test("blocks a bare runtime with exit 2 and the reason on stderr", () => {
    const result = bash("python3 check.py");
    expect(result.code).toBe(2);
    expect(result.stderr).toStartWith("Blocked by the guard-runtimes hook: `python3 check.py` runs python3 directly.");
  });

  test("allows python3 over ssh and blocks remote pip/pytest with exit 2 and uv guidance on stderr", () => {
    expect(bash("ssh host python3 -c 'import json'")).toEqual({ code: 0, stderr: "" });
    const result = bash("ssh host pip install requests");
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("Blocked by the guard-runtimes hook: `pip install requests` runs pip on the remote host over ssh. "
      + "Python packaging and test tools run through uv there too: use `uv pip …`, "
      + "`uv run --no-project --with pytest pytest …`, or `uv run --no-project python …` where uv is on that host "
      + "(bare `python`/`python3` is allowed over ssh for remote system scripts).\n");
    const modResult = bash("ssh host python3 -m pip install requests");
    expect(modResult.code).toBe(2);
    expect(modResult.stderr).toContain("`python3 -m pip install requests` runs pip on the remote host over ssh.");
  });

  test("blocks the Codex CLI with exit 2 before it starts", () => {
    const result = bash("codex exec 'say hi'");
    expect(result.code).toBe(2);
    expect(result.stderr).toStartWith("Blocked by the guard-runtimes hook: `codex exec say hi` runs codex.");
  });

  test("blocks Claude CLI and disallowed Claude models with exit 2 and recommends Gemini 4 Neon", () => {
    for (const command of [
      "claude -p hi",
      "claude-api -p hi",
      "claude -p --model claude-haiku-5-5 hi",
      "claude -p --model claude-opus-5-5 hi",
      "bun scripts/eval.js --model claude-sonnet-5-5",
      "bun scripts/eval.js --model opus",
      "bun scripts/eval.js --model haiku",
      "bun scripts/eval.js --model claude-fable-5-2",
      "bun scripts/eval.js --model claude-4",
      "ANTHROPIC_MODEL=claude-fable-5-1 bun scripts/eval.js",
      "ANTHROPIC_MODEL=opus bun scripts/eval.js",
    ]) {
      const result = bash(command);
      expect(result.code, command).toBe(2);
      expect(result.stderr, command).toStartWith("Blocked by the guard-runtimes hook:");
      expect(result.stderr, command).toContain("no Claude plan");
      expect(result.stderr, command).not.toContain("Opus, Haiku or Fable 5.2");
      expect(result.stderr, command).not.toContain("such as `claude-opus-5-5`");
    }
    for (const command of [
      "agy-run --model gemini-4-neon hi",
      "bun scripts/eval.js --model gemini-4-neon",
    ]) {
      expect(bash(command), command).toEqual({ code: 0, stderr: "" });
    }
  });

  test("blocks OpenAI / gpt-* models and OPENAI/CODEX model env vars with exit 2 and recommends Gemini 4 Neon (dotfiles-1299)", () => {
    for (const command of [
      "agy-run --model gpt-5 hi",
      "agy-run --model=gpt-4o hi",
      "agy-run --fallback-model gpt-5.4 hi",
      "OPENAI_MODEL=gpt-5 bun scripts/eval.js",
      "export OPENAI_API_MODEL=gpt-4o",
      "CODEX_MODEL=gpt-5.4 bun scripts/eval.js",
    ]) {
      const result = bash(command);
      expect(result.code, command).toBe(2);
      expect(result.stderr, command).toStartWith("Blocked by the guard-runtimes hook:");
      expect(result.stderr, command).toContain("no Codex subscription");
      expect(result.stderr, command).toContain("gemini-4-neon");
      expect(result.stderr, command).toContain("~/.local/bin/agy-run");
    }
    for (const command of [
      "diskutil partitionDisk disk2 GPT APFS Work 0b",
      "parted -s /dev/sda mklabel gpt",
      "gdisk -l /dev/sda",
      "grep -rn gpt-5 agents/",
      "echo OPENAI_MODEL=gpt-5",
    ]) {
      expect(bash(command), command).toEqual({ code: 0, stderr: "" });
    }
  });

  // Codex sends its exec_command calls as tool_name Bash with the command string and the
  // call's workdir as cwd, plus fields Claude Code does not send.
  test("blocks a bare runtime in Codex-shaped input", () => {
    const codex = (command) => run(JSON.stringify({
      session_id: "s", turn_id: "t", tool_use_id: "call_1", transcript_path: null, cwd: "/tmp", hook_event_name: "PreToolUse",
      model: "gpt-5.5", permission_mode: "default", tool_name: "Bash", tool_input: { command },
    }));
    const result = codex("python3 -c 1");
    expect(result.code).toBe(2);
    expect(result.stderr).toStartWith("Blocked by the guard-runtimes hook: `python3 -c 1` runs python3 directly.");
    expect(codex("uv run python -c 1")).toEqual({ code: 0, stderr: "" });
  });

  test("allows uv run and other tools", () => {
    expect(bash("uv run python check.py")).toEqual({ code: 0, stderr: "" });
    expect(run(JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/x" } }))).toEqual({ code: 0, stderr: "" });
  });

  test("standalone CLI stays refuse-only on local bare python3 -c and stdin heredoc (dotfiles-1031)", () => {
    for (const command of [
      "python3 -c 'print(1)'",
      "python -I -c 'print(1)'",
      "python3 - <<'EOF'\nprint(1)\nEOF",
    ]) {
      const result = Bun.spawnSync({
        cmd: [process.execPath, HOOK],
        stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/tmp" })),
      });
      expect(result.exitCode, command).toBe(2);
      expect(result.stdout.toString(), command).toBe("");
      expect(result.stderr.toString(), command).toStartWith("Blocked by the guard-runtimes hook:");
    }
  });

  test("fails open on malformed input", () => {
    const result = run("not json");
    expect(result.code).not.toBe(0);
    expect(result.code).not.toBe(2);
  });
});

test("benign xargs forms stay allowed (dotfiles-338)", () => {
  for (const command of ["git ls-files | xargs grep foo", "ls | xargs -n1 basename", "find . -name x | xargs rm -f"]) {
    expect(verdict(command)).toBeUndefined();
  }
});

describe("heredocs inside $(...) substitutions (dotfiles-958)", () => {
  test.each([
    [
      "apostrophes, parens, and backticked pnpm in <<'EOF'",
      `gh pr create --body "$(cat <<'EOF'\nKept fork's bun.lock (dropped upstream's lockfile)\nRemoved \`pnpm\` and \`pnpm-lock.yaml\`\nEOF\n)"`,
    ],
    [
      "numbered list 1) and backticked pnpm in <<'EOF'",
      `gh pr create --body "$(cat <<'EOF'\n1) Conflict in pnpm-lock.yaml\n2) Removed \`pnpm\`\nEOF\n)"`,
    ],
    [
      "backticked python/pytest prose in board add --body heredoc",
      `board add --body "$(cat <<'EOF'\n1) Guard's note (checks \`python -m\` and \`pytest\`)\nEOF\n)"`,
    ],
    [
      'double-quoted <<"EOF" delimiter',
      `gh pr create --body "$(cat <<"EOF"\nKept fork's "note" (1) \`pnpm\`\nEOF\n)"`,
    ],
    [
      "backslash-escaped <<\\EOF delimiter",
      `gh pr create --body "$(cat <<\\EOF\n1) fork's \`pnpm\` and \`pytest\`\nEOF\n)"`,
    ],
    [
      "tab-stripping <<-'EOF' delimiter",
      `gh pr create --body "$(cat <<-'EOF'\n\t1) fork's \`pnpm\`\n\tEOF\n)"`,
    ],
    [
      "multiple heredocs on one line",
      `echo "$(cmd <<'A' <<-'B'\n1) fork's \`pnpm\`\nA\n\t2) other's \`pytest\`\n\tB\n)"`,
    ],
  ])("allows %s", (_label, command) => {
    expect(verdict(command)).toBeUndefined();
  });

  test.each([
    ["odd apostrophe in <<'EOF' before trailing pnpm", `echo "$(cat <<'EOF'\nfork's note\nEOF\n)"; pnpm install`],
    ["odd quote in <<-'EOF' before trailing pnpm", `echo "$(cat <<-'EOF'\n\tfork's note\n\tEOF\n)"; pnpm install`],
    ["# <<EOF comment cannot swallow trailing pnpm", `echo "$(# <<EOF\necho hi)"; pnpm install`],
    ["inline # <<EOF comment cannot swallow trailing pnpm", `echo "$(echo hi # <<EOF\n)"; pnpm install`],
    ["single-quoted '<<EOF' cannot swallow trailing pnpm", `echo "$(echo '<<EOF'\n)"; pnpm install`],
    ['double-quoted "<<EOF" cannot swallow trailing pnpm', `echo "$(echo "<<EOF"\n)"; pnpm install`],
    ["<<< here-string cannot swallow trailing pnpm", `echo "$(cat <<< 'EOF'\n)"; pnpm install`],
    ["arithmetic << cannot swallow trailing pnpm", `echo "$(a=$((1 << 2))\npnpm install)"`],
    ["unquoted <<EOF inside $(...) still expands $(pnpm)", `echo "$(cat <<EOF\nfork's note )\n$(pnpm install)\nEOF\n)"`],
    ["unquoted <<EOF inside $(...) still expands backticks", `echo "$(cat <<EOF\n\`python3 x.py\`\nEOF\n)"`],
  ])("blocks %s", (_label, command) => {
    expect(verdict(command)).toBeDefined();
  });
});

describe("rewriteLocalBarePython (dotfiles-1031)", () => {
  test.each([
    // standalone -c and - stdin/heredoc with safe flags
    ["python3 -c 'print(1)'", "uv run --no-project python -c 'print(1)'"],
    ["python -c 'print(1)'", "uv run --no-project python -c 'print(1)'"],
    ["python3 -I -u -q -s -B -E -c 'print(1)'", "uv run --no-project python -I -u -q -s -B -E -c 'print(1)'"],
    ["python3 -IuB -c 'print(1)'", "uv run --no-project python -IuB -c 'print(1)'"],
    ["python3 -Ic 'print(1)'", "uv run --no-project python -Ic 'print(1)'"],
    ["python3 -c'print(1)'", "uv run --no-project python -c'print(1)'"],
    ["python3 -W ignore -X utf8 -c 'print(1)'", "uv run --no-project python -W ignore -X utf8 -c 'print(1)'"],
    ["python3 - <<'EOF'\nprint(1)\nEOF", "uv run --no-project python - <<'EOF'\nprint(1)\nEOF"],
    ["python -I - $schema $work <<'EOF'\nimport sys; print(sys.argv[1:])\nEOF", "uv run --no-project python -I - $schema $work <<'EOF'\nimport sys; print(sys.argv[1:])\nEOF"],
    ["python3 - <<< 'print(1)'", "uv run --no-project python - <<< 'print(1)'"],
    // leading env assignments and safe wrappers
    ["FOO=bar PYTHONPATH=. python3 -c 'import os; print(os.environ[\"FOO\"])'", "FOO=bar PYTHONPATH=. uv run --no-project python -c 'import os; print(os.environ[\"FOO\"])'"],
    ["env FOO=bar python3 -c 'print(1)'", "env FOO=bar uv run --no-project python -c 'print(1)'"],
    ["env -C /tmp python3 -c 'print(1)'", "env -C /tmp uv run --no-project python -c 'print(1)'"],
    ["env -u FOO python3 -c 'print(1)'", "env -u FOO uv run --no-project python -c 'print(1)'"],
    ["time python3 -c 'print(1)'", "time uv run --no-project python -c 'print(1)'"],
    ["timeout 10 python3 -c 'print(1)'", "timeout 10 uv run --no-project python -c 'print(1)'"],
    ["no-session-env FOO=1 python3 -c 'print(1)'", "no-session-env FOO=1 uv run --no-project python -c 'print(1)'"],
    ["command python3 -c 'print(1)'", "command uv run --no-project python -c 'print(1)'"],
    // pipelines (including local stage after ssh)
    ["cat data.json | python3 -c 'import json, sys; print(json.load(sys.stdin))'", "cat data.json | uv run --no-project python -c 'import json, sys; print(json.load(sys.stdin))'"],
    ["echo '{\"a\":1}' | python3 -I -c 'import json, sys; print(json.load(sys.stdin))' | head -5", "echo '{\"a\":1}' | uv run --no-project python -I -c 'import json, sys; print(json.load(sys.stdin))' | head -5"],
    ["ssh host cat x.json | python3 -c 'import json, sys; print(json.load(sys.stdin))'", "ssh host cat x.json | uv run --no-project python -c 'import json, sys; print(json.load(sys.stdin))'"],
    ["cat script.py | python -u -", "cat script.py | uv run --no-project python -u -"],
    ["python3 -c 'print(1)' | python3 -c 'import sys; print(sys.stdin.read())'", "uv run --no-project python -c 'print(1)' | uv run --no-project python -c 'import sys; print(sys.stdin.read())'"],
    // multi-statement, compound, subshells, functions, and direct-syntax $(...) / <(...) substitutions
    ["cd /tmp && python3 -c 'print(1)'", "cd /tmp && uv run --no-project python -c 'print(1)'"],
    ["echo hi;python3 -c 'print(1)'", "echo hi;uv run --no-project python -c 'print(1)'"],
    ["echo ok && \\\npython3 -c 'print(1)'", "echo ok && \\\nuv run --no-project python -c 'print(1)'"],
    ["if true; then python3 -c 'print(1)'; fi", "if true; then uv run --no-project python -c 'print(1)'; fi"],
    ["for f in a b; do python3 -c \"print('$f')\"; done", "for f in a b; do uv run --no-project python -c \"print('$f')\"; done"],
    ["(cd /tmp && python3 -c 'print(1)') && { python - <<'EOF'\nprint(2)\nEOF\n}", "(cd /tmp && uv run --no-project python -c 'print(1)') && { uv run --no-project python - <<'EOF'\nprint(2)\nEOF\n}"],
    ["f() { python3 -c 'print(1)'; }; f", "f() { uv run --no-project python -c 'print(1)'; }; f"],
    ["out=$(python3 -c 'print(1)') && echo \"$out\"", "out=$(uv run --no-project python -c 'print(1)') && echo \"$out\""],
    ['echo "a \\"b\\" $(python3 -c \'print(1)\')"', 'echo "a \\"b\\" $(uv run --no-project python -c \'print(1)\')"'],
    ["cat <(python3 -c 'print(1)')", "cat <(uv run --no-project python -c 'print(1)')"],
    ["python3 -c 'print(\"python3 -c 1\")'", "uv run --no-project python -c 'print(\"python3 -c 1\")'"],
    // remote ssh command untouched while local sibling is rewritten
    ["ssh host \"python3 -c 'print(1)'\" && python3 -c 'print(2)'", "ssh host \"python3 -c 'print(1)'\" && uv run --no-project python -c 'print(2)'"],
  ])("rewrites %s", (command, expected) => {
    const rewritten = rewriteLocalBarePython(command, "/repo");
    expect(rewritten).toBe(expected);
    expect(verdict(rewritten)).toBeUndefined();
  });

  test.each([
    // non-target python tools, versioned names, path-qualified, script files, -m modules
    ["pip install requests"],
    ["pip3 list"],
    ["pytest -q"],
    ["py.test -q"],
    ["ipython -c 'print(1)'"],
    ["pypy3 -c 'print(1)'"],
    ["python3.12 -c 'print(1)'"],
    ["python3.11 - <<'EOF'\nprint(1)\nEOF"],
    ["python2 -c 'print(1)'"],
    ["/usr/bin/python3 -c 'print(1)'"],
    [".venv/bin/python -c 'print(1)'"],
    ["./python3 -c 'print(1)'"],
    ["python3 foo.py"],
    ["python -u script.py"],
    ["python3 foo.py -c 'print(1)'"],
    ["python3 -m pip list"],
    ["python3 -m pytest -q"],
    ["python3 -m json.tool"],
    // unsafe/unknown/missing interpreter flags
    ["python3"],
    ["python3 -i -c 'print(1)'"],
    ["python3 -V -c pass"],
    ["python3 -- -c 'print(1)'"],
    ["python3 -c"],
    ["python3 -W -c 'print(1)'"],
    ["python3 $FLAGS -c 'print(1)'"],
    // quoted, escaped, case-shifted, line-continued, or expanded command words
    ['"python3" -c \'print(1)\''],
    ["'python3' -c 'print(1)'"],
    ['py"thon"3 -c \'print(1)\''],
    ["\\python3 -c 'print(1)'"],
    ["p\\ython3 -c 'print(1)'"],
    ["$'python3' -c 'print(1)'"],
    ["PYTHON3 -c 'print(1)'"],
    ["py\\\nthon3 -c 'print(1)'"],
    ["python3\\\n -c 'print(1)'"],
    // string-wrapped and piped-to-shell commands
    ["sh -c \"python3 -c 'print(1)'\""],
    ["bash -lc 'python3 -c \"print(1)\"'"],
    ['eval "python3 -c \'print(1)\'"'],
    ["vpx -c \"python3 -c 'print(1)'\""],
    ["echo \"python3 -c 'print(1)'\" | sh"],
    ["ssh -o ProxyCommand=\"python3 -c 'print(1)'\" host ls"],
    ["env -S \"python3 -c 'print(1)'\""],
    // unsafe wrappers, env overrides, launchers, backticks, unclosed substitution
    ["sudo python3 -c 'print(1)'"],
    ["echo hi | xargs python3 -c 'print(1)'"],
    ["env -i python3 -c 'print(1)'"],
    ["env - python3 -c 'print(1)'"],
    ["env -u PATH python3 -c 'print(1)'"],
    ["command -p python3 -c 'print(1)'"],
    ["PATH=/usr/bin python3 -c 'print(1)'"],
    ["HOME=/tmp python3 -c 'print(1)'"],
    ["bunx python3 -c 'print(1)'"],
    ["vp exec -- python3 -c 'print(1)'"],
    ["echo `python3 -c 'print(1)'`"],
    ["echo $(python3 -c 'print(1)'"],
  ])("does not rewrite and keeps refusal for %s", (command) => {
    expect(rewriteLocalBarePython(command, "/repo")).toBeNull();
    expect(verdict(command)).toBeDefined();
  });

  test.each([
    ["ssh host python3 -c 'print(1)'"],
    ["python3 --version"],
    ["python3 -V"],
    ["uv run --no-project python -c 'print(1)'"],
    ["echo \"python3 -c 'print(1)'\""],
    ["${PY:-python3} -c 'print(1)'"],
  ])("does not rewrite already-allowed or non-literal %s", (command) => {
    expect(rewriteLocalBarePython(command, "/repo")).toBeNull();
  });
});

describe("line-continued prefilter and runtime/model blocking (dotfiles-944)", () => {
  test.each([
    // POSIX backslash-LF continuations splitting banned runtimes
    ["py\\\nthon3 -c 1"],
    ["py\\\nthon3 check.py"],
    ['"py\\\nthon3" -c 1'],
    ['py"\\\n"thon3 -c 1'],
    ["py\\\n\\\nthon3 -c 1"],
    ["co\\\ndex"],
    ["co\\\ndex exec 'review this diff'"],
    ["np\\\nm install"],
    ["no\\\nde app.js"],
    ["pi\\\np install requests"],
    ["py\\\ntest -q"],
    ["ya\\\nrn add foo"],
    ["v\\\np install"],
    ["sh -c 'py\\\nthon3 -c 1'"],
    ["echo $(py\\\nthon3 -c 1)"],
    // POSIX backslash-LF continuations splitting disallowed Claude models
    ["claude -p --model son\\\nnet hi"],
    ["claude -p --model=son\\\nnet hi"],
    ["claude -p --fallback-model fa\\\nble hi"],
    ['claude -p --model "son\\\nnet" hi'],
    ["ANTHROPIC_MODEL=son\\\nnet claude -p hi"],
    ["CLAUDE_MODEL=fa\\\nble claude -p hi"],
    ["export ANTHROPIC_MODEL=son\\\nnet"],
    ["agy-run --model op\\\nus hi"],
    ["agy-run --model hai\\\nku hi"],
    ["export CLAUDE_MODEL=fa\\\nble-5-2"],
    // POSIX backslash-LF continuations splitting disallowed OpenAI/gpt models
    ["agy-run --model gp\\\nt-5 hi"],
    ["agy-run --model=gpt-\\\n4o hi"],
    ["agy-run --fallback-model gpt\\\n-5.4 hi"],
    ["OPENAI_MODEL=gp\\\nt-5 bun scripts/eval.js"],
    ["export CODEX_MODEL=gpt-\\\n5.4"],
    // CRLF variants where a real POSIX shell executes the banned runtime/model on the next line
    ["echo ok \\\r\npython3 -c 1"],
    ["echo ok \\\r\npy\\\nthon3 -c 1"],
    ["uv run --no-project \\\r\npython -c 1"],
    ["echo ok \\\r\nco\\\ndex"],
    ["echo ok \\\r\nclaude -p --model son\\\nnet hi"],
    ["python3 -c 1\r\n"],
  ])("blocks %j", (command) => {
    expect(verdict(command)).toBeDefined();
  });

  test.each([
    ["echo py\\\nthon3"],
    ["grep co\\\ndex README.md"],
    ["echo --model son\\\nnet"],
    ["uv run --no-project \\\npython -c 1"],
    ["bun test \\\nagents/hooks"],
    ["echo hello \\\nworld"],
    ["echo hello \\\r\nworld"],
    ["echo py\\\r\nthon3"],
    // In POSIX sh/bash/zsh, \<CR><LF> escapes CR and terminates the command at LF (not a
    // line continuation), so py\<CR><LF>thon3 parses as two non-runtime commands (`py\r` and
    // `thon3`) rather than `python3`, while `echo ok \<CR><LF>python3 -c 1` stays blocked above.
    ["py\\\r\nthon3 -c 1"],
    ["co\\\r\ndex"],
  ])("allows benign or non-executing %j", (command) => {
    expect(verdict(command)).toBeUndefined();
  });

  test("standalone hook CLI blocks line-continued runtimes, models, and CRLF variants while allowing benign commands", () => {
    const runBash = (command) => {
      const result = Bun.spawnSync({
        cmd: [process.execPath, HOOK],
        stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/tmp" })),
      });
      return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    };

    for (const command of [
      "py\\\nthon3 -c 1",
      "co\\\ndex",
      "claude -p --model son\\\nnet hi",
      "ANTHROPIC_MODEL=son\\\nnet claude -p hi",
      "echo ok \\\r\npy\\\nthon3 -c 1",
      "uv run --no-project \\\r\npython -c 1",
    ]) {
      const res = runBash(command);
      expect(res.code, command).toBe(2);
      expect(res.stdout, command).toBe("");
      expect(res.stderr, command).toStartWith("Blocked by the guard-runtimes hook:");
    }

    for (const command of [
      "echo py\\\nthon3",
      "uv run --no-project \\\npython -c 1",
      "echo hello \\\r\nworld",
    ]) {
      expect(runBash(command), command).toEqual({ code: 0, stdout: "", stderr: "" });
    }
  });
});

describe("opaque xargs, bare launcher xargs, and appended version probes (dotfiles-1175)", () => {
  test.each([
    // opaque xargs and dynamic command names under xargs mentioning banned runtimes, Codex, or disallowed models
    `printf 'python3\\n' | xargs sh -c '$0 -c 1'`,
    `printf "python3\\n" | xargs sh -c '$0 -c "print(1)"'`,
    `echo "python3 -c 1" | xargs -I{} sh -c "{}"`,
    `printf "codex\\n" | xargs -I{} sh -c "{} --help"`,
    `printf "npm\\n" | xargs -I{} sh -c "{} install"`,
    `printf "python3\\n" | xargs -I{} {} -c "print(1)"`,
    `echo "pip install foo" | xargs sh -c`,
    `echo python3 | xargs env`,
    `printf "python3\\n" | xargs sudo`,
    `printf "python3\\n" | xargs eval`,
    `echo "python3 -c 1" | xargs ssh host true`,
    `printf "python3\\0" | xargs -0 env`,
    `echo py\\thon3 | xargs env`,
    `printf "python3\\n" | xargs sh -c '"$1" -c 1' _`,
    `printf "python3\\n" | xargs -I{} sh -c '"$1" -c 1' _ {}`,
    `printf "python3\\n" | xargs sh -c 'exec "$@"' _`,
    `printf "python3\\n" | xargs sh -c 'eval "$1"' _`,
    `printf "sonnet\\n" | xargs -I{} sh -c "claude -p --model {} hi"`,
    `printf "fable\\n" | xargs -I{} sh -c "claude -p --model {} hi"`,
    `printf "opus\\n" | xargs -I{} agy-run --model {} hi`,
    `printf "haiku\\n" | xargs -I{} agy-run --model {} hi`,
    `printf "claude-fable-5-2\\n" | xargs -I{} agy-run --model {} hi`,
    `printf "sonnet\\n" | xargs claude -p --model`,
    `printf "sonnet\\n" | xargs -I{} claude -p --model {} hi`,
    `printf "fable\\n" | xargs sh -c 'claude -p --model "$0" hi'`,
    // opaque and dynamic xargs mentioning disallowed OpenAI / gpt-* models (dotfiles-1299)
    `printf "gpt-5\\n" | xargs -I{} sh -c "agy-run --model {} hi"`,
    `printf "gpt-4o\\n" | xargs -I{} sh -c 'OPENAI_MODEL={} tool'`,
    `printf "OPENAI_MODEL=gpt-5\\n" | xargs env`,
    `printf "gpt-5.4\\n" | xargs -I{} agy-run --model {} hi`,
    `printf "gpt-5\\n" | xargs agy-run --model`,
    `printf "gpt-5.4\\n" | xargs agy-run --fallback-model`,
    `printf "gpt-5\\n" | xargs sh -c 'agy-run --model "$0" hi'`,
    // bare and dynamic launcher invocations under xargs
    `echo "npm install" | xargs bunx`,
    `echo "codex" | xargs bunx`,
    `cat pkg.txt | xargs bunx`,
    `echo "npm install" | xargs bunx --bun`,
    `echo "npm install" | xargs bun x`,
    `cat pkg.txt | xargs bun x`,
    `echo "npm install" | xargs bun --bun x`,
    `echo "npm install" | xargs vpx`,
    `echo "npm install" | xargs vpx -c`,
    `echo "npm install" | xargs -I{} vpx -c '{}'`,
    `echo "install" | xargs vp`,
    `echo "install" | xargs vp --silent`,
    `echo "install" | xargs vite-plus`,
    `echo "node app.js" | xargs vp exec`,
    `echo "node app.js" | xargs vp exec --`,
    `echo "exec node app.js" | xargs vp env`,
    `echo "node app.js" | xargs vp env exec`,
    `echo "node app.js" | xargs vp env exec --`,
    `echo "install" | xargs bunx vp`,
    `echo "node app.js" | xargs bunx vp exec`,
    `echo "npm" | xargs -I{} bunx {}`,
    `echo "install" | xargs -I{} vp {}`,
    `echo "node" | xargs -I{} vp exec {} app.js`,
    `echo "exec" | xargs -I{} vp env {} node app.js`,
    `echo "npm" | xargs -I{} bun x {}`,
    `echo "npm" | xargs -I{} vpx {}`,
    `echo "npm" | xargs -I{} bunx -p {} tsc`,
    `printf "npm\\n" | xargs sh -c 'bunx "$1"' _`,
    `printf "install\\n" | xargs sh -c 'vp "$1"' _`,
    `printf "node\\n" | xargs sh -c 'vp exec "$1" a.js' _`,
    // versionProbe exemption does not apply when xargs appends arguments
    `echo "x.py" | xargs python3 --version`,
    `echo "-c 1" | xargs python3 -V`,
    `echo "x.js" | xargs node -v`,
  ])("blocks and does not rewrite %s", (command) => {
    expect(verdict(command), command).toBeDefined();
    expect(rewriteLocalBarePython(command, "/repo"), command).toBeNull();
  });

  test.each([
    // benign opaque xargs with unrelated substrings (svps, viewport, pipeline, node_modules, etc.)
    `echo "svps" | xargs -I{} sh -c "echo {}"`,
    `echo "svps" | xargs sh -c`,
    `echo "svps:" | xargs env`,
    `echo "viewport" | xargs -I{} sh -c "echo {}"`,
    `echo "viewport" | xargs sh -c`,
    `echo "pipeline" | xargs env`,
    `echo "pipeline" | xargs -I{} sh -c "echo {}"`,
    `echo "node_modules" | xargs -I{} sh -c "ls {}"`,
    `echo "node_modules" | xargs env`,
    `echo "svps" | xargs sh -c '$0 --help'`,
    `echo "node_modules" | xargs sh -c '$0 --help'`,
    `echo "pipeline" | xargs sh -c '$0 --help'`,
    `echo "pnpm-lock.yaml" | xargs -I{} sh -c "cat {}"`,
    `echo "codex-skills" | xargs -I{} sh -c "echo {}"`,
    `echo "pipx" | xargs -I{} sh -c "echo {}"`,
    `echo "nodemon" | xargs -I{} sh -c "echo {}"`,
    `echo "fabled" | xargs -I{} sh -c "echo {}"`,
    `echo "gpt" | xargs -I{} sh -c "echo {}"`,
    `echo "GPT" | xargs -I{} sh -c "echo {}"`,
    `echo "gpt-5" | xargs echo`,
    `echo "gpt-5" | xargs sh -c 'echo "$1"' _`,
    `echo "gemini-4-neon" | xargs -I{} agy-run --model {} hi`,
    // benign xargs invocations with explicit allowed launcher targets or safe argument passing
    `echo "foo.ts" | xargs bunx tsc`,
    `echo "foo.ts" | xargs bun x tsc`,
    `echo "foo.ts" | xargs vpx tsc`,
    `echo "foo.ts" | xargs vp test`,
    `echo "foo.ts" | xargs vp check`,
    `echo "foo.ts" | xargs vp lint`,
    `echo "foo.ts" | xargs vp exec eslint`,
    `echo "foo.ts" | xargs vp env exec eslint`,
    `echo "24" | xargs vp env use`,
    `echo "app" | xargs -I{} bunx --cwd {} tsc`,
    `echo "foo.ts" | xargs -I{} vp test {}`,
    `echo "foo.ts" | xargs -I{} vp exec eslint {}`,
    `echo "foo.ts" | xargs bunx vp test`,
    `echo "python3" | xargs echo`,
    `echo "python3" | xargs sh -c 'echo "$1"' _`,
    `echo "python3" | xargs -I{} sh -c 'echo "$1"' _ {}`,
    `echo "a.py" | xargs sh -c 'uv run python "$1"' _`,
    `find . -name "*.py" -exec uv run python {} +`,
  ])("allows benign xargs %s", (command) => {
    expect(verdict(command), command).toBeUndefined();
  });

  test("standalone hook CLI blocks opaque/bare-launcher xargs and allows benign substring xargs", () => {
    const runBash = (command) => {
      const result = Bun.spawnSync({
        cmd: [process.execPath, HOOK],
        stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: "/tmp" })),
      });
      return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
    };

    for (const command of [
      `printf 'python3\\n' | xargs sh -c '$0 -c 1'`,
      `printf 'codex\\n' | xargs -I{} sh -c '{} --help'`,
      `echo python3 | xargs env`,
      `echo 'npm install' | xargs bunx`,
      `cat pkg.txt | xargs bun x`,
      `echo install | xargs vp`,
      `echo 'node a.js' | xargs vp exec`,
      `echo 'x.py' | xargs python3 --version`,
    ]) {
      const res = runBash(command);
      expect(res.code, command).toBe(2);
      expect(res.stdout, command).toBe("");
      expect(res.stderr, command).toStartWith("Blocked by the guard-runtimes hook:");
    }

    for (const command of [
      `echo "svps" | xargs -I{} sh -c "echo {}"`,
      `echo "viewport" | xargs sh -c`,
      `echo "pipeline" | xargs env`,
      `echo "node_modules" | xargs -I{} sh -c "ls {}"`,
      `echo "foo.ts" | xargs bunx tsc`,
      `echo "foo.ts" | xargs vp test`,
    ]) {
      expect(runBash(command), command).toEqual({ code: 0, stdout: "", stderr: "" });
    }
  });
});
