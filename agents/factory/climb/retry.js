// AgyRunClient transient-error classifier & bounded retry loop (up to 3x retries).
// Retries transient rate/quota/network/gateway/catalog/empty-stream glitches while
// failing fast on permanent auth, config, or schema errors.

const PERMANENT_PATTERNS = [
  /\b401\b/,
  /\b403\b/,
  /\b400\b/,
  /\bunauthorized\b/i,
  /\bforbidden\b/i,
  /\binvalid[_\s-]?api[_\s-]?key\b/i,
  /\bauth(?:entication|orization)?\s+failed\b/i,
  /\binvalid\s+model\b/i,
  /\bunknown\s+model\b/i,
  /\bunsupported\b/i,
  /\bschema\s+error\b/i,
  /\bexposed tools or mcp\b/i,
  /\bused a tool\b/i,
];

const TRANSIENT_PATTERNS = [
  /\b429\b/,
  /\b502\b/,
  /\b503\b/,
  /\b504\b/,
  /\brate[\s_-]?limit/i,
  /\btoo many requests\b/i,
  /\bquota\b/i,
  /\boverloaded\b/i,
  /\bresource[_\s-]?exhausted\b/i,
  /\bservice\s+unavailable\b/i,
  /\bbad\s+gateway\b/i,
  /\bgateway\s+timeout\b/i,
  /\bcatalog\b/i,
  /\bempty\s+stream\b/i,
  /\btimed?\s*out\b/i,
  /\bETIMEDOUT\b/,
  /\bECONNRESET\b/,
  /\bECONNREFUSED\b/,
  /\bEPIPE\b/,
  /\bENOTFOUND\b/,
  /\bsocket\s+hang\s+up\b/i,
  /\bnetwork\s+error\b/i,
  /\btemporar(?:y|ily)\b/i,
  /\btry\s+again\b/i,
  /\bunavailable\b/i,
  /\binternal\s+server\s+error\b/i,
  /\b500\b/,
];

export function classifyJudgeError(error) {
  if (!error) return { transient: false, reason: "unknown error" };
  if (error.name === "JudgeOutputError") {
    return { transient: false, reason: "structured output validation failed" };
  }
  const text = [
    error.message,
    error.stderr,
    error.code !== undefined && error.code !== null ? String(error.code) : "",
    error.status !== undefined && error.status !== null ? String(error.status) : "",
  ]
    .filter(Boolean)
    .join(" ");

  for (const re of PERMANENT_PATTERNS) {
    if (re.test(text)) {
      return { transient: false, reason: `permanent error (${re.source})` };
    }
  }
  for (const re of TRANSIENT_PATTERNS) {
    if (re.test(text)) {
      return { transient: true, reason: `transient error (${re.source})` };
    }
  }
  return { transient: false, reason: "unclassified non-transient error" };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withTransientRetry(
  fn,
  { maxRetries = 3, baseDelayMs = 250, sleep = defaultSleep, onRetry = () => {}, canRetry = () => true } = {},
) {
  let attempt = 0;
  while (true) {
    try {
      return await fn(attempt);
    } catch (error) {
      const classification = classifyJudgeError(error);
      if (!classification.transient || attempt >= maxRetries || !canRetry(error, attempt)) {
        throw error;
      }
      attempt++;
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      onRetry({ attempt, maxRetries, delayMs, error, classification });
      if (delayMs > 0) await sleep(delayMs);
    }
  }
}
