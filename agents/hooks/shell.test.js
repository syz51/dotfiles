import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { formatPrintf, ghSubcommands, gitAlias, gitGlobalOptions, GLOB, globMatches, parseScript, substitution, visitCommands } from "./shell.js";

/** Every command `source` runs, with the directory it runs in. */
function commands(source, cwd = "/repo") {
  const seen = [];
  visitCommands(source, cwd, (words, dir) => {
    seen.push([words.join(" "), dir]);
  });
  return seen;
}

test("parseScript splits operators, drops redirections, and keeps shell inputs", () => {
  const { commands: parsed } = parseScript('a \'b c\' && d >out 2>&1; e | f <<< "x" && echo "$(g h)"');
  expect(parsed.map((command) => command.argv)).toEqual([["a", "b c"], ["d"], ["e"], ["f"], ["echo", "$(g h)"]]);
  expect(parsed.map((command) => command.next)).toEqual(["&&", ";", "|", "&&", undefined]);
  expect(parsed[3].inputs).toEqual(["x"]);
  expect(parsed[4].substitutions).toEqual(["g h"]);
});

test("parseScript keeps an unquoted substitution in its word, with the words after it", () => {
  const { commands: parsed } = parseScript("a x$(b \")\" 'c)' $(d)) `e f` g; h");
  expect(parsed.map((command) => command.argv)).toEqual([["a", "x$(b \")\" 'c)' $(d))", "`e f`", "g"], ["h"]]);
  expect(parsed[0].substitutions).toEqual(["b \")\" 'c)' $(d)", "e f"]);
});

test("a case pattern's ) does not close a substitution", () => {
  const { commands: parsed } = parseScript("a $(case x in (y) b;; x) c;; esac) d");
  expect(parsed.map((command) => command.argv)).toEqual([["a", "$(case x in (y) b;; x) c;; esac)", "d"]]);
  expect(parsed[0].substitutions).toEqual(["case x in (y) b;; x) c;; esac"]);
});

test("an unquoted heredoc runs its substitutions; a quoted one does not", () => {
  expect(parseScript("cat <<EOF\n$(a) `b`\nEOF").commands[0].substitutions).toEqual(["a", "b"]);
  expect(parseScript("cat <<'EOF'\n$(a)\nEOF").commands[0].substitutions).toEqual([]);
});

test("a substitution in a redirection after ) belongs to the subshell, which stays in its pipeline", () => {
  const { commands: parsed } = parseScript("(a) 2>$(b) | c");
  expect(parsed.map(({ argv, substitutions, next }) => [argv.join(" "), substitutions, next])).toEqual([["a", ["b"], "|"], ["c", [], undefined]]);
});

test("text a substitution prints, echoed into a shell, runs", () => {
  const ran = (source) => commands(source).map(([words]) => words);
  expect(ran("echo $(echo make a) | sh")).toContain("make a");
  expect(ran("echo `printf 'make b'` | sh")).toContain("make b");
  expect(ran("printf '%s\\n' 'make c' | sh")).toContain("make c");
  expect(ran("echo $(echo make d) | grep make")).not.toContain("make d");
});

test("substitutions run in the directory of the command they belong to", () => {
  expect(commands("cd sub && make $(pwd) all")).toEqual([["pwd", "/repo/sub"], ["make $(pwd) all", "/repo/sub"]]);
  expect(commands("out=`make`; cd x; ls")).toEqual([["make", "/repo"], ["ls", "/repo/x"]]);
  expect(commands("x=$(cd sub && make); ls")).toEqual([["make", "/repo/sub"], ["ls", "/repo"]]);
});

test("parseScript counts subshells, and the operator after `)` ends the command it closed", () => {
  const { commands: parsed } = parseScript("(cd x; (a)) | b; f() { c; }");
  expect(parsed.map(({ argv, opens, closes, next }) => [argv.join(" "), opens, closes, next])).toEqual([
    ["cd x", 1, 0, ";"], ["a", 1, 2, "|"], ["b", 0, 0, ";"], ["f", 0, 0, "("], ["{ c", 0, 0, ";"], ["}", 0, 0, undefined],
  ]);
});

test("the bodies of `function NAME { … }` and `function NAME() { … }` are visited (dotfiles-153)", () => {
  for (const source of ["function f { make; }; f", "function f() { make; }; f", "function f () { make; }; f",
    "function f g { make; }; g", "function { make; }", "if true; then function f { make; }; fi", "function f\n{ make; }"]) {
    expect(commands(source).map(([command]) => command)).toContain("make");
  }
  expect(parseScript("function f { a; }").commands.map(({ argv }) => argv.join(" "))).toEqual(["{ a", "}"]);
  // An argument named function defines nothing.
  expect(commands("echo function { a; }")).toEqual([["echo function { a", "/repo"]]);
});

test("cd changes the directory of later commands, and ~ is the home folder", () => {
  expect(commands("cd sub && make; cd ~ && ls")).toEqual([["make", "/repo/sub"], ["ls", homedir()]]);
  expect(commands("cd $X && make")).toEqual([["make", undefined]]);
});

test("wrappers are skipped, reading options as getopt does", () => {
  expect(commands("sudo -iu me make")).toEqual([["make", "/repo"]]);
  expect(commands("sudo -u me -E make")).toEqual([["make", "/repo"]]);
  // The first letter that takes a value takes the rest of the word, whatever it ends in.
  expect(commands("sudo -uubuntu make")).toEqual([["make", "/repo"]]);
  expect(commands("sudo -uhugh make")).toEqual([["make", "/repo"]]);
  // the input fills in the word that holds the replace string
  expect(commands("xargs -IFILE make FILE")).toEqual([["make ${xargs}", "/repo"]]);
  expect(commands("env -uTMP make")).toEqual([["make", "/repo"]]);
  expect(commands("timeout --signal=KILL 5 make")).toEqual([["make", "/repo"]]);
  expect(commands("sudo -- make")).toEqual([["make", "/repo"]]);
  expect(commands("env - make")).toEqual([["make", "/repo"]]);
  expect(commands("env -C sub FOO=1 make")).toEqual([["make", "/repo/sub"]]);
  expect(commands("env -Csub make")).toEqual([["make", "/repo/sub"]]);
  expect(commands("sudo -D sub make")).toEqual([["make", "/repo/sub"]]);
  expect(commands("sudo -u me --chdir /tmp make")).toEqual([["make", "/tmp"]]);
  expect(commands("sudo --chdir=sub make")).toEqual([["make", "/repo/sub"]]);
  expect(commands("env -S 'make all'")).toEqual([["make all", "/repo"]]);
  expect(commands("env -Smake")).toEqual([["make", "/repo"]]);
  expect(commands("env -ua make")).toEqual([["make", "/repo"]]);
  expect(commands("env -Pa make")).toEqual([["make", "/repo"]]);
  expect(commands("env -Ca make")).toEqual([["make", "/repo/a"]]);
  expect(commands("env -aa make")).toEqual([["make", "/repo"]]);
  expect(commands("env -a -u make")).toEqual([["make", "/repo"]]);
  expect(commands("env -ia -u make")).toEqual([["make", "/repo"]]);
  expect(commands("env --argv0 -u make")).toEqual([["make", "/repo"]]);
  expect(commands("env --argv0=x make")).toEqual([["make", "/repo"]]);
  expect(commands("sudo --user root --group wheel --prompt -u make")).toEqual([["make", "/repo"]]);
  expect(commands("sudo --host h --close-from 3 --chroot /tmp --command-timeout 10 --other-user root --role r --type t make")).toEqual([["make", "/repo"]]);
  expect(commands("sudo -r r -t t make")).toEqual([["make", "/repo"]]);
  expect(commands("nice --adjustment 10 make")).toEqual([["make", "/repo"]]);
  expect(commands("nice --adjustment -n make")).toEqual([["make", "/repo"]]);
  expect(commands("stdbuf --input 0 --output -i --error 0 make")).toEqual([["make", "/repo"]]);
  expect(commands("time --format -o --output /tmp/t make")).toEqual([["make", "/repo"]]);
  expect(commands("coproc job { make; }")).toEqual([["make", "/repo"]]);
});

test("env -S puts its words before the words after it, as one command", () => {
  expect(commands("env -S 'a b' c")).toEqual([["a b c", "/repo"]]);
  expect(commands("env -S 'gh pr' merge 12 -R o/r --admin")).toEqual([["gh pr merge 12 -R o/r --admin", "/repo"]]);
  expect(commands("env -S 'gh pr merge 12 -R good/repo' -R other/repo")).toEqual([["gh pr merge 12 -R good/repo -R other/repo", "/repo"]]);
  // env parses the split words again as its options; options after the string are the command's
  expect(commands("env -S '-C sub make all' x")).toEqual([["make all x", "/repo/sub"]]);
  expect(commands("env -S 'make' -C sub")).toEqual([["make -C sub", "/repo"]]);
  expect(commands("env -C sub --split-string='make all' x")).toEqual([["make all x", "/repo/sub"]]);
  // env changes directory once, to its last -C, from the directory it started in
  expect(commands("env -C a -S '-C b make' x")).toEqual([["make x", "/repo/b"]]);
  expect(commands("env -C a -C b make")).toEqual([["make", "/repo/b"]]);
  expect(commands("env -C a env -C b make")).toEqual([["make", "/repo/a/b"]]);
  expect(commands("env -iS'FOO=1 make' x")).toEqual([["make x", "/repo"]]);
  // env's own quoting, escapes and comments, not the shell's: a `;` is a word
  const words = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (argv) => { seen.push(argv); });
    return seen;
  };
  expect(words(`env -S "a 'b c' \\"d e\\" f\\\\_g # h" i`)).toEqual([["a", "b c", "d e", "f", "g", "i"]]);
  expect(words(`env -S "'x\\\\'y' \\"p\\\\tq\\"" r`)).toEqual([["x'y", "p\tq", "r"]]);
  expect(words("env -S 'a;b' c")).toEqual([["a;b", "c"]]);
  expect(words("env -S 'a \\c b' c")).toEqual([["a", "c"]]);
});

test("find -exec runs its command with the words kept intact", () => {
  expect(commands("find . -name '*.c' -exec cc -c {} \\; -print")).toEqual([["cc -c {}", "/repo"], ["find . -name *.c -exec cc -c {} ; -print", "/repo"]]);
  expect(commands("find . -exec sh -c 'make \"$1\"' _ {} +").map(([words]) => words)).toContain("make $1");
  expect(commands("find . -ok make {} \\;")[0]).toEqual(["make {}", "/repo"]);
});

test("find -execdir and -okdir run in each match's directory, which is unknown here", () => {
  expect(commands("find /other -execdir make \\;")[0]).toEqual(["make", undefined]);
  expect(commands("find /other -okdir make {} +")[0]).toEqual(["make {}", undefined]);
});

test("find -exec/-execdir/-ok/-okdir only terminate on '+' when immediately preceded by '{}' (dotfiles-1142)", () => {
  // Bare '+' not preceded by '{}' is an argument to the wrapped command, not a terminator.
  expect(commands("find /tmp -maxdepth 0 -exec env -u + git checkout main \\;")).toContainEqual(["git checkout main", "/repo"]);
  expect(commands("find /tmp -maxdepth 0 -exec env -u + git checkout main {} +")).toContainEqual(["git checkout main {}", "/repo"]);
  expect(commands("find /tmp -maxdepth 0 -execdir env -u + git checkout main \\;")).toContainEqual(["git checkout main", undefined]);
  expect(commands("find /tmp -maxdepth 0 -ok env -u + git checkout main \\;")).toContainEqual(["git checkout main", "/repo"]);
  expect(commands("find /tmp -maxdepth 0 -okdir env -u + git checkout main \\;")).toContainEqual(["git checkout main", undefined]);

  // Embedded '{}', non-adjacent '{}', or leading '+' do not terminate on '+'.
  expect(commands("find . -exec env -u x{} -u + git checkout main \\;")).toContainEqual(["git checkout main", "/repo"]);
  expect(commands("find . -exec env -u {} -u + git checkout main \\;")).toContainEqual(["git checkout main", "/repo"]);
  expect(commands("find . -exec echo {}x + -exec git push -f \\;")[0]).toEqual(["echo {}x + -exec git push -f", "/repo"]);
  expect(commands("find . -exec + git checkout main \\;")[0]).toEqual(["+ git checkout main", "/repo"]);

  // Valid '{} +' terminates the action so subsequent primaries are still visited.
  expect(commands("find . -exec echo {} + -exec git checkout main \\;")).toEqual([
    ["echo {}", "/repo"],
    ["git checkout main", "/repo"],
    ["find . -exec echo {} + -exec git checkout main ;", "/repo"],
  ]);
  expect(commands("find . -exec {} + -exec make \\;")).toEqual([
    ["{}", "/repo"],
    ["make", "/repo"],
    ["find . -exec {} + -exec make ;", "/repo"],
  ]);

  // -ok/-okdir with '{} +' followed by ';' inspect both BSD's split at '{} +' and POSIX/GNU's span up to ';'.
  expect(commands("find . -ok echo {} + -exec git push -f \\;")).toContainEqual(["git push -f", "/repo"]);
  expect(commands("find . -ok eval echo {} + '; git push -f' \\;")).toContainEqual(["git push -f", "/repo"]);
  expect(commands("find . -okdir echo {} + -exec git push -f \\;")).toContainEqual(["git push -f", "/repo"]);
  expect(commands("find . -okdir eval echo {} + '; git push -f' \\;")).toContainEqual(["git push -f", undefined]);
  expect(commands("find . -ok echo {} +")).toEqual([
    ["echo {}", "/repo"],
    ["find . -ok echo {} +", "/repo"],
  ]);
});

test("fish runs its --command and --init-command scripts", () => {
  expect(commands("fish --command 'make a'")).toContainEqual(["make a", "/repo"]);
  expect(commands("fish --command='make b'")).toContainEqual(["make b", "/repo"]);
  expect(commands("fish -C 'make c' -c 'make d'").map(([words]) => words)).toEqual(["make c", "make d", "fish -C make c -c make d"]);
  expect(commands("fish --init-command=x <<< 'make e'")).toContainEqual(["make e", "/repo"]);
  // -C is noclobber, not a value, for other shells.
  expect(commands("bash -C <<< 'make f'")).toContainEqual(["make f", "/repo"]);
  expect(commands("fish --command make <<< 'make g'").map(([words]) => words)).not.toContain("make g");
});

