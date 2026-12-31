// Shell parsing shared by the Bash PreToolUse guards. It follows quotes, substitutions,
// heredocs, here-strings, redirections, `cd`, `sh -c`, `eval`, wrappers such as `sudo`
// and `env`, `find -exec`, scripts piped into a shell, and commands run over `ssh`. It
// cannot see through aliases, script files, package scripts, expanded variables or the
// output of a command substitution, which stays in its word unexpanded.
import { homedir } from "node:os";
import { basename, resolve } from "node:path";

const MAX_DEPTH = 8;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const SHELL_LONG_VALUE_OPTIONS = new Set(["--rcfile", "--init-file"]);
const FISH_VALUE_OPTIONS = new Set([
  "-c", "-C", "-d", "-o", "-p", "-f",
  "--command", "--init-command", "--debug", "--debug-output", "--profile", "--profile-startup", "--features",
]);
const SHELL_KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "do", "while", "until"]);
const DECLARATION_BUILTINS = new Set(["declare", "export", "float", "integer", "local", "private", "readonly", "typeset"]);
const LITERAL_DECLARATION_BUILTINS = new Set(["declare", "export", "readonly", "typeset"]);
const TAINT_ALL_BUILTINS = new Set([
  "nameref", "let", "zparseopts", "sysread", "zselect",
  "alias", "unalias", "disable", "enable", "setopt", "unsetopt", "shopt", "emulate",
  "zmodload", "zstyle", "zstat", "zregexparse", "zsystem", "pcre_match", "ztcp", "zsocket", "zpty",
  "autoload", "functions",
]);
const PRINTF_NUMERIC_SPEC = /(?:^|[^%])(?:%%)*%[-+ #0']*(?:\d+\$)?[-+ #0']*(?:\*(?:\d+\$)?|(?:\d+)?(?:\.\*(?:\d+\$)?|(?:\.\d+)?(?:hh|ll|[hljtzL])?[diuoxXfFeEgGaA]))/;
const SIMPLE_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Shell-managed or dynamically changing variables that must never be cached as static literal paths.
const SPECIAL_SHELL_VARS = new Set([
  "PWD", "OLDPWD", "HOME", "IFS", "CDPATH", "PATH", "cdpath", "path", "fpath",
  "OPTIND", "OPTARG", "RANDOM", "SECONDS", "LINENO",
  "EPOCHSECONDS", "EPOCHREALTIME", "SRANDOM", "SHLVL",
  "PIPESTATUS", "pipestatus", "STATUS", "status", "REPLY", "reply", "_",
  "MAPFILE", "BASH_REMATCH", "MATCH", "MBEGIN", "MEND", "match", "mbegin", "mend",
  "DIRSTACK", "dirstack", "TRY_BLOCK_ERROR", "TRY_BLOCK_INTERRUPT",
  "ERRNO", "HISTCMD", "FUNCNAME", "BASH_ARGV", "BASH_ARGC", "GROUPS",
]);
const VAR_MUTATING_BUILTINS = new Set(["read", "mapfile", "readarray", "vared", "getopts"]);
const SET_SAFE_O_OPTIONS = new Set(["pipefail", "errexit", "nounset", "xtrace", "verbose", "noglob", "noclobber"]);
const LOOP_KEYWORDS = new Set(["while", "until", "for", "select", "repeat", "foreach"]);
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\n]*\])?\+?=/;
const COMPOUND_OPEN = { while: "done", until: "done", for: "done", select: "done", repeat: "done", foreach: "end", if: "fi", case: "esac" };
const COMPOUND_CLOSE = new Set(Object.values(COMPOUND_OPEN));
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "-"]);
/** git's global options that take the next word as their value, for the guards that read git commands. */
export const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);
/**
 * Whether the shell fills in part of `word` from a variable, a command substitution or a brace
 * expansion, so its value is unknown to a guard. parseScript drops quoting, so a quoted `$` counts too.
 */
export const expands = (word) => /[$`]|\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(word);
/** Whether `word` contains a zsh/POSIX glob metacharacter (`*`, `?`, or `[`). */
export const GLOB = /[*?[]/;

/** Whether zsh glob `pattern` (`*`, `?` and `[…]`) can match `name`, ignoring case. A pattern it cannot read counts as a match. */
export function globMatches(pattern, name) {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === "*") source += ".*";
    else if (c === "?") source += ".";
    else if (c === "[") {
      // Find the closing `]`, skipping POSIX character classes (`[:alpha:]`, `[=a=]`, `[.ch.]`)
      // whose inner `]` does not end the bracket expression.
      let j = i + 1;
      if (pattern[j] === "!" || pattern[j] === "^") j += 1;
      if (pattern[j] === "]") j += 1;
      let hasPosixClass = false;
      let close = -1;
      while (j < pattern.length) {
        if (pattern[j] === "[" && (pattern[j + 1] === ":" || pattern[j + 1] === "=" || pattern[j + 1] === ".")) {
          const marker = pattern[j + 1];
          const endClass = pattern.indexOf(`${marker}]`, j + 2);
          if (endClass !== -1) {
            hasPosixClass = true;
            j = endClass + 2;
            continue;
          }
        }
        if (pattern[j] === "]") {
          close = j;
          break;
        }
        j += 1;
      }
      if (close !== -1) {
        if (hasPosixClass) {
          source += ".";
        } else {
          const set = pattern.slice(i + 1, close).replace(/^[!^]/, "^").replace(/[\\\]]/g, "\\$&");
          source += `[${set}]`;
        }
        i = close;
      } else {
        source += "\\[";
      }
    } else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`, "i").test(name);
  } catch {
    return true;
  }
}
/**
 * gh's first `count` subcommand words in `words` (a gh command), skipping options: `path`, the
 * index after them (`next`), the last -R/--repo value given before them (`repo`), and the first
 * other option before them (`other`). gh reads such an option wherever it appears, and may take
 * the next word as its value, so a guard cannot trust `path` when `other` is set.
 */
export function ghSubcommands(words, count) {
  const path = [];
  let repo;
  let other;
  let i = 1;
  while (i < words.length && path.length < count) {
    const word = words[i];
    if (word === "-R" || word === "--repo") {
      repo = words[i + 1];
      i += 2;
    } else if (/^(?:-R.|--repo=)/.test(word)) {
      repo = word.replace(/^(?:-R=?|--repo=)/, "");
      i += 1;
    } else {
      if (word.startsWith("-")) other ??= word;
      else path.push(word);
      i += 1;
    }
  }
  return { path, next: i, repo, other };
}
// Commands that run another command, with their options that take a value.
const WRAPPERS = {
  arch: ["-e", "-arch"],
  builtin: [],
  caffeinate: ["-t", "-w"],
  command: [],
  doas: ["-u", "-C"],
  env: ["-a", "-u", "-P", "-S", "-C", "--argv0", "--unset", "--split-string", "--chdir"],
  exec: ["-a"],
  nice: ["-n", "--adjustment"],
  "no-session-env": [],
  // zsh precommand modifiers
  nocorrect: [],
  noglob: [],
  nohup: [],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  sshpass: ["-p", "-f", "-d", "-P"],
  sudo: ["-u", "-g", "-h", "-p", "-r", "-t", "-C", "-D", "-R", "-T", "-U",
    "--user", "--group", "--host", "--prompt", "--role", "--type", "--close-from", "--chdir", "--chroot", "--command-timeout", "--other-user"],
  time: ["-f", "-o", "--format", "--output"],
  timeout: ["-s", "-k", "--signal", "--kill-after"],
  xargs: ["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s", "--arg-file", "--delimiter",
    "--max-args", "--max-procs", "--max-chars"],
  xcrun: ["--sdk", "--toolchain"],
};
// ssh options that take a value (`man ssh`).
const SSH_VALUE_LETTERS = "BbcDEeFIiJLlmOoPpQRSWw";
// ssh -o options whose value is a command run locally through the user's shell.
const SSH_LOCAL_COMMAND = /^\s*(?:ProxyCommand|LocalCommand|KnownHostsCommand)\s*(?:=\s*|\s+)(.+)$/is;
// ssh -o option whose value is the command to run on the remote host.
const SSH_REMOTE_COMMAND = /^\s*RemoteCommand\s*(?:=\s*|\s+)(.+)$/is;
// ssh options that keep it from reading standard input.
const SSH_NO_STDIN = new Set(["-n", "-f", "-N"]);
// What a word that holds xargs' replace string (`-I {}`) reads as: the input fills it in, so
// `expands` reports it as unknown.
const FILLED = "${xargs}";
// Options allowed on a single replace-only `xargs` (`-I`, standalone `-i`, or `--replace[=<str>]`)
// that preserve single-word substitution and cannot revert xargs to appending/splicing.
const XARGS_SAFE_SHORT_BOOL = new Set(["0", "o", "p", "r", "t", "x"]);
const XARGS_SAFE_SHORT_VALUE = new Set(["a", "d", "E", "P", "R", "S", "s"]);
const XARGS_SAFE_LONG_BOOL = new Set(["--null", "--open-tty", "--interactive", "--no-run-if-empty", "--verbose", "--exit"]);
const XARGS_SAFE_LONG_VALUE = new Set(["--arg-file", "--delimiter", "--max-procs", "--max-chars"]);
// find actions that run a command up to `;` or `{} +`.
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

const ANSI_C_ESCAPES = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };

/** Index of the quote closing a string opened at `start`, past backslash escapes when `escapes`; source.length when unclosed. */
function closeQuote(source, start, quote, escapes) {
  let i = start + 1;
  while (i < source.length && source[i] !== quote) i += escapes && source[i] === "\\" ? 2 : 1;
  return Math.min(i, source.length);
}

/**
 * The ANSI-C `$'…'` string starting at `start`: its text and the index just past the closing
 * quote (or source.length when unclosed). Decodes single-character escapes (`\'`, `\\`, `\n`, …)
 * so scripts passed to `sh -c` or `eval` keep their real quotes, and prefixes `$` when any other
 * escape (such as `\x6d` or `\u…`) remains so `expands()` still treats the word as shell-filled.
 */
export function ansiCQuote(source, start) {
  let j = start + 2;
  let text = "";
  let unknown = false;
  while (j < source.length && source[j] !== "'") {
    if (source[j] === "\\" && j + 1 < source.length) {
      const next = source[j + 1];
      if (Object.hasOwn(ANSI_C_ESCAPES, next)) text += ANSI_C_ESCAPES[next];
      else {
        unknown = true;
        text += `\\${next}`;
      }
      j += 2;
    } else {
      text += source[j];
      j += 1;
    }
  }
  return { text: unknown ? `$${text}` : text, end: j < source.length ? j + 1 : source.length };
}

function pushSub(substitutions, substitutionSpans, body, bodySpan) {
  if (!substitutions) return;
  substitutions.push(body);
  substitutionSpans?.push(bodySpan);
}

/**
 * Extracts a command substitution at `start` and appends it to `substitutions`. Inside
 * double-quoted `${…}` (`dialectAmbiguous`), zsh unescapes `\"` in backticks while bash and
 * `/bin/sh` leave `\"` literal, so both interpretations are queued when they differ.
 */
function pushSubstitution(source, start, doubleQuoted, dialectAmbiguous, substitutions, substitutionSpans) {
  const result = substitution(source, start, doubleQuoted);
  pushSub(substitutions, substitutionSpans, result.body, result.bodySpan);
  if (dialectAmbiguous && doubleQuoted && source[start] === "`") {
    const unquoted = substitution(source, start, false);
    if (unquoted.body !== result.body) pushSub(substitutions, substitutionSpans, unquoted.body, unquoted.bodySpan);
  }
  return result;
}

/**
 * The double-quoted `"…"` string starting at `start`: its text (with double-quote escapes
 * removed and substitutions or parameter expansions kept raw) and the index just past the
 * closing quote (or source.length when unclosed). When `substitutions` is given, any command
 * substitution inside the string (including inside nested `${…}`) is appended to it.
 */
export function doubleQuote(source, start, substitutions, substitutionSpans, inDoubleQuotedParam = false) {
  let j = start + 1;
  let text = "";
  while (j < source.length && source[j] !== '"') {
    if (source[j] === "\\" && j + 1 < source.length && '"\\$`\n'.includes(source[j + 1])) {
      if (source[j + 1] !== "\n") text += source[j + 1];
      j += 2;
    } else if (source[j] === "$" && source[j + 1] === "{") {
      const { end } = parameterExpansion(source, j, true, substitutions, substitutionSpans);
      text += source.slice(j, end);
      j = end;
    } else if (source[j] === "$" && source[j + 1] === "(" && source[j + 2] === "(") {
      const arithEnd = arithmetic(source, j + 1, substitutions, substitutionSpans);
      if (arithEnd !== undefined) {
        text += source.slice(j, arithEnd);
        j = arithEnd;
      } else {
        const { body, end, bodySpan } = substitution(source, j);
        pushSub(substitutions, substitutionSpans, body, bodySpan);
        text += source.slice(j, end);
        j = end;
      }
    } else if ((source[j] === "$" && source[j + 1] === "(") || source[j] === "`") {
      const { end } = pushSubstitution(source, j, true, inDoubleQuotedParam, substitutions, substitutionSpans);
      text += source.slice(j, end);
      j = end;
    } else {
      text += source[j];
      j += 1;
    }
  }
  return { text, end: j < source.length ? j + 1 : source.length };
}

/**
 * The parameter expansion `${…}` starting at `start`: the index just past its matching `}`
 * (or source.length when unclosed). Tracks nested `${…}`, quotes, escapes, and command
 * substitutions so `(` and `)` inside `${…}` stay plain characters. Inside double quotes
 * (`doubleQuoted`), single quotes are literal as in POSIX and zsh, while nested double quotes
 * still quote `}`.
 */
export function parameterExpansion(source, start, doubleQuoted, substitutions, substitutionSpans) {
  let j = start + 2;
  while (j < source.length) {
    const c = source[j];
    if (c === "}") return { end: j + 1 };
    if (c === "\\") j += 2;
    else if (c === "$" && source[j + 1] === "{") j = parameterExpansion(source, j, doubleQuoted, substitutions, substitutionSpans).end;
    else if (c === "$" && source[j + 1] === "(" && source[j + 2] === "(") {
      const arithEnd = arithmetic(source, j + 1, substitutions, substitutionSpans);
      if (arithEnd !== undefined) j = arithEnd;
      else {
        const { body, end, bodySpan } = substitution(source, j);
        pushSub(substitutions, substitutionSpans, body, bodySpan);
        j = end;
      }
    } else if ((c === "$" && source[j + 1] === "(") || c === "`") {
      j = pushSubstitution(source, j, doubleQuoted, doubleQuoted, substitutions, substitutionSpans).end;
    } else if (c === '"') j = doubleQuote(source, j, substitutions, substitutionSpans, doubleQuoted).end;
    else if (!doubleQuoted && c === "$" && source[j + 1] === "'") j = closeQuote(source, j + 1, "'", true) + 1;
    else if (!doubleQuoted && c === "'") j = closeQuote(source, j, "'", false) + 1;
    else j += 1;
  }
  return { end: source.length };
}

/** Whether the reserved word `name` starts at `i`: at a word boundary and followed by one. */
const reserved = (source, i, name) => source.startsWith(name, i)
  && (i === 0 || /[\s;&|(]/.test(source[i - 1]))
  && (i + name.length === source.length || /[\s;&|)]/.test(source[i + name.length]));

/**
 * Reads the delimiter word after a `<<` heredoc operator starting at `start`, including an
 * optional leading `-` (`<<-`) and horizontal whitespace. Returns `{ delimiter, stripTabs,
 * quoted, end }`, or `undefined` when no delimiter word is present (such as before a newline,
 * operator, or `#` comment).
 */
function heredocDelimiter(source, start) {
  let i = start;
  const stripTabs = source[i] === "-";
  if (stripTabs) i += 1;
  while (source[i] === " " || source[i] === "\t") i += 1;
  let delimiter = "";
  let quoted = false;
  let hasToken = false;
  while (i < source.length && !/[ \t\n;&|()<>]/.test(source[i])) {
    const c = source[i];
    if (!hasToken && c === "#") break;
    if (c === "'") {
      quoted = true;
      hasToken = true;
      const close = source.indexOf("'", i + 1);
      const stop = close === -1 ? source.length : close;
      delimiter += source.slice(i + 1, stop);
      i = close === -1 ? source.length : close + 1;
    } else if (c === '"') {
      quoted = true;
      hasToken = true;
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < source.length && '"\\$`\n'.includes(source[i + 1])) {
          if (source[i + 1] !== "\n") delimiter += source[i + 1];
          i += 2;
        } else {
          delimiter += source[i];
          i += 1;
        }
      }
      if (i < source.length) i += 1;
    } else if (c === "$" && source[i + 1] === "'") {
      quoted = true;
      hasToken = true;
      const { text, end } = ansiCQuote(source, i);
      delimiter += text;
      i = end;
    } else if (c === "\\") {
      if (source[i + 1] === "\n") {
        i += 2;
        continue;
      }
      quoted = true;
      hasToken = true;
      delimiter += source[i + 1] ?? "";
      i += 2;
    } else {
      hasToken = true;
      delimiter += c;
      i += 1;
    }
  }
  return hasToken ? { delimiter, stripTabs, quoted, end: i } : undefined;
}

/**
 * Reads a heredoc body starting at `start` (just after the opening line's `\n`) until a line
 * matching `delimiter` (after stripping leading tabs when `stripTabs` is true) or the end of
 * `source`. When `allowParenClose` is true (the last heredoc inside `$(…)`), also recognizes
 * Bash's same-line `<delimiter>)` terminator, leaving `end` at `)` so the caller closes `$(…)`.
 */
function readHeredoc(source, start, delimiter, stripTabs, allowParenClose = false) {
  const lines = [];
  let i = start;
  while (i < source.length) {
    const lineStart = i;
    const newline = source.indexOf("\n", i);
    const stop = newline === -1 ? source.length : newline;
    const line = source.slice(lineStart, stop);
    const stripped = stripTabs ? line.replace(/^\t+/, "") : line;
    if (stripped === delimiter) return { text: lines.join("\n"), end: newline === -1 ? source.length : newline + 1 };
    if (allowParenClose && stripped.startsWith(`${delimiter})`)) {
      const leadingTabs = line.length - stripped.length;
      return { text: lines.join("\n"), end: lineStart + leadingTabs + delimiter.length };
    }
    i = newline === -1 ? source.length : newline + 1;
    lines.push(line);
  }
  return { text: lines.join("\n"), end: i };
}

/**
 * Scans an array assignment subscript `[…]` starting at `open` (after an identifier), returning
 * the index just past `]` when followed by `=` or `+=`, or `undefined` otherwise. Tracks nested
 * brackets, quotes, parameter expansions, and command substitutions so `<<` inside `a[1<<2]=3`
 * is not mistaken for a heredoc while still collecting any substitutions inside the subscript.
 */
function arraySubscript(source, open, substitutions, substitutionSpans) {
  let depth = 1;
  const found = substitutions ? [] : undefined;
  const foundSpans = substitutionSpans ? [] : undefined;
  let i = open + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") i += 2;
    else if (c === "\n") return undefined;
    else if (c === "$" && source[i + 1] === "'") i = closeQuote(source, i + 1, "'", true) + 1;
    else if (c === "$" && source[i + 1] === "{") i = parameterExpansion(source, i, false, found, foundSpans).end;
    else if (c === "$" && source[i + 1] === "(") {
      const arithEnd = source[i + 2] === "(" ? arithmetic(source, i + 1, found, foundSpans) : undefined;
      if (arithEnd !== undefined) i = arithEnd;
      else {
        const { body, end, bodySpan } = substitution(source, i);
        pushSub(found, foundSpans, body, bodySpan);
        i = end;
      }
    } else if (c === "`") {
      const { body, end, bodySpan } = substitution(source, i);
      pushSub(found, foundSpans, body, bodySpan);
      i = end;
    } else if (c === "'") i = closeQuote(source, i, "'", false) + 1;
    else if (c === '"') i = doubleQuote(source, i, found, foundSpans).end;
    else if (c === "[") {
      depth += 1;
      i += 1;
    } else if (c === "]") {
      if ((depth -= 1) === 0) {
        const after = i + 1;
        if (source[after] !== "=" && !(source[after] === "+" && source[after + 1] === "=")) return undefined;
        if (found) substitutions.push(...found);
        if (foundSpans) substitutionSpans.push(...foundSpans);
        return after;
      }
      i += 1;
    } else i += 1;
  }
  return undefined;
}

/**
 * Scans an arithmetic expansion `$((…))` or arithmetic command `((…))` whose `((` starts at
 * `open`. Returns the index just past its matching `))`, or `undefined` when the `((` is not
 * closed by `))` (such as `$((cmd); other)`, a subshell inside `$(…)`) or contains a quote
 * outside `[…]` subscripts. Inside arithmetic, `<<` and `<<=` are bitwise shifts, not heredocs;
 * any nested command substitutions are appended to `substitutions` when matched.
 */
export function arithmetic(source, open, substitutions, substitutionSpans) {
  let depth = 1;
  let brackets = 0;
  const found = substitutions ? [] : undefined;
  const foundSpans = substitutionSpans ? [] : undefined;
  let i = open + 2;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") i += 2;
    else if (c === "$" && source[i + 1] === "'") i = closeQuote(source, i + 1, "'", true) + 1;
    else if (c === "$" && source[i + 1] === "{") i = parameterExpansion(source, i, false, found, foundSpans).end;
    else if (c === "$" && source[i + 1] === "(") {
      const arithEnd = source[i + 2] === "(" ? arithmetic(source, i + 1, found, foundSpans) : undefined;
      if (arithEnd !== undefined) i = arithEnd;
      else {
        const { body, end, bodySpan } = substitution(source, i);
        pushSub(found, foundSpans, body, bodySpan);
        i = end;
      }
    } else if (c === "`") {
      const { body, end, bodySpan } = substitution(source, i);
      pushSub(found, foundSpans, body, bodySpan);
      i = end;
    } else if (c === "[") {
      brackets += 1;
      i += 1;
    } else if (c === "]") {
      brackets = Math.max(0, brackets - 1);
      i += 1;
    } else if (c === "'") {
      if (brackets === 0) return undefined;
      i = closeQuote(source, i, "'", false) + 1;
    } else if (c === '"') {
      if (brackets === 0) return undefined;
      i = doubleQuote(source, i, found, foundSpans).end;
    } else if (c === "(") {
      depth += 1;
      i += 1;
    } else if (c === ")") {
      if (depth === 1) {
        if (source[i + 1] !== ")") return undefined;
        if (found) substitutions.push(...found);
        if (foundSpans) substitutionSpans.push(...foundSpans);
        return i + 2;
      }
      depth -= 1;
      i += 1;
    } else i += 1;
  }
  return undefined;
}

