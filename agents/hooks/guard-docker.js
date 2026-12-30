// PreToolUse shell guard for destructive Docker/Podman commands. Blocks:
// 1. `docker rm` / `docker stop` / `docker kill` (and `docker container rm/remove/stop/kill`)
//    piped from or combined with `docker ps` / `docker container ls` using `--filter ancestor=`
//    (which matches every container sharing a base image/layer, including production databases),
//    unfiltered `docker ps` (mass-targeting every container), or a protected DB `--filter name=`.
// 2. `docker rm` / `docker stop` / `docker kill` / `docker compose rm|stop|kill|down` /
//    `docker volume rm` directly targeting a protected database container/service/volume
//    (such as `supabase-db` or `prod-*`/`production-*`/`primary-*`/`live-*` database targets,
//    or a `supabase` compose stack).
// 3. Volume-deleting commands (`docker rm -v`/`--volumes`, `docker compose down -v`/`--volumes`,
//    `docker compose rm -v`/`--volumes`, `docker volume prune`, `docker system prune --volumes`,
//    and dynamic/xargs `docker volume rm`).
// 4. Bare `xargs docker` where xargs supplies the subcommand itself, opaque `xargs` invocations
//    in commands mentioning docker/podman, and shell-expanded or globbed subcommands targeting
//    protected databases, protected compose stacks, or volumes.
//
// Each destructive command may be explicitly authorized per invocation by prefixing that command
// with `ALLOW_UNSAFE_DOCKER=1` (e.g. `ALLOW_UNSAFE_DOCKER=1 docker rm -f supabase-db`).
// Exit 2 blocks the command and shows stderr; a crash is a non-blocking hook error (fail open).
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { expands, GLOB, visitCommands } from "./shell.js";

const isDynamic = (word) => expands(word) || GLOB.test(word);

const OVERRIDE_ASSIGNMENT = "ALLOW_UNSAFE_DOCKER=1";
const OVERRIDE_HINT =
  "If the user explicitly authorized this destructive operation, re-run by prefixing the docker command with `ALLOW_UNSAFE_DOCKER=1`.";
const TOO_DEEP = "it nests shell commands too deeply to check.";
const MENTION = /(?:docker|podman)/i;

const DOCKER_BIN = /^(?:docker|podman)$/i;
const COMPOSE_BIN = /^(?:docker-compose|podman-compose)$/i;

const DOCKER_GLOBAL_VALUE_LONG = new Set([
  "--host",
  "--context",
  "--config",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
  "--connection",
  "--url",
  "--identity",
  "--root",
  "--runroot",
  "--tmpdir",
  "--storage-driver",
  "--storage-opt",
  "--cgroup-manager",
  "--events-backend",
  "--runtime",
  "--network-config-dir",
  "--hooks-dir",
  "--module",
  "--secret",
]);
const DOCKER_GLOBAL_VALUE_SHORT = new Set(["H", "c", "l"]);