test("POSIX -c options, combined -[oO] flags, and multiple fish -c scripts are parsed (dotfiles-1144)", () => {
  const ran = (source) => commands(source).map(([words]) => words);

  // POSIX -c selects the first operand after all options and `--`/`-`.
  expect(ran("sh -c -- 'make a'")).toContain("make a");
  expect(ran("sh -c - 'make a'")).toContain("make a");
  expect(ran("sh -c -e 'make a'")).toContain("make a");
  expect(ran("sh -c +e 'make a'")).toContain("make a");
  expect(ran("sh -ce -- 'make a'")).toContain("make a");
  expect(ran("sh -c -o errexit 'make a'")).toContain("make a");
  expect(ran("sh -co errexit 'make a'")).toContain("make a");
  expect(ran("bash -oc errexit 'make a'")).toContain("make a");
  expect(ran("sh +c 'make a'")).toContain("make a");
  expect(ran("sh -c -c 'make a'")).toContain("make a");
  expect(ran("sh -c -- '-e; make a'")).toContain("make a");

  // `--` or `-` before `-c` ends options, so `-c` is a script filename rather than inline command mode.
  expect(ran("sh -- -c 'make a'")).not.toContain("make a");
  expect(ran("sh - -c 'make a'")).not.toContain("make a");

  // Combined -[A-Za-z]*[oO] / +[A-Za-z]*[oO] flags consume option values before `-c` or stdin.
  expect(ran("bash -euo pipefail -c 'make a'")).toContain("make a");
  expect(ran("bash +euo pipefail -c 'make a'")).toContain("make a");
  expect(ran("bash -eO extglob -c 'make a'")).toContain("make a");
  expect(ran("bash -oO pipefail extglob -c 'make a'")).toContain("make a");
  expect(ran("bash --rcfile /dev/null -c 'make a'")).toContain("make a");
  expect(ran("bash --init-file /dev/null -c 'make a'")).toContain("make a");
  expect(ran("bash -euo pipefail <<< 'make a'")).toContain("make a");
  expect(ran("echo 'make a' | bash -euo pipefail")).toContain("make a");
  expect(ran("bash -euo pipefail script.sh <<< 'make a'")).not.toContain("make a");
  expect(ran("bash -- -s <<< 'make a'")).not.toContain("make a");
  expect(ran("bash - script.sh <<< 'make a'")).not.toContain("make a");
  expect(ran("bash -- <<< 'make a'")).toContain("make a");
  expect(ran("bash - <<< 'make a'")).toContain("make a");
  expect(ran("dash -c -s 'make a' <<< 'make b'")).toEqual(expect.arrayContaining(["make a", "make b"]));

  // zsh/ksh parse `-o` getopt-style (attached `-o<name>` does not consume the next word or trigger `-c`/`-s`),
  // and `-O` does not consume a separate value in zsh.
  expect(ran("zsh -oerrexit -c 'make a'")).toContain("make a");
  expect(ran("zsh +oerrexit -c 'make a'")).toContain("make a");
  expect(ran("zsh -onoclobber -c 'make a'")).toContain("make a");
  expect(ran("zsh -eoerrexit -c 'make a'")).toContain("make a");
  expect(ran("zsh -euo pipefail -c 'make a'")).toContain("make a");
  expect(ran("zsh -O -c 'make a'")).toContain("make a");
  expect(ran("zsh -onoclobber script.zsh")).not.toContain("script.zsh");
  expect(ran("zsh -onoshortloops script.zsh <<< 'make a'")).not.toContain("make a");
  expect(ran("ksh -oerrexit -c 'make a'")).toContain("make a");

  // fish collects all -c/-C/--command/--init-command scripts, skips value-taking flags, and stops at `--`.
  expect(ran("fish -c 'echo ok' -c 'make a'")).toEqual(["echo ok", "make a", "fish -c echo ok -c make a"]);
  expect(ran("fish --command 'make a' --command='make b' -C 'make c' --init-command 'make d'")).toEqual(
    expect.arrayContaining(["make a", "make b", "make c", "make d"]),
  );
  expect(ran("fish -Nc 'make a' -c'make b'")).toEqual(expect.arrayContaining(["make a", "make b"]));
  expect(ran("fish -d parse -o /tmp/log -p /tmp/prof -f qmark-noglob -c 'make a'")).toContain("make a");
  expect(ran("fish -c 'make a' -- -c 'make b'")).toContain("make a");
  expect(ran("fish -c 'make a' -- -c 'make b'")).not.toContain("make b");
  expect(ran("fish -d parse <<< 'make a'")).toContain("make a");
  expect(ran("fish - <<< 'make a'")).toContain("make a");
  expect(ran("fish script.fish -c 'make a'")).not.toContain("make a");

  // Opaque xargs detection still triggers when script argument is missing or filled via -I after options/--.
  const opaque = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, _dir, flags) => {
      if (flags.opaque) seen.push(words.join(" "));
    });
    return seen;
  };
  for (const wrapper of ["sh -c --", "sh -c -e", "bash -euo pipefail -c", "sh -co errexit", "fish -c", "fish -c 'echo ok' -c"]) {
    expect(opaque(`echo 'make' | xargs ${wrapper}`), wrapper).toHaveLength(1);
  }
  expect(opaque("echo x | xargs -I{} sh -c -- 'make {}'")).toHaveLength(1);
  expect(opaque("echo x | xargs -I{} fish -c 'echo ok' -c 'make {}'")).toHaveLength(1);
});

test("text printed into a shell runs, and text printed anywhere else does not", () => {
  expect(commands("echo 'make all' | sh").map(([words]) => words)).toEqual(["make all", "echo make all", "sh"]);
  expect(commands("echo 'make all' | grep make").map(([words]) => words)).toEqual(["echo make all", "grep make"]);
});

test("text printed inside a group or subshell piped into a shell runs", () => {
  const ran = (source) => commands(source).map(([words]) => words);
  expect(ran("{ echo 'make a'; } | sh")).toContain("make a");
  expect(ran("(echo 'make b') | sh")).toContain("make b");
  expect(ran("(echo 'make c'; echo 'make d';) | bash")).toEqual(expect.arrayContaining(["make c", "make d"]));
  expect(ran("{ cd x; { echo 'make e'; }; } | sh")).toContain("make e");
  expect(ran("(echo 'make f') | grep make; echo 'make g'; sh")).not.toContain("make f");
  expect(ran("(echo 'make f') | grep make; echo 'make g'; sh")).not.toContain("make g");
});

test("ssh runs its command remotely, in an unknown directory", () => {
  expect(commands("ssh -p 22 -o BatchMode=yes host 'cd app && make'")).toEqual([["make", undefined]]);
  expect(commands("ssh -tt host make test")).toEqual([["make test", undefined]]);
  expect(commands("ssh host <<'EOF'\nmake\nEOF")).toEqual([["make", undefined]]);
  expect(commands("ssh host")).toEqual([]);
});

test("a directory a remote script names stays unknown here", () => {
  const visits = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, dir, { remote }) => {
      seen.push([words.join(" "), dir, remote]);
    });
    return seen;
  };
  expect(visits("ssh host 'cd /abs && make'")).toEqual([["make", undefined, true]]);
  expect(visits("ssh host 'cd ~/app; pushd /abs; make'")).toEqual([["make", undefined, true]]);
  expect(visits("ssh host 'cd; make'")).toEqual([["make", undefined, true]]);
  expect(visits("ssh host sudo -D /abs make")).toEqual([["make", undefined, true]]);
  expect(visits("ssh host env -C /abs make")).toEqual([["make", undefined, true]]);
  expect(visits("ssh host 'sh -c \"cd /abs && make\"'")).toEqual([["make", undefined, true], ["sh -c cd /abs && make", undefined, true]]);
  expect(visits("ssh host bash -s <<'EOF'\ncd /abs\nmake\nEOF")).toEqual([["bash -s", undefined, true], ["make", undefined, true]]);
  // the local side still follows its directory changes
  expect(visits("cd /abs && ssh host make; make")).toEqual([["make", undefined, true], ["make", "/abs", false]]);
  expect(visits("env -C /abs ssh -o ProxyCommand='nc proxy' host make")).toEqual([["make", undefined, true], ["nc proxy", "/abs", false]]);
});

test("visit learns which commands run on the remote host over ssh", () => {
  const remote = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, _dir, { remote: onRemote }) => {
      seen.push([words.join(" "), onRemote]);
    });
    return seen;
  };
  expect(remote("ssh host 'make; bash -c \"make test\"'; make")).toEqual([["make", true], ["make test", true], ["bash -c make test", true], ["make", false]]);
  expect(remote("echo make | ssh host")).toEqual([["make", true], ["echo make", false]]);
  expect(remote("ssh -o ProxyCommand='nc proxy' host ls")).toEqual([["ls", true], ["nc proxy", false]]);
  expect(remote("echo $(ssh host cat x) | make")).toEqual([["cat x", true], ["echo $(ssh host cat x)", false], ["make", false]]);
  expect(remote("ssh a ssh b make")).toEqual([["make", true]]);
});

test("ssh reads options as getopt does, before and after the host", () => {
  expect(commands("ssh -lme host make")).toEqual([["make", undefined]]);
  expect(commands("ssh -lpi host make")).toEqual([["make", undefined]]);
  expect(commands("ssh -A -lme host make")).toEqual([["make", undefined]]);
  expect(commands("ssh host -t make")).toEqual([["make", undefined]]);
  expect(commands("ssh host -p 22 -o BatchMode=yes make")).toEqual([["make", undefined]]);
  expect(commands("ssh host -- make -t")).toEqual([["make -t", undefined]]);
  expect(commands("ssh -- host -t make")).toEqual([["-t make", undefined]]);
});

test("ssh feeds its input to a remote shell that reads standard input anywhere in its command", () => {
  expect(commands("ssh host 'cd app && bash -s' <<'EOF'\nmake\nEOF")).toContainEqual(["make", undefined]);
  expect(commands("ssh host 'cd app; exec bash' <<< make")).toContainEqual(["make", undefined]);
  expect(commands("echo make | ssh -lme host")).toContainEqual(["make", undefined]);
  expect(commands("ssh host 'cd app && ls' <<< make")).not.toContainEqual(["make", undefined]);
});

test("ssh options that run a command locally run it here", () => {
  expect(commands("ssh -o ProxyCommand='make proxy' host ls")).toEqual([["ls", undefined], ["make proxy", "/repo"]]);
  expect(commands("ssh -oProxyCommand=none host ls")).toEqual([["ls", undefined]]);
  expect(commands("ssh -o 'LocalCommand make local' -o PermitLocalCommand=yes host ls")).toContainEqual(["make local", "/repo"]);
  expect(commands("ssh host -o KnownHostsCommand='make known' ls")).toContainEqual(["make known", "/repo"]);
});

test("ssh -o RemoteCommand runs its command on the remote host", () => {
  expect(commands("ssh -o RemoteCommand='make test' host")).toEqual([["make test", undefined]]);
  expect(commands("ssh -o 'RemoteCommand make' -o ProxyCommand='nc proxy' host")).toEqual([["make", undefined], ["nc proxy", "/repo"]]);
  expect(commands("ssh -oRemoteCommand=none host")).toEqual([]);
  expect(commands("echo make | ssh -o RemoteCommand='bash -s' host")).toContainEqual(["make", undefined]);
});

test("sshpass runs ssh, past its options that take a value", () => {
  expect(commands("sshpass -p pw ssh host make")).toEqual([["make", undefined]]);
  expect(commands("sshpass -e ssh host make")).toEqual([["make", undefined]]);
  expect(commands("sshpass -f pass.txt -P assword ssh host make")).toEqual([["make", undefined]]);
});

test("ssh -n, -f and -N keep ssh from reading standard input", () => {
  for (const option of ["-n", "-f", "-N", "-nT"]) {
    expect(commands(`echo make | ssh ${option} host`)).not.toContainEqual(["make", undefined]);
    expect(commands(`ssh ${option} host bash -s <<< make`)).not.toContainEqual(["make", undefined]);
  }
  expect(commands("echo make | ssh host -n")).not.toContainEqual(["make", undefined]);
  expect(commands("echo make | ssh host")).toContainEqual(["make", undefined]);
});

test("a script nested too deeply returns tooDeep, or nothing by default", () => {
  let source = "make";
  for (let i = 0; i < 10; i++) source = `bash -c ${JSON.stringify(source)}`;
  const blockMake = (words) => (words[0] === "make" ? "blocked" : undefined);
  expect(visitCommands(source, "/repo", blockMake)).toBeUndefined();
  expect(visitCommands(source, "/repo", blockMake, "too deep")).toBe("too deep");
  expect(visitCommands("bash -c make", "/repo", blockMake)).toBe("blocked");
});

test("a cd in a subshell, a background job or a pipeline does not move later commands", () => {
  expect(commands("(cd x && make); ls")).toEqual([["make", "/repo/x"], ["ls", "/repo"]]);
  expect(commands("(cd x; (cd y; make); ls); pwd")).toEqual([["make", "/repo/x/y"], ["ls", "/repo/x"], ["pwd", "/repo"]]);
  expect(commands("cd x | cat; ls")).toEqual([["cat", "/repo"], ["ls", "/repo"]]);
  expect(commands("cd x & ls")).toEqual([["ls", "/repo"]]);
  expect(commands("cd x |& cat; ls")).toEqual([["cat", "/repo"], ["ls", "/repo"]]);
  expect(commands("(cd x) | cat; ls")).toEqual([["cat", "/repo"], ["ls", "/repo"]]);
});

test("a cd in a pipeline's last part moves later commands, as zsh runs that part in the current shell", () => {
  expect(commands("ls | cd x; make")).toEqual([["ls", "/repo"], ["make", "/repo/x"]]);
  expect(commands("ls | cat | cd x && make")).toEqual([["ls", "/repo"], ["cat", "/repo"], ["make", "/repo/x"]]);
  expect(commands("ls | { cd x; }; make")).toEqual([["ls", "/repo"], ["make", "/repo/x"]]);
  expect(commands("ls | pushd x; make")).toEqual([["ls", "/repo"], ["make", "/repo/x"]]);
  // a ( … ) subshell still ends its cd, and a background pipeline runs in a subshell
  expect(commands("ls | (cd x); make")).toEqual([["ls", "/repo"], ["make", "/repo"]]);
  expect(commands("ls | cd x & make")).toEqual([["ls", "/repo"], ["make", "/repo"]]);
});

test("a { …; } group that a | or & follows runs in a subshell; one at a pipeline's end does not", () => {
  expect(commands("{ cd x; } | cat; make")).toEqual([["cat", "/repo"], ["make", "/repo"]]);
  expect(commands("{ cd x; make; } & ls")).toEqual([["make", "/repo/x"], ["ls", "/repo"]]);
  expect(commands("{ cd x; }; make")).toEqual([["make", "/repo/x"]]);
  expect(commands("cat | { cd x; }; make")).toEqual([["cat", "/repo"], ["make", "/repo/x"]]);
  // bash/POSIX background the entire &&/|| list while zsh backgrounds only the final pipeline,
  // so later commands see both pre-list and post-cd directory candidates
  const seen = [];
  visitCommands("cd x && true & make", "/repo", (words, dir, { dirs }) => {
    seen.push([words.join(" "), dir, dirs]);
  });
  expect(seen).toEqual([
    ["true", "/repo/x", undefined],
    ["make", undefined, ["/repo", "/repo/x"]],
  ]);
});

test("popd in a background job or an earlier pipeline part leaves the directory known", () => {
  expect(commands("popd | cat; make")).toEqual([["cat", "/repo"], ["make", "/repo"]]);
  expect(commands("popd & make")).toEqual([["make", "/repo"]]);
  expect(commands("popd; make")).toEqual([["make", undefined]]);
  expect(commands("ls | popd; make")).toEqual([["ls", "/repo"], ["make", undefined]]);
});

test("a substitution runs where its command starts, also in a piped ( … ) subshell", () => {
  expect(commands("(cd x; echo \"$(make)\") | cat")).toEqual([["make", "/repo/x"], ["echo $(make)", "/repo/x"], ["cat", "/repo"]]);
  expect(commands("(cd x; y=$(make)) | cat; ls")).toEqual([["make", "/repo/x"], ["cat", "/repo"], ["ls", "/repo"]]);
});

