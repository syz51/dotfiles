// Shared glob-to-RegExp helper for climb boundaryGuard and distill zero-leak gates.

export const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const hasGlobWildcard = (pattern) => /[*?]/.test(String(pattern));

// Compiles a glob pattern into an anchored RegExp without ever throwing SyntaxError on wildcards
// or regex metacharacters.
// - `path: true` (default): `**` matches across `/`, `**/` matches zero or more directories,
//   trailing `/**` matches the directory or anything beneath it, `*` matches `[^/]*`, `?` matches `[^/]`.
// - `path: false`: `*` (and `**`) matches `.*`, `?` matches `.`.
export function globToRegExp(pattern, { path = true, flags = "" } = {}) {
  const raw = String(pattern);
  if (!path) {
    let out = "";
    for (let i = 0; i < raw.length; ) {
      if (raw[i] === "*") {
        while (raw[i] === "*") i++;
        out += ".*";
      } else if (raw[i] === "?") {
        out += ".";
        i++;
      } else {
        out += escapeRegExp(raw[i]);
        i++;
      }
    }
    return new RegExp(`^${out}$`, flags);
  }

  const normalized = raw
    .replace(/\*{3,}/g, "**")
    .replace(/(?:^|\/)\*\*(?:\/\*\*)+(?=\/|$)/g, (match) => (match.startsWith("/") ? "/**" : "**"));

  let out = "";
  for (let i = 0; i < normalized.length; ) {
    if (i > 0 && normalized[i] === "/" && normalized.slice(i) === "/**") {
      out += "(?:/.*)?";
      break;
    }
    if (normalized[i] === "*") {
      if (normalized[i + 1] === "*") {
        if ((i === 0 || normalized[i - 1] === "/") && normalized[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (normalized[i] === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += escapeRegExp(normalized[i]);
      i += 1;
    }
  }
  return new RegExp(`^${out}$`, flags);
}