/**
 * Whether an array assignment `name=(…)` or `name+=(…)` is valid at the next word of `argv`:
 * either at leading assignment position (after only unquoted shell keywords and earlier
 * assignments) or as an argument to an unquoted declaration builtin (`local`, `typeset`,
 * `declare`, `readonly`, `export`).
 */
function canAssignArray(argv, quoted) {
  for (let j = 0; j < argv.length; j += 1) {
    const arg = argv[j];
    if (!quoted[j] && SHELL_KEYWORDS.has(arg)) continue;
    if (ASSIGNMENT_WORD.test(arg)) continue;
    return !quoted[j] && DECLARATION_BUILTINS.has(arg);
  }
  return true;
}

/**
 * Scans a zsh/bash array assignment `(…)` whose `(` starts at `open` (directly following an
 * unquoted `name=` or `name+=`). Returns the index just past its matching `)` when followed by
 * EOF or a shell delimiter, or `undefined` when unclosed, when trailing text is attached to `)`,
 * when a pending heredoc would be consumed by an embedded newline, or when an unquoted shell
 * control/redirection operator or bare `(` appears (which can trigger bash's line-by-line
 * syntax-error recovery). Tracks quotes, escapes, `#` comments, parameter expansions `${…}`,
 * arithmetic `$((…))`, command substitutions `$(…)` / `` `…` ``, and `<(…)` / `>(…)` process
 * substitutions so guards still visit every command that runs while evaluating elements.
 */
function arrayAssignment(source, open, substitutions, substitutionSpans, processSubs, processSubSpans, hasPendingHeredocs = false) {
  let atWordStart = true;
  const foundSubs = substitutions ? [] : undefined;
  const foundSubSpans = substitutionSpans ? [] : undefined;
  const foundProcSubs = processSubs ? [] : undefined;
  const foundProcSubSpans = processSubSpans ? [] : undefined;
  let i = open + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      if (hasPendingHeredocs) return undefined;
      atWordStart = true;
      i += 1;
    } else if (c === " " || c === "\t") {
      atWordStart = true;
      i += 1;
    } else if (c === "#" && atWordStart) {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "\\") {
      if (source[i + 1] === "\n" && hasPendingHeredocs) return undefined;
      if (source[i + 1] !== "\n") atWordStart = false;
      i += 2;
    } else if (c === "'") {
      const close = closeQuote(source, i, "'", false);
      if (close >= source.length) return undefined;
      i = close + 1;
      atWordStart = false;
    } else if (c === '"') {
      const { end } = doubleQuote(source, i, foundSubs, foundSubSpans);
      i = end;
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "'") {
      const close = closeQuote(source, i + 1, "'", true);
      if (close >= source.length) return undefined;
      i = close + 1;
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "{") {
      const { end } = parameterExpansion(source, i, false, foundSubs, foundSubSpans);
      i = end;
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "(" && source[i + 2] === "(") {
      const arithEnd = arithmetic(source, i + 1, foundSubs, foundSubSpans);
      if (arithEnd !== undefined) {
        i = arithEnd;
      } else {
        const { body, end, bodySpan } = substitution(source, i);
        pushSub(foundSubs, foundSubSpans, body, bodySpan);
        i = end;
      }
      atWordStart = false;
    } else if (((c === "$" || c === "<" || c === ">") && source[i + 1] === "(") || c === "`") {
      const { body, end, bodySpan } = substitution(source, i);
      if (c === "<" || c === ">") pushSub(foundProcSubs, foundProcSubSpans, body, bodySpan);
      else pushSub(foundSubs, foundSubSpans, body, bodySpan);
      i = end;
      atWordStart = false;
    } else if (c === ")") {
      if (i + 1 < source.length && !/[\s;&|<>)]/.test(source[i + 1])) return undefined;
      if (foundSubs) substitutions.push(...foundSubs);
      if (foundSubSpans) substitutionSpans.push(...foundSubSpans);
      if (foundProcSubs) processSubs.push(...foundProcSubs);
      if (foundProcSubSpans) processSubSpans.push(...foundProcSubSpans);
      return i + 1;
    } else if (c === "(" || c === ";" || c === "&" || c === "|" || c === "<" || c === ">") {
      return undefined;
    } else {
      atWordStart = false;
      i += 1;
    }
  }
  return undefined;
}

/**
 * Unescapes POSIX backtick escapes (`\$`, `` \` ``, `\\`, `\<newline>`, plus `\"` when inside
 * double quotes) from the raw text between `` `…` ``.
 */
function unescapeBacktick(raw, doubleQuoted) {
  let out = "";
  const escaped = doubleQuoted ? '$`\\"\n' : '$`\\\n';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "\\" && i + 1 < raw.length && escaped.includes(raw[i + 1])) {
      if (raw[i + 1] !== "\n") out += raw[i + 1];
      i += 1;
    } else {
      out += raw[i];
    }
  }
  return out;
}

/**
 * The command substitution `$(…)` or `` `…` `` (or process substitution `<(…)`, `>(…)`, `=(…)`)
 * starting at `start`: its script (`body`), the index just past it (`end`), and its direct
 * source span (`bodySpan`, undefined for backticks, arithmetic, or unclosed substitutions).
 * For backtick substitutions, unescapes POSIX backtick backslash sequences (`\$`, `` \` ``,
 * `\\`, `\<newline>`, and `\"` when `doubleQuoted` is true). Tracks nested quotes, expansions,
 * arithmetic `$((…))`/`((…))`, `#` comments, `case … esac` patterns, and `<<` / `<<-` heredoc
 * bodies so quotes, parens, or backticks inside heredocs do not end or swallow the substitution.
 */
export function substitution(source, start, doubleQuoted = false) {
  if (source[start] === "`") {
    const close = closeQuote(source, start, "`", true);
    return {
      body: unescapeBacktick(source.slice(start + 1, close), doubleQuoted),
      end: close < source.length ? close + 1 : source.length,
      bodySpan: undefined,
    };
  }
  if (source[start] === "$" && source[start + 1] === "(" && source[start + 2] === "(") {
    const arithEnd = arithmetic(source, start + 1);
    if (arithEnd !== undefined) return { body: source.slice(start + 2, arithEnd - 1), end: arithEnd, bodySpan: undefined };
  }
  let depth = 1;
  let cases = 0;
  let atWordStart = true;
  let wordStart = -1;
  let heredocs = [];
  let i = start + 2;
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      i += 1;
      for (let idx = 0; idx < heredocs.length; idx += 1) {
        const { delimiter, stripTabs } = heredocs[idx];
        i = readHeredoc(source, i, delimiter, stripTabs, idx === heredocs.length - 1).end;
      }
      heredocs = [];
      atWordStart = true;
      wordStart = -1;
    } else if (c === " " || c === "\t") {
      atWordStart = true;
      wordStart = -1;
      i += 1;
    } else if (c === "#" && atWordStart) {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "\\") {
      if (source[i + 1] !== "\n") {
        atWordStart = false;
        wordStart = -1;
      }
      i += 2;
    } else if (c === "$" && source[i + 1] === "'") {
      i = closeQuote(source, i + 1, "'", true) + 1;
      atWordStart = false;
      wordStart = -1;
    } else if (c === "$" && source[i + 1] === "{") {
      i = parameterExpansion(source, i, false).end;
      atWordStart = false;
      wordStart = -1;
    } else if ((c === "$" || c === "<" || c === ">" || (atWordStart && c === "=")) && source[i + 1] === "(") {
      i = substitution(source, i).end;
      atWordStart = false;
      wordStart = -1;
    } else if (c === "'") {
      i = closeQuote(source, i, "'", false) + 1;
      atWordStart = false;
      wordStart = -1;
    } else if (c === '"') {
      i = doubleQuote(source, i).end;
      atWordStart = false;
      wordStart = -1;
    } else if (c === "`") {
      i = closeQuote(source, i, "`", true) + 1;
      atWordStart = false;
      wordStart = -1;
    } else if (c === "<") {
      let end = i + 1;
      while (source[end] === "<" && !(end === i + 1 && source[end + 1] === "(")) end += 1;
      if (end - i === 2 && !/[>|]/.test(source[end] ?? "")) {
        const heredoc = heredocDelimiter(source, end);
        if (heredoc) {
          heredocs.push(heredoc);
          i = heredoc.end;
          atWordStart = false;
        } else {
          i = end;
          atWordStart = true;
        }
      } else {
        i = end;
        atWordStart = true;
      }
      wordStart = -1;
    } else if (c === ">") {
      atWordStart = true;
      wordStart = -1;
      i += 1;
    } else if (atWordStart && reserved(source, i, "case")) {
      cases += 1;
      atWordStart = false;
      wordStart = -1;
      i += 4;
    } else if (atWordStart && reserved(source, i, "esac")) {
      cases = Math.max(0, cases - 1);
      atWordStart = false;
      wordStart = -1;
      i += 4;
    } else if (c === "[" && !atWordStart && /[A-Za-z0-9_]/.test(source[i - 1] ?? "")) {
      const subEnd = arraySubscript(source, i);
      i = subEnd ?? i + 1;
      wordStart = -1;
    } else if (c === "(" && source[i + 1] === "(" && (atWordStart || source[i - 1] === "{" || source[i - 1] === "!")) {
      const arithEnd = arithmetic(source, i);
      if (arithEnd !== undefined) {
        i = arithEnd;
        atWordStart = true;
      } else {
        depth += 1;
        atWordStart = true;
        i += 1;
      }
      wordStart = -1;
    } else if (c === "(") {
      const arrayEnd = wordStart !== -1 && ASSIGNMENT_PREFIX.test(source.slice(wordStart, i))
        ? arrayAssignment(source, i, undefined, undefined, undefined, undefined, heredocs.length > 0)
        : undefined;
      if (arrayEnd !== undefined) {
        i = arrayEnd;
        atWordStart = true;
      } else {
        depth += 1;
        atWordStart = true;
        i += 1;
      }
      wordStart = -1;
    } else if (c === ")") {
      if (depth === 1 && cases > 0) {
        atWordStart = true;
        wordStart = -1;
        i += 1; // a case pattern
      } else if ((depth -= 1) === 0) {
        return { body: source.slice(start + 2, i), end: i + 1, bodySpan: { start: start + 2, end: i } };
      } else {
        atWordStart = true;
        wordStart = -1;
        i += 1;
      }
    } else if (c === ";" || c === "&" || c === "|") {
      atWordStart = true;
      wordStart = -1;
      i += 1;
    } else {
      if (atWordStart) wordStart = i;
      atWordStart = false;
      i += 1;
    }
  }
  return { body: source.slice(start + 2), end: source.length, bodySpan: undefined };
}

/** The `$(…)` and `` `…` `` substitutions in text the shell expands outside quotes, such as a heredoc body: { start, end, body } each. */
export function substitutionsIn(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      const inner = [];
      const arithEnd = arithmetic(text, i + 1, inner);
      if (arithEnd !== undefined) {
        if (inner.length > 0) found.push({ start: i, end: arithEnd, body: inner.join("\n") });
        i = arithEnd;
      } else {
        const { body, end } = substitution(text, i);
        found.push({ start: i, end, body });
        i = end;
      }
    } else if ((text[i] === "$" && text[i + 1] === "(") || text[i] === "`") {
      const { body, end } = substitution(text, i);
      found.push({ start: i, end, body });
      i = end;
    } else i += 1;
  }
  return found;
}

/**
 * Splits shell source into simple commands. Each command has its argv, the heredoc bodies and
 * here-strings it reads (`inputs`), the scripts of the command substitutions in its words
 * (`substitutions`), which run first, the scripts of the `<(…)` and `>(…)` process substitutions
 * in its words (`processSubs`), which run concurrently over pipes, the operator that ended it
 * (`next`, "|" within a pipeline), and how many `(` open just before it (`opens`) and `)` close
 * just after it (`closes`); the operator after a `)` ends the command that `)` closed. A
 * substitution stays in its word unexpanded, as in `$(cat ref)`.
 */
