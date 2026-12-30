// Shared POSIX-order realpath resolver (resolves each symlink BEFORE collapsing any
// subsequent `..` segment) with nearest-existing-ancestor fallback for not-yet-created
// paths and dangling symlinks. Used by `agents/hooks/guard-file-writes.js` and
// `gemini/bin/agy-run-policy.js` so both guards share one canonical path implementation.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const MAX_SYMLINK_HOPS = 40;
const nativeRealpath = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;

export function expandHome(target, home = homedir()) {
  if (target === "~") return home;
  if (target.startsWith("~/")) return join(home, target.slice(2));
  return target;
}

/**
 * Resolves symlinks and canonical filesystem casing in POSIX traversal order (resolving
 * each symlink before collapsing any subsequent `..` segment) even when leaf components
 * do not exist yet or when an intermediate/leaf entry is a dangling symlink. Throws on
 * symlink loops or unreadable paths so callers fail closed.
 */
export function resolveRealPath(rawPath, baseDir = "/", home = homedir()) {
  const expanded = home !== null ? expandHome(rawPath, home) : rawPath;
  let cur = "/";
  let segments;
  if (isAbsolute(expanded)) {
    segments = expanded.split("/");
  } else {
    const resolvedBase = baseDir === "/" ? "/" : resolveRealPath(resolve(baseDir), "/", home);
    cur = resolvedBase;
    segments = expanded.split("/");
  }

  let hops = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }

    const next = cur === "/" ? `/${seg}` : `${cur}/${seg}`;
    let st;
    try {
      st = lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        let base = cur;
        try {
          base = nativeRealpath(cur);
        } catch (baseErr) {
          if (baseErr?.code !== "ENOENT" && baseErr?.code !== "ENOTDIR") throw baseErr;
        }
        const missing = [seg];
        let resumed = false;
        for (let j = i + 1; j < segments.length; j++) {
          const tailSeg = segments[j];
          if (!tailSeg || tailSeg === ".") continue;
          if (tailSeg === "..") {
            if (missing.length > 0) {
              missing.pop();
            } else {
              base = dirname(base);
            }
            if (missing.length === 0 && j + 1 < segments.length) {
              cur = base;
              i = j;
              resumed = true;
              break;
            }
          } else {
            missing.push(tailSeg);
          }
        }
        if (resumed) continue;
        let tailCur = base;
        for (const m of missing) {
          tailCur = tailCur === "/" ? `/${m}` : `${tailCur}/${m}`;
        }
        return tailCur;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Too many symlink levels while resolving ${rawPath}`);
      }
      const target = readlinkSync(next);
      const targetSegs = target.split("/");
      segments = [...targetSegs, ...segments.slice(i + 1)];
      if (isAbsolute(target)) {
        cur = "/";
      }
      i = -1;
      continue;
    }

    cur = next;
  }

  try {
    return nativeRealpath(cur);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return cur;
    throw err;
  }
}