test("the ) that ends a case pattern does not end a subshell", () => {
  // the pattern's words are dropped; `case a in` and `esac` reach the visitor as words.
  // A non-wildcard case arm preserves the pre-case dir alongside the arm's cd target; a wildcard `*)`
  // arm (or a case with no dir changes) keeps a single known dir.
  expect(commands("(case a in *) cd x;; esac; make); ls")).toEqual(
    [["case a in", "/repo"], ["esac", "/repo/x"], ["make", "/repo/x"], ["ls", "/repo"]]);
  expect(commands("(case a in a) cd x;; esac; make); ls")).toEqual(
    [["case a in", "/repo"], ["esac", undefined], ["make", undefined], ["ls", "/repo"]]);
  expect(commands("(cd x; case a in (a|b) true;; *) ls;; esac; make); pwd")).toEqual(
    [["case a in", "/repo/x"], ["true", "/repo/x"], ["ls", "/repo/x"], ["esac", "/repo/x"], ["make", "/repo/x"], ["pwd", "/repo"]]);
  expect(commands("case a in\n  *) cd x ;;\nesac\nmake")).toEqual([["case a in", "/repo"], ["esac", "/repo/x"], ["make", "/repo/x"]]);
  expect(commands("(case a in *) cd x;; esac); ls")).toEqual([["case a in", "/repo"], ["esac", "/repo/x"], ["ls", "/repo"]]);
  expect(commands("case a in a|*) cd x;; esac; ls")).toEqual([["case a in", "/repo"], ["esac", "/repo/x"], ["ls", "/repo/x"]]);
  // a subshell inside a case item still ends with its )
  expect(commands("case a in a) (cd x); make;; esac")).toEqual([["case a in", "/repo"], ["make", "/repo"], ["esac", "/repo"]]);
});

test("zsh's noglob and nocorrect run the command after them", () => {
  expect(commands("noglob nocorrect make")).toEqual([["make", "/repo"]]);
});

test("visit learns that xargs appends arguments", () => {
  const seen = [];
  visitCommands("echo 1 | xargs make; make", "/repo", (words, dir, { appended }) => {
    seen.push([words.join(" "), appended]);
  });
  expect(seen).toEqual([["echo 1", false], ["make", true], ["make", false]]);
});

test("visit learns that xargs appends arguments to what ssh, watch and env -S run", () => {
  const appended = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, dir, { appended: adds, opaque, remote }) => {
      if (!opaque) seen.push([words.join(" "), adds, remote]);
    });
    return seen;
  };
  const merge = (remote) => [["echo 1", false, false], ["gh pr merge 12 -R o/r", true, remote]];
  expect(appended("echo 1 | xargs ssh host gh pr merge 12 -R o/r")).toEqual(merge(true));
  expect(appended("echo 1 | xargs ssh host 'gh pr merge 12 -R o/r'")).toEqual(merge(true));
  expect(appended("echo 1 | xargs nice ssh host gh pr merge 12 -R o/r")).toEqual(merge(true));
  expect(appended("echo 1 | xargs ssh -p 22 host -- gh pr merge 12 -R o/r")).toEqual(merge(true));
  expect(appended("echo 1 | xargs watch gh pr merge 12 -R o/r")).toEqual(merge(false));
  expect(appended("echo 1 | xargs env -S 'gh pr merge 12 -R o/r'")).toEqual(merge(false));
  // env -S puts its words first: ssh is an argument of gh, and so are the words xargs adds
  expect(appended("echo 1 | xargs env -S 'gh pr merge 12 -R o/r' ssh")).toEqual([["echo 1", false, false], ["gh pr merge 12 -R o/r ssh", true, false]]);
  // every command of the remote script and the scripts nested in it
  expect(appended("echo 1 | xargs ssh host 'git status; bash -c \"make\"'")).toEqual(
    [["echo 1", false, false], ["git status", true, true], ["make", true, true], ["bash -c make", true, true]]);
  // xargs sudo and xargs env keep it; ssh without xargs, and a local ProxyCommand, do not get it
  expect(appended("echo 1 | xargs sudo gh pr merge 12")).toEqual([["echo 1", false, false], ["gh pr merge 12", true, false]]);
  expect(appended("echo 1 | xargs env gh pr merge 12")).toEqual([["echo 1", false, false], ["gh pr merge 12", true, false]]);
  expect(appended("ssh host gh pr merge 12")).toEqual([["gh pr merge 12", false, true]]);
  expect(appended("echo 1 | xargs ssh -o ProxyCommand='nc %h %p' host make")).toEqual(
    [["echo 1", false, false], ["make", true, true], ["nc %h %p", false, false]]);
});

test("visit reports a command that xargs supplies or parses again as opaque", () => {
  // The opaque visits of `source`, each as [words, dir, appended, remote].
  const opaque = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, dir, flags) => {
      if (flags.opaque) seen.push([words.join(" "), dir, flags.appended, flags.remote]);
    });
    return seen;
  };
  // 1: ssh and watch parse the added words again as a script
  expect(opaque("echo '; gh pr merge 12 -R o/r --admin' | xargs ssh host true")).toEqual([["xargs ssh host true", "/repo", true, false]]);
  expect(opaque("echo '; gh pr merge 12 -R o/r --admin' | xargs watch true")).toEqual([["xargs watch true", "/repo", true, false]]);
  // 2: ssh with no host or command, and options added after the host
  expect(opaque("echo 'host gh pr merge 12' | xargs ssh")).toEqual([["xargs ssh", "/repo", true, false]]);
  expect(opaque("echo 'host gh pr merge 12' | xargs ssh -p 22")).toEqual([["xargs ssh -p 22", "/repo", true, false]]);
  expect(opaque("echo '-oProxyCommand=gh\\ pr\\ merge\\ 12' | xargs ssh host")).toEqual([["xargs ssh host", "/repo", true, false]]);
  // 3: wrappers with no command, a second xargs, an empty env -S, and a shell's -c without its script
  for (const wrapper of ["sudo", "env", "nice", "xargs", "env -S ''", "env FOO=1", "bash -c", "sh -ec", "fish --command", "eval"]) {
    expect(opaque(`echo 'gh pr merge 12' | xargs ${wrapper}`)).toEqual([[`xargs ${wrapper}`.replace("''", ""), "/repo", true, false]]);
  }
  // an env -S string that is only a wrapper, and a remote shell's empty sudo
  expect(opaque("echo 'gh pr merge 12' | xargs env -S 'sudo -u me'")).toEqual([["xargs env -S sudo -u me", "/repo", true, false]]);
  // 4: xargs supplies gh's subcommand; the gh command is appended, and over ssh the whole ssh command is opaque
  expect(opaque("echo 'merge 12' | xargs gh pr")).toEqual([]);
  expect(opaque("echo 'merge 12' | xargs ssh host gh pr")).toEqual([["xargs ssh host gh pr", "/repo", true, false]]);
  // 5: find runs an -exec the added words supply
  expect(opaque("echo '-exec gh pr merge 12 ;' | xargs find . -maxdepth 0")).toEqual([["xargs find . -maxdepth 0", "/repo", true, false]]);
  // 6: a piped reader joins the lines into one command
  expect(opaque("printf 'gh pr merge 12\\n--admin\\n' | xargs ssh host")).toEqual([["xargs ssh host", "/repo", true, false]]);
  // inside a remote script, an opaque command runs on that host
  expect(opaque("ssh host 'echo x | xargs sudo'")).toEqual([["xargs sudo", undefined, true, true]]);
  // -I puts the input in a shell's script, an env -S script or the command name
  expect(opaque("echo x | xargs -I{} sh -c 'git push origin {}'")).toEqual([["xargs -I{} sh -c git push origin {}", "/repo", true, false]]);
  expect(opaque("echo x | xargs -I % env -S 'gh %'")).toEqual([["xargs -I % env -S gh %", "/repo", true, false]]);
  expect(opaque("echo gh | xargs --replace={} {} pr merge 12")).toEqual([["xargs --replace={} {} pr merge 12", "/repo", true, false]]);
  expect(opaque("echo x | xargs -i sh -c '{}'")).toEqual([["xargs -i sh -c {}", "/repo", true, false]]);
  // 7: a push that xargs adds to is appended, not opaque
  expect(opaque("echo --force | xargs git push origin main")).toEqual([]);
  // benign forms, xargs alone (it runs echo), a shell with its script, and the same commands without xargs
  for (const source of ["git ls-files | xargs grep foo", "ls | xargs -n1 basename", "find . -name x | xargs rm -f", "echo a | xargs",
    "ls | xargs sh -c 'wc -l \"$@\"' _", "find . -name x | xargs -I{} rm -f {}", "ssh host true", "sudo", "watch true", "find . -exec rm {} ;", "env -S 'gh pr view' 12"]) {
    expect(opaque(source)).toEqual([]);
  }
});

test("ghSubcommands skips options and reports -R and others before the subcommand", () => {
  expect(ghSubcommands(["gh", "pr", "merge", "12"], 2)).toEqual({ path: ["pr", "merge"], next: 3, repo: undefined, other: undefined });
  expect(ghSubcommands(["gh", "-R", "o/r", "pr", "--repo=a/b", "merge", "-R", "x/y"], 2)).toEqual({ path: ["pr", "merge"], next: 6, repo: "a/b", other: undefined });
  expect(ghSubcommands(["gh", "-Ro/r", "pr", "merge"], 2).repo).toBe("o/r");
  expect(ghSubcommands(["gh", "-b", "x", "pr", "merge"], 2)).toEqual({ path: ["x", "pr"], next: 4, repo: undefined, other: "-b" });
});

test("gitGlobalOptions reads the directory, the settings in order, another repository and the subcommand", () => {
  const words = ["git", "-C", "sub", "-c", "Alias.P=push", "--config-env", "core.pager=PAGER", "--config-env=user.name=NAME", "-p", "push", "-c", "x=y"];
  expect(gitGlobalOptions(words, "/repo")).toEqual({
    dir: "/repo/sub",
    settings: [
      { option: "-c", setting: "Alias.P=push", key: "alias.p", value: "push" },
      { option: "--config-env", setting: "core.pager=PAGER", key: "core.pager", value: "PAGER" },
      { option: "--config-env", setting: "user.name=NAME", key: "user.name", value: "NAME" },
    ],
    otherRepo: false,
    index: 9,
  });
  expect(gitGlobalOptions(["git", "--work-tree=.", "-c", "flag", "status"], "/repo")).toMatchObject({
    otherRepo: true, settings: [{ key: "flag", value: undefined }], index: 4,
  });
  expect(gitGlobalOptions(["git", "--git-dir", ".git"], "/repo")).toMatchObject({ otherRepo: true, index: 3 });
  // -C as the last word changes nothing, and the subcommand index is past the end
  expect(gitGlobalOptions(["git", "-C"], "/repo")).toMatchObject({ dir: "/repo", index: 3 });
});

test("gitAlias follows -c aliases and reports those it cannot read", () => {
  const settings = (...words) => gitGlobalOptions(["git", ...words], "/repo").settings;
  expect(gitAlias(settings("-c", "alias.p=push --force"), "p")).toEqual({ words: ["push", "--force"] });
  expect(gitAlias(settings("-c", "alias.a=b x", "-c", "alias.b=push -f"), "a")).toEqual({ words: ["push", "-f", "x"] });
  expect(gitAlias(settings("-c", "alias.push=status"), "push")).toBeUndefined();
  expect(gitAlias(settings("-c", "alias.p=push"), "q")).toBeUndefined();
  expect(gitAlias(settings("-c", "alias.p=push"), undefined)).toBeUndefined();
  for (const words of [["--config-env", "alias.p=V"], ["-c", "alias.p=!sh"], ["-c", "alias.p"], ["-c", "alias.p= "],
    ["-c", "alias.p=-C x push"], ["-c", "alias.p='push'"], ["-c", "alias.p=$X"], ["-c", "alias.p=q", "-c", "alias.q=p"]]) {
    expect(gitAlias(settings(...words), "p")).toEqual({ unknown: words.at(-1) === "alias.q=p" ? "alias.p=q" : words[1] });
  }
});