export function parseScript(source) {
  const commands = [];
  const casePatterns = [];
  const definedFuncs = new Set();
  const recordFuncNames = (argv, startIdx, endIdx) => {
    for (let k = startIdx; k < endIdx; k += 1) {
      const w = argv[k];
      if (!w || SHELL_KEYWORDS.has(w) || w === "function" || w === "time" || w === "-p" || basename(w) === "coproc") continue;
      definedFuncs.add(w);
    }
  };
  const fresh = () => ({
    argv: [],
    quoted: [],
    spans: [],
    inputs: [],
    redirects: [],
    hasRedirects: false,
    substitutions: [],
    substitutionSpans: [],
    processSubs: [],
    processSubSpans: [],
    opens: 0,
    closes: 0,
  });
  let current = fresh();
  let word;
  let wordQuoted = false;
  let wordStart;
  let wordEnd;
  let destination = "argv"; // where the next word goes: argv, drop (a redirection target), or input
  let heredocs = [];
  // Open `case` statements and `(` subshells, innermost last, so the `)` that ends a case
  // pattern is not read as the end of a subshell. `pattern` is the argv index where the
  // current command's pattern starts while one is expected, after `in` or `;;`.
  const nesting = [];
  let pattern;
  let expectCaseIn = false;
  let pendingCaseEvents = [];
  let patternAltWords = 0;
  let patternAltIsWildcard = false;
  let patternHasWildcard = false;
  let patternSawPipe = false;
  let patternSawParen = false;
  const resetPatternState = () => {
    patternAltWords = 0;
    patternAltIsWildcard = false;
    patternHasWildcard = false;
    patternSawPipe = false;
    patternSawParen = false;
  };
  const firstWordIndex = (argv, quoted) => {
    for (let k = 0; k < argv.length; k += 1) {
      if (quoted?.[k]) return k;
      const arg = argv[k];
      if (SHELL_KEYWORDS.has(arg)) continue;
      if (arg === "time") {
        if (argv[k + 1] === "-p" && !quoted?.[k + 1]) k += 1;
        continue;
      }
      return k;
    }
    return -1;
  };
  const firstWord = (argv, quoted) => {
    const idx = firstWordIndex(argv, quoted);
    return idx === -1 ? undefined : argv[idx];
  };
  const functionKeywordIndex = (argv, quoted) => {
    for (let k = 0; k < argv.length; k += 1) {
      if (quoted?.[k]) return -1;
      const arg = argv[k];
      if (arg === "function") return k;
      if (SHELL_KEYWORDS.has(arg) || basename(arg) === "coproc") continue;
      if (arg === "time") {
        if (argv[k + 1] === "-p" && !quoted?.[k + 1]) k += 1;
        continue;
      }
      return -1;
    }
    return -1;
  };
  // Whether a case pattern is being read; a pending unquoted `esac` word at the start of a pattern ends the case instead.
  const inPattern = () => nesting.at(-1) === "case" && pattern !== undefined
    && !(!wordQuoted && word === "esac" && destination === "argv" && firstWord(current.argv, current.quoted) === undefined
      && patternAltWords === 0 && !patternSawPipe && !patternSawParen);

  const endWord = () => {
    if (word === undefined) return;
    if (destination === "argv") {
      const wasInPattern = inPattern();
      const span = { start: wordStart, end: wordEnd };
      current.argv.push(word);
      current.quoted.push(wordQuoted);
      current.spans.push(span);
      const firstIdx = firstWordIndex(current.argv, current.quoted);
      const first = firstIdx === -1 ? undefined : current.argv[firstIdx];
      const fnIdx = functionKeywordIndex(current.argv, current.quoted);
      const isUnquotedFunction = fnIdx !== -1;
      if (!wordQuoted && word === "{" && isUnquotedFunction) {
        // `function NAME … { …; }` defines a function, and zsh's `function { …; }` runs one
        // at once. Drop the keyword and names so the body reads as a `{ …; }` group, checked
        // like the body of `NAME() { …; }`.
        recordFuncNames(current.argv, fnIdx + 1, current.argv.length - 1);
        current.argv.splice(fnIdx, Infinity, "{");
        current.quoted.splice(fnIdx, Infinity, false);
        current.spans.splice(fnIdx, Infinity, span);
        current.funcBody = true;
        current.funcBodyIndex = fnIdx;
        expectCaseIn = false;
      } else if (!wordQuoted && Object.hasOwn(COMPOUND_OPEN, word) && isUnquotedFunction && current.argv.length > fnIdx + 2) {
        // `function NAME case …` / `function NAME if …` etc. (compound-command function body).
        recordFuncNames(current.argv, fnIdx + 1, current.argv.length - 1);
        current.argv.splice(fnIdx, Infinity, word);
        current.quoted.splice(fnIdx, Infinity, false);
        current.spans.splice(fnIdx, Infinity, span);
        current.funcBody = true;
        current.funcBodyIndex = fnIdx;
        expectCaseIn = false;
      } else if (!wordQuoted && word === "in" && ((first === "case" && !current.quoted[firstIdx] && current.argv.length === firstIdx + 3)
        || (expectCaseIn && current.argv.length === 1))) {
        expectCaseIn = false;
        nesting.push("case");
        pattern = current.argv.length;
        resetPatternState();
      } else if (!wordQuoted && word === "esac" && first === "esac" && !current.quoted[firstIdx] && nesting.at(-1) === "case" && !wasInPattern) {
        expectCaseIn = false;
        nesting.pop();
        pattern = undefined;
        resetPatternState();
      } else if (wasInPattern) {
        patternAltWords += 1;
        patternAltIsWildcard = patternAltWords === 1 && !wordQuoted && word === "*";
      } else {
        expectCaseIn = false;
      }
    } else if (destination === "input") current.inputs.push(word);
    else if (destination === "stdin") {
      current.redirects.push(word);
      const inline = processSubScript(word);
      if (inline !== undefined) current.inputs.push(inline);
    } else if (destination === "drop") current.redirects.push(word);
    destination = "argv";
    word = undefined;
    wordQuoted = false;
    wordStart = undefined;
    wordEnd = undefined;
  };
  const pushWithCaseEvents = (cmd, next) => {
    if (pendingCaseEvents.length > 0) {
      cmd.caseEvents = pendingCaseEvents;
      pendingCaseEvents = [];
    }
    commands.push({ ...cmd, next });
  };
  const endCommand = (next) => {
    endWord();
    destination = "argv";
    if (pattern !== undefined) pattern = 0; // the pattern continues in the next command
    const firstIdx = firstWordIndex(current.argv, current.quoted);
    const caseIdx = firstIdx !== -1 && current.argv[firstIdx] === "case" && !current.quoted[firstIdx] ? firstIdx : -1;
    if (next === "\n" && caseIdx !== -1 && current.argv.length === caseIdx + 2) {
      expectCaseIn = true;
    } else if (current.argv.length > 0) {
      expectCaseIn = false;
    }
    const fnIdx = functionKeywordIndex(current.argv, current.quoted);
    const isFunctionHeader = next === "\n" && fnIdx !== -1;
    if (isFunctionHeader) recordFuncNames(current.argv, fnIdx + 1, current.argv.length);
    if (current.argv.length > 0 || current.inputs.length > 0) {
      pushWithCaseEvents(current, next);
      current = fresh();
      if (isFunctionHeader) current.funcBody = true;
    } else if (commands.at(-1)?.next === ")") {
      // Words after `)`, such as a redirection target, belong to the subshell it closed.
      commands.at(-1).redirects.push(...current.redirects);
      if (current.hasRedirects) commands.at(-1).hasRedirects = true;
      if (current.fdVarWrites?.length > 0) {
        (commands.at(-1).fdVarWrites ??= []).push(...current.fdVarWrites);
        current.fdVarWrites = [];
      }
      commands.at(-1).substitutions.push(...current.substitutions);
      commands.at(-1).substitutionSpans.push(...current.substitutionSpans);
      commands.at(-1).processSubs.push(...current.processSubs);
      commands.at(-1).processSubSpans.push(...current.processSubSpans);
      current.redirects = [];
      current.hasRedirects = false;
      current.substitutions = [];
      current.substitutionSpans = [];
      current.processSubs = [];
      current.processSubSpans = [];
      commands.at(-1).next = next;
    } else if (current.redirects.length > 0 || current.hasRedirects || current.substitutions.length > 0 || current.processSubs.length > 0) {
      pushWithCaseEvents(current, next);
      current = fresh();
    } else if (next !== "\n" && next !== "(" && next !== ")") {
      delete current.funcBody;
      delete current.funcBodyIndex;
    }
  };

  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      endCommand("\n");
      i += 1;
      for (const { delimiter, stripTabs, inputs, substitutions, substitutionSpans } of heredocs) {
        const { text, end } = readHeredoc(source, i, delimiter, stripTabs);
        i = end;
        inputs.push(text);
        // The shell expands substitutions in a heredoc whose delimiter is unquoted.
        if (substitutions) {
          for (const { body } of substitutionsIn(text)) {
            substitutions.push(body);
            substitutionSpans?.push(undefined);
          }
        }
      }
      heredocs = [];
    } else if (c === " " || c === "\t") {
      endWord();
      i += 1;
    } else if (c === "#" && word === undefined) {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "'") {
      const close = source.indexOf("'", i + 1);
      const stop = close === -1 ? source.length : close;
      wordStart ??= i;
      word = (word ?? "") + source.slice(i + 1, stop);
      wordQuoted = true;
      i = stop + 1;
      wordEnd = Math.min(i, source.length);
    } else if (c === '"') {
      const { text, end } = doubleQuote(source, i, current.substitutions, current.substitutionSpans);
      wordStart ??= i;
      word = (word ?? "") + text;
      wordQuoted = true;
      i = end;
      wordEnd = end;
    } else if (c === "\\") {
      if (source[i + 1] !== "\n") {
        wordStart ??= i;
        word = (word ?? "") + (source[i + 1] ?? "");
        wordQuoted = true;
        i += 2;
        wordEnd = Math.min(i, source.length);
      } else {
        if (word !== undefined) wordEnd = i + 2;
        i += 2;
      }
    } else if (c === "$" && source[i + 1] === "'") {
      const { text, end } = ansiCQuote(source, i);
      wordStart ??= i;
      word = (word ?? "") + text;
      wordQuoted = true;
      i = end;
      wordEnd = end;
    } else if (c === "$" && source[i + 1] === "{") {
      const { end } = parameterExpansion(source, i, false, current.substitutions, current.substitutionSpans);
      wordStart ??= i;
      word = (word ?? "") + source.slice(i, end);
      i = end;
      wordEnd = end;
    } else if (c === "$" && source[i + 1] === "(" && source[i + 2] === "(") {
      const arithEnd = arithmetic(source, i + 1, current.substitutions, current.substitutionSpans);
      wordStart ??= i;
      if (arithEnd !== undefined) {
        (current.arithmetics ??= []).push(source.slice(i + 3, arithEnd - 2));
        word = (word ?? "") + source.slice(i, arithEnd);
        i = arithEnd;
        wordEnd = arithEnd;
      } else {
        const { body, end, bodySpan } = substitution(source, i);
        pushSub(current.substitutions, current.substitutionSpans, body, bodySpan);
        word = (word ?? "") + source.slice(i, end);
        i = end;
        wordEnd = end;
      }
    } else if (c === "$" && source[i + 1] === "[") {
      // Legacy bash/zsh arithmetic expansion `$[ ... ]`.
      let depth = 1;
      let j = i + 2;
      while (j < source.length && depth > 0) {
        if (source[j] === "\\") j += 2;
        else if (source[j] === "[") {
          depth += 1;
          j += 1;
        } else if (source[j] === "]") {
          depth -= 1;
          j += 1;
        } else if (source[j] === "$" && source[j + 1] === "{") {
          j = parameterExpansion(source, j, false, current.substitutions, current.substitutionSpans).end;
        } else if (source[j] === "$" && source[j + 1] === "(" && source[j + 2] === "(") {
          const arithEnd = arithmetic(source, j + 1, current.substitutions, current.substitutionSpans);
          if (arithEnd !== undefined) j = arithEnd;
          else {
            const { body, end, bodySpan } = substitution(source, j);
            pushSub(current.substitutions, current.substitutionSpans, body, bodySpan);
            j = end;
          }
        } else if ((source[j] === "$" && source[j + 1] === "(") || source[j] === "`") {
          const { body, end, bodySpan } = substitution(source, j);
          pushSub(current.substitutions, current.substitutionSpans, body, bodySpan);
          j = end;
        } else if (source[j] === "'") j = closeQuote(source, j, "'", false) + 1;
        else if (source[j] === '"') j = doubleQuote(source, j, current.substitutions, current.substitutionSpans).end;
        else j += 1;
      }
      wordStart ??= i;
      if (depth === 0) {
        (current.arithmetics ??= []).push(source.slice(i + 2, j - 1));
        word = (word ?? "") + source.slice(i, j);
        i = j;
        wordEnd = j;
      } else {
        word = (word ?? "") + c;
        i += 1;
        wordEnd = i;
      }
    } else if (((c === "$" || c === "<" || c === ">" || (word === undefined && c === "=")) && source[i + 1] === "(") || c === "`") {
      const { body, end, bodySpan } = substitution(source, i);
      if (c === "<" || c === ">") {
        current.processSubs.push(body);
        current.processSubSpans.push(bodySpan);
      } else {
        current.substitutions.push(body);
        current.substitutionSpans.push(bodySpan);
      }
      wordStart ??= i;
      word = (word ?? "") + source.slice(i, end);
      i = end;
      wordEnd = end;
    } else if (c === "|" && inPattern()) {
      endWord(); // separates alternatives in a case pattern
      if (patternAltIsWildcard) patternHasWildcard = true;
      patternAltWords = 0;
      patternAltIsWildcard = false;
      patternSawPipe = true;
      i += 1;
    } else if (c === "|") {
      const operator = source[i + 1] === "|" || source[i + 1] === "&" ? c + source[i + 1] : c;
      endCommand(operator);
      i += operator.length;
    } else if (c === "&" && source[i + 1] === ">") {
      endWord(); // &> redirects both streams; the > is handled next
      i += 1;
    } else if (c === "&") {
      const operator = source[i + 1] === "&" ? "&&" : "&";
      endCommand(operator);
      i += operator.length;
    } else if (c === "(" && nesting.at(-1) === "case" && word === undefined && current.argv.length === pattern) {
      patternSawParen = true;
      i += 1; // the optional `(` before a case pattern
    } else if (c === "(" && source[i + 1] === "(" && !inPattern()
      && (word === undefined || (!wordQuoted && (word === "{" || word === "!" || word === "for")))) {
      const arithEnd = arithmetic(source, i, current.substitutions, current.substitutionSpans);
      if (arithEnd !== undefined) {
        endWord();
        (current.arithmetics ??= []).push(source.slice(i + 2, arithEnd - 2));
        i = arithEnd;
      } else {
        endCommand(c);
        current.opens += 1;
        nesting.push(c);
        i += 1;
      }
    } else if (c === "(") {
      const arrayEnd = destination === "argv" && !inPattern()
        && word !== undefined && !wordQuoted
        && ASSIGNMENT_PREFIX.test(word)
        && canAssignArray(current.argv, current.quoted)
        ? arrayAssignment(
          source,
          i,
          current.substitutions,
          current.substitutionSpans,
          current.processSubs,
          current.processSubSpans,
          heredocs.length > 0,
        )
        : undefined;
      if (arrayEnd !== undefined) {
        word += source.slice(i, arrayEnd);
        i = arrayEnd;
        wordEnd = arrayEnd;
        endWord();
      } else {
        endCommand(c);
        current.opens += 1;
        nesting.push(c);
        i += 1;
      }
    } else if (c === ")" && inPattern()) {
      // The end of a case pattern: drop the pattern's words, and run what follows as a command.
      endWord();
      const wildcard = patternHasWildcard || patternAltIsWildcard;
      if (pattern < current.argv.length) casePatterns.push(...current.argv.slice(pattern));
      current.argv.length = Math.min(current.argv.length, pattern);
      current.quoted.length = current.argv.length;
      current.spans.length = current.argv.length;
      endCommand(";");
      pendingCaseEvents.push({ kind: "armStart", wildcard });
      pattern = undefined;
      resetPatternState();
      i += 1;
    } else if (c === ")") {
      endCommand(c);
      if (nesting.at(-1) === "(") nesting.pop();
      if (current.opens > 0) {
        current.opens -= 1; // an empty `()`, as in a function definition (or zsh anonymous `() { … }`)
        if (!(commands.at(-1)?.next === "(" && /=$/.test(commands.at(-1).argv.at(-1) ?? ""))) {
          current.funcBody = true;
          if (commands.at(-1)?.next === "(") {
            recordFuncNames(commands.at(-1).argv, 0, commands.at(-1).argv.length);
          }
        }
      } else if (commands.length > 0) {
        const prev = commands.at(-1);
        // Record the operator that preceded each `)` so analyzeCommands knows which
        // command or closed group was followed by `&`, `|`, or `|&`.
        (prev.closeOps ??= []).push(prev.next);
        Object.assign(prev, { closes: prev.closes + 1, next: ")" });
      }
      i += 1;
    } else if (c === ";" && nesting.at(-1) === "case" && ";&|".includes(source[i + 1] ?? "")) {
      const op = source[i + 1] === ";" && source[i + 2] === "&" ? ";;&" : source.slice(i, i + 2);
      endCommand(";"); // `;;`, `;&`, `;;&`, or zsh's `;|` ends a case item; a pattern comes next
      pendingCaseEvents.push({ kind: "armEnd", op });
      pattern = 0;
      resetPatternState();
      i += op.length;
    } else if (c === ";") {
      endCommand(c);
      i += 1;
    } else if (c === "<" || c === ">") {
      if (word !== undefined && /^\d+$/.test(word)) {
        word = undefined; // descriptor number, as in 2>
        wordQuoted = false;
        wordStart = undefined;
        wordEnd = undefined;
      } else if (word !== undefined && !wordQuoted && /^\{[^}]+\}$/.test(word)) {
        (current.fdVarWrites ??= []).push(word.slice(1, -1));
        word = undefined; // bash 4.1+/zsh automatic FD allocation `{VAR}>...`
        wordQuoted = false;
        wordStart = undefined;
        wordEnd = undefined;
      } else endWord();
      current.hasRedirects = true;
      let operator = c;
      i += 1;
      // Leave the `<` or `>` of a no-space process substitution (`>>(cmd)`, `>>>(cmd)`, `>|>(cmd)`,
      // `<<(cmd)`) for the process-substitution branch, while keeping `<<<` as a here-string.
      while (i < source.length && "<>|".includes(source[i])
        && !(operator !== "<<" && (source[i] === "<" || source[i] === ">") && source[i + 1] === "(")) {
        operator += source[i++];
      }
      if (source[i] === "&") {
        // >&2 and <&0 duplicate a descriptor and take no file word; >&file redirects to a file.
        i += 1;
        if (i < source.length && /[\d-]/.test(source[i])) {
          while (i < source.length && /[\d-]/.test(source[i])) i += 1;
        } else {
          destination = operator === "<" ? "stdin" : "drop";
        }
      } else if (operator === "<<") {
        const heredoc = heredocDelimiter(source, i);
        if (heredoc) {
          i = heredoc.end;
          heredocs.push({
            delimiter: heredoc.delimiter,
            stripTabs: heredoc.stripTabs,
            inputs: current.inputs,
            substitutions: heredoc.quoted ? undefined : current.substitutions,
            substitutionSpans: heredoc.quoted ? undefined : current.substitutionSpans,
          });
        }
      } else {
        destination = operator === "<<<" ? "input" : operator === "<" ? "stdin" : "drop";
      }
    } else if (c === "[" && word !== undefined && !wordQuoted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
      const subEnd = arraySubscript(source, i, current.substitutions, current.substitutionSpans);
      if (subEnd !== undefined) {
        word += source.slice(i, subEnd);
        i = subEnd;
        wordEnd = subEnd;
      } else {
        word += c;
        i += 1;
        wordEnd = i;
      }
    } else {
      wordStart ??= i;
      word = (word ?? "") + c;
      i += 1;
      wordEnd = i;
    }
  }
  endCommand(undefined);
  return { commands, casePatterns, definedFuncs };
}

/** Shell source that runs exactly `words`, each single-quoted. */
function quote(words) {
  return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}

export function changeDirectory(dir, path) {
  if (path === undefined || path === "~") return homedir();
  if (path === "-" || expands(path) || /[*?[]/.test(path)) return undefined; // the previous directory, expansions, and globs are unknown here
  if (path.startsWith("~/")) return resolve(`${homedir()}/${path.slice(2)}`);
  if (path.startsWith("~")) return undefined; // ~-, ~user, ~+N, ~-N depend on shell state or other users
  if (path.startsWith("/")) return resolve(path);
  return dir === undefined ? undefined : resolve(dir, path);
}

/**
 * Reads git's global options in `words` (a git command), from `words[1]` to the subcommand.
 * Returns the directory after each `-C`, starting from `dir`; the `-c` and `--config-env`
 * settings in order, each { option, setting, key, value }, where `key` is lower case and a
 * --config-env value names a variable; whether --git-dir or --work-tree names another
 * repository (`otherRepo`); and the subcommand's index (`index`, at or past the end when none).
 * Optional `resolvePath(wordIndex, word)` resolves literal shell variable paths for `-C`.
 */
export function gitGlobalOptions(words, dir, resolvePath) {
  const settings = [];
  let otherRepo = false;
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) {
    const word = words[i];
    if (word === "-C" && i + 1 < words.length) {
      const target = resolvePath ? resolvePath(i + 1, words[i + 1]) : words[i + 1];
      dir = changeDirectory(dir, target);
    }
    if (/^--(?:git-dir|work-tree)(?:=|$)/.test(word)) otherRepo = true;
    const setting = word === "-c" || word === "--config-env" ? words[i + 1] : /^--config-env=(.*)$/s.exec(word)?.[1];
    if (setting !== undefined) {
      const equals = setting.indexOf("=");
      settings.push({
        option: word === "-c" ? "-c" : "--config-env",
        setting,
        key: (equals === -1 ? setting : setting.slice(0, equals)).toLowerCase(),
        value: equals === -1 ? undefined : setting.slice(equals + 1),
      });
    }
    i += GIT_VALUE_OPTIONS.has(word) ? 2 : 1;
  }
  return { dir, settings, otherRepo, index: i };
}

// Built-in git commands, which git runs even when an alias has the same name.
const GIT_BUILTINS = new Set(["add", "bisect", "branch", "checkout", "cherry-pick", "commit", "config", "diff", "fetch", "log",
  "merge", "pull", "push", "rebase", "reset", "restore", "revert", "show", "stash", "status", "switch", "tag", "worktree"]);

/**
 * What git subcommand `name` runs when the `settings` of gitGlobalOptions define it as an alias.
 * Returns { words } with the words that replace `name`, following aliases of aliases;
 * { unknown } with the setting the guard cannot read: a variable's value, a shell (`!`) alias,
 * quoting, options, a variable in the shell, or a loop; or undefined for no such alias.
 */
