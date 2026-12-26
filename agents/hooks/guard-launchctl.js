// PreToolUse shell guard for destructive macOS `launchctl bootout` commands. Blocks:
// 1. `launchctl bootout` (including `/bin/launchctl`, `sudo launchctl`, wrappers, `ssh`, `sh -c`,
//    and optional `--wait`) targeting a bare launchd domain (`system`, `system/`, `gui/<uid>`,
//    `gui/<uid>/`, `user/<uid>`, `user/<uid>/`, `login/<asid>`, `login/<asid>/`,
//    `session/<asid>`, `session/<asid>/`, `pid/<pid>`, `pid/<pid>/`) without either a concrete
//    non-empty service label (`<domain>/<service-id>`) or a `.plist` service-path argument.
// 2. `launchctl bootout` whose service-label segment (or bare target) is an unvalidated shell
//    variable or command expansion (e.g. `gui/$UID/$LABEL`, `gui/${UID}/${LABEL}`,
//    `gui/501/${LABEL?}`, `gui/501/$(cmd)`, or `"$TARGET"`) that can expand to empty and tear
//    down the enclosing domain. Literal labels (`gui/501/com.example.foo`), `${VAR:?...}`
//    validated labels (`gui/${UID}/${LABEL:?}`), and `.plist` service-path arguments
//    (`gui/501 /path/to/foo.plist`) are allowed.
// 3. Mismatched nested heredoc delimiters where an outer heredoc closes while an inner heredoc
//    is still open, exposing a subsequent `launchctl bootout` invocation to the enclosing shell.
// 4. Bare `xargs launchctl` / `xargs launchctl bootout` where xargs supplies the subcommand or
//    bootout target dynamically.
//
// Exit 2 blocks the command and shows stderr; a crash is a non-blocking hook error (fail open).
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { expands, GLOB, visitCommands } from "./shell.js";