test("a cd in eval, source or a non-last piped compound command marks the directory uncertain with candidates (dotfiles-306)", () => {
  const lastMake = (source, cwd = "/repo") => {
    let found;
    visitCommands(source, cwd, (words, dir, { dirs }) => {
      if (words[0] === "make") found = { dir, dirs };
    });
    return found;
  };
  // eval
  expect(lastMake("eval cd /other; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("eval 'cd sub'; make")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });
  expect(lastMake("eval -- cd /other; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("eval - cd /other; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("eval \"eval 'cd /other'\"; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("eval 'cd $X'; make")).toStrictEqual({ dir: undefined, dirs: ["/repo", undefined] });
  expect(lastMake("eval 'echo hi'; make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("eval '(cd /other)'; make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("eval 'cd /other' | cat; make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("true | eval 'cd /other'; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  // source and .
  expect(lastMake("source /dev/stdin <<< 'cd /other'; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake(". /dev/stdin <<< 'cd /other'; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("echo 'cd /other' | source /dev/stdin; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("source /dev/stdin < <(echo 'cd /other'); make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("source <(echo 'cd /other'); make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake(". <(printf 'cd /other\\n'); make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("source =(echo 'cd /other'); make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("source /dev/stdin <<< 'cd /other' | cat; make")).toEqual({ dir: "/repo", dirs: undefined });
  // non-last piped or backgrounded compound commands
  expect(lastMake("while read l; do cd /other; done < f | cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("time while read l; do cd /other; done | cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("until false; do cd /other; done | cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("for x in a b; do cd /other; done | cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("if true; then cd /other; fi | cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("case a in a) cd /other;; esac | cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("while read l; do cd /other; done |& cat; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("while read l; do cd /other; done & make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("while read l; do cd /other; done | make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("while read l; do echo hi; done | cat; make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("while read l; do (cd /other); done | cat; make")).toEqual({ dir: "/repo", dirs: undefined });
  // remote piped compound commands stay plain unknown without dirs
  expect(lastMake("ssh host 'while read l; do cd /other; done | cat; make'")).toEqual({ dir: undefined, dirs: undefined });
  // exhaustive case/if branches still collapse to the target dir; unmatched case, if without else, and loops keep pre-compound dir (dotfiles-1152, dotfiles-1158)
  expect(lastMake("while read l; do cd /other; done; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("echo a | while read l; do cd /other; done; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("for x in a; do cd /other; done; make")).toEqual({ dir: undefined, dirs: ["/repo", "/other"] });
  expect(lastMake("if true; then cd /other; fi; make")).toEqual({ dir: undefined, dirs: ["/other", "/repo"] });
  expect(lastMake("if true; then cd /other; else cd /other; fi; make")).toEqual({ dir: "/other", dirs: undefined });
  expect(lastMake("case a in *) cd /other;; esac; make")).toEqual({ dir: "/other", dirs: undefined });
  expect(lastMake("case a in a) cd /other;; esac; make")).toEqual({ dir: undefined, dirs: ["/other", "/repo"] });
  // relative cd and wrappers propagate across candidate dirs; absolute cd and plain cd $X reset
  expect(lastMake("eval cd /other; cd sub; make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/other/sub"] });
  expect(lastMake("eval cd /other; env -C sub make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/other/sub"] });
  expect(lastMake("eval cd /other; cd /abs; make")).toEqual({ dir: "/abs", dirs: undefined });
  expect(lastMake("cd $X; make")).toEqual({ dir: undefined, dirs: undefined });
  // subshell still isolates uncertain state
  expect(lastMake("(eval cd /other); make")).toEqual({ dir: "/repo", dirs: undefined });
});

test("( and ) inside ${...} do not open or close subshells or substitutions (dotfiles-308)", () => {
  const { commands: parsed } = parseScript("(echo ${x/)/y}; cd /tmp)");
  expect(parsed.map(({ argv, opens, closes, next }) => [argv, opens, closes, next])).toEqual([
    [["echo", "${x/)/y}"], 1, 0, ";"],
    [["cd", "/tmp"], 0, 1, undefined],
  ]);
  expect(commands("(echo ${line#*)}; cd /tmp); make")).toEqual([["echo ${line#*)}", "/repo"], ["make", "/repo"]]);
  expect(commands("(cd /tmp; echo ${x/(/y}); make")).toEqual([["echo ${x/(/y}", "/tmp"], ["make", "/repo"]]);
  // nested ${...}, quotes and escaped } inside ${...}
  expect(commands("(echo ${a:-${b/)/c}}; cd /tmp); make")).toEqual([["echo ${a:-${b/)/c}}", "/repo"], ["make", "/repo"]]);
  expect(commands("(echo ${x/\\})/y}; cd /tmp); make")).toEqual([["echo ${x/\\})/y}", "/repo"], ["make", "/repo"]]);
  expect(commands("(echo ${a:-'x}y)'}; cd /tmp); make")).toEqual([["echo ${a:-'x}y)'}", "/repo"], ["make", "/repo"]]);
  expect(commands("(echo ${a:-$'x\\'}y)'}; cd /tmp); make")).toEqual([["echo ${a:-$'x\\'}y)'}", "/repo"], ["make", "/repo"]]);
  expect(commands('(echo "${a:-"x)y}"}"; cd /tmp); make')).toEqual([['echo ${a:-"x)y}"}', "/repo"], ["make", "/repo"]]);
  // inside double-quoted "${...}", single quotes and $' are literal (POSIX/zsh) and do not swallow } or $(...)
  expect(commands('echo "${x:-\'}"; make')).toEqual([["echo ${x:-'}", "/repo"], ["make", "/repo"]]);
  expect(commands('echo "${x:-$\'}"; make')).toEqual([["echo ${x:-$'}", "/repo"], ["make", "/repo"]]);
  expect(commands('echo "${x:-\'$(make q)\'}"')).toEqual([["make q", "/repo"], ["echo ${x:-'$(make q)'}", "/repo"]]);
  // substitutions inside ${...} and ${...}/backticks/nested double quotes inside $(...) are still visited
  expect(commands("echo ${x:-$(make a)}")).toEqual([["make a", "/repo"], ["echo ${x:-$(make a)}", "/repo"]]);
  expect(commands('echo "${x:-$(make b)}"')).toEqual([["make b", "/repo"], ["echo ${x:-$(make b)}", "/repo"]]);
  expect(commands("echo ${x:-`make c`}")).toEqual([["make c", "/repo"], ["echo ${x:-`make c`}", "/repo"]]);
  expect(commands("echo $(echo ${x/)/y}; make d)")).toEqual([["echo ${x/)/y}", "/repo"], ["make d", "/repo"], ["echo $(echo ${x/)/y}; make d)", "/repo"]]);
  expect(commands("echo $(echo `echo ')'`; make e)")).toEqual([["echo )", "/repo"], ["echo `echo ')'`", "/repo"], ["make e", "/repo"], ["echo $(echo `echo ')'`; make e)", "/repo"]]);
  expect(commands('echo $(echo "${x:-"a)b"}"; make f)')).toEqual([['echo ${x:-"a)b"}', "/repo"], ["make f", "/repo"], ['echo $(echo "${x:-"a)b"}"; make f)', "/repo"]]);
  expect(commands('echo $(echo "$(echo ")")"; make g)')).toEqual([["echo )", "/repo"], ["echo $(echo \")\")", "/repo"], ["make g", "/repo"], ['echo $(echo "$(echo ")")"; make g)', "/repo"]]);
});

test("ANSI-C $'...' handles \\' and \\\\ escapes without breaking later commands or quoting backticks (dotfiles-308)", () => {
  const { commands: parsed } = parseScript("echo $'a\\'b'; git push");
  expect(parsed.map(({ argv, next }) => [argv, next])).toEqual([
    [["echo", "a'b"], ";"],
    [["git", "push"], undefined],
  ]);
  expect(commands("echo $'\\''; make")).toEqual([["echo '", "/repo"], ["make", "/repo"]]);
  expect(commands("echo $'a\\\\'; make")).toEqual([["echo a\\", "/repo"], ["make", "/repo"]]);
  expect(commands("echo $'a\\\\\\'b'; make")).toEqual([["echo a\\'b", "/repo"], ["make", "/repo"]]);
  // backticks and $(...) after \' inside $'...' stay quoted text (board-feedback-1219)
  const quoted = parseScript("board add --body $'...T3 Code\\'s ... `gh pr merge` ... \\`gh pr merge\\` ... $(make)...'");
  expect(quoted.commands).toHaveLength(1);
  expect(quoted.commands[0].substitutions).toEqual([]);
  // $'...' inside $(...) does not close the substitution early, and decoded quotes reach sh -c / eval
  expect(commands("echo $(echo $'a\\')'; make)")).toEqual([["echo a')", "/repo"], ["make", "/repo"], ["echo $(echo $'a\\')'; make)", "/repo"]]);
  expect(commands("sh -c $'echo \\'\"\\'; make'").map(([cmd]) => cmd)).toContain("make");
  expect(commands("sh -c $'echo \\' #\\'; make'").map(([cmd]) => cmd)).toContain("make");
  expect(commands("sh -c $'echo \\'${\\'; make'").map(([cmd]) => cmd)).toContain("make");
  expect(commands("eval $'cd /other\\nmake'")).toContainEqual(["make", "/other"]);
});

test("visit reports topLevel, piped, and background execution context (dotfiles-756)", () => {
  const ctx = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, _dir, { topLevel, piped, background }) => {
      seen.push([words.join(" "), topLevel, piped, background]);
    });
    return seen;
  };
  // top-level sequential lists
  expect(ctx("a && b; c\nd")).toEqual([
    ["a", true, false, false],
    ["b", true, false, false],
    ["c", true, false, false],
    ["d", true, false, false],
  ]);
  // pipelines and backgrounded jobs
  expect(ctx("a | b && c")).toEqual([
    ["a", false, true, false],
    ["b", false, true, false],
    ["c", true, false, false],
  ]);
  expect(ctx("a & b")).toEqual([
    ["a", false, false, true],
    ["b", true, false, false],
  ]);
  expect(ctx("a && b & c")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("{ a; } & b")).toEqual([
    ["a", false, false, true],
    ["b", true, false, false],
  ]);
  expect(ctx("(a &) && b")).toEqual([
    ["a", false, false, true],
    ["b", true, false, false],
  ]);
  expect(ctx("coproc a; b")).toEqual([
    ["a", false, false, true],
    ["b", true, false, false],
  ]);
  expect(ctx("({ a; b; } &) && c")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("c && ({ a; b; } &)")).toEqual([
    ["c", true, false, false],
    ["a", false, false, true],
    ["b", false, false, true],
  ]);
  expect(ctx("((a; b) &) && c")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("({ a; } && b &) && c")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("(for i in 1; do a; done &) && c").find(([cmd]) => cmd === "a")).toEqual(["a", false, false, true]);
  expect(ctx("(for i in 1; do a; done &) && c").at(-1)).toEqual(["c", true, false, false]);
  expect(ctx("coproc { a; b; } && c")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("coproc (a; b) && c")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("coproc NAME (a; b) && c").filter(([cmd]) => cmd !== "NAME")).toEqual([
    ["a", false, false, true],
    ["b", false, false, true],
    ["c", true, false, false],
  ]);
  expect(ctx("c && { a & b; }")).toEqual([
    ["c", true, false, false],
    ["a", false, false, true],
    ["b", false, false, false],
  ]);
  expect(ctx("c && coproc { a; b; }")).toEqual([
    ["c", true, false, false],
    ["a", false, false, true],
    ["b", false, false, true],
  ]);
  // loops, functions, groups, subshells, conditionals, and nested scripts are not top-level
  for (const [source, target] of [
    ["for i in 1 2; do a; b; done", "a"],
    ["while true; do a; b; done", "a"],
    ["until false; do a; b; done", "a"],
    ["select x in 1 2; do a; b; done", "a"],
    ["repeat 2; do a; b; done", "a"],
    ["if true; then a; fi", "a"],
    ["case x in x) a;; esac", "a"],
    ["{ a; b; }", "a"],
    ["(a; b)", "a"],
    ["f() { a; b; }", "a"],
    ["function f { a; b; }", "a"],
    ["f() a; b", "a"],
    ["bash -c 'a && b'", "a"],
    ["x=$(a); b", "a"],
  ]) {
    const entry = ctx(source).find(([cmd]) => cmd === target);
    expect(entry, source).toEqual([target, false, false, false]);
  }
  // commands after a closed loop, function, or empty array assignment return to top-level
  expect(ctx("for i in 1; do a; done && b").at(-1)).toEqual(["b", true, false, false]);
  expect(ctx("f() { a; }; b").at(-1)).toEqual(["b", true, false, false]);
  expect(ctx("x=(); b").at(-1)).toEqual(["b", true, false, false]);
  // process substitutions <(...) and >(...) run concurrently over pipes (piped + background)
  expect(ctx("a > >(b)")).toEqual([
    ["b", false, true, true],
    ["a", true, false, false],
  ]);
  expect(ctx("a 2> >(b)")).toEqual([
    ["b", false, true, true],
    ["a", true, false, false],
  ]);
  expect(ctx("a < <(b)")).toEqual([
    ["b", false, true, true],
    ["a", true, false, false],
  ]);
  expect(ctx("a --file=<(b)")).toEqual([
    ["b", false, true, true],
    ["a --file=<(b)", true, false, false],
  ]);
  expect(ctx("echo hi > >(b) && c")).toEqual([
    ["b", false, true, true],
    ["echo hi", true, false, false],
    ["c", true, false, false],
  ]);
  expect(ctx("(a) > >(b) && c")).toEqual([
    ["b", false, true, true],
    ["a", false, false, false],
    ["c", true, false, false],
  ]);
  expect(ctx("> >(b) && c")).toEqual([
    ["b", false, true, true],
    ["c", true, false, false],
  ]);
  // zsh =(...) runs synchronously into a temporary file, so it is nested but not piped/background
  expect(ctx("a < =(b)")).toEqual([
    ["b", false, false, false],
    ["a", true, false, false],
  ]);
  // no-space zsh redirections to process substitutions (>>(...), >>>(...), >|>(...), <<(...))
  for (const source of ["a >>(b)", "a >>>(b)", "a >|>(b)", "a 2>>(b)", "a 2>|>(b)", "a <<(b)"]) {
    expect(ctx(source), source).toEqual([
      ["b", false, true, true],
      ["a", true, false, false],
    ]);
  }
  // quoted closing keywords do not close an enclosing loop, conditional, or brace group
  expect(ctx('for i in 1 2; do echo ok; "done"; a; b; done').find(([cmd]) => cmd === "a")).toEqual(["a", false, false, false]);
  expect(ctx('{ echo ok; "}"; a; b; }').find(([cmd]) => cmd === "a")).toEqual(["a", false, false, false]);
  expect(ctx('if true; then echo ok; "fi"; a; b; fi').find(([cmd]) => cmd === "a")).toEqual(["a", false, false, false]);
  expect(ctx('{ a; "}"; echo ok; } & c').find(([cmd]) => cmd === "a")).toEqual(["a", false, false, true]);
});

test("visit reports repeating wrappers (xargs, find -exec/-execdir/-ok/-okdir, watch) (dotfiles-879)", () => {
  const repeating = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, _dir, { repeating: rep, opaque }) => {
      if (!opaque) seen.push([words.join(" "), rep]);
    });
    return seen;
  };
  expect(repeating("printf '1\\n2\\n' | xargs -I{} sh -c 'make'")).toEqual([
    ["printf 1\\n2\\n", false],
    ["make", true],
    ["sh -c make", true],
  ]);
  expect(repeating("printf '1\\n2\\n' | xargs -I{} sh -c 'echo $(make)' _ {}")).toContainEqual(["make", true]);
  expect(repeating("xargs -a items sh <<< 'make'")).toContainEqual(["make", true]);
  expect(repeating("find . -maxdepth 1 -exec make \\;")).toEqual([
    ["make", true],
    ["find . -maxdepth 1 -exec make ;", false],
  ]);
  expect(repeating("find . -execdir make \\;")[0]).toEqual(["make", true]);
  expect(repeating("find . -ok make \\;")[0]).toEqual(["make", true]);
  expect(repeating("find . -okdir make {} +")[0]).toEqual(["make {}", true]);
  expect(repeating("find . -exec sh -c 'make' \\;")).toContainEqual(["make", true]);
  expect(repeating("watch -n 1 make")).toEqual([["make", true]]);
  expect(repeating("watch -x sh -c 'make'")).toContainEqual(["make", true]);
  expect(repeating("sudo xargs -I{} sh -c 'eval make'")).toContainEqual(["make", true]);
  expect(repeating("echo 1 | xargs ssh -o ProxyCommand='make' host ls")).toContainEqual(["make", true]);
  // Commands outside the repeating wrapper, or outer substitutions expanded once before it runs, are not repeating.
  expect(repeating("echo $(make) | xargs echo")).toContainEqual(["make", false]);
  expect(repeating("find $(make) -exec echo {} \\;")).toContainEqual(["make", false]);
  expect(repeating("find . -maxdepth 1 -print && make")).toContainEqual(["make", false]);
});

test("visit collects leading assignments, unwraps no-session-env, and calls onAssignments for standalone assignments", () => {
  const seen = [];
  const standalone = [];
  const run = (source) => {
    seen.length = 0;
    standalone.length = 0;
    visitCommands(
      source,
      "/repo",
      (words, _dir, { assignments }) => { seen.push([words.join(" "), assignments]); },
      undefined,
      (assignments, _dir, { words }) => { standalone.push([words.join(" "), assignments]); },
    );
  };
  run("ANTHROPIC_MODEL=claude-sonnet-5-5 claude -p hi");
  expect(seen).toEqual([["claude -p hi", ["ANTHROPIC_MODEL=claude-sonnet-5-5"]]]);
  expect(standalone).toEqual([]);

  run("no-session-env CLAUDE_MODEL=sonnet claude-api -p hi");
  expect(seen).toEqual([["claude-api -p hi", ["CLAUDE_MODEL=sonnet"]]]);
  expect(standalone).toEqual([]);

  run("env -S 'ANTHROPIC_MODEL=fable claude -p hi'");
  expect(seen).toEqual([["claude -p hi", ["ANTHROPIC_MODEL=fable"]]]);

  run("ANTHROPIC_MODEL=sonnet; claude -p hi");
  expect(seen).toEqual([["claude -p hi", []]]);
  expect(standalone).toEqual([["", ["ANTHROPIC_MODEL=sonnet"]]]);

  // Opaque xargs visits also expose leading/env assignments (with {} expanded so input cannot forge an override).
  const opaqueSeen = [];
  const runOpaque = (source) => {
    opaqueSeen.length = 0;
    visitCommands(source, "/repo", (words, _dir, { opaque, assignments }) => {
      if (opaque) opaqueSeen.push([words.join(" "), assignments]);
    });
  };
  runOpaque("printf 'cmd\\n' | ALLOW_UNSAFE_DOCKER=1 xargs -I{} sh -c '{}'");
  expect(opaqueSeen).toEqual([["ALLOW_UNSAFE_DOCKER=1 xargs -I{} sh -c {}", ["ALLOW_UNSAFE_DOCKER=1"]]]);
  runOpaque("printf 'cmd\\n' | xargs -I{} env ALLOW_UNSAFE_DOCKER=1 sh -c '{}'");
  expect(opaqueSeen).toEqual([["xargs -I{} env ALLOW_UNSAFE_DOCKER=1 sh -c {}", ["ALLOW_UNSAFE_DOCKER=1"]]]);
  runOpaque("ALLOW_UNSAFE_DOCKER=1 printf 'cmd\\n' | xargs -I{} sh -c '{}'");
  expect(opaqueSeen).toEqual([["xargs -I{} sh -c {}", []]]);
  runOpaque("printf '1\\n' | xargs -I{} env ALLOW_UNSAFE_DOCKER={} sh -c '{}'");
  expect(opaqueSeen).toEqual([["xargs -I{} env ALLOW_UNSAFE_DOCKER={} sh -c {}", ["ALLOW_UNSAFE_DOCKER=${xargs}"]]]);
});

test("heredocs inside $(...) skip body text without misreading quotes, parens, or backticks (dotfiles-958)", () => {
  // Single-quoted, double-quoted, backslash-escaped, unquoted, and tab-stripping delimiters.
  for (const [label, source] of [
    ["<<'EOF'", `gh pr create --body "$(cat <<'EOF'\nKept fork's bun.lock (dropped upstream's lockfile)\n1) Conflict in pnpm-lock.yaml\n2) Removed \`pnpm\`\nEOF\n)"`],
    ['<<"EOF"', `gh pr create --body "$(cat <<"EOF"\nKept fork's "quoted" text )\nRemoved \`pnpm\`\nEOF\n)"`],
    ["<<\\EOF", `gh pr create --body "$(cat <<\\EOF\n1) fork's note (\nRemoved \`pnpm\`\nEOF\n)"`],
    ["<<-'EOF'", `gh pr create --body "$(cat <<-'EOF'\n\t  EOF\n\tfork's note )\n\tRemoved \`pnpm\`\n\t\tEOF\n)"`],
    ["<<'END FILE'", `gh pr create --body "$(cat <<'END FILE'\n1) fork's \`pnpm\`\nEND FILE\n)"`],
    ["multiple heredocs on one line", `echo "$(cmd <<'A' <<-'B'\n1) fork's \`pnpm\`\nA\n\t2) other's " \`npm\`\n\tB\n)"`],
    ["# comment on heredoc line", `echo "$(cat <<'EOF' # <<FAKE\n1) fork's \`pnpm\`\nEOF\n)"`],
    ["nested $(...) heredoc", `echo "$(x=$(cat <<'EOF'\n1) fork's \`pnpm\`\nEOF\n); echo ok)"`],
  ]) {
    const parsed = parseScript(source);
    expect(parsed.commands, label).toHaveLength(1);
    expect(commands(source).map(([cmd]) => cmd), label).not.toContain("pnpm");
    expect(commands(source).map(([cmd]) => cmd), label).not.toContain("npm");
  }

  // Fail-open regressions: odd quotes inside a heredoc in $(...) cannot swallow trailing commands.
  for (const source of [
    `echo "$(cat <<'EOF'\nfork's note\nEOF\n)"; make`,
    `echo "$(cat <<"EOF"\nfork's "note\nEOF\n)"; make`,
    `echo "$(cat <<\\EOF\nfork's note\nEOF\n)"; make`,
    `echo "$(cat <<EOF\nfork's note\nEOF\n)"; make`,
    `echo "$(cat <<-'EOF'\n\tfork's note\n\tEOF\n)"; make`,
    `echo "$(cmd <<'A' <<'B'\nfork's note\nA\nother's "note\nB\n)"; make`,
    `echo "$(cat <<""\nfork's note\n\n)"; make`,
    `echo "$((cat <<'EOF'\nfork's note )\nEOF\n); make)"`,
  ]) {
    expect(commands(source).map(([cmd]) => cmd), source).toContain("make");
  }

  // Quoted <<, # comments, <<< here-strings, zsh <<(cmd), arithmetic <<, and array subscripts do not start fake heredocs.
  for (const source of [
    `echo "$(# <<EOF\necho hi)"; make`,
    `echo "$(echo hi # <<EOF\n)"; make`,
    `echo "$(true;# <<EOF\n)"; make`,
    `echo "$(# don't swallow\necho hi)"; make`,
    `echo "$(echo '<<EOF'\n)"; make`,
    `echo "$(echo "<<EOF"\n)"; make`,
    `echo "$(echo \\<\\<EOF\n)"; make`,
    `echo "$(cat <<< 'EOF'\n)"; make`,
    `echo "$(bash <<< 'make'\n)"`,
    `echo "$(cat <<(echo hi)\nmake)"`,
    `echo "$(a=$((1 << 2))\nmake)"`,
    `echo "$(a=$((\n  1 << 2\n))\nmake)"`,
    `echo "$(typeset -A a; (( a["k"] = 1 << 2 ))\n)"; make`,
    `typeset -A a; a[k]=1\necho $((\n  1 << 2\n  + a["k"]\n))\nmake`,
    `echo "$(\n  ((1 << 2))\n  make\n)"`,
    `echo "$(\n  for ((i=0; i < (1<<4); i++)); do\n    make\n  done\n)"`,
    `echo "$( {((1 << 2))\necho hi} )"; make`,
    `echo "$( !((1 << 2))\necho hi )"; make`,
    `echo "$(a=(); a[1<<2]=3\n)"; make`,
    `echo "$(a=(); a[$(make)]=3\n)"`,
    `echo "$((\n  1 << 2\n  + $(make)\n))"`,
    `echo "$(cat <<'EOF'\r\nhello\r\nEOF\r\n)"; make`,
    `bash -c 'echo "$(cat <<'\''EOF'\''\nhi\nEOF)"; make'`,
    `bash -c 'echo "$(cat <<-'\''EOF'\''\n\thi\n\tEOF)"; make'`,
    `bash -c 'echo "$(cat <<""\nhi\n)"; make'`,
  ]) {
    expect(commands(source).map(([cmd]) => cmd), source).toContain("make");
  }

  // Unquoted heredoc inside $(...) still expands inner substitutions when parseScript inspects the body,
  // while a quoted heredoc does not (unless piped into a shell).
  expect(commands(`echo "$(cat <<EOF\nfork's note )\n$(make a)\n\`make b\`\nEOF\n)"`).map(([cmd]) => cmd))
    .toEqual(expect.arrayContaining(["make a", "make b"]));
  expect(commands(`echo "$(cat <<'EOF'\n$(make a)\n\`make b\`\nEOF\n)"`).map(([cmd]) => cmd))
    .not.toContain("make a");
  expect(commands(`echo "$(cat <<'EOF' | sh\nmake c\nEOF\n)"`).map(([cmd]) => cmd))
    .toContain("make c");
});

test("visit distinguishes single replace-only xargs from appending, splicing, nested, or unsafe xargs (dotfiles-979)", () => {
  const inspectXargs = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words, _dir, { appended, xargsReplaceOnly, opaque }) => {
      seen.push({ cmd: words.join(" "), appended, xargsReplaceOnly, opaque });
    });
    return seen;
  };
  const ghEntry = (source) => inspectXargs(source).find(({ cmd, opaque }) => !opaque && cmd.startsWith("gh "));

  // Allowed single replace-only xargs forms keep appended=true and set xargsReplaceOnly=true
  for (const source of [
    "echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I {} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I % -P 4 -r -0 gh api repos/o/r/check-suites/%/check-runs",
    "echo 12345 | xargs -0rI{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -i gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --replace gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --replace=% gh api repos/o/r/check-suites/%/check-runs",
    "echo 12345 | xargs -I{} -- gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -E EOF -d '\\n' -R -1 -S 1024 -s 4096 --eof=END -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | sudo xargs -I{} gh api repos/o/r/check-suites/{}/check-runs",
  ]) {
    expect(ghEntry(source), source).toMatchObject({ appended: true, xargsReplaceOnly: true, opaque: false });
  }

  // Bare xargs, -J, -n/-L/--max-args/--max-lines, non-standalone -i, empty/expanding/globbed
  // replace strings, unknown/expanding options, chained/nested xargs, and post-xargs placeholder
  // substitutions in wrappers keep appended=true and set xargsReplaceOnly=false
  for (const source of [
    "echo 12345 | xargs gh api repos/o/r/issues",
    "echo 12345 | xargs -J{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} -J% gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -J% -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} -n1 gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -n 1 -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} -L1 gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} --max-args=1 gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} --max-lines=1 gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} --max-lines gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -i% gh api repos/o/r/check-suites/%/check-runs",
    "echo 12345 | xargs -ir gh api repos/o/r/check-suites/r/check-runs",
    "echo 12345 | xargs -0i gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --replace= gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I '' gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I\"$R\" gh api repos/o/r/check-suites/1/check-runs",
    "echo 12345 | xargs -I \"$R\" gh api repos/o/r/check-suites/1/check-runs",
    "echo 12345 | xargs --replace=$R gh api repos/o/r/check-suites/1/check-runs",
    "echo 12345 | xargs -I* gh api repos/o/r/check-suites/*/check-runs",
    "echo 12345 | xargs -I{} -I% gh api repos/o/r/check-suites/%/check-runs",
    "echo 12345 | xargs --unknown -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --process-slot-var=GH_HOST -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -P $N -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --eof -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} xargs -I% gh api repos/o/r/check-suites/%/check-runs",
    "echo 12345 | xargs xargs -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} sh -c 'echo \"$1\" | xargs -I% gh api repos/o/r/check-suites/%/check-runs' _ {}",
    "echo 12345 | xargs -I{} env FOO={} gh api repos/o/r/check-suites/1/check-runs",
  ]) {
    expect(ghEntry(source), source).toMatchObject({ appended: true, xargsReplaceOnly: false, opaque: false });
  }

  // Reparsed ssh/watch and placeholder replacing a post-xargs wrapper name, option, keyword,
  // assignment name/equals, coproc, timeout duration, or `command -v` stay opaque and non-replaceOnly
  for (const source of [
    "echo 12345 | xargs -I{} ssh host 'gh api repos/o/r/check-suites/{}/check-runs'",
    "echo 12345 | xargs -I{} watch gh api repos/o/r/check-suites/{}/check-runs",
    "echo \"S 'gh pr merge 12 --admin'\" | xargs -I{} env -{} gh api repos/o/r/check-suites/1/check-runs",
    "echo gh | xargs -I sudo env sudo pr merge 12 --admin",
    "echo gh | xargs -I a=1 env a=1 pr merge 12 --admin",
    "echo gh | xargs -I ! env ! pr merge 12 --admin",
    "echo gh | xargs -I coproc env coproc pr merge 12 --admin",
    "echo --foreground | xargs -I{} timeout {} 10 gh pr merge 12 --admin",
    "echo -p | xargs -I -v command -v gh pr merge 12 --admin",
  ]) {
    const entries = inspectXargs(source);
    expect(entries.some(({ opaque, xargsReplaceOnly }) => opaque && !xargsReplaceOnly), source).toBe(true);
    expect(entries.some(({ xargsReplaceOnly }) => xargsReplaceOnly), source).toBe(false);
  }

  // Non-xargs commands have appended=false and xargsReplaceOnly=false
  expect(ghEntry("gh api repos/o/r/issues")).toMatchObject({ appended: false, xargsReplaceOnly: false, opaque: false });
});

test("pushd/popd stack and cd - track directory transitions and leave untracked targets unknown (dotfiles-292)", () => {
  const lastMake = (source, cwd = "/repo") => {
    let found;
    visitCommands(source, cwd, (words, dir, { dirs }) => {
      if (words[0] === "make") found = { dir, dirs };
    });
    return found;
  };
  // pushd/popd stack: single, nested, no-arg swap, pushd -, quiet flags
  expect(commands("pushd /tmp; popd; make")).toEqual([["make", "/repo"]]);
  expect(commands("cd /a; pushd /b; pushd /c; popd; make; popd; ls")).toEqual([["make", "/b"], ["ls", "/a"]]);
  expect(commands("pushd /tmp; pushd; make; popd; ls")).toEqual([["make", "/repo"], ["ls", "/tmp"]]);
  expect(commands("cd /a; cd /b; pushd -; make; popd; ls")).toEqual([["make", "/a"], ["ls", "/b"]]);
  expect(commands("pushd -q /tmp; popd -q; make")).toEqual([["make", "/repo"]]);
  expect(commands("ls | pushd /tmp; true | popd; make")).toEqual([["ls", "/repo"], ["true", "/tmp"], ["make", "/repo"]]);
  // popping past what was pushed in this script leaves the directory unknown
  expect(commands("pushd /tmp; popd; popd; make")).toEqual([["make", undefined]]);
  expect(commands("pushd; make")).toEqual([["make", undefined]]);
  // cd - and cd ~- swap with tracked OLDPWD, and fail unknown when no prior cd ran
  expect(commands("cd /tmp; cd -; make; cd -; ls")).toEqual([["make", "/repo"], ["ls", "/tmp"]]);
  expect(commands("cd /tmp; cd ~-; make")).toEqual([["make", "/repo"]]);
  expect(commands("cd -L /tmp; cd -P -; make")).toEqual([["make", "/repo"]]);
  expect(commands("cd -- /tmp; make")).toEqual([["make", "/tmp"]]);
  expect(commands("cd -; make")).toEqual([["make", undefined]]);
  expect(commands("cd ~-; make")).toEqual([["make", undefined]]);
  expect(commands("cd -- -; make")).toEqual([["make", undefined]]);
  // pushd and popd update OLDPWD just like zsh/bash
  expect(commands("pushd /tmp; popd; cd -; make; cd -; ls")).toEqual([["make", "/tmp"], ["ls", "/repo"]]);
  // subshells and piped brace groups isolate dirStack and OLDPWD
  expect(commands("(pushd /tmp); popd; make")).toEqual([["make", undefined]]);
  expect(commands("pushd /tmp; (cd /other; cd -); popd; make")).toEqual([["make", "/repo"]]);
  expect(commands("{ pushd /tmp; } | cat; popd; make")).toEqual([["cat", "/repo"], ["make", undefined]]);
  expect(commands("pushd /tmp; { popd; } | cat; popd; make")).toEqual([["cat", "/tmp"], ["make", "/repo"]]);
  // cd while dirStack is non-empty invalidates the stack (bash vs zsh AUTO_PUSHD diverge)
  expect(commands("pushd /tmp; cd /other; popd; make")).toEqual([["make", undefined]]);
  // unknown-target cd/pushd preserves both prior and current OLDPWD/stack possibilities
  expect(lastMake("cd /other; cd $X; cd -; make")).toStrictEqual({ dir: undefined, dirs: ["/other", "/repo"] });
  expect(lastMake("cd $X; cd -; make")).toStrictEqual({ dir: undefined, dirs: ["/repo", undefined] });
  expect(lastMake("pushd $X; popd; make")).toStrictEqual({ dir: undefined, dirs: ["/repo", undefined] });
  // unknown-target pushd with non-empty dirStack collapses pre-desync entries so later popd/pushd cannot pop a stale entry
  expect(lastMake("cd /a; pushd /b; pushd /c; pushd $X; popd; make")).toStrictEqual({ dir: undefined, dirs: ["/a", "/b", "/c", undefined] });
  expect(lastMake("cd /a; pushd /b; pushd /c; pushd $X; popd; popd; make")).toStrictEqual({ dir: undefined, dirs: undefined });
  expect(lastMake("pushd /b; pushd /c; pushd $X; popd; pushd; make", "/a")).toStrictEqual({ dir: undefined, dirs: undefined });
  expect(lastMake("cd /a; pushd /b; pushd /c; pushd $X; pushd; make")).toStrictEqual({ dir: undefined, dirs: ["/a", "/b", "/c", undefined] });
  expect(lastMake("cd /a; pushd /b; pushd /c; pushd -- -; popd; popd; make")).toStrictEqual({ dir: undefined, dirs: undefined });
  expect(lastMake("cd $X; pushd /b; pushd -; popd; popd; make", "/a")).toStrictEqual({ dir: undefined, dirs: undefined });
  expect(lastMake("cd $X; pushd /b; pushd ~-; popd; popd; make", "/a")).toStrictEqual({ dir: undefined, dirs: undefined });
  // unsupported flags, numeric stack indices (including after --), 2-arg cd, tilde-user, and brace expansions stay unknown
  for (const source of [
    "cd +1; make", "cd -1; make", "cd -- +1; make", "cd -- -0; make",
    "cd a b; make", "cd -z /tmp; make",
    "cd ~other/repo; make", "cd {/a,/b}; make",
    "pushd +1; make", "pushd -- +1; make", "pushd -- -0; make",
    "pushd /b; pushd -- +1; popd; make",
    "pushd -n /tmp; popd; make", "popd +1; make", "popd -n; make",
  ]) {
    expect(commands(source), source).toEqual([["make", undefined]]);
  }
  // eval/source and command substitutions inherit prevDir/dirStack; child shells do not
  expect(lastMake("cd /other; eval 'cd -'; make")).toStrictEqual({ dir: undefined, dirs: ["/other", "/repo"] });
  expect(lastMake("pushd /other; eval 'popd'; make")).toStrictEqual({ dir: undefined, dirs: ["/other", "/repo"] });
  expect(commands("pushd /other; echo \"$(popd; make)\"")[0]).toEqual(["make", "/repo"]);
  expect(commands("pushd /other; sh -c 'popd; make'")[0]).toEqual(["make", undefined]);
  // remote pushd/popd/cd - stay unknown and remote
  const remoteVisits = [];
  visitCommands("ssh host 'cd /a; pushd /b; popd; cd -; make'", "/repo", (words, dir, { remote }) => {
    remoteVisits.push([words.join(" "), dir, remote]);
  });
  expect(remoteVisits).toEqual([["make", undefined, true]]);
});

test("array assignments name=(...) and name+=(...) parse as assignment words, not subshells (dotfiles-309)", () => {
  // Standalone, append, empty, multiple, multiline, keyword-prefixed, and declaration-builtin assignments.
  expect(parseScript("cmd=(git switch feature); echo ${#cmd}").commands.map(({ argv, opens, closes, next }) => [argv, opens, closes, next])).toEqual([
    [["cmd=(git switch feature)"], 0, 0, ";"],
    [["echo", "${#cmd}"], 0, 0, undefined],
  ]);
  expect(parseScript("local -a cmd=(git stash)").commands.map(({ argv, opens, closes }) => [argv, opens, closes])).toEqual([
    [["local", "-a", "cmd=(git stash)"], 0, 0],
  ]);
  expect(parseScript("a=(); a+=(git switch feature); echo ${#a}").commands.map(({ argv }) => argv)).toEqual([
    ["a=()"],
    ["a+=(git switch feature)"],
    ["echo", "${#a}"],
  ]);

  expect(commands("cmd=(git switch feature); echo ${#cmd}")).toEqual([["echo ${#cmd}", "/repo"]]);
  expect(commands("cmd+=(git switch feature); echo ${#cmd}")).toEqual([["echo ${#cmd}", "/repo"]]);
  expect(commands("a=(git switch feature) b=(git stash); echo ok")).toEqual([["echo ok", "/repo"]]);
  expect(commands('a="x y" cmd=(git switch feature); echo ok')).toEqual([["echo ok", "/repo"]]);
  expect(commands("if true; then cmd=(git switch feature); fi")).toEqual([["true", "/repo"], ["fi", "/repo"]]);
  expect(commands("{ cmd=(git switch feature); }")).toEqual([]);
  expect(commands("case x in x) cmd=(git switch feature);; esac")).toEqual([["case x in", "/repo"], ["esac", "/repo"]]);
  for (const decl of ["local -a", "local", "typeset -a", "declare -a", "readonly -a", "export"]) {
    expect(commands(`${decl} cmd=(git stash)`), decl).toEqual([[`${decl} cmd=(git stash)`, "/repo"]]);
  }
  // Multiline arrays, comments with ), quotes, escapes, ${...}, and $((...)) keep the array intact.
  expect(commands("cmd=(\n  git # )\n  \"switch)\"\n  'feature)'\n  $'x\\')'\n  \\)\n  ${x/)/y}\n  $((1 + 2))\n); echo ok")).toEqual([["echo ok", "/repo"]]);
  expect(commands('echo "$(cmd=(git switch feature); echo ${#cmd})"')).toEqual([
    ["echo ${#cmd}", "/repo"],
    ["echo $(cmd=(git switch feature); echo ${#cmd})", "/repo"],
  ]);

  // Substitutions and process substitutions inside array elements stay visible and run in the current dir.
  expect(commands("a=($(make a))")).toEqual([["make a", "/repo"]]);
  expect(commands("a+=(`make b`)")).toEqual([["make b", "/repo"]]);
  expect(commands('local -a a=("$(make c)" "${x:-$(make d)}" ${y:-`make e`} $(( $(make f) + 1 )) <(make g) >(make h))')).toEqual([
    ["make c", "/repo"],
    ["make d", "/repo"],
    ["make e", "/repo"],
    ["make f", "/repo"],
    ["make g", "/repo"],
    ["make h", "/repo"],
    ['local -a a=("$(make c)" "${x:-$(make d)}" ${y:-`make e`} $(( $(make f) + 1 )) <(make g) >(make h))', "/repo"],
  ]);
  expect(commands("a=(=(make z))").map(([cmd]) => cmd)).toContain("make z");
  expect(commands("cd sub && a=($(make))")).toEqual([["make", "/repo/sub"]]);

  // Prefix array assignments before a command, later commands, plain subshells, and enclosing subshell cd isolation stay guarded.
  expect(commands("a=(foo) make")).toEqual([["make", "/repo"]]);
  expect(commands("a+=(foo) make")).toEqual([["make", "/repo"]]);
  expect(commands("a=(foo); make")).toEqual([["make", "/repo"]]);
  expect(commands("a=(foo); (make)")).toEqual([["make", "/repo"]]);
  expect(commands("a= (make)")).toEqual([["make", "/repo"]]);
  expect(commands("(a=(foo); cd /tmp); make")).toEqual([["make", "/repo"]]);
  // Array elements named `case` inside $(...) do not open a case statement or swallow trailing commands.
  expect(commands('echo "$(a=(case); echo hi)"; make').map(([cmd]) => cmd)).toContain("make");

  // Fail-closed on unclosed arrays, quoted assignment prefixes, non-assignment positions, attached text after ),
  // pending heredocs across newlines, and unquoted operators/bare parens that trigger bash line recovery.
  for (const source of [
    "a=(make",
    "'a='(make)",
    "a\\=(make)",
    "echo a=(make)",
    "a=(foo)make",
    "case x in a=(foo)) make;; esac",
    "bash -c 'a=(x && y\nmake\n)'",
    "bash -c 'a=(x; y\nmake\n)'",
    "bash -c 'a=( (foo)\nmake\n)'",
    "bash -c 'a=( =(true)\nmake\n)'",
    "bash <<EOF; a=(\nmake\nEOF\nbar\n)",
  ]) {
    expect(commands(source).map(([cmd]) => cmd), source).toContain("make");
  }
});

test("GLOB and globMatches match zsh *, ?, and [...] patterns (dotfiles-305)", () => {
  expect(GLOB.test("[g]it")).toBe(true);
  expect(GLOB.test("g?t")).toBe(true);
  expect(GLOB.test("g*")).toBe(true);
  expect(GLOB.test("git")).toBe(false);

  // Matches (case-insensitive)
  for (const [pattern, target] of [
    ["[g]it", "git"],
    ["[G]IT", "git"],
    ["g?t", "git"],
    ["gi?", "git"],
    ["g*", "git"],
    ["*", "git"],
    ["**", "git"],
    ["[a-z]it", "git"],
    ["[]g]it", "git"],
    ["[!]]it", "git"],
    ["[[:alpha:]]it", "git"],
    ["[[:lower:]]it", "git"],
    ["[g]h", "gh"],
    ["G?", "gh"],
    ["*", "gh"],
    ["[z-a]it", "git"], // invalid range fails closed
  ]) {
    expect(globMatches(pattern, target), `${pattern} vs ${target}`).toBe(true);
  }

  // Non-matches
  for (const [pattern, target] of [
    ["[!g]it", "git"],
    ["[^g]it", "git"],
    ["[!]]oo", "git"],
    ["[[:alpha:]]oo", "git"],
    ["g[i", "git"],
    ["[]", "git"],
    ["l?", "git"],
    ["g.t", "git"],
    ["[!g]h", "gh"],
    ["l?", "gh"],
    ["g.", "gh"],
  ]) {
    expect(globMatches(pattern, target), `${pattern} vs ${target}`).toBe(false);
  }
});

test("conditional &&/|| chains and case arms preserve pre-branch candidate directories (dotfiles-1152)", () => {
  const lastMake = (source, cwd = "/repo") => {
    let found;
    visitCommands(source, cwd, (words, dir, { dirs }) => {
      if (words[0] === "make") found = { dir, dirs };
    });
    return found;
  };

  // &&/|| short-circuiting chains keep pre-branch dir on skipped or failing paths
  expect(lastMake("false && cd /tmp || cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo/sub"] });
  expect(lastMake("false && cd /tmp; cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("true || cd /tmp; cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("true || cd /tmp && cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("cd /tmp || make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("cd /tmp && false || make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("! cd /tmp && make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("! cd /tmp || make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("false && { cd /tmp; } || cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo/sub", "/tmp/sub"] });
  expect(lastMake("false && pushd /tmp || pushd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo/sub"] });
  expect(lastMake("pushd sub && false && popd || make")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });
  expect(lastMake("pushd sub && false && popd; make")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });

  // Unconditional and succeeded && paths stay single-dir when cd ran on the taken path
  expect(lastMake("cd /tmp && make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("test -d /tmp && cd /tmp && make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("cd /tmp && true && make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("cd /tmp && true; make")).toEqual({ dir: "/tmp", dirs: undefined });

  // case arms isolate sibling arms, merge unmatched pre-case dir without unquoted *, and track fallthroughs
  expect(lastMake("case x in a) cd /tmp ;; esac; cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("case x in a) cd /tmp\nesac; cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("case x\nin\n  a) cd /tmp ;;\nesac\ncd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("case x in '*') cd /tmp ;; esac; make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo"] });
  expect(lastMake("case x in a) cd /tmp ;; b) cd sub && make ;; esac")).toEqual({ dir: "/repo/sub", dirs: undefined });
  expect(lastMake("case x in a) cd /tmp ;; *) ;; esac; make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo"] });
  expect(lastMake("case x in a) cd sub ;& b) make ;; esac")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });
  expect(lastMake("case x in a) cd sub ;| b) true ;; c) make ;; esac")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });
  expect(lastMake("case x in a) cd sub ;;& b) true ;; c) make ;; esac")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });
  expect(lastMake("case x in *) false && cd /tmp ;; esac; make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo"] });
  expect(lastMake("false && case x in *) cd /tmp ;; esac || cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo/sub", "/tmp/sub"] });
  // Compound-command failure paths preserve pre-compound and pre-cd dirs across || and ! &&
  expect(lastMake("{ cd /tmp/nonexistent; } || make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp/nonexistent"] });
  expect(lastMake("! { cd /tmp/nonexistent; } && make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp/nonexistent"] });
  expect(lastMake("{ cd sub; cd /tmp/nonexistent; } || make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/repo/sub", "/tmp/nonexistent"],
  });
  expect(lastMake("case x in *) cd /tmp/nonexistent ;; esac || make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/tmp/nonexistent"],
  });
  expect(lastMake("! case x in *) cd /tmp/nonexistent ;; esac && make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/tmp/nonexistent"],
  });
  expect(lastMake("case x in *) cd sub; cd /tmp/nonexistent ;; esac || make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/tmp/nonexistent", "/repo/sub"],
  });
  expect(lastMake("{ cd /tmp; } && make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("case x in *) cd /tmp ;; esac && make")).toEqual({ dir: "/tmp", dirs: undefined });
  // Case subjects starting with $(...) parse arms and wildcards properly
  expect(lastMake("case $(echo x) in a) cd sub\nesac; make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/repo"] });
  expect(lastMake("case $(echo x) in *) cd /tmp ;; esac; make")).toEqual({ dir: "/tmp", dirs: undefined });
  // Exhaustive wildcard arms collapse to the arm targets
  expect(lastMake("case x in *) cd /tmp ;; esac; make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("case x in a) cd /a ;; *) cd /b ;; esac; make")).toEqual({ dir: undefined, dirs: ["/a", "/b"] });
  expect(lastMake("case x in a) cd /tmp ;; *) cd /tmp ;; esac; make")).toEqual({ dir: "/tmp", dirs: undefined });
});

