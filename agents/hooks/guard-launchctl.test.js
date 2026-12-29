import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  classifyBootoutTarget,
  findLaunchctlViolation,
  findMismatchedHeredocViolation,
  isSafeServiceLabel,
  isValidPlistPath,
} from "./guard-launchctl.js";

const HOOK = join(import.meta.dir, "guard-launchctl.js");

function runHook(command, cwd = "/tmp") {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd, tool_input: { command } }),
    encoding: "utf8",
  });
}

describe("isSafeServiceLabel", () => {
  test.each([
    "com.example.foo",
    "dev.agent-board.watch",
    "my_service-1",
    "${LABEL:?}",
    "${LABEL:?label required}",
    "${1:?missing label}",
    "${LABEL:-com.example.default}",
    "${LABEL:=com.example.default}",
    "${LABEL:-${FALLBACK:?}}",
    "com.example.${SUFFIX}",
    "com.example.${SUFFIX:?}",
  ])("accepts guaranteed non-empty service label %s", (label) => {
    expect(isSafeServiceLabel(label).safe).toBe(true);
  });

  test.each([
    ["", "bare"],
    ["/", "bare"],
    ["///", "bare"],
    ["   ", "bare"],
    ["$LABEL", "unvalidated"],
    ["$1", "unvalidated"],
    ["${1}", "unvalidated"],
    ["${LABEL}", "unvalidated"],
    ["${LABEL?}", "unvalidated"],
    ["${LABEL?missing}", "unvalidated"],
    ["${LABEL:-}", "unvalidated"],
    ["${LABEL:-$OTHER}", "unvalidated"],
    ["${LABEL-fallback}", "unvalidated"],
    ["${LABEL:+fallback}", "unvalidated"],
    ["${LABEL#com.}", "unvalidated"],
    ["$(cat label.txt)", "unvalidated"],
    ["`cat label.txt`", "unvalidated"],
    ["${xargs}", "unvalidated"],
    ["${A}${B}", "unvalidated"],
    ["${LABEL}/", "unvalidated"],
    ["{,com.example.foo}", "unvalidated"],
  ])("rejects empty or unvalidated service label %j as %s", (label, expectedReason) => {
    expect(isSafeServiceLabel(label)).toEqual({ safe: false, reason: expectedReason });
  });
});

describe("isValidPlistPath", () => {
  test.each([
    "/path/to/foo.plist",
    "~/Library/LaunchAgents/com.example.foo.plist",
    "$HOME/Library/LaunchAgents/com.example.foo.plist",
    "foo.plist",
    "/Library/LaunchDaemons/com.example.daemon.PLIST",
  ])("accepts concrete plist path %s", (p) => {
    expect(isValidPlistPath(p)).toBe(true);
  });

  test.each([
    "",
    ".plist",
    "/.plist",
    "/path/to/.plist",
    "/Library/LaunchAgents",
    "/Library/LaunchAgents/*.plist",
    "/Library/LaunchAgents/com.example.?.plist",
    "$PLIST",
    "${PLIST}",
    "${PLIST:?}",
    "com.example.foo",
  ])("rejects non-plist, glob, or bare-variable path %j", (p) => {
    expect(isValidPlistPath(p)).toBe(false);
  });
});

describe("classifyBootoutTarget", () => {
  test("classifies bare domains, unvalidated labels, and concrete services", () => {
    expect(classifyBootoutTarget("system").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("system/").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("gui/501").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("gui/501/").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("user/501").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("user/501/").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("login/100021").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("session/100021").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("pid/1234").kind).toBe("bare-domain");
    expect(classifyBootoutTarget("gui/$UID/$LABEL").kind).toBe("unvalidated-label");
    expect(classifyBootoutTarget("gui/${UID}/${LABEL}").kind).toBe("unvalidated-label");
    expect(classifyBootoutTarget("gui/$(/usr/bin/id -u)/com.example.foo").kind).toBe("service");
    expect(classifyBootoutTarget("gui/${UID}/${LABEL:?}").kind).toBe("service");
    expect(classifyBootoutTarget("$TARGET").kind).toBe("unvalidated-target");
    expect(classifyBootoutTarget("${KIND}/501").kind).toBe("unvalidated-target");
    expect(classifyBootoutTarget("${DOMAIN}/com.example.foo").kind).toBe("service");
  });
});