export function gitAlias(settings, name) {
  let words;
  const seen = new Set();
  while (name !== undefined && !GIT_BUILTINS.has(name)) {
    const key = `alias.${name.toLowerCase()}`;
    const alias = settings.findLast((setting) => setting.key === key);
    if (alias === undefined) break;
    const expansion = alias.value?.trim().split(/\s+/) ?? [];
    if (alias.option !== "-c" || seen.has(key) || expansion[0] === "" || expansion[0] === undefined
      || /^[!-]/.test(expansion[0]) || /["'\\]/.test(alias.value) || expands(alias.value)) {
      return { unknown: alias.setting };
    }
    seen.add(key);
    words = [...expansion, ...(words ?? [name]).slice(1)];
    name = expansion[0];
  }
  return words && { words };
}

/**
 * Skips getopt-style options from `argv[start]`. A short option group ends at its first letter
 * that takes a value, which is the rest of the word or else the next word; `--long=value`
 * carries its value; `--` ends the options. Returns the index of the first operand and each
 * option with its value and, for an option that takes one, the index of the word after it.
 */
function skipOptions(argv, start, takesValue) {
  const options = [];
  let i = start;
  while (i < argv.length && argv[i].startsWith("-")) {
    const word = argv[i];
    i += 1;
    if (word === "--") break;
    const equals = word.indexOf("=");
    if (word.startsWith("--") && equals !== -1) options.push([word.slice(0, equals), word.slice(equals + 1), i]);
    else if (takesValue(word)) options.push([word, argv[i++], i]);
    else if (word.startsWith("--")) options.push([word, undefined]);
    else {
      for (let k = 1; k < word.length; k += 1) {
        const option = `-${word[k]}`;
        if (!takesValue(option)) {
          options.push([option, undefined]);
          continue;
        }
        options.push([option, k + 1 < word.length ? word.slice(k + 1) : argv[i++], i]);
        break;
      }
    }
  }
  return { next: i, options };
}

/**
 * Reads one shell word from `source` starting at `startIdx` (skipping leading spaces/tabs)
 * using the shared quote/expansion/escape rules. Stops before shell operators or unquoted `$(`.
 */
export function readShellWord(source, startIdx) {
  let idx = startIdx;
  while (idx < source.length && (source[idx] === " " || source[idx] === "\t")) idx += 1;
  let out = "";
  let started = false;
  let quoted = false;
  while (idx < source.length) {
    const ch = source[idx];
    if (
      ch === " " || ch === "\t" || ch === "\n"
      || ch === ";" || ch === "|" || ch === "&"
      || ch === "<" || ch === ">" || ch === "(" || ch === ")"
    ) {
      break;
    }
    if (ch === "$" && source[idx + 1] === "(") {
      if (source[idx + 2] === "(") {
        const arithEnd = arithmetic(source, idx + 1);
        if (arithEnd !== undefined) {
          started = true;
          out += source.slice(idx, arithEnd);
          idx = arithEnd;
          continue;
        }
      }
      break;
    }
    started = true;
    if (ch === "$" && source[idx + 1] === "'") {
      quoted = true;
      const { text, end } = ansiCQuote(source, idx);
      out += text;
      idx = end;
    } else if (ch === "$" && source[idx + 1] === "{") {
      const { end } = parameterExpansion(source, idx, false);
      out += source.slice(idx, end);
      idx = end;
    } else if (ch === "`") {
      const { end } = substitution(source, idx);
      out += source.slice(idx, end);
      idx = end;
    } else if (ch === "'") {
      quoted = true;
      const close = source.indexOf("'", idx + 1);
      if (close === -1) {
        out += source.slice(idx + 1);
        idx = source.length;
      } else {
        out += source.slice(idx + 1, close);
        idx = close + 1;
      }
    } else if (ch === '"') {
      quoted = true;
      const { text, end } = doubleQuote(source, idx);
      out += text;
      idx = end;
    } else if (ch === "\\" && idx + 1 < source.length) {
      if (source[idx + 1] === "\n") {
        idx += 2;
      } else {
        quoted = true;
        out += source[idx + 1];
        idx += 2;
      }
    } else {
      out += ch;
      idx += 1;
    }
  }
  return { word: started ? out : "", started, quoted, nextIdx: idx };
}

/**
 * The words of an `env -S` string, as GNU and BSD env split it: blanks separate words, single
 * quotes keep their text, and backslash escapes work outside single quotes. `\c` ends the
 * string and a word that starts with `#` starts a comment. Variables stay unexpanded, so
 * `expands` reports them as unknown.
 */
export function splitString(value) {
  const words = [];
  let word;
  let quote;
  const ESCAPES = { n: "\n", t: "\t", r: "\r", f: "\f", v: "\v", _: " " };
  for (let k = 0; k < value.length; k += 1) {
    const char = value[k];
    if (quote === undefined && /\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (quote === undefined && char === "#" && word === undefined) {
      break;
    } else if (char === quote) {
      quote = undefined;
    } else if (quote === undefined && (char === "'" || char === '"')) {
      quote = char;
      word ??= "";
    } else if (char === "\\" && k + 1 < value.length && (quote !== "'" || "\\'".includes(value[k + 1]))) {
      const next = value[++k];
      if (next === "c" && quote === undefined) break;
      if (next === "_" && quote === undefined) {
        if (word !== undefined) words.push(word);
        word = undefined;
      } else word = (word ?? "") + (ESCAPES[next] ?? next);
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** Candidate directories for a state: `dirs` when uncertain, else `[dir]` (which may be `[undefined]` when unknown). */
const candidatesOf = (dir, dirs) => (dirs !== undefined ? dirs : [dir]);

/** Deduplicated candidate directories from `lists` (preserving `undefined` to represent an unknown branch). */
const mergeCandidates = (...lists) => [...new Set(lists.flat())];

/** Collapses a candidate list into `{ dir, dirs }`: one entry stays `{ dir, dirs: undefined }`. */
function simplifyCandidates(list) {
  const unique = mergeCandidates(list);
  if (unique.length === 0) return { dir: undefined, dirs: undefined };
  if (unique.length === 1) return { dir: unique[0], dirs: undefined };
  return { dir: undefined, dirs: unique };
}

/** Moves `(dir, dirs)` by `path`, keeping candidate dirs when uncertain, or clears both on a remote host. */
function moveDir(dir, dirs, path, remote) {
  if (remote) return { dir: undefined, dirs: undefined };
  if (dirs === undefined) return { dir: changeDirectory(dir, path), dirs: undefined };
  if (path === undefined || path === "~" || path.startsWith("~/") || path.startsWith("/")) {
    return { dir: changeDirectory(undefined, path), dirs: undefined };
  }
  if (path === "-" || path.startsWith("~") || expands(path) || /[*?[]/.test(path)) return { dir: undefined, dirs: undefined };
  return simplifyCandidates(dirs.map((base) => changeDirectory(base, path)));
}

/**
 * Parses a raw shell word `NAME=VALUE` into `{ name, value }` when it is a simple scalar literal
 * assignment with no command substitution, variable/brace/glob expansion, empty value, or special
 * shell-managed variable name. Expands an unquoted leading `~` or `~/` against `homedir()`, while
 * rejecting quoted leading `~` and `~user`/`~-`/`~+` forms.
 */
function parseLiteralAssignment(raw, homeModified = false) {
  if (typeof raw !== "string") return undefined;
  const eq = raw.indexOf("=");
  if (eq <= 0) return undefined;
  const name = raw.slice(0, eq);
  if (!SIMPLE_VAR_NAME.test(name) || SPECIAL_SHELL_VARS.has(name)) return undefined;
  const rhs = raw.slice(eq + 1);
  if (rhs.length === 0 || rhs[0] === "(" || rhs[0] === "=") return undefined;
  let out = "";
  let i = 0;
  while (i < rhs.length) {
    const c = rhs[i];
    if (c === "'") {
      const close = rhs.indexOf("'", i + 1);
      if (close === -1) return undefined;
      out += rhs.slice(i + 1, close);
      i = close + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < rhs.length && rhs[j] !== '"') {
        if (rhs[j] === "\\" && j + 1 < rhs.length && '"\\$`\n'.includes(rhs[j + 1])) {
          if (rhs[j + 1] !== "\n") out += rhs[j + 1];
          j += 2;
        } else if (rhs[j] === "$" || rhs[j] === "`") {
          return undefined;
        } else {
          out += rhs[j];
          j += 1;
        }
      }
      if (j >= rhs.length) return undefined;
      i = j + 1;
    } else if (c === "\\") {
      if (i + 1 >= rhs.length) return undefined;
      if (rhs[i + 1] === "\n") {
        i += 2;
        continue;
      }
      out += rhs[i + 1];
      i += 2;
    } else if (c === "$" || c === "`" || c === "{" || c === "}" || GLOB.test(c)) {
      return undefined;
    } else if (c === "~" && out.endsWith(":")) {
      // Unquoted `~` after `:` (even a quoted `:`) undergoes tilde expansion in variable assignments.
      return undefined;
    } else {
      out += c;
      i += 1;
    }
  }
  if (out === "" || expands(out) || GLOB.test(out)) return undefined;
  if (out === "~") {
    if (homeModified || rhs !== "~") return undefined;
    out = homedir();
  } else if (out.startsWith("~/")) {
    if (homeModified || !rhs.startsWith("~/")) return undefined;
    out = resolve(`${homedir()}/${out.slice(2)}`);
  } else if (out.startsWith("~")) {
    return undefined;
  }
  return { name, value: out };
}

/**
 * Resolves simple `$NAME` and `${NAME}` references inside a raw shell word `raw` using `vars`
 * (a `Map` of guaranteed literal variable values). Single-quoted and escaped `$` remain literal
 * (unexpanded). Unquoted expansions are rejected when `ifsModified` is true or the value contains
 * whitespace. Returns the resolved path string when at least one variable expanded cleanly and the
 * result contains no remaining expansions or globs, or `undefined` otherwise.
 */
function resolveLiteralPathRaw(raw, vars, ifsModified = false, homeModified = false) {
  if (typeof raw !== "string" || !vars || vars.size === 0 || raw.startsWith("=")) return undefined;
  let out = "";
  let expandedAny = false;
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === "'") {
      const close = raw.indexOf("'", i + 1);
      if (close === -1) return undefined;
      out += raw.slice(i + 1, close);
      i = close + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < raw.length && raw[j] !== '"') {
        if (raw[j] === "\\" && j + 1 < raw.length) {
          if ('"\\$`\n'.includes(raw[j + 1])) {
            if (raw[j + 1] !== "\n") out += raw[j + 1];
          } else {
            out += `\\${raw[j + 1]}`;
          }
          j += 2;
        } else if (raw[j] === "$" && raw[j + 1] === "{") {
          const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(raw.slice(j));
          if (!m || !vars.has(m[1])) return undefined;
          out += vars.get(m[1]);
          expandedAny = true;
          j += m[0].length;
        } else if (raw[j] === "$") {
          const m = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(raw.slice(j));
          if (!m) {
            if (j + 1 < raw.length && (raw[j + 1] === "(" || /[0-9@*?#!\-$]/.test(raw[j + 1]))) return undefined;
            out += "$";
            j += 1;
          } else {
            if (!vars.has(m[1])) return undefined;
            out += vars.get(m[1]);
            expandedAny = true;
            j += m[0].length;
          }
        } else if (raw[j] === "`") {
          return undefined;
        } else {
          out += raw[j];
          j += 1;
        }
      }
      if (j >= raw.length) return undefined;
      i = j + 1;
    } else if (c === "\\") {
      if (i + 1 >= raw.length) return undefined;
      if (raw[i + 1] !== "\n") out += raw[i + 1];
      i += 2;
    } else if (c === "$" && raw[i + 1] === "{") {
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(raw.slice(i));
      if (!m || !vars.has(m[1])) return undefined;
      const val = vars.get(m[1]);
      if (ifsModified || /\s/.test(val)) return undefined;
      out += val;
      expandedAny = true;
      i += m[0].length;
    } else if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(raw.slice(i));
      if (!m || !vars.has(m[1])) return undefined;
      const val = vars.get(m[1]);
      if (ifsModified || /\s/.test(val)) return undefined;
      out += val;
      expandedAny = true;
      i += m[0].length;
    } else if (c === "`" || c === "{" || c === "}" || GLOB.test(c)) {
      return undefined;
    } else {
      out += c;
      i += 1;
    }
  }
  if (!expandedAny || out === "" || expands(out) || GLOB.test(out)) return undefined;
  if (out.startsWith("~") && (homeModified || !raw.startsWith("~/"))) return undefined;
  return out;
}

/**
 * Scans a parsed script for every variable write or mutation so `inspect()` only resolves
 * variables that are assigned once as a simple literal and never reassigned, unset, shadowed,
 * or dynamically mutated anywhere in the script (including loops, branches, and function bodies).
 */
function analyzeVariableWrites(source, commands, casePatterns = [], definedFuncs = undefined) {
  const writeCounts = new Map();
  const taintedVars = new Set();
  let taintAll = false;
  let ifsModified = false;
  let cdpathModified = false;
  let homeModified = false;

  if (definedFuncs) {
    for (const fn of definedFuncs) {
      if (DECLARATION_BUILTINS.has(fn) || fn === "cd" || fn === "pushd" || fn === "popd" || fn === "chpwd") {
        taintAll = true;
        break;
      }
    }
  }

  const noteWrite = (name, isSimpleLiteral) => {
    if (!name || !SIMPLE_VAR_NAME.test(name)) return;
    if (name === "IFS") ifsModified = true;
    if (name === "CDPATH" || name === "cdpath") cdpathModified = true;
    if (name === "HOME") homeModified = true;
    if (name === "chpwd_functions") taintAll = true;
    const count = (writeCounts.get(name) ?? 0) + 1;
    writeCounts.set(name, count);
    if (!isSimpleLiteral || count > 1) taintedVars.add(name);
  };

  const ARITH_MUT_RE = /([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])*\s*(?:(?:\+\+|--)|(?:\*\*|&&|\|\||\^\^|<<|>>|[+\-*/%&|^])?=(?!=))|(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)/g;
  const PARAM_ASSIGN_RE = /([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(?:::?=|:=|=)/g;
  const findMatchingBracket = (text, open) => {
    let depth = 1;
    let idx = open + 1;
    while (idx < text.length && depth > 0) {
      if (text[idx] === "\\") idx += 2;
      else if (text[idx] === "[") {
        depth += 1;
        idx += 1;
      } else if (text[idx] === "]") {
        depth -= 1;
        idx += 1;
      } else {
        idx += 1;
      }
    }
    return depth === 0 ? idx - 1 : -1;
  };
  const scanArithExpr = (expr) => {
    if (typeof expr !== "string") return;
    if ((expr.includes("$") || expr.includes("`")) && /(?:^|[^=!<>])=(?!=)|\+\+|--/.test(expr)) {
      taintAll = true;
    }
    ARITH_MUT_RE.lastIndex = 0;
    let m;
    while ((m = ARITH_MUT_RE.exec(expr)) !== null) noteWrite(m[1] || m[2], false);
  };
  const scanSubscriptArith = (word) => {
    if (typeof word !== "string") return;
    const m = /^[A-Za-z_][A-Za-z0-9_]*\[/.exec(word);
    if (!m) return;
    let open = m[0].length - 1;
    while (open < word.length && word[open] === "[") {
      const close = findMatchingBracket(word, open);
      if (close === -1) {
        scanArithExpr(word.slice(open + 1));
        break;
      }
      scanArithExpr(word.slice(open + 1, close));
      open = close + 1;
    }
  };
  const scanParamExpansion = (word, start) => {
    const { end } = parameterExpansion(word, start, false);
    const body = word.slice(start + 2, end > start + 2 && word[end - 1] === "}" ? end - 1 : end);
    let pos = 0;
    let sawZshFlags = false;
    while (pos < body.length) {
      if (body[pos] === "(") {
        sawZshFlags = true;
        let j = pos + 1;
        while (j < body.length && body[j] !== ")") {
          j += body[j] === "\\" ? 2 : 1;
        }
        const flags = body.slice(pos + 1, j);
        const rest = body.slice(j + 1);
        if (flags.includes("P") && rest.includes("=")) {
          taintAll = true;
        }
        pos = j < body.length ? j + 1 : body.length;
      } else if ("~=^#+".includes(body[pos])) {
        pos += 1;
      } else {
        break;
      }
    }
    const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(pos));
    if (nameMatch) {
      const varName = nameMatch[0];
      pos += varName.length;
      while (pos < body.length && body[pos] === "[") {
        const close = findMatchingBracket(body, pos);
        if (close === -1) {
          scanArithExpr(body.slice(pos + 1));
          pos = body.length;
          break;
        }
        scanArithExpr(body.slice(pos + 1, close));
        pos = close + 1;
      }
      if (body.startsWith("::=", pos) || body.startsWith(":=", pos) || body[pos] === "=") {
        noteWrite(varName, false);
      } else if (body[pos] === ":" && pos + 1 < body.length && !"-+=?".includes(body[pos + 1])) {
        scanArithExpr(body.slice(pos + 1));
      }
    } else if (sawZshFlags) {
      if (body.includes("P") && body.includes("=")) taintAll = true;
      PARAM_ASSIGN_RE.lastIndex = 0;
      let m;
      while ((m = PARAM_ASSIGN_RE.exec(body)) !== null) noteWrite(m[1], false);
    }
    scanWordExpansions(body);
    return end;
  };
  const scanWordExpansions = (word) => {
    if (typeof word !== "string" || !word.includes("$")) return;
    let idx = 0;
    while (idx < word.length) {
      if (word[idx] === "$" && word[idx + 1] === "{") {
        idx = scanParamExpansion(word, idx);
      } else if (word[idx] === "$" && word[idx + 1] === "(" && word[idx + 2] === "(") {
        const arithEnd = arithmetic(word, idx + 1);
        if (arithEnd !== undefined) {
          const expr = word.slice(idx + 3, arithEnd - 2);
          scanArithExpr(expr);
          scanWordExpansions(expr);
          idx = arithEnd;
        } else {
          idx += 3;
        }
      } else if (word[idx] === "$" && word[idx + 1] === "[") {
        const close = findMatchingBracket(word, idx + 1);
        if (close !== -1) {
          const expr = word.slice(idx + 2, close);
          scanArithExpr(expr);
          scanWordExpansions(expr);
          idx = close + 1;
        } else {
          idx += 2;
        }
      } else {
        idx += 1;
      }
    }
  };

  for (const patternWord of casePatterns) scanWordExpansions(patternWord);

  let braceDepth = 0;
  let inDoubleBracket = false;
  const compoundStack = [];
  for (const command of commands) {
    if (command.arithmetics) {
      for (const expr of command.arithmetics) scanArithExpr(expr);
    }
    if (command.fdVarWrites) {
      for (const target of command.fdVarWrites) {
        scanWordExpansions(target);
        scanSubscriptArith(target);
        if (expands(target) || GLOB.test(target)) {
          taintAll = true;
        } else {
          const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1];
          if (varName) noteWrite(varName, false);
          else taintAll = true;
        }
      }
    }
    for (const word of command.argv) scanWordExpansions(word);
    for (const word of command.redirects) scanWordExpansions(word);
    for (const input of command.inputs) scanWordExpansions(input);
    const commandHasRedirects = Boolean(command.hasRedirects) || command.redirects.length > 0 || command.inputs.length > 0;
    let openedFuncBody = false;
    let j = 0;
    while (j < command.argv.length && !command.quoted?.[j]) {
      const word = command.argv[j];
      if (word === "always" || word === "foreach") {
        taintAll = true;
      }
      if (basename(word) === "coproc") {
        const next2 = command.argv[j + 2];
        const hasCompoundName = !command.quoted?.[j + 2] && (next2 === "{" || Object.hasOwn(COMPOUND_OPEN, next2));
        const hasSubshellName = command.next === "(" && command.argv.length - j === 2;
        if ((hasCompoundName || hasSubshellName) && command.argv[j + 1] !== undefined) {
          const coprocName = command.argv[j + 1];
          if (SIMPLE_VAR_NAME.test(coprocName)) {
            noteWrite(coprocName, false);
            noteWrite(`${coprocName}_PID`, false);
          }
          j += hasCompoundName ? 2 : 1;
        } else {
          j += 1;
        }
        continue;
      }
      if (word === "{") {
        if (Boolean(command.funcBody) && !openedFuncBody && j >= (command.funcBodyIndex ?? 0)) {
          openedFuncBody = true;
        }
        braceDepth += 1;
      } else if (Object.hasOwn(COMPOUND_OPEN, word)) {
        const isFuncBody = Boolean(command.funcBody) && !openedFuncBody && j >= (command.funcBodyIndex ?? 0);
        if (isFuncBody) openedFuncBody = true;
        compoundStack.push({ close: COMPOUND_OPEN[word], isLoop: LOOP_KEYWORDS.has(word), isFuncBody });
        if (word === "for" || word === "select") {
          if (command.arithmetics?.length > 0 && command.argv.length > j + 1) taintAll = true;
          for (let k = j + 1; k < command.argv.length; k += 1) {
            const target = command.argv[k];
            if (!command.quoted?.[k] && (target === "in" || target === "do")) break;
            if (SIMPLE_VAR_NAME.test(target)) noteWrite(target, false);
          }
        } else if (word === "repeat") {
          if (command.argv[j + 1] !== undefined) scanArithExpr(command.argv[j + 1]);
          if (command.argv.length > j + 2) taintAll = true;
        }
      }
      if (word === "time" && !command.quoted?.[j + 1] && command.argv[j + 1] === "-p") {
        j += 1;
      } else if (word !== "time" && !SHELL_KEYWORDS.has(word)) {
        break;
      }
      j += 1;
    }
    const inLoopOrBrace = Boolean(command.funcBody) || braceDepth > 0 || compoundStack.some((c) => c.isLoop || c.isFuncBody);

    const run = program(command.argv, undefined, false, undefined, command.quoted, command.spans, source);
    if (inDoubleBracket || (run.words[0] === "[[" && !run.commandQuoted)) {
      const startIdx = inDoubleBracket ? 0 : command.argv.findIndex((w, k) => !command.quoted?.[k] && w === "[[") + 1;
      inDoubleBracket = true;
      for (let k = Math.max(0, startIdx); k < command.argv.length; k += 1) {
        if (!command.quoted?.[k] && command.argv[k] === "]]") {
          inDoubleBracket = false;
          if (k + 1 < command.argv.length) taintAll = true;
          break;
        }
        scanArithExpr(command.argv[k]);
      }
    }
    const hasCommand = run.words.length > 0 || run.wrappers.length > 0 || run.nested.length > 0 || run.local !== undefined;
    if (run.assignments.length > 0) {
      let aIdx = 0;
      for (let k = 0; k < command.argv.length && aIdx < run.assignments.length; k += 1) {
        const arg = command.argv[k];
        if (!command.quoted?.[k] && SHELL_KEYWORDS.has(arg)) continue;
        if (!ASSIGNMENT_WORD.test(arg)) break;
        scanSubscriptArith(arg);
        const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(arg)?.[1];
        const span = command.spans?.[k];
        const parsed = !hasCommand && !commandHasRedirects && span
          ? parseLiteralAssignment(source.slice(span.start, span.end))
          : undefined;
        noteWrite(varName, parsed !== undefined);
        aIdx += 1;
      }
      // Any remaining assignments (e.g. after `env -S` or `env VAR=val`) are command-scoped/non-literal.
      while (aIdx < run.assignments.length) {
        scanSubscriptArith(run.assignments[aIdx]);
        const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(run.assignments[aIdx])?.[1];
        noteWrite(varName, false);
        aIdx += 1;
      }
    }

    if (run.words.length > 0) {
      const cmdName = basename(run.words[0]);
      if (DECLARATION_BUILTINS.has(cmdName)) {
        let allFlagsSafe = LITERAL_DECLARATION_BUILTINS.has(cmdName) && !commandHasRedirects
          && run.wrappers.length === 0 && run.assignments.length === 0 && !run.appended;
        let k = 1;
        while (k < run.words.length && (run.words[k].startsWith("-") || run.words[k].startsWith("+"))) {
          const flag = run.words[k];
          k += 1;
          if (flag === "--" || flag === "-") break;
          if (expands(flag) || GLOB.test(flag) || (flag.startsWith("-") && !flag.startsWith("--") && /[nTm]/.test(flag))) {
            taintAll = true;
            allFlagsSafe = false;
          } else if (!/^-[xr]+$/.test(flag)) {
            allFlagsSafe = false;
          }
          // zsh typeset/declare/integer/float flags -L/-R/-Z/-i/-E/-F accept an optional numeric next word.
          if (/^[-+][A-Za-z]*[LRZiEF]$/.test(flag) && k < run.words.length && /^\d+$/.test(run.words[k])) {
            k += 1;
          }
        }
        for (; k < run.words.length; k += 1) {
          const op = run.words[k];
          scanSubscriptArith(op);
          const eq = op.indexOf("=");
          if (eq === -1) {
            if (expands(op) || GLOB.test(op)) {
              taintAll = true;
            } else if (cmdName !== "export" && cmdName !== "readonly") {
              noteWrite(op, false);
            } else if (!allFlagsSafe) {
              noteWrite(op, false);
            }
          } else {
            const lhs = op.slice(0, eq);
            if (expands(lhs) || GLOB.test(lhs)) {
              taintAll = true;
            } else {
              const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(lhs)?.[1];
              const raw = run.rawWords?.[k];
              const parsed = allFlagsSafe && raw !== undefined ? parseLiteralAssignment(raw) : undefined;
              noteWrite(varName, parsed !== undefined);
            }
          }
        }
      } else if (TAINT_ALL_BUILTINS.has(cmdName)) {
        taintAll = true;
      } else if (cmdName === "set") {
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (arg === "--" || arg === "-") break;
          if (!arg.startsWith("-") && !arg.startsWith("+")) {
            if (expands(arg) || GLOB.test(arg)) taintAll = true;
            break;
          }
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            break;
          }
          let consumedArray = false;
          for (let m = 1; m < arg.length; m += 1) {
            const ch = arg[m];
            if (ch === "A") {
              const target = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              if (target === undefined || expands(target) || GLOB.test(target)) taintAll = true;
              else {
                scanSubscriptArith(target);
                noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
              }
              consumedArray = true;
              break;
            }
            if (ch === "k") {
              taintAll = true;
              break;
            }
            if (ch === "o") {
              const optName = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              const normalized = optName?.toLowerCase().replaceAll("_", "");
              if (!normalized || !SET_SAFE_O_OPTIONS.has(normalized)) taintAll = true;
              break;
            }
          }
          if (consumedArray) break;
        }
      } else if (cmdName === "unset") {
        let afterDash = false;
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (!afterDash && arg === "--") {
            afterDash = true;
            continue;
          }
          if (!afterDash && (arg.startsWith("-") || arg.startsWith("+")) && arg.includes("m")) {
            taintAll = true;
            continue;
          }
          if (!afterDash && /^-[fv]+$/.test(arg)) continue;
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
          } else {
            scanSubscriptArith(arg);
            const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(arg)?.[1];
            noteWrite(varName, false);
          }
        }
      } else if (cmdName === "stat") {
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (arg === "--" || !arg.startsWith("-") || arg === "-") break;
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            break;
          }
          for (let m = 1; m < arg.length; m += 1) {
            const ch = arg[m];
            if (ch === "A" || ch === "H") {
              const target = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              if (target === undefined || expands(target) || GLOB.test(target)) taintAll = true;
              else {
                scanSubscriptArith(target);
                noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
              }
              break;
            }
          }
        }
      } else if (cmdName === "printf") {
        let k = 1;
        for (; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (arg === "--") {
            k += 1;
            break;
          }
          if (!arg.startsWith("-")) break;
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            k = run.words.length;
            break;
          }
          if (arg === "-v") {
            const target = run.words[k + 1];
            if (target === undefined || expands(target) || GLOB.test(target)) taintAll = true;
            else {
              scanSubscriptArith(target);
              noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
            }
            k += 1;
          } else if (arg.startsWith("-v") && arg.length > 2) {
            const target = arg.slice(2);
            if (expands(target) || GLOB.test(target)) taintAll = true;
            else {
              scanSubscriptArith(target);
              noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
            }
          }
        }
        // zsh evaluates numeric printf operands in arithmetic context (`printf "%d" "WT=1"`).
        if (k < run.words.length) {
          const fmt = run.words[k];
          if (expands(fmt) || PRINTF_NUMERIC_SPEC.test(fmt)) {
            for (let opIdx = k + 1; opIdx < run.words.length; opIdx += 1) scanArithExpr(run.words[opIdx]);
          }
        }
      } else if (cmdName === "print") {
        let fmt;
        let k = 1;
        for (; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (arg === "--" || arg === "-") {
            k += 1;
            break;
          }
          if (!arg.startsWith("-")) break;
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            k = run.words.length;
            break;
          }
          for (let m = 1; m < arg.length; m += 1) {
            const ch = arg[m];
            if (ch === "v") {
              const target = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              if (target === undefined || expands(target) || GLOB.test(target)) taintAll = true;
              else {
                scanSubscriptArith(target);
                noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
              }
              break;
            }
            if (ch === "f") {
              fmt = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              break;
            }
            if ("uCxX".includes(ch)) {
              if (m + 1 === arg.length) k += 1;
              break;
            }
          }
        }
        if (fmt !== undefined && (expands(fmt) || PRINTF_NUMERIC_SPEC.test(fmt))) {
          for (; k < run.words.length; k += 1) scanArithExpr(run.words[k]);
        }
      } else if (cmdName === "strftime") {
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (arg === "--") break;
          if (!arg.startsWith("-")) break;
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            break;
          }
          for (let m = 1; m < arg.length; m += 1) {
            if (arg[m] === "s") {
              const target = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              if (target === undefined || expands(target) || GLOB.test(target)) taintAll = true;
              else {
                scanSubscriptArith(target);
                noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
              }
              break;
            }
          }
        }
      } else if (cmdName === "wait") {
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (arg === "--") break;
          if (!arg.startsWith("-")) break;
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            break;
          }
          for (let m = 1; m < arg.length; m += 1) {
            if (arg[m] === "p") {
              const target = m + 1 < arg.length ? arg.slice(m + 1) : run.words[++k];
              if (target === undefined || expands(target) || GLOB.test(target)) taintAll = true;
              else {
                scanSubscriptArith(target);
                noteWrite(/^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1], false);
              }
              break;
            }
          }
        }
      } else if (cmdName === "trap") {
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (expands(arg) || GLOB.test(arg) || /^(?:SIG)?(?:DEBUG|ERR|ZERR|RETURN)$/i.test(arg)) {
            taintAll = true;
            break;
          }
        }
      } else if (cmdName === "test" || cmdName === "[") {
        for (let k = 1; k < run.words.length; k += 1) {
          if ((run.words[k] === "-v" || run.words[k] === "-R") && k + 1 < run.words.length) {
            scanSubscriptArith(run.words[k + 1]);
            k += 1;
          }
        }
      } else if (VAR_MUTATING_BUILTINS.has(cmdName)) {
        let afterDash = false;
        for (let k = 1; k < run.words.length; k += 1) {
          const arg = run.words[k];
          if (!afterDash && arg === "--") {
            afterDash = true;
            continue;
          }
          if (expands(arg) || GLOB.test(arg)) {
            taintAll = true;
            continue;
          }
          if (!afterDash && (arg.startsWith("-") || arg.startsWith("+")) && arg.length > 1) {
            if (cmdName === "read") {
              for (let m = 1; m < arg.length; m += 1) {
                const ch = arg[m];
                if (ch === "a" || ch === "A") {
                  if (m + 1 < arg.length) {
                    const target = arg.slice(m + 1);
                    scanSubscriptArith(target);
                    const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(target)?.[1];
                    if (varName) noteWrite(varName, false);
                  }
                  break;
                }
                if ("dinNptuk".includes(ch)) break;
              }
            }
            continue;
          }
          scanSubscriptArith(arg);
          const varName = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(arg)?.[1];
          if (varName) noteWrite(varName, false);
        }
      } else if ((cmdName === "eval" || cmdName === "source" || cmdName === ".") && (inLoopOrBrace || (definedFuncs && definedFuncs.size > 0))) {
        taintAll = true;
      }
    }

    if (!command.quoted?.[0] && command.argv[0] === "}" && braceDepth > 0) {
      braceDepth -= 1;
    } else if (command.argv.length > 1 && !command.quoted?.[command.argv.length - 1] && command.argv.at(-1) === "}" && braceDepth > 0) {
      braceDepth -= 1;
    } else if (!command.quoted?.[0] && command.argv.length === 1 && COMPOUND_CLOSE.has(command.argv[0])
      && compoundStack.at(-1)?.close === command.argv[0]) {
      compoundStack.pop();
    }
  }

  return { writeCounts, taintedVars, taintAll, ifsModified, cdpathModified, homeModified };
}