const TOO_DEEP = "it nests shell commands too deeply to check.";
const MENTION = /launchctl/i;
const LAUNCHCTL_BIN = /^launchctl$/i;
const ONE_PART_DOMAINS = new Set(["system"]);
const TWO_PART_DOMAINS = new Set(["gui", "user", "login", "session", "pid"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const PLAUSIBLE_HEREDOC_DELIM = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function normalizePrefilter(command) {
  return command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
}

function skipQuote(source, start, quote, escapes) {
  let i = start + 1;
  while (i < source.length && source[i] !== quote) {
    i += escapes && source[i] === "\\" ? 2 : 1;
  }
  return i < source.length ? i + 1 : source.length;
}

function skipParamExpansion(source, start) {
  let i = start + 2;
  while (i < source.length) {
    const c = source[i];
    if (c === "}") return i + 1;
    if (c === "\\") i += 2;
    else if (c === "$" && source[i + 1] === "{") i = skipParamExpansion(source, i);
    else if (c === "$" && source[i + 1] === "(") i = skipCommandSub(source, i);
    else if (c === "`") i = skipQuote(source, i, "`", true);
    else if (c === '"') i = skipDoubleQuote(source, i);
    else if (c === "'") i = skipQuote(source, i, "'", false);
    else i += 1;
  }
  return source.length;
}

function skipDoubleQuote(source, start) {
  let i = start + 1;
  while (i < source.length && source[i] !== '"') {
    if (source[i] === "\\") i += 2;
    else if (source[i] === "$" && source[i + 1] === "{") i = skipParamExpansion(source, i);
    else if (source[i] === "$" && source[i + 1] === "(") i = skipCommandSub(source, i);
    else if (source[i] === "`") i = skipQuote(source, i, "`", true);
    else i += 1;
  }
  return i < source.length ? i + 1 : source.length;
}

function skipArithmetic(source, open) {
  let depth = 1;
  let i = open + 2;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") i += 2;
    else if (c === "$" && source[i + 1] === "{") i = skipParamExpansion(source, i);
    else if (c === "$" && source[i + 1] === "(") i = skipCommandSub(source, i);
    else if (c === "`") i = skipQuote(source, i, "`", true);
    else if (c === "(") {
      depth += 1;
      i += 1;
    } else if (c === ")") {
      if (depth === 1) {
        if (source[i + 1] !== ")") return undefined;
        return i + 2;
      }
      depth -= 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return undefined;
}

function skipCommandSub(source, start) {
  if (source[start] === "`") return skipQuote(source, start, "`", true);
  if (source[start] === "$" && source[start + 1] === "(" && source[start + 2] === "(") {
    const arithEnd = skipArithmetic(source, start + 1);
    if (arithEnd !== undefined) return arithEnd;
  }
  let depth = 1;
  let i = start + 2;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") i += 2;
    else if (c === "'") i = skipQuote(source, i, "'", false);
    else if (c === '"') i = skipDoubleQuote(source, i);
    else if (c === "`") i = skipQuote(source, i, "`", true);
    else if (c === "$" && source[i + 1] === "'") i = skipQuote(source, i + 1, "'", true);
    else if (c === "$" && source[i + 1] === "{") i = skipParamExpansion(source, i);
    else if ((c === "$" || c === "<" || c === ">") && source[i + 1] === "(") i = skipCommandSub(source, i);
    else if (c === "(") {
      depth += 1;
      i += 1;
    } else if (c === ")") {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
    } else {
      i += 1;
    }
  }
  return source.length;
}

/**
 * Splits a `launchctl` target specifier on `/` outside `${...}`, `$(...)`, and `` `...` ``
 * so command substitutions containing paths (e.g. `gui/$(/usr/bin/id -u)/com.example.foo`)
 * stay intact as a single segment.
 */
function splitTargetSegments(target) {
  const segments = [];
  let start = 0;
  let i = 0;
  while (i < target.length) {
    const c = target[i];
    if (c === "/") {
      segments.push(target.slice(start, i));
      start = i + 1;
      i += 1;
    } else if (c === "$" && target[i + 1] === "{") {
      i = skipParamExpansion(target, i);
    } else if (c === "$" && target[i + 1] === "(") {
      i = skipCommandSub(target, i);
    } else if (c === "`") {
      i = skipQuote(target, i, "`", true);
    } else {
      i += 1;
    }
  }
  segments.push(target.slice(start));
  return segments;
}

/**
 * Checks whether a service-label segment is guaranteed to be non-empty and non-slash at runtime.
 * Allows literal non-empty labels, `${VAR:?...}` validated expansions, `${VAR:-<safe>}` /
 * `${VAR:=<safe>}` with a guaranteed non-empty default, and labels containing non-slash literal
 * characters (e.g. `com.example.${SUFFIX}`). Rejects empty/slash-only labels and unvalidated
 * expansions such as `$LABEL`, `${LABEL}`, `${LABEL?}` (missing colon), `${LABEL:-}`,
 * `${LABEL:+foo}`, `$(cmd)`, `` `cmd` ``, and brace expansions like `{,foo}`.
 */
export function isSafeServiceLabel(label, depth = 0) {
  if (depth > 8 || typeof label !== "string") return { safe: false, reason: "unvalidated" };
  if (label === "" || /^[\s/]+$/.test(label)) return { safe: false, reason: "bare" };
  if (!expands(label)) {
    return label.replace(/\/+$/g, "").trim().length > 0
      ? { safe: true }
      : { safe: false, reason: "bare" };
  }

  let hasGuaranteed = false;
  let i = 0;
  while (i < label.length) {
    const c = label[i];
    if (c === "$" && label[i + 1] === "{") {
      const end = skipParamExpansion(label, i);
      if (end > i + 2 && label[end - 1] === "}") {
        const inner = label.slice(i + 2, end - 1);
        const match = /^([A-Za-z_][A-Za-z0-9_]*|\d+)(.*)$/s.exec(inner);
        if (match) {
          const rest = match[2];
          if (rest.startsWith(":?")) {
            hasGuaranteed = true;
          } else if (
            (rest.startsWith(":-") || rest.startsWith(":=")) &&
            isSafeServiceLabel(rest.slice(2), depth + 1).safe
          ) {
            hasGuaranteed = true;
          }
        }
      }
      i = end;
    } else if (c === "$" && label[i + 1] === "(") {
      i = skipCommandSub(label, i);
    } else if (c === "`") {
      i = skipQuote(label, i, "`", true);
    } else if (c === "$") {
      i += 1;
      if (/[A-Za-z_]/.test(label[i] ?? "")) {
        while (/[A-Za-z0-9_]/.test(label[i] ?? "")) i += 1;
      } else if (i < label.length) {
        i += 1;
      }
    } else if (c === "{") {
      const close = label.indexOf("}", i + 1);
      if (close !== -1 && /(?:,|\.\.)/.test(label.slice(i + 1, close))) {
        i = close + 1;
      } else {
        hasGuaranteed = true;
        i += 1;
      }
    } else {
      if (c !== "/" && !/\s/.test(c)) hasGuaranteed = true;
      i += 1;
    }
  }
  return hasGuaranteed ? { safe: true } : { safe: false, reason: "unvalidated" };
}

/**
 * Whether `arg` is a concrete `.plist` service-path argument (no globs, non-empty filename stem
 * ending in `.plist`). Rejects directories (e.g. `/Library/LaunchAgents`), glob patterns
 * (`*.plist`), and bare variables (`$PLIST`) that could vanish or resolve to a directory.
 */
export function isValidPlistPath(arg) {
  if (typeof arg !== "string" || !arg || GLOB.test(arg)) return false;
  if (!/\.plist$/i.test(arg)) return false;
  const slash = arg.lastIndexOf("/");
  const base = slash === -1 ? arg : arg.slice(slash + 1);
  const stem = base.slice(0, -".plist".length);
  return stem.trim().length > 0;
}

/**
 * Classifies the first positional target of `launchctl bootout`.
 */
export function classifyBootoutTarget(target) {
  if (typeof target !== "string" || !target) return { kind: "bare-domain", domain: target ?? "" };
  const segments = splitTargetSegments(target);
  const first = segments[0].toLowerCase();

  if (ONE_PART_DOMAINS.has(first)) {
    if (segments.length === 1) return { kind: "bare-domain", domain: target };
    const label = segments.slice(1).join("/");
    const check = isSafeServiceLabel(label);
    if (!check.safe) {
      return {
        kind: check.reason === "bare" ? "bare-domain" : "unvalidated-label",
        domain: segments[0],
        label,
      };
    }
    return { kind: "service", domain: segments[0], label };
  }

  if (TWO_PART_DOMAINS.has(first)) {
    if (segments.length <= 2) return { kind: "bare-domain", domain: target };
    const domainPart = `${segments[0]}/${segments[1]}`;
    const label = segments.slice(2).join("/");
    const check = isSafeServiceLabel(label);
    if (!check.safe) {
      return {
        kind: check.reason === "bare" ? "bare-domain" : "unvalidated-label",
        domain: domainPart,
        label,
      };
    }
    return { kind: "service", domain: domainPart, label };
  }

  if (expands(target)) {
    if (segments.length === 1) {
      return { kind: "unvalidated-target", target };
    }
    const label = segments.at(-1);
    const domainPart = segments.slice(0, -1).join("/");
    const check = isSafeServiceLabel(label);
    if (!check.safe) {
      return {
        kind: check.reason === "bare" ? "bare-domain" : "unvalidated-label",
        domain: domainPart,
        label,
      };
    }
    if (segments.length === 2 && /^\d+$/.test(label.trim())) {
      return { kind: "unvalidated-target", target };
    }
    return { kind: "service", domain: domainPart, label };
  }

  return { kind: "other", target };
}

function parseBootoutArgs(args) {
  const positionals = [];
  let help = false;
  let afterDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!afterDash && arg === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && arg.startsWith("-") && arg.length > 1) {
      if (arg === "-h" || arg === "--help") help = true;
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, help };
}

function parseHeredocDelimiter(source, start) {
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
      const end = skipQuote(source, i + 1, "'", true);
      delimiter += source.slice(i + 2, end > i + 2 && source[end - 1] === "'" ? end - 1 : end);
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

function readHeredocWithStatus(source, start, delimiter, stripTabs, allowParenClose = false) {
  const lines = [];
  let i = start;
  while (i < source.length) {
    const lineStart = i;
    const newline = source.indexOf("\n", i);
    const stop = newline === -1 ? source.length : newline;
    const line = source.slice(lineStart, stop);
    const stripped = stripTabs ? line.replace(/^\t+/, "") : line;
    if (stripped === delimiter) {
      return {
        body: lines.join("\n"),
        end: newline === -1 ? source.length : newline + 1,
        closed: true,
      };
    }
    if (allowParenClose && stripped.startsWith(`${delimiter})`)) {
      const leadingTabs = line.length - stripped.length;
      return {
        body: lines.join("\n"),
        end: lineStart + leadingTabs + delimiter.length,
        closed: true,
      };
    }
    lines.push(line);
    i = newline === -1 ? source.length : newline + 1;
  }
  return { body: lines.join("\n"), end: i, closed: false };
}

function scanCommandSubHeredocs(source, start, heredocs) {
  if (source[start] === "`") return skipQuote(source, start, "`", true);
  if (source[start] === "$" && source[start + 1] === "(" && source[start + 2] === "(") {
    const arithEnd = skipArithmetic(source, start + 1);
    if (arithEnd !== undefined) return arithEnd;
  }
  let depth = 1;
  let atWordStart = true;
  let pending = [];
  let i = start + 2;
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      i += 1;
      for (let idx = 0; idx < pending.length; idx += 1) {
        const h = pending[idx];
        const res = readHeredocWithStatus(source, i, h.delimiter, h.stripTabs, idx === pending.length - 1);
        heredocs.push({ ...h, ...res });
        i = res.end;
      }
      pending = [];
      atWordStart = true;
    } else if (c === " " || c === "\t") {
      atWordStart = true;
      i += 1;
    } else if (c === "#" && atWordStart) {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "\\") {
      if (source[i + 1] !== "\n") atWordStart = false;
      i += 2;
    } else if (c === "'") {
      i = skipQuote(source, i, "'", false);
      atWordStart = false;
    } else if (c === '"') {
      i = skipDoubleQuote(source, i);
      atWordStart = false;
    } else if (c === "`") {
      i = skipQuote(source, i, "`", true);
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "'") {
      i = skipQuote(source, i + 1, "'", true);
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "{") {
      i = skipParamExpansion(source, i);
      atWordStart = false;
    } else if ((c === "$" || c === "<" || c === ">") && source[i + 1] === "(") {
      i = scanCommandSubHeredocs(source, i, heredocs);
      atWordStart = false;
    } else if (c === "<") {
      let end = i + 1;
      while (source[end] === "<" && !(end === i + 1 && source[end + 1] === "(")) end += 1;
      if (end - i === 2 && !/[>|(]/.test(source[end] ?? "")) {
        const hd = parseHeredocDelimiter(source, end);
        if (hd) {
          pending.push(hd);
          i = hd.end;
          atWordStart = false;
        } else {
          i = end;
          atWordStart = true;
        }
      } else {
        i = end;
        atWordStart = true;
      }
    } else if (c === "(") {
      depth += 1;
      atWordStart = true;
      i += 1;
    } else if (c === ")") {
      depth -= 1;
      i += 1;
      if (depth === 0) break;
      atWordStart = true;
    } else if (/[;&|>]/.test(c)) {
      atWordStart = true;
      i += 1;
    } else {
      atWordStart = false;
      i += 1;
    }
  }
  for (const h of pending) {
    heredocs.push({ ...h, body: "", end: i, closed: false });
  }
  return i;
}

function scanHeredocs(source) {
  const heredocs = [];
  let pending = [];
  let atWordStart = true;
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "\n") {
      i += 1;
      for (const h of pending) {
        const res = readHeredocWithStatus(source, i, h.delimiter, h.stripTabs, false);
        heredocs.push({ ...h, ...res });
        i = res.end;
      }
      pending = [];
      atWordStart = true;
    } else if (c === " " || c === "\t") {
      atWordStart = true;
      i += 1;
    } else if (c === "#" && atWordStart) {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "\\") {
      if (source[i + 1] !== "\n") atWordStart = false;
      i += 2;
    } else if (c === "'") {
      i = skipQuote(source, i, "'", false);
      atWordStart = false;
    } else if (c === '"') {
      i = skipDoubleQuote(source, i);
      atWordStart = false;
    } else if (c === "`") {
      i = skipQuote(source, i, "`", true);
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "'") {
      i = skipQuote(source, i + 1, "'", true);
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "{") {
      i = skipParamExpansion(source, i);
      atWordStart = false;
    } else if (c === "$" && source[i + 1] === "(" && source[i + 2] === "(") {
      const arithEnd = skipArithmetic(source, i + 1);
      i = arithEnd !== undefined ? arithEnd : scanCommandSubHeredocs(source, i, heredocs);
      atWordStart = false;
    } else if (c === "(" && source[i + 1] === "(" && atWordStart) {
      const arithEnd = skipArithmetic(source, i);
      if (arithEnd !== undefined) {
        i = arithEnd;
        atWordStart = true;
      } else {
        i += 1;
        atWordStart = true;
      }
    } else if ((c === "$" || c === "<" || c === ">") && source[i + 1] === "(") {
      i = scanCommandSubHeredocs(source, i, heredocs);
      atWordStart = false;
    } else if (c === "<") {
      let end = i + 1;
      while (source[end] === "<" && !(end === i + 1 && source[end + 1] === "(")) end += 1;
      if (end - i === 2 && !/[>|(]/.test(source[end] ?? "")) {
        const hd = parseHeredocDelimiter(source, end);
        if (hd) {
          pending.push(hd);
          i = hd.end;
          atWordStart = false;
        } else {
          i = end;
          atWordStart = true;
        }
      } else {
        i = end;
        atWordStart = true;
      }
    } else if (/[;&|()>]/.test(c)) {
      atWordStart = true;
      i += 1;
    } else {
      atWordStart = false;
      i += 1;
    }
  }
  for (const h of pending) {
    heredocs.push({ ...h, body: "", end: source.length, closed: false });
  }
  return heredocs;
}