describe("guard-launchctl: bare domain bootout rejection", () => {
  test.each([
    "launchctl bootout system",
    "launchctl bootout system/",
    "launchctl bootout system//",
    "launchctl bootout gui",
    "launchctl bootout gui/",
    "launchctl bootout gui/501",
    "launchctl bootout gui/501/",
    "launchctl bootout gui/501//",
    "launchctl bootout gui/$UID",
    "launchctl bootout gui/$UID/",
    "launchctl bootout gui/$(id -u)",
    "launchctl bootout gui/$(id -u)/",
    "launchctl bootout user/501",
    "launchctl bootout user/501/",
    "launchctl bootout login/100021",
    "launchctl bootout login/100021/",
    "launchctl bootout session/100021",
    "launchctl bootout session/100021/",
    "launchctl bootout pid/1234",
    "launchctl bootout pid/1234/",
    "/bin/launchctl bootout gui/501",
    "/bin/launchctl bootout gui/501/",
    "sudo launchctl bootout system",
    "sudo /bin/launchctl bootout system/",
    "sudo -u root launchctl bootout gui/501/",
    "launchctl bootout --wait gui/501",
    "launchctl bootout --wait gui/501/",
    "sudo /bin/launchctl bootout --wait user/501/",
    "launchctl bootout -- gui/501",
    "launchctl bootout --wait -- gui/501/",
    "launchctl bootout gui/501 --wait",
    "env FOO=1 launchctl bootout gui/501",
    "sh -c 'launchctl bootout gui/501/'",
    "eval 'launchctl bootout gui/501'",
    "ssh deploy@remote-host 'launchctl bootout gui/501/'",
    "ssh deploy@remote-host 'bash -s' <<'EOF'\nlaunchctl bootout gui/501\nEOF",
    "laun\\\nchctl bootout gui/501",
    "launchctl boo\\\ntout gui/501/",
    '"launchctl" "bootout" "gui/501/"',
    "LAUNCHCTL bootout gui/501",
    "launchctl bootout gui/501 /Library/LaunchAgents",
    "launchctl bootout gui/501 /Library/LaunchAgents/*.plist",
    "launchctl bootout gui/501 $PLIST",
    'launchctl bootout gui/501 "$PLIST"',
    "echo gui/501 | xargs launchctl bootout",
    "echo 'bootout gui/501' | xargs launchctl",
    "echo /Library/LaunchAgents | xargs launchctl bootout gui/501 /path/to/foo.plist",
  ])("blocks bare domain or unsafe bootout: %s", (cmd) => {
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason, cmd).toBeDefined();
  });
});

describe("guard-launchctl: unvalidated shell variable expansions", () => {
  test.each([
    "launchctl bootout gui/$UID/$LABEL",
    'launchctl bootout "gui/${UID}/${LABEL}"',
    'launchctl bootout "gui/501/${LABEL}"',
    'launchctl bootout "gui/$(id -u)/${LABEL}"',
    'launchctl bootout "user/501/${LABEL}"',
    'launchctl bootout "system/${LABEL}"',
    'launchctl bootout "login/100021/${LABEL}"',
    'launchctl bootout "session/100021/${LABEL}"',
    'launchctl bootout "pid/1234/${LABEL}"',
    'launchctl bootout "gui/501/${LABEL?missing}"',
    'launchctl bootout "gui/501/${LABEL:-}"',
    'launchctl bootout "gui/501/${LABEL-fallback}"',
    'launchctl bootout "gui/501/${LABEL:+fallback}"',
    'launchctl bootout "gui/501/${LABEL#prefix}"',
    'launchctl bootout "gui/501/$(cat label.txt)"',
    'launchctl bootout "gui/501/`cat label.txt`"',
    'launchctl bootout "${DOMAIN}/${LABEL}"',
    'launchctl bootout "${DOMAIN}/"',
    'launchctl bootout "$TARGET"',
    'launchctl bootout "${TARGET:?}"',
    'launchctl bootout "${KIND}/501"',
    "launchctl bootout --wait gui/$UID/$LABEL",
    "/bin/launchctl bootout gui/${UID}/${LABEL}",
    "sudo launchctl bootout system/$LABEL",
    "echo com.example.foo | xargs -I{} launchctl bootout gui/501/{}",
    "echo gui/501/com.example.foo | xargs -I{} launchctl bootout {}",
    'launchctl bootout gui/501/{,com.example.foo}',
  ])("blocks unvalidated expansion in target/service label: %s", (cmd) => {
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason, cmd).toBeDefined();
  });
});