/**
 * Parses known no-argument flags and positional operands for `cd`, `pushd`, or `popd`.
 * Returns `{ unknown: true, args: [] }` when an unsupported option (such as `-n`) appears.
 */
function parseDirCommand(name, words) {
  const knownFlags = name === "cd" ? /^-[LPe@qs]+$/ : name === "pushd" ? /^-[LPqs]+$/ : /^-q$/;
  const args = [];
  let afterDash = false;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (!afterDash && word === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && word.startsWith("-") && word !== "-" && !/^-\d+$/.test(word)) {
      if (knownFlags.test(word)) continue;
      return { unknown: true, args: [] };
    }
    args.push({ word, afterDash, index: i });
  }
  return { unknown: false, args };
}

/** The file or substitution operand of `source` or `.`, or undefined for any other command. */
function sourceTarget(words) {
  if (words[0] !== "source" && words[0] !== ".") return undefined;
  return words[1] === "--" ? words[2] : words[1];
}

/**
 * Parses options of a shell invocation (`sh`, `bash`, `zsh`, `dash`, `ksh`, or `fish`):
 * returns `{ scripts, readsStdin }`, where `scripts` holds each inline command string (or
 * `undefined` when a script option has no argument) and `readsStdin` says whether the shell
 * reads commands from standard input.
 */
function parseShellInvocation(words) {
  if (words.length === 0) return undefined;
  const name = basename(words[0]);
  if (!SHELLS.has(name)) return undefined;
  if (name === "fish") {
    const scripts = [];
    let hasCommand = false;
    let i = 1;
    while (i < words.length) {
      const word = words[i];
      if (word === "--") {
        i += 1;
        break;
      }
      if (word === "-" || !word.startsWith("-")) break;
      i += 1;
      if (word.startsWith("--")) {
        const equals = word.indexOf("=");
        const option = equals === -1 ? word : word.slice(0, equals);
        if (!FISH_VALUE_OPTIONS.has(option)) continue;
        const value = equals === -1 ? words[i++] : word.slice(equals + 1);
        if (option === "--command") {
          hasCommand = true;
          scripts.push(value);
        } else if (option === "--init-command") {
          scripts.push(value);
        }
      } else {
        for (let k = 1; k < word.length; k += 1) {
          const option = `-${word[k]}`;
          if (!FISH_VALUE_OPTIONS.has(option)) continue;
          const value = k + 1 < word.length ? word.slice(k + 1) : words[i++];
          if (option === "-c") {
            hasCommand = true;
            scripts.push(value);
          } else if (option === "-C") {
            scripts.push(value);
          }
          break;
        }
      }
    }
    return { scripts, readsStdin: !hasCommand && (i >= words.length || words[i] === "-") };
  }
  // POSIX shells (`sh`, `bash`, `zsh`, `dash`, `ksh`): `-c`/`+c` is a flag selecting the first
  // operand after all options and `--`/`-`; `-s`/`+s` reads commands from standard input.
  // `zsh`/`ksh` parse `-o` getopt-style (attached `-oerrexit` or next word `-euo pipefail`),
  // while `sh`/`bash`/`dash` consume a separate word for every `o`/`O` in an option cluster.
  const getoptO = name === "zsh" || name === "ksh";
  let hasC = false;
  let hasS = false;
  let i = 1;
  while (i < words.length) {
    const word = words[i];
    if (word === "--" || word === "-") {
      i += 1;
      break;
    }
    if (!word.startsWith("-") && !word.startsWith("+")) break;
    i += 1;
    if (word.startsWith("--")) {
      if (SHELL_LONG_VALUE_OPTIONS.has(word)) i += 1;
      continue;
    }
    if (word.length === 1) continue;
    for (let k = 1; k < word.length; k += 1) {
      const ch = word[k];
      if (getoptO && ch === "o") {
        if (k + 1 === word.length) i += 1;
        break;
      }
      if (!getoptO && (ch === "o" || ch === "O")) {
        i += 1;
      } else if (ch === "c") {
        hasC = true;
      } else if (ch === "s") {
        hasS = true;
      }
    }
  }
  return {
    scripts: hasC ? [words[i]] : [],
    readsStdin: hasS || (!hasC && i >= words.length),
  };
}

/** Whether a shell or `source /dev/stdin` invocation reads its commands from standard input. */
function readsStdin(words) {
  if (words.length === 0) return false;
  const target = sourceTarget(words);
  if (target !== undefined) return STDIN_PATHS.has(target);
  return parseShellInvocation(words)?.readsStdin ?? false;
}

/**
 * `ssh [options] host [options] [command…]`: OpenSSH parses options again after the host
 * unless `--` came before it. The remote shell runs the command words joined by spaces, in an
 * unknown directory, and reads its script from standard input when there is no command or a
 * command of it is a shell reading standard input, unless `-n`, `-f` or `-N` keeps ssh from
 * reading it. `-o RemoteCommand=…` runs its command there too. `-o ProxyCommand=…` and similar
 * options run their command here, in `dir`.
 */
function sshProgram(argv, i, dir, dirs) {
  const takesValue = (option) => /^-[A-Za-z]$/.test(option) && SSH_VALUE_LETTERS.includes(option[1]);
  const before = skipOptions(argv, i + 1, takesValue);
  const hasHost = before.next < argv.length;
  const after = hasHost && argv[before.next - 1] !== "--" ? skipOptions(argv, before.next + 1, takesValue) : { next: before.next + 1, options: [] };
  const options = [...before.options, ...after.options];
  const settings = options.filter(([option, value]) => option === "-o" && value !== undefined).map(([, value]) => value);
  const commandsOf = (pattern) => settings.map((value) => pattern.exec(value)?.[1])
    .filter((command) => command !== undefined && command.trim().toLowerCase() !== "none");
  const local = commandsOf(SSH_LOCAL_COMMAND).map((command) => ({ script: command, dir, dirs }));
  const words = argv.slice(after.next).join(" ");
  const nested = [...commandsOf(SSH_REMOTE_COMMAND), ...(words === "" ? [] : [words])];
  const stdin = hasHost && !options.some(([option]) => SSH_NO_STDIN.has(option));
  const reads = () => stdin && (nested.length === 0 || nested.some((remote) => parseScript(remote).commands.some((command) => {
    const inner = program(command.argv, undefined);
    return readsStdin(inner.words) || inner.reads?.() === true;
  })));
  return { words: [], nested, local, dir: undefined, dirs: undefined, remote: true, reads, reparses: true };
}

/**
 * Whether `rawArgs` (the option words passed to a single `xargs` invocation, before its utility)
 * configures replace-only substitution (`-I <str>`, standalone `-i`, or `--replace[=<str>]`) with
 * a literal non-empty non-expanding replace string and only known non-expanding options that
 * cannot revert `xargs` to appending/splicing (`-J`, `-n`, `-L`, `--max-args`, `--max-lines`, etc.).
 */
function isXargsReplaceOnly(rawArgs) {
  let replaceStr;
  let replaceCount = 0;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const word = rawArgs[i];
    if (word === "--") {
      if (i !== rawArgs.length - 1) return false;
      break;
    }
    if (expands(word) || GLOB.test(word)) return false;
    if (word === "-i" || word === "--replace") {
      replaceStr = "{}";
      replaceCount += 1;
      continue;
    }
    if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const name = equals === -1 ? word : word.slice(0, equals);
      if (name === "--replace") {
        const value = word.slice(equals + 1);
        if (value === "" || expands(value) || GLOB.test(value)) return false;
        replaceStr = value;
        replaceCount += 1;
      } else if (name === "--eof") {
        if (equals === -1) return false;
      } else if (XARGS_SAFE_LONG_VALUE.has(name)) {
        if (equals === -1) {
          const value = rawArgs[++i];
          if (value === undefined || expands(value) || GLOB.test(value)) return false;
        }
      } else if (XARGS_SAFE_LONG_BOOL.has(name)) {
        if (equals !== -1) return false;
      } else {
        return false;
      }
      continue;
    }
    if (!word.startsWith("-") || word.length === 1) return false;
    for (let k = 1; k < word.length; k += 1) {
      const ch = word[k];
      if (ch === "I") {
        const value = k + 1 < word.length ? word.slice(k + 1) : rawArgs[++i];
        if (value === undefined || value === "" || expands(value) || GLOB.test(value)) return false;
        replaceStr = value;
        replaceCount += 1;
        break;
      }
      if (XARGS_SAFE_SHORT_VALUE.has(ch)) {
        const value = k + 1 < word.length ? word.slice(k + 1) : rawArgs[++i];
        if (value === undefined || expands(value) || GLOB.test(value)) return false;
        break;
      }
      if (!XARGS_SAFE_SHORT_BOOL.has(ch)) return false;
    }
  }
  return replaceCount === 1 && replaceStr !== undefined && replaceStr !== "";
}

/**
 * Skips assignments, shell keywords, and wrappers, collecting command strings that wrappers run.
 * On another host (`remote`), a wrapper's directory change leaves the directory unknown.
 */
function program(argv, dir, remote = false, dirs = undefined, quoted = undefined, spans = undefined, source = undefined, vars = undefined, ifsModified = false, homeModified = false) {
  const chdir = (path) => { ({ dir, dirs } = moveDir(dir, dirs, path, remote)); };
  const resolveWrapperPath = (option, value, end) => {
    if (remote || rewroteArgv || replace !== undefined || !spans || source === undefined || !vars || vars.size === 0 || end === undefined) {
      return value;
    }
    const span = spans[end - 1];
    if (!span) return value;
    const rawWord = source.slice(span.start, span.end);
    let rawVal;
    if (argv[end - 1] === value) rawVal = rawWord;
    else if (rawWord.startsWith(`${option}=`)) rawVal = rawWord.slice(option.length + 1);
    else if (option.length === 2 && option.startsWith("-") && rawWord.startsWith(option)) rawVal = rawWord.slice(2);
    if (rawVal === undefined) return value;
    return resolveLiteralPathRaw(rawVal, vars, ifsModified, homeModified) ?? value;
  };
  let appended = false; // xargs adds words read from standard input
  let xargsCount = 0; // number of xargs wrappers seen in this command
  let xargsReplaceOnly = false; // single replace-only xargs (-I, standalone -i, --replace) with no unsafe options
  let repeating = false; // a repeating wrapper (`xargs` or `watch`) may run the command more than once
  // Whether a skipped word runs the words after it as a command: a wrapper, an assignment, or
  // a second xargs. The first xargs alone runs echo.
  let runner = false;
  let replace; // xargs' -I or -J string, which each input line replaces
  let filled = false; // the input fills in an `env -S` string, so it may supply any words
  let envDir; // the directory state an env started in while it parses its `env -S` words again
  let rewroteArgv = false; // true once `env -S` synthesizes argv words outside the original spans
  const assignments = [];
  const wrappers = [];
  const fill = (word) => (replace === undefined ? word : word.replaceAll(replace, FILLED));
  let i = 0;
  while (i < argv.length) {
    const name = basename(argv[i]);
    if (ASSIGNMENT_WORD.test(argv[i]) || SHELL_KEYWORDS.has(argv[i])) {
      if (replace !== undefined && argv[i].includes(replace)) {
        xargsReplaceOnly = false;
        if (SHELL_KEYWORDS.has(argv[i]) || !ASSIGNMENT_WORD.test(fill(argv[i]))) filled = true;
      }
      if (!SHELL_KEYWORDS.has(argv[i])) {
        runner = true;
        assignments.push(argv[i]);
      }
      i += 1;
      continue;
    }
    if (name === "coproc") {
      // `coproc NAME { …; }` names the coprocess; `coproc command …` runs the command.
      const step = argv[i + 2] === "{" ? 2 : 1;
      if (replace !== undefined) {
        xargsReplaceOnly = false;
        if (argv.slice(i, i + step).some((word) => word.includes(replace))) filled = true;
      }
      wrappers.push({ name: "coproc", options: [], rawArgs: argv.slice(i + 1, i + step) });
      i += step;
      continue;
    }
    if (argv[i] === "-") {
      // zsh `-` precommand modifier: prepends `-` to argv[0] and executes builtins or external commands.
      if (replace !== undefined) xargsReplaceOnly = false;
      wrappers.push({ name: "-", options: [], rawArgs: [] });
      runner = true;
      i += 1;
      continue;
    }
    if (name === "ssh") {
      const remote = sshProgram(argv, i, dir, dirs);
      return { ...remote, appended, xargsReplaceOnly: false, repeating, assignments: assignments.map(fill), wrappers };
    }
    if (name === "watch") {
      // watch runs its remaining words through `sh -c`, or directly via exec with `-x`/`--exec`.
      const { next, options } = skipOptions(argv, i + 1, (option) => ["-n", "--interval", "-q", "--equexit"].includes(option));
      const exec = options.some(([option]) => option === "-x" || option === "--exec");
      const rest = argv.slice(next);
      return { words: [], nested: [exec ? quote(rest) : rest.join(" ")], dir, dirs, appended, xargsReplaceOnly: false, reparses: true, repeating: true, assignments: assignments.map(fill), wrappers };
    }
    if (name === "command") {
      // `command -v NAME` and `command -V NAME` look a command up without running it.
      let j = i + 1;
      while (j < argv.length && /^-[A-Za-z]+$/.test(argv[j]) && !/[vV]/.test(argv[j])) j += 1;
      if (/^-[A-Za-z]*[vV]/.test(argv[j] ?? "")) {
        const commandFilled = replace !== undefined && argv.slice(i, j + 1).some((word) => word.includes(replace));
        return { words: [], nested: [], dir, dirs, appended, xargsReplaceOnly: false, fills: filled || commandFilled, repeating, assignments: assignments.map(fill), wrappers };
      }
    }
    if (!Object.hasOwn(WRAPPERS, name)) break;
    runner = name !== "xargs" || appended;
    const values = WRAPPERS[name];
    const start = i;
    const { next, options } = skipOptions(argv, i + 1, (option) => values.includes(option));
    const rawArgs = argv.slice(start + 1, next);
    wrappers.push({ name, options, rawArgs });
    i = next;
    if (replace !== undefined) {
      const skipped = argv.slice(start, name === "timeout" ? Math.min(i + 1, argv.length) : i);
      if (skipped.some((word) => word.includes(replace))) {
        xargsReplaceOnly = false;
        if (skipped[0].includes(replace)
          || skipped.slice(1).some((word) => word.startsWith("-") && word.includes(replace))
          || (name === "timeout" && (argv[i] ?? "").includes(replace))) {
          filled = true;
        }
      }
    }
    if (name === "env") {
      // env puts the words of an `env -S` string where the option was and parses them again,
      // so they come before the words after it, which reach the command as its arguments.
      // env changes directory once, to its last -C, from the directory it started in.
      const base = envDir ?? { dir, dirs };
      const split = options.find(([option]) => option === "-S" || option === "--split-string");
      for (const [option, value, end] of options) {
        if (option === "-C" || option === "--chdir") {
          ({ dir, dirs } = moveDir(base.dir, base.dirs, resolveWrapperPath(option, value, end), remote));
        }
        if (option === split?.[0]) break;
      }
      if (split !== undefined) {
        const [, value = "", end] = split;
        if (replace !== undefined && value.includes(replace)) filled = true;
        argv = [argv[start], ...splitString(value), ...argv.slice(end)];
        rewroteArgv = true;
        envDir = base;
        i = 0;
        continue;
      }
      envDir = undefined;
    }
    if (name === "sudo") {
      for (const [option, value, end] of options) {
        if (option === "-D" || option === "--chdir") chdir(resolveWrapperPath(option, value, end));
      }
    }
    if (name === "timeout") i += 1; // the duration
    if (name === "xargs") {
      appended = true;
      repeating = true;
      xargsCount += 1;
      xargsReplaceOnly = xargsCount === 1 && isXargsReplaceOnly(rawArgs);
      for (const [option, value] of options) {
        if (option === "-I" || option === "-J" || option === "--replace") replace = value || "{}";
        else if (option === "-i") replace = "{}";
      }
    }
  }
  // `bare`: wrappers or assignments with no command after them, so the command is the words
  // xargs adds, if any.
  const bare = i === argv.length && runner;
  const words = argv.slice(i).map(fill);
  // `fills`: the input fills in the command's name or an `env -S` string.
  const fills = filled || (words[0] ?? "").includes(FILLED);
  const commandSpan = !rewroteArgv && i < argv.length ? spans?.[i] : undefined;
  const commandQuoted = !rewroteArgv && i < argv.length ? Boolean(quoted?.[i]) : true;
  const rawWords = !rewroteArgv && spans && source !== undefined
    ? argv.slice(i).map((arg, k) => {
      if (replace !== undefined && arg.includes(replace)) return undefined;
      const span = spans[i + k];
      return span ? source.slice(span.start, span.end) : undefined;
    })
    : undefined;
  return { words, nested: [], dir, dirs, appended, xargsReplaceOnly, bare, fills, repeating, assignments: assignments.map(fill), wrappers, commandSpan, commandQuoted, rawWords, rewroteArgv };
}

/** The scripts of `sh -c <script>` and fish's `-c`/`-C`/`--command`/`--init-command`, skipping options that take a value. */
export function shellScripts(words) {
  return parseShellInvocation(words)?.scripts ?? [];
}

/** The commands `find … -exec command … ;` runs, with their directory: `-execdir` and `-okdir` run in each match's own. */
function findScripts(words, dir, dirs) {
  const scripts = [];
  for (let i = 1; i < words.length; i += 1) {
    if (!FIND_EXEC.has(words[i])) continue;
    const isOk = words[i] === "-ok" || words[i] === "-okdir";
    let j = i + 1;
    while (j < words.length && words[j] !== ";" && !(words[j] === "+" && j > i + 1 && words[j - 1] === "{}")) j += 1;
    const perMatch = words[i].endsWith("dir");
    const entryDir = perMatch ? undefined : dir;
    const entryDirs = perMatch ? undefined : dirs;
    scripts.push({ script: quote(words.slice(i + 1, j)), dir: entryDir, dirs: entryDirs });
    // BSD find terminates -ok/-okdir on `{} +`, while POSIX/GNU find keeps scanning until `;`.
    // When a later `;` exists, inspect both the BSD split (by advancing i = j) and the GNU span up to `;`.
    if (isOk && words[j] === "+") {
      const semi = words.indexOf(";", j + 1);
      if (semi !== -1) scripts.push({ script: quote(words.slice(i + 1, semi)), dir: entryDir, dirs: entryDirs });
    }
    i = j;
  }
  return scripts;
}

/** Text printed by a `<(…)` or `=(…)` process substitution passed to `source`, `.` or `< <(…)`. */
function processSubScript(word, depth = 0) {
  if (depth > MAX_DEPTH || !/^[<=]\(.*\)$/s.test(word)) return undefined;
  const parts = [];
  for (const { argv, inputs } of parseScript(word.slice(2, -1)).commands) {
    parts.push(...inputs);
    const { words } = program(argv, undefined);
    const text = words.length > 0 ? printed(words, depth + 1) : undefined;
    if (text !== undefined) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

const MAX_PRINTF_WIDTH = 1024;
const MAX_PRINTF_OUTPUT = 65536;

/** Decodes one backslash escape in a `printf` format string (or `%b` operand when `isB`). */
function decodePrintfEscape(text, start, isB) {
  if (start + 1 >= text.length) return { text: "\\", next: start + 1, stop: false };
  const c = text[start + 1];
  if (isB && c === "c") return { text: "", next: text.length, stop: true };
  if (Object.hasOwn(ANSI_C_ESCAPES, c)) return { text: ANSI_C_ESCAPES[c], next: start + 2, stop: false };
  if (isB && c === "0") {
    const digits = text.slice(start + 2).match(/^[0-7]{0,3}/)[0];
    const code = Number.parseInt(digits || "0", 8) & 0xff;
    return { text: code === 0 ? "" : String.fromCharCode(code), next: start + 2 + digits.length, stop: false };
  }
  if (c >= "0" && c <= "7") {
    const digits = text.slice(start + 1).match(/^[0-7]{1,3}/)[0];
    const code = Number.parseInt(digits, 8) & 0xff;
    return { text: code === 0 ? "" : String.fromCharCode(code), next: start + 1 + digits.length, stop: false };
  }
  if (c === "x") {
    const digits = text.slice(start + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0];
    if (digits) {
      const code = Number.parseInt(digits, 16);
      return { text: code === 0 ? "" : String.fromCharCode(code), next: start + 2 + digits.length, stop: false };
    }
  }
  if (c === "u" || c === "U") {
    const digits = text.slice(start + 2, start + 2 + (c === "u" ? 4 : 8)).match(/^[0-9a-fA-F]+/)?.[0];
    if (digits) {
      const code = Number.parseInt(digits, 16);
      if (code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return { text: code === 0 ? "" : String.fromCodePoint(code), next: start + 2 + digits.length, stop: false };
      }
    }
  }
  return { text: "\\", next: start + 1, stop: false };
}

function decodePrintfEscapes(text, isB) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      const { text: decoded, next, stop } = decodePrintfEscape(text, i, isB);
      out += decoded;
      i = next;
      if (stop) return { text: out, stop: true };
    } else {
      out += text[i];
      i += 1;
    }
  }
  return { text: out, stop: false };
}