const COMPOSE_GLOBAL_VALUE_LONG = new Set([
  "--file",
  "--project-name",
  "--project-directory",
  "--env-file",
  "--profile",
  "--ansi",
  "--progress",
  "--parallel",
  "--host",
  "--context",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);
const COMPOSE_GLOBAL_VALUE_SHORT = new Set(["f", "p", "H", "c"]);

const PFLAG_FALSE = new Set(["0", "f", "F", "false", "FALSE", "False"]);

const PROTECTED_SCOPE_TOKEN = /^(?:supabase|prod|production|primary|live)$/;
const DB_TOKEN =
  /^(?:db|database|postgres|postgresql|pg\d*|mysql|mariadb|mongo|mongodb|redis|timescale|timescaledb|clickhouse|cockroach|cockroachdb|sqlite)$/;

function normalizePrefilter(command) {
  return command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
}

function tokenize(value) {
  return String(value ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Whether `target` (a container, service, or volume name, optionally with compose `contextTokens`)
 * refers to a protected database container/service/volume (e.g. `supabase-db`, `prod-postgres`,
 * `supabase_db_data`, or service `db` inside a `supabase` compose project).
 */
export function isProtectedDbTarget(target, contextTokens = []) {
  if (typeof target !== "string" || !target.trim()) return false;
  const cleaned = target.trim().replace(/^\/+/, "");
  const tokens = tokenize(cleaned);
  if (tokens.length === 0) return false;
  if (tokens.some((t) => t === "supabasedb")) return true;
  if (!tokens.some((t) => DB_TOKEN.test(t))) return false;
  return (
    tokens.some((t) => PROTECTED_SCOPE_TOKEN.test(t)) ||
    contextTokens.some((t) => PROTECTED_SCOPE_TOKEN.test(t))
  );
}

function isProtectedNameFilter(filterValue) {
  if (isProtectedDbTarget(filterValue)) return true;
  const tokens = tokenize(filterValue);
  // A broad `--filter name=supabase` matches `supabase-db` along with the rest of the stack.
  return tokens.length === 1 && tokens[0] === "supabase";
}

function isProtectedComposeStack(contextTokens) {
  return contextTokens.includes("supabase");
}

function hasOverride(assignments) {
  return Array.isArray(assignments) && assignments.includes(OVERRIDE_ASSIGNMENT);
}

function isBoolTrue(value) {
  return value === undefined || !PFLAG_FALSE.has(value);
}

/**
 * Skips Docker/Podman global options before the subcommand.
 * Returns `{ index, help }`.
 */
function parseDockerGlobals(words) {
  let help = false;
  const contextTokens = [];
  let i = 1;
  while (i < words.length) {
    const word = words[i];
    if (word === "--") {
      i += 1;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const name = eq === -1 ? word : word.slice(0, eq);
      let val = eq === -1 ? undefined : word.slice(eq + 1);
      if (name === "--help") help = true;
      if (DOCKER_GLOBAL_VALUE_LONG.has(name)) {
        if (eq === -1) {
          val = words[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        if (name === "--context" && val && !expands(val)) contextTokens.push(...tokenize(val));
      } else {
        i += 1;
      }
    } else {
      let consumedNext = false;
      for (let k = 1; k < word.length; k += 1) {
        const ch = word[k];
        if (ch === "h") help = true;
        if (DOCKER_GLOBAL_VALUE_SHORT.has(ch)) {
          let val;
          if (k === word.length - 1) {
            val = words[i + 1];
            consumedNext = true;
          } else {
            val = word.slice(k + 1).replace(/^=/, "");
          }
          if (ch === "c" && val && !expands(val)) contextTokens.push(...tokenize(val));
          break;
        }
      }
      i += consumedNext ? 2 : 1;
    }
  }
  return { index: i, help, contextTokens };
}

function addPathContextTokens(contextTokens, rawPath, isFile) {
  if (!rawPath || expands(rawPath)) return;
  contextTokens.push(...tokenize(basename(rawPath)));
  if (isFile) {
    const parent = basename(dirname(rawPath));
    if (parent && parent !== "." && parent !== "/") contextTokens.push(...tokenize(parent));
  }
}

/**
 * Skips Docker Compose global options before the compose subcommand and collects
 * context tokens from `-p`/`--project-name`, `-f`/`--file`, `--project-directory`, and `dir`.
 */
function parseComposeGlobals(words, startIndex, dir) {
  let help = false;
  const contextTokens = [];

  let i = startIndex;
  while (i < words.length) {
    const word = words[i];
    if (word === "--") {
      i += 1;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const name = eq === -1 ? word : word.slice(0, eq);
      let val = eq === -1 ? undefined : word.slice(eq + 1);
      if (name === "--help") help = true;
      if (COMPOSE_GLOBAL_VALUE_LONG.has(name)) {
        if (eq === -1) {
          val = words[i + 1];
          i += 2;
        } else {
          i += 1;
        }
        if (name === "--project-name" && val && !expands(val)) contextTokens.push(...tokenize(val));
        else if (name === "--file") addPathContextTokens(contextTokens, val, true);
        else if (name === "--project-directory") addPathContextTokens(contextTokens, val, false);
      } else {
        i += 1;
      }
    } else {
      let consumedNext = false;
      for (let k = 1; k < word.length; k += 1) {
        const ch = word[k];
        if (ch === "h") help = true;
        if (COMPOSE_GLOBAL_VALUE_SHORT.has(ch)) {
          let val;
          if (k === word.length - 1) {
            val = words[i + 1];
            consumedNext = true;
          } else {
            val = word.slice(k + 1).replace(/^=/, "");
          }
          if (ch === "p" && val && !expands(val)) contextTokens.push(...tokenize(val));
          else if (ch === "f") addPathContextTokens(contextTokens, val, true);
          break;
        }
      }
      i += consumedNext ? 2 : 1;
    }
  }
  if (typeof dir === "string" && dir) {
    contextTokens.push(...tokenize(basename(dir)));
  }
  return { index: i, help, contextTokens };
}

/**
 * Parses subcommand flags and positional targets with Go pflag semantics (flags may appear
 * before or after positionals until `--`).
 */
function parseActionArgs(
  args,
  { valueLong = new Set(), valueShort = new Set(), shortVolumeFlag = false, composePersistent = false } = {},
) {
  const targets = [];
  const filters = [];
  const extraContextTokens = [];
  let volumes = false;
  let force = false;
  let quiet = false;
  let hasFormat = false;
  let help = false;
  let hasExpandingArg = false;

  const recordComposeFlag = (name, val) => {
    if (!composePersistent || !val) return;
    if ((name === "--project-name" || name === "p") && !expands(val)) {
      extraContextTokens.push(...tokenize(val));
    } else if (name === "--file" || name === "f") {
      addPathContextTokens(extraContextTokens, val, true);
    } else if (name === "--project-directory") {
      addPathContextTokens(extraContextTokens, val, false);
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      for (const rest of args.slice(i + 1)) {
        targets.push(rest);
        if (expands(rest)) hasExpandingArg = true;
      }
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      let val = eq === -1 ? undefined : arg.slice(eq + 1);
      if (expands(name)) hasExpandingArg = true;
      if (name === "--help") help = true;
      else if (name === "--volumes") volumes = isBoolTrue(val);
      else if (name === "--force") force = isBoolTrue(val);
      else if (name === "--quiet") quiet = isBoolTrue(val);
      else if (valueLong.has(name) || (composePersistent && COMPOSE_GLOBAL_VALUE_LONG.has(name))) {
        if (eq === -1) val = args[++i];
        if (name === "--filter" && val !== undefined) filters.push(val);
        if (name === "--format") hasFormat = true;
        recordComposeFlag(name, val);
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      if (expands(arg)) hasExpandingArg = true;
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "h") help = true;
        else if (shortVolumeFlag && ch === "v") volumes = true;
        else if (ch === "f" && !valueShort.has("f")) force = true;
        else if (ch === "q") quiet = true;
        else if (valueShort.has(ch)) {
          let val;
          if (k === arg.length - 1) {
            val = args[++i];
          } else {
            val = arg.slice(k + 1).replace(/^=/, "");
          }
          if (ch === "f" && !composePersistent && val !== undefined) filters.push(val);
          recordComposeFlag(ch, val);
          break;
        }
      }
    } else {
      targets.push(arg);
      if (expands(arg)) hasExpandingArg = true;
    }
  }
  return { targets, filters, extraContextTokens, volumes, force, quiet, hasFormat, help, hasExpandingArg };
}

function classifyDockerCommand(words, dir) {
  const bin = basename(words[0]).toLowerCase();
  if (COMPOSE_BIN.test(bin)) {
    const { index, help, contextTokens } = parseComposeGlobals(words, 1, dir);
    return {
      kind: "compose",
      help,
      subcommand: words[index],
      args: words.slice(index + 1),
      contextTokens,
    };
  }
  if (!DOCKER_BIN.test(bin)) return null;

  const { index, help, contextTokens: dockerContext } = parseDockerGlobals(words);
  const sub = words[index];
  if (sub === "compose") {
    const compose = parseComposeGlobals(words, index + 1, dir);
    return {
      kind: "compose",
      help: help || compose.help,
      subcommand: words[compose.index],
      args: words.slice(compose.index + 1),
      contextTokens: [...dockerContext, ...compose.contextTokens],
    };
  }
  if (sub === "container") {
    const action = words[index + 1];
    return {
      kind: "container",
      help,
      subcommand: action,
      args: words.slice(index + 2),
      contextTokens: dockerContext,
    };
  }
  if (sub === "volume") {
    const action = words[index + 1];
    return {
      kind: "volume",
      help,
      subcommand: action,
      args: words.slice(index + 2),
      contextTokens: dockerContext,
    };
  }
  if (sub === "system") {
    const action = words[index + 1];
    return {
      kind: "system",
      help,
      subcommand: action,
      args: words.slice(index + 2),
      contextTokens: dockerContext,
    };
  }
  return {
    kind: "top",
    help,
    subcommand: sub,
    args: words.slice(index + 1),
    contextTokens: dockerContext,
  };
}

/**
 * Whether a `docker rm|stop|kill` (or dynamic subcommand) invocation can receive container
 * targets dynamically rather than acting only on explicit literal container target(s).
 * Intentionally omits `flags.piped`: `docker rm|stop|kill` do not read container targets from
 * stdin, so piping a command or enclosing remote script does not feed an unrelated `docker ps`
 * into an invocation with explicit literal targets (piped `xargs`, `while read`, command
 * substitutions, and targetless invocations are caught below).
 */
function receivesDynamicTargets(flags, op) {
  return flags.appended || flags.repeating || op.hasExpandingArg || op.targets.length === 0;
}

/**
 * Returns why `command` must not run, or `undefined` when it may.
 */
export function findDockerViolation(command, cwd) {
  if (typeof command !== "string" || !MENTION.test(normalizePrefilter(command))) return undefined;

  const ancestorFilters = [];
  const protectedNameFilters = [];
  let unfilteredProducer = null;
  const dynamicDestructiveOps = [];

  const direct = visitCommands(
    command,
    cwd,
    (words, dir, flags) => {
      if (words.length === 0) return undefined;
      if (flags.opaque) {
        if (hasOverride(flags.assignments)) return undefined;
        return `\`${words.join(" ")}\`: xargs runs the words it reads as a command or script the guard cannot see, so it cannot verify whether it performs destructive docker/podman operations. Write the command out literally, pass each item as an argument (\`xargs -I{} sh -c '… "$1" …' _ {}\`), or loop with \`while read\`. ${OVERRIDE_HINT}`;
      }
      const parsed = classifyDockerCommand(words, dir);
      if (!parsed || parsed.help) return undefined;

      const override = hasOverride(flags.assignments);
      const display = `\`${words.join(" ")}\``;
      const { kind, subcommand, args, contextTokens } = parsed;

      // Bare `xargs docker` (or `xargs docker container|compose|volume|system`) where xargs supplies the subcommand.
      if (
        flags.appended &&
        subcommand === undefined &&
        (kind === "top" || kind === "container" || kind === "compose" || kind === "volume" || kind === "system")
      ) {
        if (override) return undefined;
        return `${display}: xargs supplies the docker subcommand and arguments the guard cannot see, which may stop, kill, or remove protected containers or volumes. Write the docker subcommand explicitly. ${OVERRIDE_HINT}`;
      }

      if (kind === "top" || kind === "container") {
        // `docker ps` / `docker container ls|list|ps`
        if (
          (kind === "top" && subcommand === "ps") ||
          (kind === "container" && (subcommand === "ps" || subcommand === "ls" || subcommand === "list"))
        ) {
          const ps = parseActionArgs(args, {
            valueLong: new Set(["--filter", "--format", "--last"]),
            valueShort: new Set(["f", "n"]),
          });
          if (ps.help) return undefined;
          for (const f of ps.filters) {
            if (/^ancestor=/i.test(f)) {
              ancestorFilters.push({ filter: f, display });
            } else if (/^name=/i.test(f)) {
              const nameVal = f.slice("name=".length);
              if (isProtectedNameFilter(nameVal)) {
                protectedNameFilters.push({ filter: f, display });
              }
            }
          }
          if (ps.filters.length === 0 && (flags.piped || ps.quiet || (!flags.topLevel && ps.hasFormat))) {
            unfilteredProducer ??= display;
          }
          return undefined;
        }

        // `docker rm|stop|kill` / `docker container rm|remove|stop|kill`
        const canonical =
          subcommand === "rm" || (kind === "container" && subcommand === "remove")
            ? "rm"
            : subcommand === "stop" || subcommand === "kill"
              ? subcommand
              : null;

        if (canonical !== null) {
          const opts =
            canonical === "rm"
              ? { shortVolumeFlag: true }
              : canonical === "stop"
                ? { valueLong: new Set(["--signal", "--time", "--timeout"]), valueShort: new Set(["s", "t"]) }
                : { valueLong: new Set(["--signal"]), valueShort: new Set(["s"]) };
          const op = parseActionArgs(args, opts);
          if (op.help) return undefined;

          if (!override) {
            if (canonical === "rm" && op.volumes) {
              return `${display}: deletes attached container volumes (\`-v\`/\`--volumes\`), risking irreversible database data loss. Omit \`-v\`/\`--volumes\` to preserve volumes. ${OVERRIDE_HINT}`;
            }
            const protectedTarget = op.targets.find((t) => !expands(t) && isProtectedDbTarget(t, contextTokens));
            if (protectedTarget) {
              return `${display}: targets protected database container \`${protectedTarget}\`. Inspect and target only non-production/throwaway containers. ${OVERRIDE_HINT}`;
            }
            if (receivesDynamicTargets(flags, op)) {
              dynamicDestructiveOps.push({ canonical, display });
            }
          }
          return undefined;
        }

        // Dynamic (shell-expanded or globbed) subcommand (`docker "$CMD" supabase-db`, `docker r? -v app`)
        if (subcommand !== undefined && isDynamic(subcommand)) {
          const op = parseActionArgs(args, { shortVolumeFlag: true });
          if (op.help || override) return undefined;
          if (op.volumes) {
            return `${display}: the shell fills in or globs the docker subcommand \`${subcommand}\` with \`-v\`/\`--volumes\`, which may delete attached container volumes. Write the docker subcommand literally. ${OVERRIDE_HINT}`;
          }
          const protectedTarget = op.targets.find((t) => !expands(t) && isProtectedDbTarget(t, contextTokens));
          if (protectedTarget) {
            return `${display}: the shell fills in or globs the docker subcommand \`${subcommand}\` while targeting protected database container \`${protectedTarget}\`. Write the docker subcommand literally. ${OVERRIDE_HINT}`;
          }
          if (receivesDynamicTargets(flags, op)) {
            dynamicDestructiveOps.push({ canonical: subcommand, display });
          }
        }
        return undefined;
      }

      if (kind === "compose") {
        if (subcommand === "down") {
          const op = parseActionArgs(args, {
            valueLong: new Set(["--rmi", "--timeout"]),
            valueShort: new Set(["t", "p", "f"]),
            shortVolumeFlag: true,
            composePersistent: true,
          });
          if (op.help || override) return undefined;
          const allContext = [...contextTokens, ...op.extraContextTokens];
          if (op.volumes) {
            return `${display}: \`docker compose down -v\` / \`--volumes\` destroys named and anonymous volumes, risking irreversible database data loss. Omit \`-v\`/\`--volumes\` to keep persistent volumes. ${OVERRIDE_HINT}`;
          }
          if (isProtectedComposeStack(allContext)) {
            return `${display}: tears down a protected \`supabase\` compose stack (including its database container). Target a specific non-database service instead. ${OVERRIDE_HINT}`;
          }
          return undefined;
        }

        if (subcommand === "rm" || subcommand === "stop" || subcommand === "kill") {
          const opts =
            subcommand === "rm"
              ? { valueShort: new Set(["p"]), shortVolumeFlag: true, composePersistent: true }
              : subcommand === "stop"
                ? { valueLong: new Set(["--timeout"]), valueShort: new Set(["t", "p", "f"]), composePersistent: true }
                : { valueLong: new Set(["--signal"]), valueShort: new Set(["s", "p", "f"]), composePersistent: true };
          const op = parseActionArgs(args, opts);
          if (op.help || override) return undefined;
          const allContext = [...contextTokens, ...op.extraContextTokens];

          if (subcommand === "rm" && op.volumes) {
            return `${display}: \`docker compose rm -v\` / \`--volumes\` deletes attached volumes, risking irreversible database data loss. Omit \`-v\`/\`--volumes\`. ${OVERRIDE_HINT}`;
          }
          const protectedTarget = op.targets.find((t) => !expands(t) && isProtectedDbTarget(t, allContext));
          if (protectedTarget) {
            return `${display}: targets protected database service \`${protectedTarget}\`. ${OVERRIDE_HINT}`;
          }
          if (op.targets.length === 0 && isProtectedComposeStack(allContext)) {
            return `${display}: affects all services (including the database) in a protected \`supabase\` compose stack. Name a specific non-database service instead. ${OVERRIDE_HINT}`;
          }
          return undefined;
        }

        if (subcommand !== undefined && isDynamic(subcommand)) {
          const op = parseActionArgs(args, {
            valueShort: new Set(["p"]),
            shortVolumeFlag: true,
            composePersistent: true,
          });
          const opWithFile = parseActionArgs(args, {
            valueShort: new Set(["p", "f"]),
            shortVolumeFlag: true,
            composePersistent: true,
          });
          if ((op.help && opWithFile.help) || override) return undefined;
          const allContext = [...contextTokens, ...op.extraContextTokens, ...opWithFile.extraContextTokens];
          if (op.volumes || opWithFile.volumes) {
            return `${display}: the shell fills in or globs the compose subcommand \`${subcommand}\` with \`-v\`/\`--volumes\`, which may delete persistent volumes. Write the compose subcommand literally. ${OVERRIDE_HINT}`;
          }
          const protectedTarget = [...op.targets, ...opWithFile.targets].find(
            (t) => !expands(t) && isProtectedDbTarget(t, allContext),
          );
          if (protectedTarget) {
            return `${display}: the shell fills in or globs the compose subcommand \`${subcommand}\` while targeting protected database service \`${protectedTarget}\`. Write the compose subcommand literally. ${OVERRIDE_HINT}`;
          }
          if (isProtectedComposeStack(allContext)) {
            return `${display}: the shell fills in or globs the compose subcommand \`${subcommand}\` against a protected \`supabase\` compose stack. Write the compose subcommand literally. ${OVERRIDE_HINT}`;
          }
        }
        return undefined;
      }

      if (kind === "volume") {
        if (subcommand === "prune") {
          const op = parseActionArgs(args, { valueLong: new Set(["--filter"]) });
          if (op.help || override) return undefined;
          return `${display}: \`docker volume prune\` deletes unused volumes host-wide, which can wipe persistent database volumes for stopped containers. ${OVERRIDE_HINT}`;
        }
        if (subcommand === "rm" || subcommand === "remove") {
          const op = parseActionArgs(args);
          if (op.help || override) return undefined;
          const protectedVol = op.targets.find((t) => !expands(t) && isProtectedDbTarget(t, contextTokens));
          if (protectedVol) {
            return `${display}: deletes protected database volume \`${protectedVol}\`. ${OVERRIDE_HINT}`;
          }
          if (flags.appended || flags.repeating || op.hasExpandingArg) {
            return `${display}: deletes volumes from dynamic or piped input, which may include protected database volumes. Name non-database volumes literally. ${OVERRIDE_HINT}`;
          }
          return undefined;
        }
        if (subcommand !== undefined && isDynamic(subcommand)) {
          const op = parseActionArgs(args);
          if (op.help || override) return undefined;
          return `${display}: the shell fills in or globs the volume subcommand \`${subcommand}\`, which may prune or remove persistent database volumes. Write the volume subcommand literally. ${OVERRIDE_HINT}`;
        }
        return undefined;
      }

      if (kind === "system") {
        if (subcommand === "prune") {
          const op = parseActionArgs(args, { valueLong: new Set(["--filter"]) });
          if (op.help || override) return undefined;
          if (op.volumes) {
            return `${display}: \`docker system prune --volumes\` deletes unused volumes host-wide, risking irreversible database data loss. Omit \`--volumes\`. ${OVERRIDE_HINT}`;
          }
          return undefined;
        }
        if (subcommand !== undefined && isDynamic(subcommand)) {
          const op = parseActionArgs(args, { valueLong: new Set(["--filter"]) });
          if (op.help || override) return undefined;
          if (op.volumes) {
            return `${display}: the shell fills in or globs the system subcommand \`${subcommand}\` with \`--volumes\`, which may delete unused volumes host-wide. Write the system subcommand literally. ${OVERRIDE_HINT}`;
          }
        }
        return undefined;
      }

      return undefined;
    },
    TOO_DEEP,
  );

  if (direct) return direct;

  if (dynamicDestructiveOps.length > 0) {
    const op = dynamicDestructiveOps[0];
    if (ancestorFilters.length > 0) {
      const { filter } = ancestorFilters[0];
      return `${op.display}: combines \`docker ${op.canonical}\` with \`--filter ${filter}\`. Docker's \`ancestor=\` filter matches every container sharing that base image/layer (including production database containers). Inspect containers first (\`docker ps --format '{{.ID}} {{.Names}} {{.Image}}'\`) and pass the specific container name or ID literally. ${OVERRIDE_HINT}`;
    }
    if (protectedNameFilters.length > 0) {
      const { filter } = protectedNameFilters[0];
      return `${op.display}: combines \`docker ${op.canonical}\` with \`--filter ${filter}\`, which matches protected database containers. Pass a specific non-production container name or ID literally. ${OVERRIDE_HINT}`;
    }
    if (unfilteredProducer) {
      return `${op.display}: combines \`docker ${op.canonical}\` with an unfiltered ${unfilteredProducer}, which targets every container on the host (including protected database containers). Inspect containers first and pass the specific container name or ID literally. ${OVERRIDE_HINT}`;
    }
  }

  return undefined;
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const command = input?.tool_input?.command;
  if (typeof command === "string") {
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
    const violation = findDockerViolation(command, cwd);
    if (violation) {
      process.stderr.write(`Blocked by the guard-docker hook: ${violation}\n`);
      process.exit(2);
    }
  }
}