describe("guard-launchctl: dynamic/globbed subcommands and opaque xargs", () => {
  test.each([
    'SUB=bootout; launchctl "$SUB" gui/501',
    "launchctl ${SUB} gui/501",
    "launchctl $(echo bootout) gui/501",
    "launchctl `echo bootout` gui/501",
    "launchctl boot* gui/501",
    "launchctl [b]ootout gui/501",
    "launchctl bootou? gui/501",
    "launchctl {bootout,list} gui/501",
    "launchctl $'boo\\x74out' gui/501",
    "printf 'bootout\\n' | xargs -I{} launchctl {} gui/501",
    "printf 'bootout gui/501\\n' | xargs sh -c 'launchctl $1' _",
    "printf 'bootout gui/501\\n' | xargs sh -c 'launchctl \"$@\"' _",
    "sudo /bin/launchctl \"$SUB\" gui/501",
  ])("blocks dynamic or globbed launchctl subcommand: %s", (cmd) => {
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason, cmd).toBeDefined();
    expect(reason, cmd).toContain("Pass the `launchctl` subcommand literally");
  });

  test.each([
    "printf 'launchctl bootout gui/501\\n' | xargs -I{} sh -c '{}'",
    "printf 'launchctl bootout gui/501\\n' | xargs sh -c",
    "printf 'launchctl bootout gui/501\\n' | xargs sudo",
    "printf 'launchctl bootout gui/501\\n' | xargs eval",
    "printf 'host launchctl bootout gui/501\\n' | xargs ssh",
    "printf '; launchctl bootout gui/501\\n' | xargs ssh host true",
  ])("blocks opaque xargs mentioning launchctl: %s", (cmd) => {
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason, cmd).toBeDefined();
    expect(reason, cmd).toContain("opaque command");
  });
});