function findFirstLaunchctlBootout(source, cwd) {
  if (!source || !MENTION.test(normalizePrefilter(source))) return undefined;
  return visitCommands(
    source,
    cwd,
    (words, _dir, flags) => {
      if (flags.opaque || words.length === 0) return undefined;
      if (!LAUNCHCTL_BIN.test(basename(words[0]))) return undefined;
      if (words[1] === "bootout") return words.join(" ");
      return undefined;
    },
    undefined,
  );
}

/**
 * Detects mismatched nested heredoc delimiters where an outer heredoc closes while an inner
 * heredoc is still open (e.g. closing `<<PLIST` with outer `EOF`, or reusing the same `EOF`
 * delimiter for inner and outer heredocs), exposing a subsequent `launchctl bootout` invocation
 * to the enclosing shell.
 */
export function findMismatchedHeredocViolation(source, cwd, depth = 0) {
  if (depth > 8 || typeof source !== "string" || !source.includes("<<")) return undefined;
  if (!MENTION.test(normalizePrefilter(source))) return undefined;

  const heredocs = scanHeredocs(source);
  for (const h of heredocs) {
    if (!h.closed) continue;
    const inner = scanHeredocs(h.body);
    const unclosed = inner.find((ih) => !ih.closed && PLAUSIBLE_HEREDOC_DELIM.test(ih.delimiter));
    if (unclosed) {
      const remainder = source.slice(h.end);
      const exposed = findFirstLaunchctlBootout(remainder, cwd);
      if (exposed) {
        return `mismatched nested heredoc delimiters: outer heredoc \`<<${h.delimiter}\` closed while inner heredoc \`<<${unclosed.delimiter}\` was still open, exposing \`${exposed}\` to the enclosing shell. Use distinct, properly nested heredoc delimiters so the inner heredoc closes before \`${h.delimiter}\`.`;
      }
    }
    const nested = findMismatchedHeredocViolation(h.body, cwd, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

function extractInlineShellScripts(words) {
  const name = basename(words[0]);
  if (!SHELLS.has(name)) return [];
  const scripts = [];
  const fish = name === "fish";
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    const long = fish ? /^--(?:command|init-command)(?:=(.*))?$/s.exec(word) : null;
    if (long) scripts.push(long[1] ?? words[++i]);
    else if (fish && word === "-C") scripts.push(words[++i]);
    else if (SHELL_VALUE_OPTIONS.has(word)) i += 1;
    else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) {
      if (words[i + 1] !== undefined) scripts.push(words[i + 1]);
      break;
    } else if (!/^[-+]/.test(word)) {
      break;
    }
  }
  return scripts;
}

/**
 * Returns why `command` must not run, or `undefined` when it may.
 */
export function findLaunchctlViolation(command, cwd) {
  if (typeof command !== "string" || !MENTION.test(normalizePrefilter(command))) return undefined;

  const heredocViolation = findMismatchedHeredocViolation(command, cwd);
  if (heredocViolation) return heredocViolation;

  return visitCommands(
    command,
    cwd,
    (words, dir, flags) => {
      if (flags.opaque || words.length === 0) return undefined;

      // Also check mismatched nested heredocs inside inline shell scripts (`sh -c '...'`, `eval '...'`).
      for (const script of extractInlineShellScripts(words)) {
        const inlineHeredoc = findMismatchedHeredocViolation(script, dir);
        if (inlineHeredoc) return inlineHeredoc;
      }
      const bin = basename(words[0]);
      if (bin === "eval") {
        const evalWords = words[1] === "--" || words[1] === "-" ? words.slice(2) : words.slice(1);
        const evalHeredoc = findMismatchedHeredocViolation(evalWords.join(" "), dir);
        if (evalHeredoc) return evalHeredoc;
      }
      if (!LAUNCHCTL_BIN.test(bin)) return undefined;

      const sub = words[1];
      const display = `\`${words.join(" ")}\``;

      if (flags.appended && sub === undefined) {
        return `${display}: xargs supplies the launchctl subcommand and target dynamically, which may run a domain-level \`launchctl bootout\`. Write the launchctl subcommand and concrete service target explicitly.`;
      }

      if (sub !== "bootout") return undefined;

      const { positionals, help } = parseBootoutArgs(words.slice(2));
      if (help && positionals.length === 0) return undefined;

      const xargsAppendsUnknown = flags.appended && !flags.xargsReplaceOnly;

      if (positionals.length === 0) {
        if (flags.appended) {
          return `${display}: xargs supplies the \`launchctl bootout\` target dynamically, which may target a bare launchd domain. Pass a concrete service target (\`<domain>/<service-label>\`) or \`.plist\` path explicitly.`;
        }
        return undefined;
      }

      const [target, ...servicePaths] = positionals;

      // Plist-scoped bootout: `launchctl bootout <domain-target> <path/to/foo.plist> [...]`
      if (servicePaths.length > 0 && !xargsAppendsUnknown && servicePaths.every(isValidPlistPath)) {
        return undefined;
      }

      const classified = classifyBootoutTarget(target);

      if (classified.kind === "bare-domain") {
        if (servicePaths.length > 0) {
          return `${display}: targets bare launchd domain \`${target}\` without a concrete \`.plist\` service-path argument (got \`${servicePaths.join(" ")}\`). Specify a concrete \`<domain>/<service-label>\` or a literal \`.plist\` file path.`;
        }
        return `${display}: targets bare launchd domain \`${target}\` without a concrete service label or \`.plist\` service-path argument, which tears down the entire domain (e.g. killing the GUI login session for \`gui/<uid>\`). Specify \`<domain>/<service-label>\` or \`<domain> /path/to/service.plist\`.`;
      }

      if (classified.kind === "unvalidated-label") {
        return `${display}: service-label segment \`${classified.label}\` in \`${target}\` is an unvalidated shell expansion that can expand to empty and become a bare domain target (\`${classified.domain}/\`). Use a literal service label, \`\${VAR:?}\` validation, or a \`.plist\` path argument.`;
      }

      if (classified.kind === "unvalidated-target") {
        return `${display}: target \`${target}\` is an unvalidated shell expansion that may resolve to a bare launchd domain. Specify a concrete \`<domain>/<service-label>\`, \`<domain>/\${VAR:?}\`, or \`<domain> /path/to/service.plist\`.`;
      }

      return undefined;
    },
    TOO_DEEP,
  );
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const command = input?.tool_input?.command;
  if (typeof command === "string") {
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
    const violation = findLaunchctlViolation(command, cwd);
    if (violation) {
      process.stderr.write(`Blocked by the guard-launchctl hook: ${violation}\n`);
      process.exit(2);
    }
  }
}