function parsePrintfInt(raw) {
  if (raw === undefined || raw === "") return 0;
  if ((raw[0] === "'" || raw[0] === '"') && raw.length >= 2) return raw.codePointAt(1);
  const trimmed = raw.trim();
  if (/^[+-]?0[xX][0-9a-fA-F]+$/.test(trimmed)) return Number.parseInt(trimmed, 16);
  if (/^[+-]?0[0-7]+$/.test(trimmed)) return Number.parseInt(trimmed, 8);
  if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return undefined;
}

function padPrintf(text, width, leftAlign) {
  const capped = Math.min(width, MAX_PRINTF_WIDTH);
  if (capped <= text.length) return text;
  const pad = " ".repeat(capped - text.length);
  return leftAlign ? text + pad : pad + text;
}

function formatPrintfInt(raw, spec, flags, width, leftAlign, hasPrecision, precision) {
  const val = parsePrintfInt(raw);
  if (val === undefined || !Number.isSafeInteger(val)) return padPrintf(raw ?? "0", width, leftAlign);
  const unsigned = spec === "u" || spec === "o" || spec === "x" || spec === "X";
  const sign = unsigned ? "" : val < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
  const radix = spec === "o" ? 8 : spec === "x" || spec === "X" ? 16 : 10;
  const magnitude = unsigned
    ? (val < 0 ? BigInt.asUintN(64, BigInt(val)) : BigInt(val))
    : BigInt(Math.abs(val));
  let digits = magnitude.toString(radix);
  if (spec === "X") digits = digits.toUpperCase();
  let prefix = "";
  if (flags.includes("#")) {
    if (spec === "o" && !digits.startsWith("0")) prefix = "0";
    else if ((spec === "x" || spec === "X") && magnitude !== 0n) prefix = spec === "X" ? "0X" : "0x";
  }
  if (hasPrecision) {
    if (precision === 0 && magnitude === 0n) digits = spec === "o" && flags.includes("#") ? "0" : "";
    else if (precision > digits.length) digits = "0".repeat(Math.min(precision, MAX_PRINTF_WIDTH) - digits.length) + digits;
  }
  if (flags.includes("0") && !leftAlign && !hasPrecision) {
    const capped = Math.min(width, MAX_PRINTF_WIDTH);
    const needed = capped - sign.length - prefix.length - digits.length;
    if (needed > 0) digits = "0".repeat(needed) + digits;
  }
  return padPrintf(sign + prefix + digits, width, leftAlign);
}

function formatPrintfFloat(raw, spec, flags, width, leftAlign, hasPrecision, precision) {
  let num;
  if (raw === undefined || raw === "") num = 0;
  else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim())) num = Number(raw.trim());
  else return padPrintf(raw, width, leftAlign);
  if (!Number.isFinite(num)) return padPrintf(raw ?? "0", width, leftAlign);
  const prec = hasPrecision ? Math.min(Math.max(precision, 0), 100) : 6;
  const lower = spec.toLowerCase();
  const sign = num < 0 || Object.is(num, -0) ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
  const abs = Math.abs(num);
  let body;
  if (lower === "f") body = abs.toFixed(prec);
  else if (lower === "e") body = abs.toExponential(prec);
  else if (lower === "g") body = Number(abs.toPrecision(Math.max(prec, 1))).toString();
  else body = String(abs);
  if (spec === "F" || spec === "E" || spec === "G" || spec === "A") body = body.toUpperCase();
  if (flags.includes("0") && !leftAlign) {
    const capped = Math.min(width, MAX_PRINTF_WIDTH);
    const needed = capped - sign.length - body.length;
    if (needed > 0) body = "0".repeat(needed) + body;
  }
  return padPrintf(sign + body, width, leftAlign);
}

/**
 * Formats `printf` arguments in-place, supporting `--`, `-v`, backslash escapes, `%%`,
 * positional (`%n$`), `*` width/precision, `%s`/`%b`/`%q`/`%c`/numeric/`%(…)T` conversions,
 * and POSIX format-string repetition across extra operands.
 */
export function formatPrintf(args) {
  if (args.length === 0) return "";
  if (args[0] === "-v" || (args[0].startsWith("-v") && args[0].length > 2)) return "";
  const start = args[0] === "--" ? 1 : 0;
  if (start >= args.length) return "";
  const format = args[start];
  const operands = args.slice(start + 1);
  let out = "";
  let argIndex = 0;

  do {
    const baseIdx = argIndex;
    let maxPos = 0;
    let i = 0;
    const nextArg = (pos) => {
      if (pos !== undefined) {
        maxPos = Math.max(maxPos, pos);
        return operands[baseIdx + pos - 1];
      }
      const value = operands[argIndex];
      argIndex += 1;
      return value;
    };

    while (i < format.length && out.length < MAX_PRINTF_OUTPUT) {
      const ch = format[i];
      if (ch === "\\") {
        const { text: decoded, next } = decodePrintfEscape(format, i, false);
        out += decoded;
        i = next;
        continue;
      }
      if (ch !== "%") {
        out += ch;
        i += 1;
        continue;
      }
      if (format[i + 1] === "%") {
        out += "%";
        i += 2;
        continue;
      }

      let j = i + 1;
      let argPos;
      const posMatch = format.slice(j).match(/^(\d+)\$/);
      if (posMatch) {
        const parsed = Number.parseInt(posMatch[1], 10);
        if (parsed === 0) {
          out += "%";
          i += 1;
          continue;
        }
        argPos = parsed;
        j += posMatch[0].length;
      }
      let flags = "";
      while (j < format.length && "-+ #0'".includes(format[j])) {
        flags += format[j];
        j += 1;
      }
      let width = 0;
      let widthStar = false;
      let widthPos;
      if (format[j] === "*") {
        const wPosMatch = format.slice(j + 1).match(/^(\d+)\$/);
        if (wPosMatch && Number.parseInt(wPosMatch[1], 10) > 0) {
          widthPos = Number.parseInt(wPosMatch[1], 10);
          j += 1 + wPosMatch[0].length;
        } else {
          widthStar = true;
          j += 1;
        }
      } else {
        const wMatch = format.slice(j).match(/^\d+/);
        if (wMatch) {
          width = Number.parseInt(wMatch[0], 10);
          j += wMatch[0].length;
        }
      }
      let hasPrecision = false;
      let precision = 0;
      let precStar = false;
      let precPos;
      if (format[j] === ".") {
        hasPrecision = true;
        j += 1;
        if (format[j] === "*") {
          const pPosMatch = format.slice(j + 1).match(/^(\d+)\$/);
          if (pPosMatch && Number.parseInt(pPosMatch[1], 10) > 0) {
            precPos = Number.parseInt(pPosMatch[1], 10);
            j += 1 + pPosMatch[0].length;
          } else {
            precStar = true;
            j += 1;
          }
        } else {
          const pMatch = format.slice(j).match(/^\d+/);
          if (pMatch) {
            precision = Number.parseInt(pMatch[0], 10);
            j += pMatch[0].length;
          }
        }
      }
      const lenMatch = format.slice(j).match(/^(?:hh|ll|[hljtzL])/);
      if (lenMatch) j += lenMatch[0].length;

      let spec;
      if (format[j] === "(") {
        const timeMatch = format.slice(j).match(/^\([^)]*\)T/);
        if (timeMatch) {
          spec = "T";
          j += timeMatch[0].length;
        }
      } else if (j < format.length && "sbqcdiuoxXfFeEgGaA".includes(format[j])) {
        spec = format[j];
        j += 1;
      }

      if (!spec) {
        out += "%";
        i += 1;
        continue;
      }

      let leftAlign = flags.includes("-");
      if (widthStar || widthPos !== undefined) {
        const wVal = parsePrintfInt(nextArg(widthPos)) ?? 0;
        if (wVal < 0) {
          leftAlign = true;
          width = -wVal;
        } else {
          width = wVal;
        }
      }
      if (precStar || precPos !== undefined) {
        const pVal = parsePrintfInt(nextArg(precPos));
        if (pVal === undefined || pVal < 0) hasPrecision = false;
        else precision = pVal;
      }

      const raw = nextArg(argPos);
      if (spec === "s") {
        let str = raw ?? "";
        if (hasPrecision) str = str.slice(0, precision);
        out += padPrintf(str, width, leftAlign);
      } else if (spec === "b") {
        const decoded = decodePrintfEscapes(raw ?? "", true);
        let str = decoded.text;
        if (hasPrecision) str = str.slice(0, precision);
        out += padPrintf(str, width, leftAlign);
        if (decoded.stop) return out;
      } else if (spec === "q") {
        const val = raw ?? "";
        const safe = /^[A-Za-z0-9_@%+=:,./-]+$/.test(val);
        let str = safe ? val : `'${val.replaceAll("'", "'\\''")}'`;
        if (hasPrecision && safe) str = str.slice(0, precision);
        out += padPrintf(str, width, leftAlign);
      } else if (spec === "c") {
        const str = (raw ?? "")[0] ?? "";
        out += padPrintf(str, width, leftAlign);
      } else if (spec === "T") {
        out += padPrintf("0", width, leftAlign);
      } else if ("diuoxX".includes(spec)) {
        out += formatPrintfInt(raw, spec, flags, width, leftAlign, hasPrecision, precision);
      } else {
        out += formatPrintfFloat(raw, spec, flags, width, leftAlign, hasPrecision, precision);
      }
      i = j;
    }

    const consumed = Math.max(argIndex - baseIdx, maxPos);
    if (consumed === 0) break;
    argIndex = baseIdx + consumed;
  } while (argIndex < operands.length && out.length < MAX_PRINTF_OUTPUT);

  return out;
}

/**
 * What `echo` or `printf` prints, roughly, when its output is piped into a shell. A substitution
 * in its words prints what its own echo and printf commands print; printf substitutes its
 * conversion specifiers in-place and repeats the format across extra operands.
 */
function printed(words, depth = 0) {
  const name = basename(words[0]);
  if ((name !== "echo" && name !== "printf") || depth > MAX_DEPTH) return undefined;
  let args = words.slice(1).map((word) => {
    let text = "";
    let last = 0;
    for (const { start, end, body } of substitutionsIn(word)) {
      const inner = parseScript(body).commands.map(({ argv }) => {
        const { words: run } = program(argv, undefined);
        return run.length > 0 ? printed(run, depth + 1) : undefined;
      });
      text += word.slice(last, start) + inner.filter((line) => line !== undefined).join("\n");
      last = end;
    }
    return text + word.slice(last);
  });
  if (name === "echo") {
    while (/^-[neE]+$/.test(args[0] ?? "")) args = args.slice(1);
    return args.join(" ").replaceAll("\\n", "\n");
  }
  return formatPrintf(args);
}

/**
 * Computes per-command execution-context metadata for `commands` from `parseScript`:
 * - `grouped`: inside `( … )`, `{ …; }`, a compound command (`if`/`for`/`while`/`until`/`case`/`select`/`repeat`), or a function body.
 * - `piped`: part of a `|` or `|&` pipeline, or enclosed by a piped group or script.
 * - `background`: backgrounded via `&` (including an `&&`/`||` list ending in `&`), `coproc`, or enclosed by a backgrounded group or script.
 */
function analyzeCommands(commands, inheritedPiped, inheritedBg) {
  const n = commands.length;
  const grouped = new Array(n).fill(false);
  const pipedDepth = new Array(n).fill(inheritedPiped ? -1 : Infinity);
  const bgDepth = new Array(n).fill(inheritedBg ? -1 : Infinity);
  const bg = new Array(n).fill(Boolean(inheritedBg));
  const depthBefore = new Array(n).fill(0);
  const spans = [];
  const subStack = [];
  const braceStack = [];
  const compoundStack = [];
  const groupDepth = () => subStack.length + braceStack.length + compoundStack.length;
  const isPipe = (op) => op === "|" || op === "|&";
  const recordOp = (idx, op, depth) => {
    if (op === "&") {
      bg[idx] = true;
      bgDepth[idx] = Math.min(bgDepth[idx], depth);
    } else if (isPipe(op)) {
      pipedDepth[idx] = Math.min(pipedDepth[idx], depth);
    }
  };

  let pendingCoprocSubshell = false;
  for (let i = 0; i < n; i += 1) {
    const command = commands[i];
    if (command.funcBody) grouped[i] = true;
    depthBefore[i] = groupDepth();
    const coprocSub = pendingCoprocSubshell;
    pendingCoprocSubshell = false;
    for (let k = 0; k < command.opens; k += 1) {
      subStack.push({ start: i, outerDepth: groupDepth(), coproc: coprocSub && k === 0 });
    }
    let coprocHere = false;
    let coprocPos = -1;
    let j = 0;
    const unquoted = (idx) => !command.quoted?.[idx];
    while (j < command.argv.length) {
      const word = command.argv[j];
      if (!unquoted(j)) break;
      if (basename(word) === "coproc") {
        coprocHere = true;
        coprocPos = j;
        bg[i] = true;
        const next2 = command.argv[j + 2];
        j += unquoted(j + 2) && (next2 === "{" || Object.hasOwn(COMPOUND_OPEN, next2)) ? 2 : 1;
        continue;
      }
      if (word === "{") {
        braceStack.push({ start: i, outerDepth: groupDepth(), subshellDepth: subStack.length, coproc: coprocHere });
        coprocHere = false;
      } else if (Object.hasOwn(COMPOUND_OPEN, word)) {
        compoundStack.push({ start: i, close: COMPOUND_OPEN[word], outerDepth: groupDepth(), subshellDepth: subStack.length, coproc: coprocHere });
        coprocHere = false;
      }
      if (word === "time" && unquoted(j + 1) && command.argv[j + 1] === "-p") {
        j += 1;
      } else if (word !== "time" && !SHELL_KEYWORDS.has(word)) {
        break;
      }
      j += 1;
    }
    if (coprocHere && command.next === "(" && command.argv.length - coprocPos <= 2) {
      pendingCoprocSubshell = true;
    }
    if (unquoted(0) && command.argv[0] === "}" && braceStack.length > 0 && braceStack.at(-1).subshellDepth === subStack.length) {
      const open = braceStack.pop();
      spans.push({ start: open.start, end: i, outerDepth: open.outerDepth, coproc: open.coproc });
    } else if (command.argv.length > 1 && unquoted(command.argv.length - 1) && command.argv.at(-1) === "}"
      && braceStack.length > 0 && braceStack.at(-1).subshellDepth === subStack.length) {
      const open = braceStack.pop();
      spans.push({ start: open.start, end: i, outerDepth: open.outerDepth, coproc: open.coproc });
    } else if (unquoted(0) && command.argv.length === 1 && COMPOUND_CLOSE.has(command.argv[0])
      && compoundStack.at(-1)?.close === command.argv[0] && compoundStack.at(-1).subshellDepth === subStack.length) {
      const open = compoundStack.pop();
      spans.push({ start: open.start, end: i, outerDepth: open.outerDepth, coproc: open.coproc });
    }
    const selfOp = command.closes > 0 ? command.closeOps[0] : command.next;
    recordOp(i, selfOp, groupDepth());
    for (let k = 0; k < command.closes && subStack.length > 0; k += 1) {
      const open = subStack.pop();
      spans.push({ start: open.start, end: i, outerDepth: open.outerDepth, coproc: open.coproc });
      while (braceStack.length > 0 && braceStack.at(-1).subshellDepth > subStack.length) {
        const b = braceStack.pop();
        spans.push({ start: b.start, end: i, outerDepth: b.outerDepth, coproc: b.coproc });
      }
      while (compoundStack.length > 0 && compoundStack.at(-1).subshellDepth > subStack.length) {
        const c = compoundStack.pop();
        spans.push({ start: c.start, end: i, outerDepth: c.outerDepth, coproc: c.coproc });
      }
      const closeOp = k + 1 < command.closes ? command.closeOps[k + 1] : command.next;
      recordOp(i, closeOp, groupDepth());
    }
    recordOp(i, command.next, groupDepth());
    if (isPipe(command.next) && i + 1 < n) {
      pipedDepth[i + 1] = Math.min(pipedDepth[i + 1], groupDepth());
    }
  }
  // Unclosed groups (e.g. zsh short `for x in a b; cmd`) cover through the end of the script.
  for (const open of [...subStack, ...braceStack, ...compoundStack]) {
    spans.push({ start: open.start, end: n - 1, outerDepth: open.outerDepth, coproc: open.coproc });
  }
  for (const { start, end } of spans) {
    for (let k = start; k <= end; k += 1) grouped[k] = true;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const { start, end, outerDepth, coproc } of spans) {
      const spanPiped = Math.min(pipedDepth[start], pipedDepth[end]);
      const spanBg = Math.min(bgDepth[start], bgDepth[end]);
      for (let k = start; k <= end; k += 1) {
        if (spanPiped <= outerDepth && spanPiped < pipedDepth[k]) {
          pipedDepth[k] = spanPiped;
          changed = true;
        }
        if (spanBg <= outerDepth && spanBg < bgDepth[k]) {
          bgDepth[k] = spanBg;
          bg[k] = true;
          changed = true;
        }
        if (coproc && !bg[k]) {
          bg[k] = true;
          changed = true;
        }
      }
    }
    for (let i = n - 2; i >= 0; i -= 1) {
      if (["&&", "||", "|", "|&"].includes(commands[i].next)) {
        const listDepth = depthBefore[i + 1];
        if (bgDepth[i + 1] <= listDepth && bgDepth[i + 1] < bgDepth[i]) {
          bgDepth[i] = bgDepth[i + 1];
          bg[i] = true;
          changed = true;
        }
      }
    }
  }
  return commands.map((_, i) => ({ grouped: grouped[i], piped: pipedDepth[i] < Infinity, background: bg[i] }));
}