describe("guard-launchctl: mismatched nested heredoc delimiters", () => {
  test("blocks outer EOF closing inner PLIST heredoc before literal launchctl bootout", () => {
    const cmd = [
      "ssh deploy@remote-host 'bash -s' <<'EOF'",
      'LABEL="com.example.foo"',
      'PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"',
      'cat > "$PLIST" <<PLIST',
      '<?xml version="1.0"?>',
      "<plist version=\"1.0\"><dict></dict></plist>",
      "EOF",
      'launchctl bootout "gui/501/com.example.foo"',
      "PLIST",
      "EOF",
    ].join("\n");
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("mismatched nested heredoc delimiters");
    expect(reason).toContain("<<EOF");
    expect(reason).toContain("<<PLIST");
  });

  test("blocks exact incident shape (unvalidated expansion + mismatched nested heredoc)", () => {
    const cmd = [
      "ssh deploy@remote-host 'bash -s' <<'EOF'",
      'UID_NUM="$(id -u)"',
      'LABEL="com.example.foo"',
      'PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"',
      'cat > "$PLIST" <<PLIST',
      "<plist/>",
      "EOF",
      'launchctl bootout "gui/${UID_NUM}/${LABEL}"',
      "PLIST",
      "EOF",
    ].join("\n");
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("mismatched nested heredoc delimiters");
  });

  test("blocks same delimiter reused for outer and inner heredoc exposing launchctl bootout", () => {
    const cmd = [
      "ssh deploy@remote-host 'bash -s' <<'EOF'",
      'cat > "$PLIST" <<\'EOF\'',
      "<plist/>",
      "EOF",
      "launchctl bootout gui/501/com.example.foo",
      "EOF",
    ].join("\n");
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("mismatched nested heredoc delimiters");
  });

  test("blocks mismatched nested heredoc exposing plist-scoped launchctl bootout", () => {
    const cmd = [
      "bash -s <<'OUTER'",
      "cat > /tmp/foo.plist <<'INNER'",
      "<plist/>",
      "OUTER",
      "launchctl bootout gui/501 /tmp/foo.plist",
      "INNER",
      "OUTER",
    ].join("\n");
    const reason = findLaunchctlViolation(cmd, "/tmp");
    expect(reason).toBeDefined();
    expect(reason).toContain("mismatched nested heredoc delimiters");
  });

  test("blocks mismatched nested heredoc inside sh -c and deeper nesting", () => {
    const insideSh = [
      "sh -c '",
      "bash -s <<EOF",
      "cat > /tmp/a <<PLIST",
      "hello",
      "EOF",
      "launchctl bootout gui/501/com.example.foo",
      "PLIST",
      "EOF",
      "'",
    ].join("\n");
    expect(findLaunchctlViolation(insideSh, "/tmp")).toContain("mismatched nested heredoc delimiters");

    const deeper = [
      "ssh deploy@remote-host 'bash -s' <<'A'",
      "bash -s <<'B'",
      "cat > /tmp/a <<'C'",
      "<plist/>",
      "B",
      "launchctl bootout gui/501/com.example.foo",
      "C",
      "B",
      "A",
    ].join("\n");
    expect(findLaunchctlViolation(deeper, "/tmp")).toContain("mismatched nested heredoc delimiters");
  });

  test("blocks mismatched nested heredoc inside sh -c --, bash -euo pipefail -c, and multiple fish -c scripts", () => {
    const payload = [
      "bash -s <<EOF",
      "cat > /tmp/a <<PLIST",
      "hello",
      "EOF",
      "launchctl bootout gui/501/com.example.foo",
      "PLIST",
      "EOF",
    ].join("\n");

    for (const cmd of [
      `sh -c -- '${payload}'`,
      `sh -c -e '${payload}'`,
      `bash -euo pipefail -c '${payload}'`,
      `zsh -oerrexit -c '${payload}'`,
      `fish -c 'echo ok' -c '${payload}'`,
      `fish -c 'echo ok' --init-command='${payload}'`,
    ]) {
      expect(findLaunchctlViolation(cmd, "/tmp"), cmd).toContain("mismatched nested heredoc delimiters");
    }

    // Arguments after `--` in fish are positional args to the earlier script, not inline scripts.
    expect(findLaunchctlViolation(`fish -c 'echo ok' -- -c '${payload}'`, "/tmp")).toBeUndefined();
    // Missing `-c` operand does not throw when shellScripts yields undefined.
    expect(findLaunchctlViolation("sh -c --; launchctl list", "/tmp")).toBeUndefined();
  });

  test("allows properly matched nested heredocs with safe launchctl bootout", () => {
    const cmd = [
      "ssh deploy@remote-host 'bash -s' <<'EOF'",
      'cat > "$PLIST" <<\'PLIST\'',
      '<?xml version="1.0"?>',
      "<plist version=\"1.0\"><dict></dict></plist>",
      "PLIST",
      'launchctl bootout "gui/$(id -u)/com.example.foo"',
      "EOF",
    ].join("\n");
    expect(findMismatchedHeredocViolation(cmd, "/tmp")).toBeUndefined();
    expect(findLaunchctlViolation(cmd, "/tmp")).toBeUndefined();
  });

  test("allows top-level plist heredoc followed by safe launchctl bootout", () => {
    const cmd = [
      "cat > /tmp/com.example.foo.plist <<'EOF'",
      '<?xml version="1.0"?>',
      "<plist version=\"1.0\"><dict></dict></plist>",
      "EOF",
      "launchctl bootout gui/501/com.example.foo",
    ].join("\n");
    expect(findLaunchctlViolation(cmd, "/tmp")).toBeUndefined();
  });

  test("does not falsely trigger on comments, quotes, arithmetic shifts, or echo after heredoc", () => {
    const commented = [
      "ssh deploy@remote-host 'bash -s' <<'EOF'",
      "# comment mentioning <<PLIST",
      'echo "literal <<PLIST"',
      "x=$((1 << 2))",
      "cat <<< 'hello'",
      "EOF",
      "launchctl bootout gui/501/com.example.foo",
    ].join("\n");
    expect(findLaunchctlViolation(commented, "/tmp")).toBeUndefined();

    const echoOnly = [
      "cat <<'EOF'",
      "cat <<PLIST",
      "EOF",
      "echo 'launchctl bootout gui/501/com.example.foo'",
    ].join("\n");
    expect(findLaunchctlViolation(echoOnly, "/tmp")).toBeUndefined();
  });
});