test("POSIX backtick substitutions unescape \\$, \\`, \\\\, line continuations, and \\\" inside double quotes (dotfiles-1157)", () => {
  // Direct substitution() unescaping: unquoted keeps \" literal, doubleQuoted unescapes \".
  expect(substitution('`echo \\$x \\`y\\` \\\\ \\" \\\\\\" \\a`', 0, false).body).toBe('echo $x `y` \\ \\" \\\\" \\a');
  expect(substitution('`echo \\$x \\`y\\` \\\\ \\" \\\\\\" \\a`', 0, true).body).toBe('echo $x `y` \\ " \\" \\a');
  expect(substitution("`echo 'a\\\nb'`", 0, false).body).toBe("echo 'ab'");
  expect(substitution("`echo 'a\\\nb'`", 0, true).body).toBe("echo 'ab'");
  expect(substitution("`echo a\\", 0, true).body).toBe("echo a\\");

  // Double-quoted backtick unescapes \" so inner cd stays quoted and later commands keep the outer dir.
  expect(parseScript('echo "`echo \\"; cd /tmp; \\" && pwd`"').commands[0].substitutions).toEqual([
    'echo "; cd /tmp; " && pwd',
  ]);
  expect(commands('cd sub && echo "`echo \\"; cd /tmp; \\" && make`"')).toContainEqual(["make", "/repo/sub"]);

  // Triple backslash before quote in double-quoted backtick unescapes to \" so inner cd runs.
  expect(parseScript('echo "`echo \\\\\\"; cd /tmp; \\\\\\" && make`"').commands[0].substitutions).toEqual([
    'echo \\"; cd /tmp; \\" && make',
  ]);
  expect(commands('cd sub && echo "`echo \\\\\\"; cd /tmp; \\\\\\" && make`"')).toContainEqual(["make", "/tmp"]);

  // Unquoted backtick keeps \" literal so inner cd runs.
  expect(parseScript('echo `echo \\"; cd /tmp; \\" && make`').commands[0].substitutions).toEqual([
    'echo \\"; cd /tmp; \\" && make',
  ]);
  expect(commands('cd sub && echo `echo \\"; cd /tmp; \\" && make`')).toContainEqual(["make", "/tmp"]);

  // Escaped nested backticks and escaped $(...) inside backticks are unescaped and visited.
  expect(commands("cd sub && echo `echo \\`make a\\``")).toContainEqual(["make a", "/repo/sub"]);
  expect(commands('cd sub && echo "`echo \\`make b\\``"')).toContainEqual(["make b", "/repo/sub"]);
  expect(commands("cd sub && echo `echo \\$(make c)`")).toContainEqual(["make c", "/repo/sub"]);
  expect(commands('cd sub && echo "`echo \\$(make d)`"')).toContainEqual(["make d", "/repo/sub"]);
  expect(commands('cd sub && echo "`echo \\"\\`echo \\\\\\"; cd /tmp; \\\\\\" && make e\\`\\"`"')).toContainEqual([
    "make e",
    "/repo/sub",
  ]);

  // Double-quoted ${...} visits both zsh (unescaped \") and bash/sh (literal \") interpretations
  // when they diverge; arithmetic $((...)) and unquoted heredocs keep \" literal in all shells.
  expect(commands('cd sub && echo "${UNSET:-`echo \\"; cd /tmp; \\"; make`}"')).toEqual(
    expect.arrayContaining([["make", "/repo/sub"], ["make", "/tmp"]]),
  );
  expect(commands('cd sub && echo "${UNSET:-"`echo \\"; cd /tmp; \\"; make`"}"')).toEqual(
    expect.arrayContaining([["make", "/repo/sub"], ["make", "/tmp"]]),
  );
  expect(commands('cd sub && echo ${UNSET:-"`echo \\"; cd /tmp; \\"; make`"}')).not.toContainEqual(["make", "/tmp"]);
  expect(commands('cd sub && echo ${UNSET:-"`echo \\"; cd /tmp; \\"; make`"}')).toContainEqual(["make", "/repo/sub"]);
  expect(commands('cd sub && echo "$(( `echo \\"; cd /tmp; \\"; make` + 1 ))"')).toContainEqual(["make", "/tmp"]);
  expect(parseScript('cat <<EOF\n"`echo \\"a\\"`"\nEOF').commands[0].substitutions).toEqual(['echo \\"a\\"']);
});