function inspect(source, state, visit, depth, tooDeep, onAssignments) {
  if (depth > MAX_DEPTH) return tooDeep;
  state.cdCount ??= 0;
  state.cdTargets ??= [];
  state.stackChanged ??= 0;
  state.dirStack ??= [];
  state.vars ??= new Map();
  // Whether this script runs on another host, over ssh.
  const here = state.remote === true;
  // Whether xargs adds words to the command that runs this script, such as `xargs ssh host
  // 'gh pr merge 12'`. They join the script's text, which the shell parses again, so the guard
  // cannot tell which command gets them and treats every command in it as getting more words.
  const added = state.appended === true;
  // Whether this script runs inside an enclosing `xargs` invocation (e.g. `xargs sh -c ...`).
  const inXargs = state.inXargs === true;
  // Whether an enclosing repeating wrapper (`xargs`, `find -exec`, or `watch`) may run this script more than once.
  const inRepeating = state.repeating === true;
  const { commands, casePatterns, definedFuncs } = parseScript(source);
  const cmdMeta = analyzeCommands(commands, state.piped, state.background);
  const varAnalysis = analyzeVariableWrites(source, commands, casePatterns, definedFuncs);
  const taintedVars = new Set([...(state.taintedVars ?? []), ...varAnalysis.taintedVars]);
  for (const written of varAnalysis.writeCounts.keys()) {
    if (state.vars.has(written)) taintedVars.add(written);
  }
  const taintAllVars = Boolean(state.taintAllVars) || varAnalysis.taintAll;
  const ifsModified = Boolean(state.ifsModified) || varAnalysis.ifsModified;
  const cdpathModified = Boolean(state.cdpathModified) || varAnalysis.cdpathModified;
  const homeModified = Boolean(state.homeModified) || varAnalysis.homeModified;
  let runtimeTaintAll = false;
  let runtimeIfsModified = false;
  let runtimeCdpathModified = false;
  let runtimeHomeModified = false;
  const isTaintAll = () => taintAllVars || runtimeTaintAll;
  const isIfsModified = () => ifsModified || runtimeIfsModified;
  const isCdpathModified = () => cdpathModified || runtimeCdpathModified;
  const isHomeModified = () => homeModified || runtimeHomeModified;
  if (taintAllVars) state.vars.clear();
  else for (const name of taintedVars) state.vars.delete(name);
  const cloneEntry = (entry) => ({ dir: entry.dir, dirs: entry.dirs ? [...entry.dirs] : undefined });
  const snapshotDir = () => ({
    dir: state.dir,
    dirs: state.dirs ? [...state.dirs] : undefined,
    prevDir: state.prevDir,
    prevDirs: state.prevDirs ? [...state.prevDirs] : undefined,
    dirStack: state.dirStack.map(cloneEntry),
    vars: new Map(state.vars),
  });
  const snapshot = () => ({
    ...snapshotDir(),
    cdCount: state.cdCount,
    cdLen: state.cdTargets.length,
    stackChanged: state.stackChanged,
    runtimeTaintAll,
    runtimeIfsModified,
    runtimeCdpathModified,
    runtimeHomeModified,
  });
  const restoreDir = (snap) => {
    if (!snap) return;
    state.dir = snap.dir;
    state.dirs = snap.dirs ? [...snap.dirs] : undefined;
    state.prevDir = snap.prevDir;
    state.prevDirs = snap.prevDirs ? [...snap.prevDirs] : undefined;
    state.dirStack = snap.dirStack.map(cloneEntry);
    state.vars = snap.vars ? new Map(snap.vars) : new Map();
  };
  const restore = (snap) => {
    restoreDir(snap);
    state.cdCount = snap.cdCount;
    state.cdTargets.length = snap.cdLen;
    state.stackChanged = snap.stackChanged;
    if (snap.runtimeTaintAll !== undefined) runtimeTaintAll = snap.runtimeTaintAll;
    if (snap.runtimeIfsModified !== undefined) runtimeIfsModified = snap.runtimeIfsModified;
    if (snap.runtimeCdpathModified !== undefined) runtimeCdpathModified = snap.runtimeCdpathModified;
    if (snap.runtimeHomeModified !== undefined) runtimeHomeModified = snap.runtimeHomeModified;
  };
  const stacksEqual = (a, b) => {
    if (a.length !== b.length) return false;
    for (let k = 0; k < a.length; k += 1) {
      const ca = candidatesOf(a[k].dir, a[k].dirs);
      const cb = candidatesOf(b[k].dir, b[k].dirs);
      if (ca.length !== cb.length) return false;
      for (let m = 0; m < ca.length; m += 1) if (ca[m] !== cb[m]) return false;
    }
    return true;
  };
  const intersectVars = (a, b) => {
    const out = new Map();
    if (!a || !b || a.size === 0 || b.size === 0) return out;
    for (const [k, v] of a) {
      if (b.get(k) === v) out.set(k, v);
    }
    return out;
  };
  const mergeDirSnaps = (snaps) => {
    const valid = snaps.filter(Boolean);
    if (valid.length === 0) return null;
    if (valid.length === 1) {
      const s = valid[0];
      return {
        dir: s.dir,
        dirs: s.dirs ? [...s.dirs] : undefined,
        prevDir: s.prevDir,
        prevDirs: s.prevDirs ? [...s.prevDirs] : undefined,
        dirStack: s.dirStack.map(cloneEntry),
        vars: s.vars ? new Map(s.vars) : new Map(),
      };
    }
    const { dir, dirs } = simplifyCandidates(valid.flatMap((s) => candidatesOf(s.dir, s.dirs)));
    const { dir: prevDir, dirs: prevDirs } = simplifyCandidates(valid.flatMap((s) => candidatesOf(s.prevDir, s.prevDirs)));
    let dirStack;
    if (valid.every((s) => stacksEqual(s.dirStack, valid[0].dirStack))) {
      dirStack = valid[0].dirStack.map(cloneEntry);
    } else if (valid.some((s) => s.dirStack.length > 0)) {
      dirStack = [simplifyCandidates([
        ...valid.flatMap((s) => s.dirStack.flatMap((entry) => candidatesOf(entry.dir, entry.dirs))),
        undefined,
      ])];
    } else {
      dirStack = [];
    }
    const vars = new Map();
    if (valid[0].vars && valid[0].vars.size > 0) {
      for (const [k, v] of valid[0].vars) {
        if (valid.every((s) => s.vars?.get(k) === v)) vars.set(k, v);
      }
    }
    return { dir, dirs, prevDir, prevDirs, dirStack, vars };
  };
  const markUncertain = (beforeSnap, targets) => {
    ({ dir: state.dir, dirs: state.dirs } = simplifyCandidates([
      ...candidatesOf(beforeSnap.dir, beforeSnap.dirs),
      ...targets,
    ]));
  };
  // Active `&&`/`||` and-or list state at the current nesting level: tracks the pre-list
  // directory state (`listStart`, used when `&` backgrounds the whole list under bash/POSIX),
  // the directory state on the success path (`succ`), on conditional/non-cd failure (`condFail`),
  // and on any failure including a failed `cd`/`pushd`/`popd` (`anyFail`).
  let andOr = null;
  let pendingNegated = false;
  let lastListSucc = null;
  let lastListFail = null;
  const flushAndOr = (background = false) => {
    if (!andOr) return;
    const merged = mergeDirSnaps(background ? [andOr.listStart, andOr.succ, andOr.condFail] : [andOr.succ, andOr.condFail]);
    lastListSucc = background ? merged : andOr.succ;
    lastListFail = andOr.anyFail;
    const prevStack = state.dirStack;
    restoreDir(merged);
    if (background && !stacksEqual(prevStack, state.dirStack)) state.stackChanged += 1;
    andOr = null;
  };
  const applyPipelineOutcome = (pSucc, pCondFail, pAnyFail, nextOp, negated, listStart) => {
    const outSucc = negated ? pAnyFail : pSucc;
    const outAnyFail = negated ? pSucc : pAnyFail;
    const outCondFail = negated ? pSucc : pCondFail;
    if (andOr === null) {
      if (nextOp === "&&" || nextOp === "||") {
        andOr = { listStart, succ: outSucc, condFail: outCondFail, anyFail: outAnyFail, pendingOp: nextOp };
        restoreDir(nextOp === "&&" ? andOr.succ : andOr.anyFail);
      } else {
        lastListSucc = outSucc;
        lastListFail = outAnyFail;
        if (negated) restoreDir(mergeDirSnaps([outSucc, outCondFail]));
      }
      return;
    }
    if (andOr.pendingOp === "&&") {
      andOr.succ = outSucc;
      andOr.condFail = mergeDirSnaps([andOr.condFail, outCondFail]);
      andOr.anyFail = mergeDirSnaps([andOr.anyFail, outAnyFail]);
    } else if (andOr.pendingOp === "||") {
      andOr.succ = mergeDirSnaps([andOr.succ, outSucc]);
      andOr.condFail = outCondFail ?? outAnyFail;
      andOr.anyFail = outAnyFail;
    } else {
      andOr = { listStart, succ: outSucc, condFail: outCondFail, anyFail: outAnyFail, pendingOp: null };
    }
    if (nextOp === "&&" || nextOp === "||") {
      andOr.pendingOp = nextOp;
      restoreDir(nextOp === "&&" ? andOr.succ : andOr.anyFail);
    } else {
      flushAndOr(nextOp === "&");
    }
  };
  // Text printed inside each open `{ …; }` group or `( … )` subshell, so a group piped into a
  // shell feeds it everything its commands print.
  const groups = [];
  // The directory state before each open `( … )` subshell: a `cd` inside one ends with it.
  const subshells = [];
  // The directory state before each open `{ …; }` group: zsh runs a group that a `|` or `&`
  // follows in a subshell, so a `cd` inside it ends with it.
  const braces = [];
  // Open compound commands (`while`, `until`, `for`, `select`, `repeat`, `if`, `case`): when a
  // `|` or `&` follows the closing keyword and a `cd` ran inside, the directory becomes uncertain
  // with both the pre-compound directory and the `cd` targets as candidates. `case`, `if`, and
  // loop frames also track branch/zero-iteration directory outcomes so untaken branches,
  // unmatched arms, and zero-iteration loops preserve prior directory candidates.
  const compounds = [];
  const leave = (count) => {
    let closedFrame = null;
    for (let k = 0; k < count && subshells.length > 0; k += 1) {
      closedFrame = subshells.pop();
      restore(closedFrame);
      andOr = closedFrame.outerAndOr;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
      while (braces.length > 0 && braces.at(-1).subshellDepth > subshells.length) braces.pop();
      while (compounds.length > 0 && compounds.at(-1).subshellDepth > subshells.length) compounds.pop();
    }
    return closedFrame;
  };
  let pipeline = [];
  let pipelineNegated = false;
  let pipelineStartSnap = null;
  let cmdClosedCompound = false;
  let cmdClosedFail = null;
  let cmdClosedBefore = null;
  for (let idx = 0; idx < commands.length; idx += 1) {
    const command = commands[idx];
    const meta = cmdMeta[idx];
    cmdClosedCompound = false;
    cmdClosedFail = null;
    cmdClosedBefore = null;
    if (command.caseEvents) {
      for (const ev of command.caseEvents) {
        const top = compounds.at(-1);
        if (top?.kind !== "case" || top.subshellDepth !== subshells.length) continue;
        if (ev.kind === "armStart") {
          if (ev.wildcard) top.hasWildcard = true;
          const entrySnaps = [top.before, ...top.fallthroughs];
          if (top.uncondFallthrough) {
            entrySnaps.push(top.uncondFallthrough);
            top.uncondFallthrough = null;
            top.uncondFallthroughFail = null;
          }
          restoreDir(mergeDirSnaps(entrySnaps));
          top.inArm = true;
          andOr = null;
          pendingNegated = false;
          lastListSucc = null;
          lastListFail = null;
        } else if (ev.kind === "armEnd") {
          flushAndOr();
          const armSnap = snapshotDir();
          const armFailSnap = lastListFail ? mergeDirSnaps([armSnap, lastListFail]) : armSnap;
          if (ev.op === ";;") {
            top.exits.push(armSnap);
            top.failExits.push(armFailSnap);
          } else if (ev.op === ";&") {
            top.uncondFallthrough = armSnap;
            top.uncondFallthroughFail = armFailSnap;
          } else {
            top.exits.push(armSnap);
            top.failExits.push(armFailSnap);
            top.fallthroughs.push(armSnap);
          }
          top.inArm = false;
          restoreDir(top.before);
          andOr = null;
          pendingNegated = false;
          lastListSucc = null;
          lastListFail = null;
        }
      }
    }
    for (let k = 0; k < command.opens; k += 1) {
      subshells.push({ ...snapshot(), outerAndOr: andOr, outerNegated: pendingNegated });
      andOr = null;
      pendingNegated = false;
      lastListSucc = null;
      lastListFail = null;
    }
    let coprocHere = false;
    let openedCoprocGroup = false;
    let openedFuncBody = false;
    const openHasRedirect = Boolean(command.hasRedirects) || command.redirects.length > 0 || command.inputs.length > 0;
    for (let j = 0; j < command.argv.length; j += 1) {
      const word = command.argv[j];
      if (command.quoted?.[j]) break;
      if (basename(word) === "coproc") {
        coprocHere = true;
        const next2 = command.argv[j + 2];
        if (!command.quoted?.[j + 2] && (next2 === "{" || Object.hasOwn(COMPOUND_OPEN, next2))) j += 1;
        continue;
      }
      if (word === "!") {
        pendingNegated = !pendingNegated;
      } else if (word === "{") {
        const isFuncBody = Boolean(command.funcBody) && !openedFuncBody && j >= (command.funcBodyIndex ?? 0);
        if (isFuncBody) openedFuncBody = true;
        if (coprocHere) openedCoprocGroup = true;
        braces.push({
          ...snapshot(),
          subshellDepth: subshells.length,
          outerAndOr: andOr,
          outerNegated: pendingNegated,
          coproc: coprocHere,
          isFuncBody,
          openHasRedirect,
        });
        coprocHere = false;
        andOr = null;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      } else if (word === "then" && compounds.at(-1)?.kind === "if" && compounds.at(-1).subshellDepth === subshells.length) {
        const top = compounds.at(-1);
        top.sawThen = true;
        if (!here) {
          flushAndOr();
          if (lastListSucc) restoreDir(lastListSucc);
          top.condAfter = snapshotDir();
          top.condFail = lastListFail ?? top.condAfter;
        }
        andOr = null;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      } else if (word === "elif" && compounds.at(-1)?.kind === "if" && compounds.at(-1).subshellDepth === subshells.length) {
        const top = compounds.at(-1);
        top.sawThen = false;
        if (!here) {
          flushAndOr();
          top.branches.push(snapshotDir());
          if (lastListFail) top.branchFails.push(lastListFail);
          restoreDir(mergeDirSnaps([top.before, top.condFail ?? top.condAfter]));
          top.condAfter = null;
          top.condFail = null;
        }
        andOr = null;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      } else if (word === "else" && compounds.at(-1)?.kind === "if" && compounds.at(-1).subshellDepth === subshells.length) {
        const top = compounds.at(-1);
        top.sawThen = true;
        if (!here) {
          flushAndOr();
          top.branches.push(snapshotDir());
          if (lastListFail) top.branchFails.push(lastListFail);
          top.hasElse = true;
          restoreDir(mergeDirSnaps([top.before, top.condFail ?? top.condAfter]));
        }
        andOr = null;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      } else if (word === "do" && compounds.at(-1)?.kind === "loop" && compounds.at(-1).subshellDepth === subshells.length) {
        const top = compounds.at(-1);
        top.sawDo = true;
        if (!here) {
          flushAndOr();
          if (top.loopKind === "while") {
            top.condExit = lastListFail ?? snapshotDir();
            if (lastListSucc) restoreDir(lastListSucc);
          } else if (top.loopKind === "until") {
            top.condExit = lastListSucc ?? snapshotDir();
            if (lastListFail) restoreDir(lastListFail);
          } else {
            top.condExit = snapshotDir();
          }
        }
        andOr = null;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      } else if (Object.hasOwn(COMPOUND_OPEN, word)) {
        const kind = word === "case" ? "case" : word === "if" ? "if" : "loop";
        const isFuncBody = Boolean(command.funcBody) && !openedFuncBody && j >= (command.funcBodyIndex ?? 0);
        if (isFuncBody) openedFuncBody = true;
        if (coprocHere) openedCoprocGroup = true;
        compounds.push({
          close: COMPOUND_OPEN[word],
          kind,
          before: snapshot(),
          subshellDepth: subshells.length,
          outerAndOr: andOr,
          outerNegated: pendingNegated,
          coproc: coprocHere,
          isFuncBody,
          openHasRedirect,
          ...(kind === "case" && {
            exits: [],
            failExits: [],
            fallthroughs: [],
            uncondFallthrough: null,
            uncondFallthroughFail: null,
            inArm: false,
            hasWildcard: false,
          }),
          ...(kind === "if" && {
            condAfter: null,
            condFail: null,
            branches: [],
            branchFails: [],
            hasElse: false,
            sawThen: false,
          }),
          ...(kind === "loop" && {
            loopKind: word,
            condExit: null,
            sawDo: false,
          }),
        });
        coprocHere = false;
        andOr = null;
        pendingNegated = false;
        lastListSucc = null;
        lastListFail = null;
      }
      if (word === "time" && !command.quoted?.[j + 1] && command.argv[j + 1] === "-p") {
        j += 1;
      } else if (word !== "time" && !SHELL_KEYWORDS.has(word)) {
        break;
      }
    }
    const singleCmdFuncBody = Boolean(command.funcBody) && !openedFuncBody && command.opens === 0;
    if (pipeline.length === 0) {
      pipelineNegated = pendingNegated;
      if (!(command.next === "(" && command.argv.every((w, k) => !command.quoted?.[k] && SHELL_KEYWORDS.has(w)))) {
        pendingNegated = false;
      }
    }
    const closeHasRedirect = Boolean(command.hasRedirects) || command.redirects.length > 0 || command.inputs.length > 0;
    if (!command.quoted?.[0] && command.argv[0] === "}" && braces.length > 0 && braces.at(-1).subshellDepth === subshells.length) {
      flushAndOr();
      const before = braces.pop();
      const failSnap = before.coproc || command.next === "&" ? before : mergeDirSnaps([before, lastListFail]);
      if (before.coproc || ["|", "|&", "&"].includes(command.next)) restore(before);
      else if (before.isFuncBody || before.openHasRedirect || closeHasRedirect) state.vars = intersectVars(before.vars, state.vars);
      andOr = before.outerAndOr;
      cmdClosedBefore = before;
      if (pipeline.length === 0) pipelineNegated = before.outerNegated;
      if (!["|", "|&"].includes(command.next)) {
        cmdClosedCompound = true;
        cmdClosedFail = failSnap;
      }
      lastListSucc = null;
      lastListFail = null;
    } else if (!command.quoted?.[0] && command.argv.length === 1 && COMPOUND_CLOSE.has(command.argv[0])
      && compounds.at(-1)?.close === command.argv[0] && compounds.at(-1).subshellDepth === subshells.length) {
      flushAndOr();
      const entry = compounds.pop();
      let failSnap;
      if (entry.coproc) {
        restore(entry.before);
        failSnap = entry.before;
      } else if (entry.kind === "case" && !here) {
        if (entry.inArm) {
          const armSnap = snapshotDir();
          entry.exits.push(armSnap);
          entry.failExits.push(lastListFail ? mergeDirSnaps([armSnap, lastListFail]) : armSnap);
        }
        if (entry.uncondFallthrough) {
          entry.exits.push(entry.uncondFallthrough);
          entry.failExits.push(entry.uncondFallthroughFail ?? entry.uncondFallthrough);
        }
        if (!entry.hasWildcard || entry.exits.length === 0) entry.exits.push(entry.before);
        restoreDir(mergeDirSnaps(entry.exits));
        failSnap = mergeDirSnaps([entry.before, ...entry.failExits]);
      } else if (entry.kind === "if" && !here) {
        const all = [...entry.branches, snapshotDir()];
        if (!entry.hasElse) {
          all.push(entry.before);
          if (entry.condFail) all.push(entry.condFail);
          else if (entry.condAfter) all.push(entry.condAfter);
        }
        failSnap = mergeDirSnaps([entry.before, ...entry.branchFails, lastListFail]);
        restoreDir(mergeDirSnaps(all));
      } else if (entry.kind === "loop" && !here) {
        const afterBody = snapshotDir();
        restoreDir(mergeDirSnaps([entry.before, entry.condExit, afterBody]));
        failSnap = mergeDirSnaps([entry.before, entry.condExit, lastListFail, afterBody]);
      } else {
        failSnap = mergeDirSnaps([entry.before, lastListFail]);
      }
      if (!entry.coproc && (entry.isFuncBody || entry.openHasRedirect || closeHasRedirect)) {
        state.vars = intersectVars(entry.before.vars, state.vars);
      }
      if (!entry.coproc && !here && ["|", "|&", "&"].includes(command.next) && state.cdCount > entry.before.cdCount) {
        markUncertain(entry.before, [...state.cdTargets.slice(entry.before.cdLen), ...candidatesOf(state.dir, state.dirs)]);
        state.prevDir = undefined;
        state.prevDirs = undefined;
        if (state.stackChanged > entry.before.stackChanged || entry.before.dirStack.length > 0 || state.dirStack.length > 0) {
          state.dirStack = [];
          state.stackChanged += 1;
        }
      }
      andOr = entry.outerAndOr;
      cmdClosedBefore = entry.before;
      if (pipeline.length === 0) pipelineNegated = entry.outerNegated;
      if (!["|", "|&"].includes(command.next)) {
        cmdClosedCompound = true;
        cmdClosedFail = failSnap;
      }
      lastListSucc = null;
      lastListFail = null;
    }
    if (pipeline.length === 0) pipelineStartSnap = cmdClosedBefore ?? snapshotDir();
    const run = program(command.argv, state.dir, here, state.dirs, command.quoted, command.spans, source, state.vars, isIfsModified(), isHomeModified());
    for (let k = 0; k < command.opens + (!command.quoted?.[0] && command.argv[0] === "{" ? 1 : 0); k += 1) groups.push([]);
    const text = run.words.length > 0 ? printed(run.words) : undefined;
    run.printed = text === undefined ? [] : [text];
    groups.at(-1)?.push(...run.printed);
    const closesTrailingBrace = command.argv.length > 1 && !command.quoted?.[command.argv.length - 1] && command.argv.at(-1) === "}";
    for (let k = 0; k < command.closes + (!command.quoted?.[0] && command.argv[0] === "}" ? 1 : 0) + (closesTrailingBrace ? 1 : 0) && groups.length > 0; k += 1) {
      run.printed = groups.pop();
      groups.at(-1)?.push(...run.printed);
    }
    // `before` and `beforeDirs` hold the shell's directory state when this part starts, where its substitutions run.
    pipeline.push({ command, meta, run, before: state.dir, beforeDirs: state.dirs ? [...state.dirs] : undefined, singleCmdFuncBody, openedCoprocGroup });
    if (command.next === "|" || command.next === "|&") {
      if (closesTrailingBrace && braces.length > 0 && braces.at(-1).subshellDepth === subshells.length) {
        const before = braces.pop();
        restore(before);
        andOr = before.outerAndOr;
      }
      leave(command.closes);
      if (command.closes > 0) pipelineStartSnap = snapshotDir();
      continue;
    }
    // A shell or `source /dev/stdin` reading standard input runs the heredocs, here-strings and printed text piped to it.
    const fed = pipeline.length > 1 || pipeline[0].command.inputs.length > 0;
    const reader = fed ? pipeline.findIndex(({ run: { words, reads } }) => reads?.() === true || readsStdin(words)) : -1;
    // A background job and every part of a pipeline but the last run in a subshell, so a `cd`
    // there moves nothing after it. zsh, the shell Claude Code runs commands in, runs the last
    // part in the current shell, so a `cd` there moves later commands; bash would not.
    const background = pipeline.at(-1).command.next === "&";
    const readerInShell = reader !== -1 && !background && reader === pipeline.length - 1 && !here
      && sourceTarget(pipeline[reader].run.words) !== undefined;
    let simpleDirCmd = false;
    let simpleDirBefore = null;
    let simpleDirHasUnknown = false;
    let simpleAssignCmd = false;
    let simpleAssignBefore = null;
    for (const [index, { command: { argv, quoted, spans, inputs, redirects, hasRedirects, substitutions, substitutionSpans, processSubs, processSubSpans }, meta: { grouped, piped, background: inBackground }, run: { words, nested, local, dir, dirs, remote, printed: text, appended, xargsReplaceOnly, reparses, bare, fills, repeating, assignments = [], wrappers = [], commandSpan, commandQuoted, rawWords }, before, beforeDirs, singleCmdFuncBody: isSingleCmdFuncBody, openedCoprocGroup: isOpenedCoprocGroup }] of pipeline.entries()) {
      const name = words.length > 0 ? basename(words[0]) : "";
      const lastInShell = !background && index === pipeline.length - 1 && !here;
      const topLevel = depth === 0 && !grouped && !piped && !inBackground;
      const isRepeating = inRepeating || repeating === true;
      const activeVars = !here && !isTaintAll() && state.vars.size > 0 ? new Map(state.vars) : undefined;
      const resolvePath = activeVars && rawWords
        ? (wordIdx, fallback) => {
          const raw = rawWords[wordIdx];
          return (raw !== undefined ? resolveLiteralPathRaw(raw, activeVars, isIfsModified(), isHomeModified()) : undefined) ?? fallback;
        }
        : undefined;
      // Its substitutions, which the shell running it expands first, process substitutions
      // (`<(…)` and `>(…)`), which run concurrently over pipes, scripts this command runs
      // itself, and scripts the reading shell runs in its directory. An ssh command's scripts
      // run on the remote host; its local options' commands run here. The words xargs adds to
      // ssh or watch join the script they run.
      const scripts = [
        ...substitutions.map((script, subIdx) => ({
          script,
          dir: before,
          dirs: beforeDirs,
          remote: here,
          inheritShellState: true,
          sourceOffset: state.sourceOffset !== undefined && substitutionSpans?.[subIdx]
            ? state.sourceOffset + substitutionSpans[subIdx].start
            : undefined,
        })),
        ...processSubs.map((script, subIdx) => ({
          script,
          dir: before,
          dirs: beforeDirs,
          remote: here,
          piped: true,
          background: true,
          inheritShellState: true,
          sourceOffset: state.sourceOffset !== undefined && processSubSpans?.[subIdx]
            ? state.sourceOffset + processSubSpans[subIdx].start
            : undefined,
        })),
        ...nested.map((script) => ({ script, dir, dirs, remote: here || Boolean(remote), appended, inXargs: appended, repeating: repeating === true })),
        ...(local ?? []).map((entry) => ({ ...entry, remote: here, inXargs: appended, repeating: repeating === true })),
      ];
      if (SHELLS.has(name)) scripts.push(...shellScripts(words).map((script) => ({ script, dir, dirs, remote: here, inXargs: appended, repeating: repeating === true })));
      if (name === "eval") {
        const evalWords = words[1] === "--" || words[1] === "-" ? words.slice(2) : words.slice(1);
        scripts.push({ script: evalWords.join(" "), dir, dirs, remote: here, sameShell: lastInShell, inheritShellState: true, inXargs: appended, repeating: repeating === true });
      }
      const sourced = sourceTarget(words);
      if (sourced !== undefined) {
        const inline = processSubScript(sourced);
        if (inline !== undefined) scripts.push({ script: inline, dir, dirs, remote: here, sameShell: lastInShell, inheritShellState: true, inXargs: appended, repeating: repeating === true });
      }
      if (name === "find") scripts.push(...findScripts(words, dir, dirs).map((entry) => ({ ...entry, remote: here, inXargs: appended, repeating: true })));
      if (reader !== -1) {
        const pipedScripts = index < reader ? [...inputs, ...text] : inputs;
        const targetRun = pipeline[reader].run;
        scripts.push(...pipedScripts.map((script) => ({
          script,
          dir: targetRun.dir,
          dirs: targetRun.dirs,
          remote: here || Boolean(targetRun.remote),
          sameShell: readerInShell,
          inheritShellState: sourceTarget(targetRun.words) !== undefined,
          inXargs: targetRun.appended === true,
          repeating: targetRun.repeating === true,
        })));
      }
      for (const { script, dir: where, dirs: whereDirs, remote: onRemote, appended: adds, inXargs: scriptInXargs, sameShell, inheritShellState, piped: scriptPiped, background: scriptBg, repeating: scriptRepeating, sourceOffset: scriptSourceOffset } of scripts) {
        if (script === undefined) continue;
        const child = {
          dir: where,
          dirs: whereDirs ? [...whereDirs] : undefined,
          prevDir: inheritShellState && !onRemote ? state.prevDir : undefined,
          prevDirs: inheritShellState && !onRemote && state.prevDirs ? [...state.prevDirs] : undefined,
          dirStack: inheritShellState && !onRemote ? state.dirStack.map(cloneEntry) : [],
          vars: inheritShellState && !onRemote ? new Map(state.vars) : new Map(),
          taintedVars: inheritShellState && !onRemote ? new Set(taintedVars) : new Set(),
          taintAllVars: inheritShellState && !onRemote ? isTaintAll() : false,
          ifsModified: inheritShellState && !onRemote ? isIfsModified() : false,
          cdpathModified: inheritShellState && !onRemote ? isCdpathModified() : false,
          homeModified: inheritShellState && !onRemote ? isHomeModified() : false,
          remote: onRemote,
          appended: added || adds === true,
          inXargs: inXargs || scriptInXargs === true,
          piped: piped || scriptPiped === true,
          background: inBackground || scriptBg === true,
          repeating: inRepeating || scriptRepeating === true,
          sourceOffset: scriptSourceOffset,
          cdCount: 0,
          cdTargets: [],
          stackChanged: 0,
        };
        const violation = inspect(script, child, visit, depth + 1, tooDeep, onAssignments);
        if (violation) return violation;
        if (sameShell && child.cdCount > 0) {
          const prev = snapshot();
          state.cdCount += child.cdCount;
          state.cdTargets.push(...child.cdTargets);
          markUncertain(prev, [...child.cdTargets, ...candidatesOf(child.dir, child.dirs)]);
          state.prevDir = undefined;
          state.prevDirs = undefined;
          if (child.stackChanged > 0 || state.dirStack.length > 0) {
            state.dirStack = [];
            state.stackChanged += 1;
          }
        }
      }
      if ((lastInShell && (name === "eval" || sourced !== undefined)) || (readerInShell && index === reader)) {
        state.vars = new Map();
        runtimeTaintAll = true;
        runtimeIfsModified = true;
        runtimeCdpathModified = true;
        runtimeHomeModified = true;
      }
      // Words xargs adds that make a command the guard cannot see: ssh and watch parse them
      // again as a script, wrappers with no command run them as one, a shell's `-c` without its
      // script and eval run them as a script, find runs an `-exec` they add, and with `-I` the
      // input can be the command's name or part of a script. Options xargs adds to ssh, such
      // as ProxyCommand, run here, so the opaque command is not remote.
      const opaque = (added || appended) && (reparses === true || bare === true || fills === true || name === "find" || name === "eval"
        || (SHELLS.has(name) && shellScripts(words).some((script) => script === undefined || script.includes(FILLED))));
      if (opaque) {
        const opaqueDir = dir !== undefined || dirs !== undefined ? dir : before;
        const opaqueDirs = dir !== undefined || dirs !== undefined ? dirs : beforeDirs;
        const violation = visit(argv, opaqueDir, { appended: true, xargsReplaceOnly: false, opaque: true, remote: here, topLevel, piped, background: inBackground, repeating: isRepeating, assignments, ...(opaqueDirs !== undefined && { dirs: opaqueDirs }) });
        if (violation) return violation;
      }
      if (name === "cd" || name === "pushd" || name === "popd") {
        if (assignments.length > 0 && onAssignments) {
          const violation = onAssignments(assignments, dir, { remote: here, words });
          if (violation) return violation;
        }
        if (background || index < pipeline.length - 1 || (!isOpenedCoprocGroup && wrappers.some((w) => w.name === "coproc"))) continue;
        // A directory on another host is unknown here, whatever path it names.
        if (here) {
          state.dir = undefined;
          state.dirs = undefined;
          state.prevDir = undefined;
          state.prevDirs = undefined;
          state.dirStack = [];
        } else {
          const currentEntry = { dir: before, dirs: beforeDirs };
          const prevEntry = { dir: state.prevDir, dirs: state.prevDirs ? [...state.prevDirs] : undefined };
          simpleDirCmd = true;
          simpleDirBefore = {
            dir: before,
            dirs: beforeDirs ? [...beforeDirs] : undefined,
            prevDir: prevEntry.dir,
            prevDirs: prevEntry.dirs ? [...prevEntry.dirs] : undefined,
            dirStack: state.dirStack.map(cloneEntry),
            vars: new Map(state.vars),
          };
          const parsed = parseDirCommand(name, words);
          const resolveDirArg = ({ word, afterDash, index: argIndex }) => {
            const raw = rawWords?.[argIndex];
            const expanded = raw !== undefined && activeVars ? resolveLiteralPathRaw(raw, activeVars, isIfsModified(), isHomeModified()) : undefined;
            if (expanded === undefined) return { word, fromVar: false, invalid: false };
            const invalid = (!afterDash && expanded.startsWith("-"))
              || /^[+-]\d+$/.test(expanded)
              || (isCdpathModified() && !expanded.startsWith("/") && !expanded.startsWith("./") && !expanded.startsWith("../")
                && expanded !== "." && expanded !== "..");
            return { word: expanded, fromVar: true, invalid };
          };
          state.cdCount += 1;
          if (name === "cd") {
            // Under zsh AUTO_PUSHD, `cd` pushes onto the stack while bash/default zsh replaces top;
            // clear any existing stack so a later `popd` fails closed instead of guessing wrong.
            if (state.dirStack.length > 0) {
              state.dirStack = [];
              state.stackChanged += 1;
            }
            if (parsed.unknown || parsed.args.length > 1) {
              state.dir = undefined;
              state.dirs = undefined;
            } else if (parsed.args.length === 0) {
              if (isHomeModified()) {
                state.dir = undefined;
                state.dirs = undefined;
              } else {
                ({ dir: state.dir, dirs: state.dirs } = moveDir(before, beforeDirs, undefined, false));
              }
            } else {
              const { afterDash } = parsed.args[0];
              const { word, fromVar, invalid } = resolveDirArg(parsed.args[0]);
              if (invalid || (!fromVar && isHomeModified() && (word === "~" || word.startsWith("~/")))) {
                state.dir = undefined;
                state.dirs = undefined;
              } else if (!fromVar && !afterDash && (word === "-" || word === "~-")) {
                state.dir = prevEntry.dir;
                state.dirs = prevEntry.dirs;
              } else if (/^[+-]\d+$/.test(word)) {
                // zsh treats +N/-N as directory-stack indices even after `--`.
                state.dir = undefined;
                state.dirs = undefined;
              } else {
                ({ dir: state.dir, dirs: state.dirs } = moveDir(before, beforeDirs, word, false));
              }
            }
          } else if (name === "pushd") {
            state.stackChanged += 1;
            if (parsed.unknown || parsed.args.length > 1) {
              state.dirStack = [];
              state.dir = undefined;
              state.dirs = undefined;
            } else if (parsed.args.length === 0) {
              if (state.dirStack.length > 0) {
                const top = state.dirStack.pop();
                state.dirStack.push(currentEntry);
                state.dir = top.dir;
                state.dirs = top.dirs;
              } else {
                state.dir = undefined;
                state.dirs = undefined;
              }
            } else {
              const { afterDash } = parsed.args[0];
              const { word, fromVar, invalid } = resolveDirArg(parsed.args[0]);
              if (invalid || /^[+-]\d+$/.test(word) || (!fromVar && isHomeModified() && (word === "~" || word.startsWith("~/")))) {
                // zsh treats +N/-N as directory-stack indices even after `--`.
                state.dirStack = [];
                state.dir = undefined;
                state.dirs = undefined;
              } else {
                if (!fromVar && !afterDash && (word === "-" || word === "~-")) {
                  state.dir = prevEntry.dir;
                  state.dirs = prevEntry.dirs;
                } else {
                  ({ dir: state.dir, dirs: state.dirs } = moveDir(before, beforeDirs, word, false));
                }
                const hasUnknown = state.dir === undefined && (state.dirs === undefined || state.dirs.includes(undefined));
                if (hasUnknown) {
                  // When pushd's target is unknown it may fail at runtime and push nothing, leaving
                  // stack depth 1 smaller than modeled; collapse existing stack entries so neither
                  // the next nor any later popd/pushd can silently pop a pre-desync entry.
                  state.dirStack = [simplifyCandidates([
                    ...state.dirStack.flatMap((entry) => candidatesOf(entry.dir, entry.dirs)),
                    ...candidatesOf(currentEntry.dir, currentEntry.dirs),
                    undefined,
                  ])];
                } else {
                  state.dirStack.push(currentEntry);
                }
              }
            }
          } else {
            state.stackChanged += 1;
            if (parsed.unknown || parsed.args.length > 0) {
              state.dirStack = [];
              state.dir = undefined;
              state.dirs = undefined;
            } else if (state.dirStack.length > 0) {
              const top = state.dirStack.pop();
              state.dir = top.dir;
              state.dirs = top.dirs;
            } else {
              state.dir = undefined;
              state.dirs = undefined;
            }
          }
          // When any target directory branch is unknown, the cd/pushd/popd may also fail at runtime
          // and leave OLDPWD unchanged, so keep both current and prior OLDPWD as candidates.
          const hasUnknown = state.dir === undefined && (state.dirs === undefined || state.dirs.includes(undefined));
          simpleDirHasUnknown = hasUnknown;
          if (hasUnknown) {
            ({ dir: state.prevDir, dirs: state.prevDirs } = simplifyCandidates([
              ...candidatesOf(currentEntry.dir, currentEntry.dirs),
              ...candidatesOf(prevEntry.dir, prevEntry.dirs),
            ]));
          } else {
            state.prevDir = currentEntry.dir;
            state.prevDirs = currentEntry.dirs;
          }
          state.cdTargets.push(...candidatesOf(state.dir, state.dirs));
        }
      } else if (words.length > 0) {
        const inUnenteredCompound = compounds.some((c) => (c.kind === "if" && !c.sawThen) || (c.kind === "loop" && !c.sawDo) || (c.kind === "case" && !c.inArm));
        if (LITERAL_DECLARATION_BUILTINS.has(name) && words[0] === name && pipeline.length === 1 && !background && !inBackground && !here
          && !isTaintAll() && !inUnenteredCompound && !isSingleCmdFuncBody && wrappers.length === 0 && assignments.length === 0
          && !hasRedirects && redirects.length === 0 && inputs.length === 0 && !appended && rawWords) {
          let allFlagsSafe = true;
          let k = 1;
          while (k < words.length && (words[k].startsWith("-") || words[k].startsWith("+"))) {
            const flag = words[k];
            k += 1;
            if (flag === "--") break;
            if (!/^-[xr]+$/.test(flag)) {
              allFlagsSafe = false;
              break;
            }
          }
          if (allFlagsSafe) {
            const pending = [];
            let allOperandsValid = true;
            for (; k < words.length; k += 1) {
              const op = words[k];
              const raw = rawWords[k];
              if (!op.includes("=")) {
                if (!SIMPLE_VAR_NAME.test(op) || SPECIAL_SHELL_VARS.has(op) || taintedVars.has(op)) {
                  allOperandsValid = false;
                  break;
                }
                continue;
              }
              const parsed = raw !== undefined ? parseLiteralAssignment(raw, isHomeModified()) : undefined;
              if (!parsed || taintedVars.has(parsed.name)) {
                allOperandsValid = false;
                break;
              }
              pending.push(parsed);
            }
            if (allOperandsValid && pending.length > 0) {
              const beforeAssign = snapshotDir();
              for (const { name: varName, value } of pending) state.vars.set(varName, value);
              simpleAssignCmd = true;
              simpleAssignBefore = beforeAssign;
            }
          }
        }
        const span = state.sourceOffset !== undefined && commandSpan !== undefined
          ? { start: state.sourceOffset + commandSpan.start, end: state.sourceOffset + commandSpan.end }
          : undefined;
        const violation = visit(words, dir, {
          appended: added || appended,
          xargsReplaceOnly: !added && !inXargs && xargsReplaceOnly === true,
          opaque: false,
          remote: here,
          topLevel,
          piped,
          background: inBackground,
          repeating: isRepeating,
          assignments,
          wrappers,
          ...(resolvePath !== undefined && { resolvePath }),
          ...(dirs !== undefined && { dirs }),
          ...(span !== undefined && { commandSpan: span, commandQuoted }),
        });
        if (violation) return violation;
      } else if (assignments.length > 0) {
        const inUnenteredCompound = compounds.some((c) => (c.kind === "if" && !c.sawThen) || (c.kind === "loop" && !c.sawDo) || (c.kind === "case" && !c.inArm));
        if (pipeline.length === 1 && !background && !inBackground && !here && !isTaintAll() && !inUnenteredCompound && !isSingleCmdFuncBody
          && wrappers.length === 0 && !hasRedirects && redirects.length === 0 && inputs.length === 0) {
          const pending = [];
          let allAssignmentsValid = true;
          for (let k = 0; k < argv.length; k += 1) {
            const arg = argv[k];
            if (!quoted?.[k] && SHELL_KEYWORDS.has(arg)) continue;
            if (!ASSIGNMENT_WORD.test(arg)) break;
            const span = spans?.[k];
            const parsed = span ? parseLiteralAssignment(source.slice(span.start, span.end), isHomeModified()) : undefined;
            if (!parsed || taintedVars.has(parsed.name)) {
              allAssignmentsValid = false;
              break;
            }
            pending.push(parsed);
          }
          if (allAssignmentsValid && pending.length > 0) {
            const beforeAssign = snapshotDir();
            for (const { name: varName, value } of pending) state.vars.set(varName, value);
            simpleAssignCmd = true;
            simpleAssignBefore = beforeAssign;
          }
        }
        if (onAssignments) {
          const violation = onAssignments(assignments, dir, { remote: here, words });
          if (violation) return violation;
        }
      }
    }
    const lastCmd = pipeline.at(-1).command;
    if (lastCmd.argv.length > 1 && !lastCmd.quoted?.[lastCmd.argv.length - 1] && lastCmd.argv.at(-1) === "}"
      && braces.length > 0 && braces.at(-1).subshellDepth === subshells.length) {
      const before = braces.pop();
      const trailingCloseHasRedirect = Boolean(lastCmd.hasRedirects) || lastCmd.redirects.length > 0 || lastCmd.inputs.length > 0;
      if (before.coproc || ["|", "|&", "&"].includes(lastCmd.next)) restore(before);
      else if (before.isFuncBody || before.openHasRedirect || trailingCloseHasRedirect) state.vars = intersectVars(before.vars, state.vars);
      andOr = before.outerAndOr;
      cmdClosedBefore = before;
      if (pipeline.length === 1) pipelineNegated = before.outerNegated;
      if (!["|", "|&"].includes(lastCmd.next)) {
        cmdClosedCompound = true;
        cmdClosedFail = before;
      }
      lastListSucc = null;
      lastListFail = null;
    }
    const closedSubshell = leave(lastCmd.closes);
    const nextOp = lastCmd.next;
    const skipOutcome = nextOp === "(" && lastCmd.closes === 0
      && lastCmd.argv.every((w, k) => !lastCmd.quoted?.[k] && SHELL_KEYWORDS.has(w));
    if (!here && !skipOutcome) {
      const afterSnap = snapshotDir();
      if (closedSubshell) {
        applyPipelineOutcome(afterSnap, afterSnap, afterSnap, nextOp, closedSubshell.outerNegated, afterSnap);
      } else if (cmdClosedCompound) {
        applyPipelineOutcome(
          afterSnap,
          afterSnap,
          mergeDirSnaps([cmdClosedFail, afterSnap]),
          nextOp,
          pipelineNegated,
          cmdClosedBefore,
        );
      } else if (simpleDirCmd) {
        applyPipelineOutcome(
          afterSnap,
          simpleDirHasUnknown ? simpleDirBefore : null,
          simpleDirBefore,
          nextOp,
          pipelineNegated,
          pipelineStartSnap,
        );
      } else if (simpleAssignCmd) {
        applyPipelineOutcome(
          afterSnap,
          afterSnap,
          simpleAssignBefore,
          nextOp,
          pipelineNegated,
          pipelineStartSnap,
        );
      } else {
        applyPipelineOutcome(afterSnap, afterSnap, afterSnap, nextOp, pipelineNegated, pipelineStartSnap);
      }
    }
    pipeline = [];
    pipelineStartSnap = null;
  }
  return undefined;
}