describe("guard-launchctl: allowed safe commands", () => {
  test.each([
    "launchctl bootout gui/501/com.example.foo",
    "launchctl bootout --wait gui/501/com.example.foo",
    "/bin/launchctl bootout gui/501/com.example.foo",
    "/bin/launchctl bootout --wait gui/501/com.example.foo",
    "sudo launchctl bootout system/com.example.daemon",
    "sudo /bin/launchctl bootout --wait system/com.example.daemon",
    "launchctl bootout user/501/com.example.agent",
    "launchctl bootout login/100021/com.example.agent",
    "launchctl bootout session/100021/com.example.agent",
    "launchctl bootout pid/1234/com.example.agent",
    'launchctl bootout "gui/$(id -u)/com.example.foo"',
    'launchctl bootout "gui/$(/usr/bin/id -u)/com.example.foo"',
    'launchctl bootout "gui/$UID/com.example.foo"',
    'launchctl bootout "gui/${UID}/com.example.foo"',
    'launchctl bootout "gui/${UID}/${LABEL:?}"',
    'launchctl bootout "gui/${UID}/${LABEL:?missing label}"',
    'launchctl bootout "gui/${UID}/${1:?missing label}"',
    'launchctl bootout "gui/501/${LABEL:-com.example.default}"',
    'launchctl bootout "gui/501/com.example.${SUFFIX}"',
    'launchctl bootout "${DOMAIN}/com.example.foo"',
    'launchctl bootout "${DOMAIN}/${LABEL:?}"',
    "launchctl bootout gui/501 /path/to/foo.plist",
    "launchctl bootout gui/501/ /path/to/foo.plist",
    "launchctl bootout --wait gui/501 /path/to/foo.plist",
    'launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.example.foo.plist',
    'launchctl bootout gui/501 "$HOME/Library/LaunchAgents/com.example.foo.plist"',
    "launchctl bootout system /Library/LaunchDaemons/com.example.daemon.plist",
    "launchctl bootout gui/501 /path/a.plist /path/b.plist",
    'launchctl bootout "$DOMAIN" /path/to/foo.plist',
    "launchctl print gui/501",
    "launchctl print gui/501/",
    "launchctl print system",
    "launchctl bootstrap gui/501 /path/to/foo.plist",
    "launchctl kickstart -k gui/501/com.example.foo",
    'launchctl kickstart -k "gui/$(id -u)/$LABEL"',
    "launchctl enable gui/501/com.example.foo",
    "launchctl disable gui/501/com.example.foo",
    "launchctl list",
    "launchctl help bootout",
    "launchctl bootout --help",
    "launchctl bootout -h",
    "printf 'gui/501\\n' | xargs launchctl print",
    "printf 'gui/501/com.example.foo\\n' | xargs -I{} launchctl kickstart -k {}",
    "printf 'com.example.foo\\n' | xargs sh -c 'launchctl print \"gui/501/$1\"' _",
    "echo 'launchctl bootout gui/501'",
    "rg 'launchctl bootout' agents/hooks",
    "git commit -m 'block launchctl bootout gui/501'",
  ])("allows safe command: %s", (cmd) => {
    expect(findLaunchctlViolation(cmd, "/tmp"), cmd).toBeUndefined();
  });
});

describe("guard-launchctl CLI entrypoint", () => {
  test("exits 2 with stderr reason on blocked command and 0 on allowed command", () => {
    const blockedBare = runHook("launchctl bootout gui/501/");
    expect(blockedBare.status).toBe(2);
    expect(blockedBare.stderr).toStartWith("Blocked by the guard-launchctl hook:");
    expect(blockedBare.stderr).toContain("gui/501/");

    const blockedVar = runHook('launchctl bootout "gui/${UID}/${LABEL}"');
    expect(blockedVar.status).toBe(2);
    expect(blockedVar.stderr).toStartWith("Blocked by the guard-launchctl hook:");
    expect(blockedVar.stderr).toContain("${LABEL}");

    const blockedDynamicSub = runHook('SUB=bootout; launchctl "$SUB" gui/501');
    expect(blockedDynamicSub.status).toBe(2);
    expect(blockedDynamicSub.stderr).toStartWith("Blocked by the guard-launchctl hook:");
    expect(blockedDynamicSub.stderr).toContain("Pass the `launchctl` subcommand literally");

    const blockedOpaque = runHook("printf 'launchctl bootout gui/501\\n' | xargs -I{} sh -c '{}'");
    expect(blockedOpaque.status).toBe(2);
    expect(blockedOpaque.stderr).toStartWith("Blocked by the guard-launchctl hook:");
    expect(blockedOpaque.stderr).toContain("opaque command");

    const allowedService = runHook("launchctl bootout --wait gui/501/com.example.foo");
    expect(allowedService.status).toBe(0);
    expect(allowedService.stderr).toBe("");

    const allowedPlist = runHook("launchctl bootout gui/501 /path/to/foo.plist");
    expect(allowedPlist.status).toBe(0);
    expect(allowedPlist.stderr).toBe("");
  });
});
