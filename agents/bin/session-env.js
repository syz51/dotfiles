// The variables a running agent session, or the app hosting it, puts in its tools'
// environment: the one list that agents/bin/no-session-env and the test harness's child
// processes (agents/tests/lib/process.js) both remove. A `claude` started with them acts
// as a child of that session: it logs the session's entrypoint, takes its flags and keeps
// its messaging token. T3 Code's `T3CODE_*` and `T3_ACP_MCP_*` variables identify a hosted
// or delegated T3 session. `AGY_RUN_ACTIVE` marks a headless `agy-run` session (where Stop
// and SessionStart hooks short-circuit); other `AGY_RUN_*` variables such as
// `AGY_RUN_POLICY_FILE` are intentionally kept so restricted `agy-run` policy enforcement
// cannot be stripped.
export const SESSION_VARIABLE = /^(?:CLAUDECODE|CLAUDE_\w*|AI_AGENT|T3CODE_\w*|T3_ACP_MCP_\w*|AGY_RUN_ACTIVE)$/;

export const sessionVariables = (env) => Object.keys(env).filter((name) => SESSION_VARIABLE.test(name));

// Prints the names of the session variables in this process's environment, one per line,
// for agents/bin/no-session-env to unset.
if (import.meta.main) for (const name of sessionVariables(process.env)) console.log(name);