/**
 * Calls `visit(words, dir, { appended, xargsReplaceOnly, opaque, remote, topLevel, piped, background, repeating, assignments, resolvePath, dirs })` for every command `source` would run,
 * after wrappers, through shells, substitutions, `eval`, `source`, `find -exec` and `ssh`; `dir` is its
 * directory when known (tracking `cd`, `cd -`, `pushd`, `popd`, and single-assignment literal variable paths), and always undefined for a command
 * on another host or when a `cd` inside `eval`, `source`, a non-last piped compound command, or a
 * backgrounded `&&`/`||` list leaves the
 * directory uncertain (in which case `dirs` lists the candidate directories, including `undefined` if an
 * unknown target was reachable), `resolvePath(wordIndex, fallback)` (when active literal shell variables
 * exist) resolves simple `$VAR`/`${VAR}` references in a command word for path options such as `git -C`,
 * `appended` says that xargs adds arguments the guard cannot see,
 * `xargsReplaceOnly` says that the only xargs wrapping this command uses replace-only single-word
 * substitution (`-I`, standalone `-i`, or `--replace[=<str>]` with a literal non-empty non-expanding
 * replace string, no `-J`/`-n`/`-L`/`--max-args`/`--max-lines` or unknown/expanding options, and not
 * nested inside another `xargs` or reparsed `ssh`/`watch`), and
 * `remote` says that it runs on another host over `ssh`. `topLevel` says that the command runs directly
 * in the top-level sequential list (not nested inside a loop, function body, group, subshell, pipeline,
 * background job, or inner script); `piped` and `background` say whether the command (or an enclosing
 * group, process substitution, or script) is in a pipeline or backgrounded. `repeating` says that the
 * command runs under a repeating wrapper (`xargs`, `find -exec`/`-execdir`/`-ok`/`-okdir`, or `watch`),
 * including scripts nested inside one. `assignments` holds leading `NAME=value` assignments skipped before
 * the command (including those after `env` or `no-session-env`); when a command has only assignments (or
 * is `cd`/`pushd`/`popd`), `onAssignments(assignments, dir, { remote, words })` is called if provided.
 * `opaque` says that the words xargs adds may run
 * a command the guard cannot see at all, as in `xargs sudo`, `xargs ssh host true`, `xargs bash -c` or
 * `xargs find`; then `words` are the xargs command's own words, and the command they name is visited too.
 * A word that holds xargs' `-I` replace string holds `${xargs}` in its place, which `expands` reports.
 * Returns the first reason `visit` gives for blocking one, or undefined. A script nested
 * more than eight levels deep returns `tooDeep`, which is undefined unless given.
 */
export function visitCommands(source, cwd, visit, tooDeep, onAssignments) {
  return inspect(source, { dir: cwd, sourceOffset: 0 }, visit, 0, tooDeep, onAssignments);
}