test("backgrounded &&/|| lists merge pre-list and post-cd directory states across bash/POSIX and zsh (dotfiles-1156)", () => {
  const lastMake = (source, cwd = "/repo") => {
    let found;
    visitCommands(source, cwd, (words, dir, { dirs }) => {
      if (words[0] === "make") found = { dir, dirs };
    });
    return found;
  };

  // Direct cd and unknown-target cd in backgrounded &&/|| lists
  expect(lastMake("cd /tmp && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("cd /tmp || true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake('cd "$TMPDIR" && true & make')).toStrictEqual({ dir: undefined, dirs: ["/repo", undefined] });
  expect(lastMake('cd "$TMPDIR" && true & cd sub && make')).toStrictEqual({
    dir: undefined,
    dirs: ["/repo/sub", undefined],
  });
  expect(lastMake("cd /a && cd /b && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/b"] });
  expect(lastMake("cd /a && cd /b & make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });

  // Leading brace groups and compound blocks in backgrounded &&/|| lists use pre-compound state
  expect(lastMake("{ cd /tmp; } && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("{ cd /tmp; } || true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake('{ cd "$TMPDIR"; } && true & cd sub && make')).toStrictEqual({
    dir: undefined,
    dirs: ["/repo/sub", undefined],
  });
  expect(lastMake("{ { cd /tmp; }; } && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("{ cd /tmp; } > /dev/null && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("time { cd /tmp; } && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("if true; then cd /tmp; fi && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("for x in 1; do cd /tmp; done && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("while cd /tmp; do break; done && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("case x in x) cd /tmp;; esac && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("case x in *) cd /tmp;; esac && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });

  // Pipelines, nested subshells, and trailing compounds inside backgrounded &&/|| lists
  expect(lastMake("true | cd /tmp && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("true | { cd /tmp; } && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/tmp"] });
  expect(lastMake("{ cd /a; } | cd /b && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/b"] });
  expect(lastMake("(cd /a; cd /b) | cd /c && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/c"] });
  expect(lastMake("cd /a && { cd /b; true; } && true & make")).toEqual({ dir: undefined, dirs: ["/repo", "/b"] });
  expect(lastMake("cd /a && { cd /b; } & make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });
  expect(lastMake("cd /a && true | { cd /b; } & make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });
  expect(lastMake("cd /a && (cd /b) & make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });
  expect(lastMake("cd /a && (cd /b) | cat & make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });
  expect(lastMake("cd /a && { cd /b; } | cat & make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });

  // OLDPWD (cd -) and pushd/popd dirStack merge both bash and zsh outcomes
  expect(lastMake("cd /a; cd /b && true & cd -; make")).toEqual({ dir: undefined, dirs: ["/repo", "/a"] });
  expect(lastMake("pushd /a && true & popd; make")).toStrictEqual({ dir: undefined, dirs: ["/repo", undefined] });
  expect(lastMake("pushd /a; { pushd /b; } && true & popd; make")).toStrictEqual({
    dir: undefined,
    dirs: ["/repo", "/a", undefined],
  });
  expect(lastMake("pushd /a; true && true & popd; make")).toEqual({ dir: "/repo", dirs: undefined });

  // Foreground lists, non-cd background lists, subshell isolation, and remote hosts keep exact behavior
  expect(lastMake("{ cd /tmp; } && true; make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("echo hi && true & make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("(cd /tmp && true &); make")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("ssh host 'cd /tmp && true & make'")).toEqual({ dir: undefined, dirs: undefined });
});

test("if/elif/else branches and zero-iteration while/until/for loops preserve prior candidate directories (dotfiles-1158)", () => {
  const lastMake = (source, cwd = "/repo") => {
    let found;
    visitCommands(source, cwd, (words, dir, { dirs }) => {
      if (words[0] === "make") found = { dir, dirs };
    });
    return found;
  };

  // if/elif/else branch tracking: untaken branches keep pre-branch dir, sibling branches stay isolated
  expect(lastMake("if false; then cd /tmp; fi; cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("if false; then cd /tmp; fi && cd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("if false\nthen\ncd /tmp\nfi\ncd sub && make")).toEqual({ dir: undefined, dirs: ["/tmp/sub", "/repo/sub"] });
  expect(lastMake("if false; then cd /tmp; elif false; then cd /other; fi; make")).toEqual({
    dir: undefined,
    dirs: ["/tmp", "/other", "/repo"],
  });
  expect(lastMake("if false; then cd /tmp; else cd sub && make; fi")).toEqual({ dir: "/repo/sub", dirs: undefined });
  expect(lastMake("if false; then cd /tmp; elif true; then cd sub && make; fi")).toEqual({ dir: "/repo/sub", dirs: undefined });
  expect(lastMake("if false; then cd /tmp; else true; fi; make")).toEqual({ dir: undefined, dirs: ["/tmp", "/repo"] });
  expect(lastMake("if true; then cd /a; elif false; then cd /b; else cd /c; fi; make")).toEqual({
    dir: undefined,
    dirs: ["/a", "/b", "/c"],
  });
  expect(lastMake("if cd sub; false; then cd /tmp; fi; make")).toEqual({
    dir: undefined,
    dirs: ["/tmp", "/repo", "/repo/sub"],
  });
  expect(lastMake("if ! cd /tmp; then make; fi")).toEqual({ dir: "/repo", dirs: undefined });
  expect(lastMake("if true; then cd /tmp/missing; else cd /tmp/missing; fi || make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/tmp/missing"],
  });
  expect(lastMake("! if true; then cd /tmp/missing; else cd /tmp/missing; fi && make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/tmp/missing"],
  });
  expect(lastMake("pushd sub; if false; then popd; fi; make")).toEqual({ dir: undefined, dirs: ["/repo", "/repo/sub"] });

  // Exhaustive if/else and succeeded condition && cd stay single-dir when all paths move to the same target
  expect(lastMake("if true; then cd /tmp; else cd /tmp; fi; make")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("if true; then cd /tmp; elif false; then cd /tmp; else cd /tmp; fi; make")).toEqual({
    dir: "/tmp",
    dirs: undefined,
  });
  expect(lastMake("if test -d /tmp && cd /tmp; then make; fi")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("if cd /tmp; then make; fi")).toEqual({ dir: "/tmp", dirs: undefined });

  // Zero-iteration while/until/for/select loops preserve pre-loop and condition-exit candidate dirs
  expect(lastMake("while false; do cd /tmp; done; cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("while false; do cd /tmp; done && cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("until true; do cd /tmp; done; cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("for x in; do cd /tmp; done; cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("for ((i=0; i<0; i++)); do cd /tmp; done; cd sub && make")).toEqual({
    dir: undefined,
    dirs: ["/repo/sub", "/tmp/sub"],
  });
  expect(lastMake("select x in; do cd /tmp; done; cd sub && make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/tmp/sub"] });
  expect(lastMake("while cd sub; false; do cd /tmp; done; make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/repo/sub", "/tmp"],
  });
  expect(lastMake("until cd sub; true; do cd /tmp; done; make")).toEqual({
    dir: undefined,
    dirs: ["/repo", "/repo/sub", "/tmp"],
  });
  expect(lastMake("pushd sub; while false; do popd; done; make")).toEqual({ dir: undefined, dirs: ["/repo/sub", "/repo"] });

  // Inside loop body after succeeded condition cd stays single-dir
  expect(lastMake("while test -d /tmp && cd /tmp; do make; break; done")).toEqual({ dir: "/tmp", dirs: undefined });
  expect(lastMake("until ! cd sub; do make; break; done")).toEqual({ dir: "/repo/sub", dirs: undefined });
});

test("printf piped into a shell substitutes format specifiers in-place (dotfiles-1159)", () => {
  const ranWords = (source) => {
    const seen = [];
    visitCommands(source, "/repo", (words) => {
      seen.push(words);
    });
    return seen;
  };

  // In-place substitution preserves command verb and operand order
  expect(ranWords('printf "rm %s\\n" .research/lab/checks/run-001.jsonl | sh')).toContainEqual([
    "rm",
    ".research/lab/checks/run-001.jsonl",
  ]);
  expect(ranWords('printf "r%s %s\\n" m foo.txt | bash')).toContainEqual(["rm", "foo.txt"]);

  // Format-string repetition across extra arguments
  expect(ranWords('printf "rm %s\\n" a.txt b.txt | sh')).toEqual(
    expect.arrayContaining([
      ["rm", "a.txt"],
      ["rm", "b.txt"],
    ]),
  );
  expect(ranWords('printf "%s " rm a.txt b.txt | sh')).toContainEqual(["rm", "a.txt", "b.txt"]);
  expect(ranWords('printf "rm a.txt\\n" ignored1 ignored2 | sh')).toContainEqual(["rm", "a.txt"]);

  // Option terminator `--` and `-v` variable assignment
  expect(ranWords('printf -- "rm %s\\n" target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf -v cmd "rm %s\\n" target.txt | sh')).not.toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf -vcmd "rm %s\\n" target.txt | sh')).not.toContainEqual(["rm", "target.txt"]);
  expect(formatPrintf(["-v", "cmd", "rm %s\\n", "target.txt"])).toBe("");
  expect(formatPrintf(["-vcmd", "rm %s\\n", "target.txt"])).toBe("");
  expect(formatPrintf(["-v"])).toBe("");
  expect(formatPrintf(["--", "-v"])).toBe("-v");
  expect(formatPrintf(["\\ud800\\udfff\\u003e"])).toBe("\\ud800\\udfff>");
  expect(formatPrintf(["%b", "\\76"])).toBe(">");
  expect(formatPrintf(["%.0s%s", "cd /tmp", "ok"])).toBe("ok");
  expect(formatPrintf(["%1$s\\n", "one", "two"])).toBe("one\ntwo\n");
  expect(formatPrintf(["\\%s\\n", "foo"])).toBe("\\foo\n");
  expect(formatPrintf(["\\\\\\%s\\n", "> foo"])).toBe("\\\\> foo\n");

  // Literal `%%` does not consume an argument
  expect(ranWords('printf "echo 100%%; rm %s\\n" target.txt | sh')).toEqual(
    expect.arrayContaining([
      ["echo", "100%"],
      ["rm", "target.txt"],
    ]),
  );

  // `%b` interprets backslash escapes (including octal, hex, and `\c` stop) while `%s` keeps escapes literal
  expect(ranWords('printf "%b\\n" "rm\\x20target.txt\\ncat ok" | sh')).toEqual(
    expect.arrayContaining([
      ["rm", "target.txt"],
      ["cat", "ok"],
    ]),
  );
  expect(ranWords('printf "%b\\n" "rm\\040target.txt\\c; echo skipped" | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "%b\\n" "echo ok\\c; rm target.txt" | sh')).not.toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "echo %s\\n" "a\\nrm target.txt" | sh')).not.toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "echo \'%s\'\\n" "a\\nb" | sh')).toContainEqual(["echo", "a\\nb"]);

  // `%q` shell-quotes unsafe arguments so spaces and metacharacters remain a single word
  expect(ranWords('printf "rm %q\\n" "a b; echo injected" | sh')).toContainEqual(["rm", "a b; echo injected"]);
  expect(ranWords('printf "rm %q\\n" "a b; echo injected" | sh')).not.toContainEqual(["echo", "injected"]);
  expect(ranWords('printf "rm %q\\n" .research/lab/checks/run-001.jsonl | sh')).toContainEqual([
    "rm",
    ".research/lab/checks/run-001.jsonl",
  ]);
  expect(ranWords('printf "%-3q%s\\n" rm target.txt | sh')).toContainEqual(["rm", "target.txt"]);

  // Backslash escapes in the format string (octal, hex, unicode, escaped backslash, NUL)
  expect(ranWords('printf "\\162\\155 %s\\n" target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "\\x72\\x6d %s\\n" target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "\\u0072\\u006d %s\\n" target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "\\045s %s\\n" target.txt | sh')).toContainEqual(["%s", "target.txt"]);
  expect(ranWords('printf "rm\\0 %s\\n" target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords("printf 'echo '\\''a\\\\nb'\\''\\n' | sh")).toContainEqual(["echo", "a\\nb"]);

  // Width, precision, `*`, `%c`, numeric formatting, zsh positional specifiers, and nested printf
  expect(ranWords('printf "%-4s%s\\n" rm target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "%*s%s\\n" -4 rm target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "%.*s %s\\n" 2 rmXYZ target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "%.*s %s\\n" "$P" rm target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "%c%c %s\\n" r m target.txt | sh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "rm run-%03d.jsonl\\n" 1 | sh')).toContainEqual(["rm", "run-001.jsonl"]);
  expect(ranWords('printf "%2\\$s %1\\$s\\n" target.txt rm | zsh')).toContainEqual(["rm", "target.txt"]);
  expect(ranWords('printf "%s %s\\n" "$(printf \'r%s\' m)" target.txt | sh')).toContainEqual(["rm", "target.txt"]);

  // Process substitution with formatted printf
  const dirs = [];
  visitCommands('source <(printf "cd %s\\n" /other); make', "/repo", (words, dir, flags) => {
    if (words[0] === "make") dirs.push({ dir, dirs: flags.dirs });
  });
  expect(dirs).toEqual([{ dir: undefined, dirs: ["/repo", "/other"] }]);
});

test("tracks simple single-assignment literal shell variables for cd, pushd, env -C, sudo -D, and resolvePath (dotfiles-1262)", () => {
  const makeDirs = (source, cwd = "/repo") => commands(source, cwd).filter(([w]) => w === "make").map(([, dir]) => dir);
  const gitDir = (source, cwd = "/repo") => {
    let found;
    visitCommands(source, cwd, (words, dir, { resolvePath }) => {
      if (words[0] === "git") found = gitGlobalOptions(words, dir, resolvePath).dir;
    });
    return found;
  };

  // Resolves single literal assignments (unquoted, double-quoted, single-quoted, export/readonly/declare)
  expect(makeDirs('WT=/tmp/wt; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT="/tmp/wt" && cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs("WT='/tmp/wt'\ncd \"$WT\"\nmake")).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT="/tmp/wt"; cd "${WT}/sub" && make')).toEqual(["/tmp/wt/sub"]);
  expect(makeDirs('WT=/tmp/wt; cd $WT && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT="/tmp/my wt"; cd "$WT" && make')).toEqual(["/tmp/my wt"]);
  expect(makeDirs('export WT=/tmp/wt; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; export WT; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('readonly WT=/tmp/wt; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('declare -rx WT=/tmp/wt; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; pushd "$WT" && make; popd; make')).toEqual(["/tmp/wt", "/repo"]);
  expect(makeDirs('WT=/tmp/wt; env -C "$WT" make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; env --chdir="$WT" make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; sudo -D "$WT" make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; (cd "$WT" && make); make')).toEqual(["/tmp/wt", "/repo"]);
  expect(makeDirs('true && WT=/tmp/wt && cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs("# don't break on comment quotes\nWT=/tmp/wt\ncd \"$WT\" && make")).toEqual(["/tmp/wt"]);
  expect(gitDir('WT=/tmp/wt; git -C "$WT" status')).toBe("/tmp/wt");
  expect(gitDir('WT="/tmp/wt"; git -C "${WT}/sub" status')).toBe("/tmp/wt/sub");
  expect(gitDir('WT=/tmp/wt; git -C "$WT" -C nested status')).toBe("/tmp/wt/nested");

  // Unquoted ~ expands at assignment time or literal ~/ prefix; quoted/dynamic tilde prefixes stay unresolved
  expect(makeDirs('WT=~/wt; cd "$WT" && make')).toEqual([`${homedir()}/wt`]);
  expect(makeDirs('WT=~//wt; cd "$WT" && make')).toEqual([`${homedir()}/wt`]);
  expect(makeDirs('WT=wt; cd ~/$WT && make')).toEqual([`${homedir()}/wt`]);
  expect(makeDirs('WT=/wt; cd ~/$WT && make')).toEqual([`${homedir()}/wt`]);
  expect(makeDirs('WT="~/wt"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs("WT='~/wt'; cd \"$WT\" && make")).toEqual([undefined]);
  expect(makeDirs("WT=~'/wt'; cd \"$WT\" && make")).toEqual([undefined]);
  expect(makeDirs('WT=/..; cd ~$WT && make')).toEqual([undefined]);
  expect(makeDirs('WT=/wt; cd ~$WT && make')).toEqual([undefined]);
  expect(makeDirs('WT=/wt; cd ~"$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/repo:~; cd "$WT" && make')).toEqual([undefined]);

  // Rejects dynamic, unknown, reassigned, shadowed, single-quoted, escaped, word-split, or control-flow-uncertain vars
  expect(makeDirs('cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=$(pwd); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT="$OTHER"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=""; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; WT=/tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; WT+=/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; unset WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; read WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; read -aWT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; read -raWT <<< /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; read -ersaWT <<< /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; read -rAWT <<< /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; printf -v WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; print -v WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; print -vWT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; print -rv WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; print -rvWT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; print -f "%s" -v WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; print -r "$WT"; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; printf "WT=%s\\n" "$WT"; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; [[ -d "$WT" ]] && cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; trap \'rm -rf /tmp/x\' EXIT; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('HOME=/main; WT=/tmp/wt; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; cd "$WT" < /dev/null && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; set -euo pipefail; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; set -- "$WT"; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt; stat -f "%N" /; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('if [[ -d /tmp/wt ]]; then WT=/tmp/wt; cd "$WT" && make; fi')).toEqual(["/tmp/wt"]);

  // Path-qualified builtins, partial/failing operands, shadowed/disabled builtins, and post-eval/source taint
  expect(makeDirs('/bin/export WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('./declare WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('export 123=bad WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('declare 123=bad WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('readonly R=1; readonly R=2 WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('readonly R=1; R=2 WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('export X=$(echo 1) WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('eval "HOME=/main"; WT=~/sub; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('eval "trap \'WT=/main\' DEBUG"; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('eval "readonly WT=/main"; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('eval "typeset -i WT"; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('source <(echo HOME=/main); WT=~/sub; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('if true; then eval "HOME=/main"; fi; WT=~/sub; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('declare() { :; }; declare WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('function export { :; }; export WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('alias export=true; export WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('enable -n declare; declare WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('disable export; export WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);

  // Zsh short-form compounds, foreach, always, pattern-matching unset/typeset -m, zmodload/stat/zstyle, arithmetic, case patterns, special vars
  expect(makeDirs('repeat 0 { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('if (( 0 )) { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('while (( 0 )) { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('until (( 1 )) { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('for ((i=0;i<0;i++)) { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('if [[ 0 -eq 1 ]] { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('for x in; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('for x in; { WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('repeat 0; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('foreach x ()\nWT=/tmp/wt\nend\ncd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; repeat 1 WT=/main; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; repeat 1 unset WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; if [[ 1 -eq 1 ]] unset WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; for ((i=0;i<1;i++)) unset WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; { false; } always { WT=/main; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; { false; } always { unset WT; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; unset -m "(WT)"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; typeset -L 1 -m "(WT)"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; printf "%*s" "WT=1" x; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; print -f "%*s" "WT=1" x; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (( WT **= 1 )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (( WT ||= 1 )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (( WT &&= 1 )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (( WT ^^= 1 )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (( WT[0] = 1 )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (( WT[0]++ )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('X=WT; WT=/tmp/wt; (( $X = 1 )); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; case a in a) (( WT = 1 ));; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; case a in ${WT::=/main}) :;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; case a in x) :;; a|${a[WT=1]}) :;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; zmodload zsh/stat; zstat -A WT /; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; stat -A WT /; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; zstyle -s :foo bar WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('MAPFILE=/tmp/wt; mapfile <<< /main; cd "$MAPFILE" && make')).toEqual([undefined]);
  expect(makeDirs('reply=/tmp/wt; read -A <<< /main; cd "$reply" && make')).toEqual([undefined]);
  expect(makeDirs('BASH_REMATCH=/tmp/wt; [[ /main =~ .* ]]; cd "$BASH_REMATCH" && make')).toEqual([undefined]);
  expect(makeDirs('MATCH=/tmp/wt; [[ /main =~ .* ]]; cd "$MATCH" && make')).toEqual([undefined]);
  expect(makeDirs('match=/tmp/wt; [[ /main =~ (.*) ]]; cd "$match" && make')).toEqual([undefined]);
  expect(makeDirs('status=/tmp/wt; false; cd "$status" && make')).toEqual([undefined]);
  expect(makeDirs('cdpath=(/); WT=main; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('HOME=/main; cd && make')).toEqual([undefined]);
  expect(gitDir('WT=git; git -C =$WT status')).toBeUndefined();

  // Redirections on assignment, declaration, or compound commands leave vars unresolved
  expect(makeDirs('WT=/tmp/wt < /nonexistent_xyz; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('export WT=/tmp/wt < /nonexistent_xyz; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('declare WT=/tmp/wt < /nonexistent_xyz; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('readonly WT=/tmp/wt < /nonexistent_xyz; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('export WT=/tmp/wt >&99; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('< /nonexistent_xyz WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('{ WT=/tmp/wt; } < /nonexistent_xyz; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('if true; then WT=/tmp/wt; else WT=/tmp/wt; fi < /nonexistent_xyz; cd "$WT" && make')).toEqual([undefined]);

  // time / time -p / coproc with function definitions and zsh single-line brace functions isolate vars
  expect(makeDirs('time function f { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('time -p function f { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() time { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() time case a in *) WT=/tmp/wt;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('time function f case a in *) WT=/tmp/wt;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('coproc function f { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() { WT=/tmp/wt }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('{ WT=/tmp/wt } | cat; cd "$WT" && make')).toEqual([undefined]);

  // zsh builtins set -A/+A, integer, float, private, typeset -L N -T, printf/print %d, strftime -s, trap DEBUG
  expect(makeDirs('WT=/tmp/a; set -A WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; set +A WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; set -eA WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; set +eA WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; set -AWT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; set -o noglob -A WT /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; set -A "$TARGET" /tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; integer WT=1; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; float WT=1; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; private WT=/tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('integer WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('float WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; typeset -L 10 -T WT wt; wt=(/tmp/b); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; printf "%d\\n" "WT=1"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; print -f "%d\\n" "WT=1"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; strftime -s WT "%Y" 0; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; trap \'WT=/tmp/b\' DEBUG; true; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT==ls; cd "$WT" && make')).toEqual([undefined]);

  // Arithmetic/indirect parameter mutations in inputs, < file, array subscripts, [[ ... ]], substring, $[], zsh (P)
  expect(makeDirs('WT=/tmp/a; : <<< "$((WT=1))"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : <<< "${WT::=/tmp/b}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : <<EOF\n$((WT=1))\nEOF\ncd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : < "$((WT=1))"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : < "${WT::=/tmp/b}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "${a[WT=1]}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "${x:WT=1}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "${x:0:WT=1}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "$[WT=1]"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : $[ WT = 1 ]; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; a[WT=1]=foo; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; unset "a[WT=1]"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; [ -v "a[WT=1]" ]; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; [[ WT=1 -eq 1 ]]; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; [[ a -eq 1 && 1 -eq WT=1 ]]; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; repeat WT=1; do :; done; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; for((0;WT=1;0)); do break; done; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('X=WT; WT=/tmp/a; : ${(P)X::=/tmp/b}; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "${(L)WT::=/tmp/b}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "${WT[1]::=/tmp/b}"; cd "$WT" && make')).toEqual([undefined]);

  // HOME reassignment disables tilde expansion in assignments and path resolution
  expect(makeDirs('HOME=/main; WT=~/sub; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('HOME=/main; WT=~; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('HOME=/main; WT=sub; cd ~/$WT && make')).toEqual([undefined]);
  expect(makeDirs('export HOME=/main; WT=~/sub; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('unset HOME; WT=~/sub; cd "$WT" && make')).toEqual([undefined]);
  expect(gitDir('HOME=/main; WT=~/sub; git -C "$WT" status')).toBeUndefined();
  expect(gitDir('HOME=/main; WT=sub; git -C ~/$WT status')).toBeUndefined();
  expect(makeDirs('HOME=/main; WT=sub; env -C ~/$WT make')).toEqual([undefined]);
  expect(makeDirs('HOME=/main; WT=sub; sudo -D ~/$WT make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; wait -p WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; : "${WT:=/tmp/b}"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; ((WT=1)); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; declare -n REF=WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; declare +x -n REF=WT; REF=/tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; typeset +x -n REF=WT; REF=/tmp/b; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; typeset -T WT wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('local WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('declare +x WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() { WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('function f { WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('function f\n{ WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() case a in *) WT=/tmp/wt;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('function f case a in *) WT=/tmp/wt;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() { declare WT=/tmp/wt; }; f; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() { typeset WT=/tmp/wt; }; f; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('f() WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('() { declare WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('function { declare WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; f() case a in *) eval "$X";; esac; f; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('coproc { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('coproc job { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('coproc case a in *) WT=/tmp/wt;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('coproc { cd /tmp/wt; true; }; make')).toEqual(["/repo"]);
  expect(makeDirs('coproc cd /tmp/wt; make')).toEqual(["/repo"]);
  expect(makeDirs('WT=/tmp/wt; coproc WT { true; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('{ true; WT=/tmp/wt; } & cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/a; for x in 1 2; do cd "$WT" && make; WT=/tmp/b; done')).toEqual([undefined]);
  expect(makeDirs("WT=/tmp/wt; cd '$WT' && make")).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; cd "\\$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT="/tmp/my wt"; cd $WT && make')).toEqual([undefined]);
  expect(makeDirs('IFS=/; WT=/tmp/wt; cd $WT && make')).toEqual([undefined]);
  expect(makeDirs('IFS=/; WT=/tmp/wt; cd "$WT" && make')).toEqual(["/tmp/wt"]);
  expect(makeDirs('WT=/tmp/wt cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('(WT=/tmp/wt); cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt | cat; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt & cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('false && WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('if true; then WT=/tmp/wt; fi; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; eval "true"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; source /tmp/env.sh; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=-L; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=-; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=+1; cd -- "$WT" && make')).toEqual([undefined]);
  expect(gitDir('WT=/tmp/wt git -C "$WT" status')).toBeUndefined();
  expect(gitDir("WT=/tmp/wt; git -C '$WT' status")).toBeUndefined();
  expect(gitDir('WT=/tmp/a; WT=/tmp/b; git -C "$WT" status')).toBeUndefined();
  expect(gitDir('WT=/..; git -C ~$WT status', "/repo/sub")).toBeUndefined();
  expect(gitDir('f() { WT=/tmp/wt; }; git -C "$WT" status')).toBeUndefined();
  expect(gitDir('coproc { true; WT=/tmp/wt; }; git -C "$WT" status')).toBeUndefined();
  expect(gitDir('WT=/tmp/wt; sh -c \'git -C "$WT" status\'')).toBeUndefined();
  expect(gitDir("sh -c 'WT=/tmp/wt; git -C \"$WT\" status'")).toBe("/tmp/wt");

  // FD-allocation redirections {VAR}>..., delayed function execution after eval/source,
  // zsh `-` precommand modifier, leading compound redirections, quoted-colon tilde, set -k/-o, and chpwd
  expect(makeDirs('WT=/tmp/wt; exec {WT}>/dev/null; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; : {WT}>/dev/null; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; : {WT}>&1; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; : {WT}>>/dev/null; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; : {WT}<>/dev/null; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; (true) {WT}>/dev/null; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; f() { cd "$WT" && make; }; eval "$X"; f')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; f() { cd "$WT" && make; }; source /tmp/env.sh; f')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; f() { cd "$WT" && make; }; . /tmp/env.sh; f')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; - unset WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; "-" unset WT; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; - eval "WT=/main"; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; - read WT <<< /main; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; - typeset WT=/main; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('< /nonexistent_xyz { true; WT=/tmp/wt; }; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('< /nonexistent_xyz case a in *) true; WT=/tmp/wt;; esac; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs("WT='/tmp/wt:'~; cd \"$WT\" && make")).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; set -k; : WT=/main; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('WT=/tmp/wt; set -o keyword; : WT=/main; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs('set -o cdablevars; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
  expect(makeDirs("set -o rcquotes; WT='/tmp/wt''/sub'; cd \"$WT\" && make")).toEqual([undefined]);
  expect(makeDirs('chpwd() { builtin cd -q /main; }; WT=/tmp/wt; cd "$WT" && make')).toEqual([undefined]);
});
