// The variables a running agent session, or the app hosting it, puts in its tools'
// environment: the one list that agents/bin/no-session-env and the test harness's child
// processes (agents/tests/lib/process.js) both remove, plus `detectSession(env)` for
// cockpit-neutral hook session normalization.
//
// Covers Claude Code (`CLAUDECODE`, `CLAUDE_*`, `AI_AGENT`), T3 Code (`T3CODE_*`,
// `T3_ACP_MCP_*`), Orca (`ORCA_AGENT_SESSION_ID`, `ORCA_STRUCTURED_SESSION`,
// `ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE`), Herdr (`HERDR_*`), headless `agy-run`
// (`AGY_RUN_ACTIVE`), Antigravity (`ANTIGRAVITY_CONVERSATION_ID`), and agent-board
// (`BOARD_RUN_ID`, `BOARD_SESSION_ID`). Other `AGY_RUN_*` variables such as
// `AGY_RUN_POLICY_FILE` are intentionally kept so restricted `agy-run` policy
// enforcement cannot be stripped; non-session config variables such as `BOARD_HOME`
// are likewise kept.
export const SESSION_VARIABLE =
  /^(?:CLAUDECODE|CLAUDE_\w*|AI_AGENT|T3CODE_\w*|T3_ACP_MCP_\w*|ORCA_AGENT_SESSION_ID|ORCA_STRUCTURED_SESSION|ORCA_ENVIRONMENT|ORCA_PAIRING_CODE|HERDR_\w*|AGY_RUN_ACTIVE|ANTIGRAVITY_CONVERSATION_ID|BOARD_RUN_ID|BOARD_SESSION_ID)$/;

export const sessionVariables = (env) => Object.keys(env).filter((name) => SESSION_VARIABLE.test(name));

function trimmedString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Normalizes active cockpit/session metadata across Layer-3 UIs (T3 Code, Orca, Herdr),
 * Claude Code, headless `agy-run`, and agent-board daemon runs so hooks never scrape
 * cockpit-specific env vars directly.
 */
export function detectSession(env = process.env, input = {}) {
  const e = env && typeof env === "object" ? env : {};
  const inp = input && typeof input === "object" ? input : {};

  const headless = trimmedString(e.AGY_RUN_ACTIVE) === "1";
  const hasOrca = Boolean(
    trimmedString(e.ORCA_AGENT_SESSION_ID)
      || trimmedString(e.ORCA_STRUCTURED_SESSION)
      || trimmedString(e.ORCA_ENVIRONMENT)
      || trimmedString(e.ORCA_PAIRING_CODE),
  );
  const hasHerdr = Object.keys(e).some((k) => /^HERDR_\w+$/.test(k) && trimmedString(e[k]) !== null);
  const hasT3 = Boolean(
    trimmedString(e.T3CODE_THREAD_ID)
      || Object.keys(e).some(
        (k) => /^(?:T3CODE_|T3_ACP_MCP_)\w+$/.test(k) && k !== "T3CODE_HOME" && trimmedString(e[k]) !== null,
      ),
  );
  const hasClaude = Boolean(trimmedString(e.CLAUDECODE) || trimmedString(e.CLAUDE_CODE_SESSION_ID));
  const runId = trimmedString(e.BOARD_RUN_ID);
  const boardSessionId = trimmedString(e.BOARD_SESSION_ID);

  let cockpit = null;
  if (headless) cockpit = "agy-run";
  else if (hasOrca) cockpit = "orca";
  else if (hasHerdr) cockpit = "herdr";
  else if (hasT3) cockpit = "t3";
  else if (hasClaude) cockpit = "claude";
  else if (runId || boardSessionId) cockpit = "board";

  const rawSessionIds = [
    trimmedString(inp.threadId),
    trimmedString(inp.conversationId),
    trimmedString(inp.sessionId),
    trimmedString(e.ORCA_AGENT_SESSION_ID),
    trimmedString(e.HERDR_SESSION_ID),
    trimmedString(e.HERDR_THREAD_ID),
    trimmedString(e.T3CODE_THREAD_ID),
    trimmedString(e.CLAUDE_CODE_SESSION_ID),
    trimmedString(e.ANTIGRAVITY_CONVERSATION_ID),
    boardSessionId,
  ].filter(Boolean);
  const sessionIds = [...new Set(rawSessionIds)];
  const sessionId = sessionIds[0] ?? null;
  const environment =
    trimmedString(e.ORCA_ENVIRONMENT)
    || trimmedString(e.HERDR_ENVIRONMENT)
    || trimmedString(e.T3CODE_DESKTOP_HOST_SCOPE)
    || null;
  const structured = /^(?:1|true)$/i.test(trimmedString(e.ORCA_STRUCTURED_SESSION) ?? "");

  return {
    cockpit,
    sessionId,
    sessionIds,
    runId,
    environment,
    headless,
    structured,
    hasSession: Boolean(cockpit || sessionId || runId),
  };
}

// Prints the names of the session variables in this process's environment, one per line,
// for agents/bin/no-session-env to unset.
if (import.meta.main) for (const name of sessionVariables(process.env)) console.log(name);
