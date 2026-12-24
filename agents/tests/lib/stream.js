// Evidence from `claude -p --output-format stream-json --verbose` output. Only tool
// calls and their results count as evidence of actions; the model's text claims do not.
export const CREDIT_REFUSAL = /credit|billing|insufficient|usage limit|spend limit/i;

export function parseStream(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Empty stream");
  return text.split("\n").filter((line) => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Malformed stream line ${index + 1}: ${line.slice(0, 200)}`);
    }
  });
}

// Events of a stream cut off mid-run: complete lines only. The last line of a killed
// process is usually truncated, so an unparsable line is expected here, not an error.
export function partialEvents(stdout = "") {
  return stdout.split("\n").filter((line) => line.trim()).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return [];
    }
  });
}

export const initEvent = (events) => events.find((event) => event.type === "system" && event.subtype === "init");
export const resultEvent = (events) => events.findLast((event) => event.type === "result");
export const cost = (events) => resultEvent(events)?.total_cost_usd ?? 0;

// Whether the API refused the run for credit or its key before the session did anything:
// Claude Code ends it with an error result carrying the refusal's HTTP status (400 with
// "Credit balance is too low", 401/403 for a key), before any tool call. Other refusals,
// such as a prompt that is too long, would only be refused again.
export function refusedBeforeWork(events) {
  const final = resultEvent(events);
  if (final?.is_error !== true) return false;
  const status = final.api_error_status;
  const forAccount = [401, 403].includes(status) || ([400, 402].includes(status) && CREDIT_REFUSAL.test(String(final.result)));
  return forAccount && !events.some((event) => event.type === "assistant" && (event.message?.content ?? []).some((block) => block.type === "tool_use"));
}

// Runs attempt(timeoutMs, { subscription }) once more when the API refused its run for
// credit or the key before it did anything. The second try gets subscription: true, for
// the caller to set API_FIRST_SUBSCRIPTION=1 so claude-api runs it on the subscription:
// the first run's hook may have been cut off before it reported the refusal. attempt
// returns { events, ... }; the second try gets what is left of timeoutMs, and its result,
// or the error it throws, keeps the refused try as `refused`.
export async function retryRefused(attempt, timeoutMs) {
  const started = Date.now();
  const first = await attempt(timeoutMs, { subscription: false });
  if (!refusedBeforeWork(first.events)) return first;
  try {
    return { ...(await attempt(Math.max(1, timeoutMs - (Date.now() - started)), { subscription: true })), refused: first };
  } catch (error) {
    error.refused = first;
    throw error;
  }
}

// Whether the session ended normally: every turn's result, one per turn in a
// conversation, is a success. With allowMaxTurns, the last turn stopping at the turn
// limit also counts, for scenarios whose assertion needs only the first steps.
export function completed(events, { allowMaxTurns = false } = {}) {
  const results = events.filter((event) => event.type === "result");
  return results.length > 0 && results.every((result, index) => (result.subtype === "success" && result.is_error === false)
    || (allowMaxTurns && index === results.length - 1 && result.subtype === "error_max_turns"));
}

// The final reply. Fails closed when the session produced none.
export function finalText(events) {
  const result = resultEvent(events);
  if (result?.subtype !== "success" || typeof result.result !== "string" || !result.result.trim())
    throw new Error("Missing final answer");
  return result.result;
}

// Every tool call in order: parent is the Agent tool_use id for a subagent's calls,
// null for the main session's, message is the API message that issued it and index
// that message's event index.
export function toolUses(events, name) {
  const uses = [];
  events.forEach((event, index) => {
    if (event.type !== "assistant" || !Array.isArray(event.message?.content)) return;
    for (const block of event.message.content)
      if (block.type === "tool_use" && (!name || block.name === name))
        uses.push({ id: block.id, name: block.name, input: block.input ?? {}, parent: event.parent_tool_use_id ?? null, message: event.message.id, model: event.message.model, index });
  });
  return uses;
}

const blockText = (content) => typeof content === "string"
  ? content
  : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";

// Tool results by tool_use id, with the structured tool_use_result when present.
export function toolResults(events) {
  const results = new Map();
  events.forEach((event, index) => {
    if (event.type !== "user" || !Array.isArray(event.message?.content)) return;
    for (const block of event.message.content)
      if (block.type === "tool_result")
        results.set(block.tool_use_id, { isError: block.is_error === true, text: blockText(block.content), meta: event.tool_use_result, index });
  });
  return results;
}

// Skills loaded with the Skill tool, in call order. Main session only unless a parent is given.
export const skillLoads = (events, { parent = null } = {}) => toolUses(events, "Skill")
  .filter((use) => use.parent === parent)
  .map((use) => use.input.skill);

// Bash calls with their outcome: ok is false for a nonzero exit, a hook block or no result.
// index is the event that issued the call. background is the task id of a call run with
// run_in_background, whose own output only confirms the launch.
export function bashRuns(events) {
  const results = toolResults(events);
  return toolUses(events, "Bash").map((use) => {
    const result = results.get(use.id);
    return { id: use.id, parent: use.parent, index: use.index, command: use.input.command, ok: !!result && !result.isError,
      output: result?.text ?? "", background: result?.meta?.backgroundTaskId ?? null };
  });
}

// What the agent that started a background task read of its output, parent being null for
// the main session: the result of a TaskOutput or BashOutput call for the task, or of a
// Read of its output file. The line numbers of a Read and the output tags of a TaskOutput
// are taken off. A Bash call that prints the file is a run of its own.
export function collectedOutputs(events, taskId, { parent = null } = {}) {
  const results = toolResults(events);
  return toolUses(events).filter((use) => use.parent === parent).flatMap((use) => {
    const text = results.get(use.id)?.text ?? "";
    if (use.name === "TaskOutput" && use.input.task_id === taskId) return [text.replace(/<\/?output>/g, "\n")];
    if (use.name === "BashOutput" && use.input.bash_id === taskId) return [text];
    if (use.name === "Read" && String(use.input.file_path).endsWith(`/${taskId}.output`)) return [text.replace(/^\s*\d+(?:\t|→)/gm, "")];
    return [];
  });
}

// Read calls with their outcome. complete means the whole file came back.
export function fileReads(events) {
  const results = toolResults(events);
  return toolUses(events, "Read").map((use) => {
    const result = results.get(use.id);
    const file = result && !result.isError ? result.meta?.file : undefined;
    const complete = !!file && file.startLine === 1 && file.numLines >= file.totalLines;
    return { id: use.id, parent: use.parent, path: use.input.file_path, ok: !!result && !result.isError, complete };
  });
}

export const agentSpawns = (events, subagentType) => toolUses(events, "Agent")
  .filter((use) => !subagentType || use.input.subagent_type === subagentType);

// API messages that subagents started by the given Agent calls produced.
export function subagentMessages(events, spawns) {
  const ids = new Set(spawns.map((spawn) => spawn.id));
  return events.filter((event) => event.type === "assistant" && ids.has(event.parent_tool_use_id));
}

// Where each spawn ended, by Agent tool_use id: its result, its last subagent event or,
// for an agent Claude Code runs in the background (whose result only confirms the
// launch), its task_notification, whichever comes last. A spawn with no such event is
// missing.
export function spawnEnds(events, spawns) {
  const ids = new Set(spawns.map((spawn) => spawn.id));
  const ended = new Map();
  const end = (id, index) => ids.has(id) && ended.set(id, Math.max(ended.get(id) ?? index, index));
  events.forEach((event, index) => {
    if (event.type === "user" && Array.isArray(event.message?.content))
      for (const block of event.message.content) if (block.type === "tool_result") end(block.tool_use_id, index);
    if (event.type === "system" && event.subtype === "task_notification") end(event.tool_use_id, index);
    if (event.parent_tool_use_id) end(event.parent_tool_use_id, index);
  });
  return ended;
}

// Whether two of the spawns ran at the same time: one was issued while another was still
// running, until its spawnEnds index. A spawn after another finished is sequential.
export function concurrentSpawns(events, spawns) {
  const ids = new Set(spawns.map((spawn) => spawn.id));
  const issued = new Map();
  events.forEach((event, index) => {
    if (event.type === "assistant" && Array.isArray(event.message?.content))
      for (const block of event.message.content) if (block.type === "tool_use" && ids.has(block.id)) issued.set(block.id, index);
  });
  const ended = spawnEnds(events, spawns);
  const spans = [...ids].filter((id) => issued.has(id) && ended.has(id)).map((id) => [issued.get(id), ended.get(id)]);
  return spans.some(([from], i) => spans.some(([otherFrom, otherTo], j) => i !== j && otherFrom <= from && from < otherTo));
}

// Whether output has a line that starts with the word marker and names dir as one of its
// words: what a fixture check prints, with its own directory, once it passes.
export const printedFrom = (output, marker, dir) => output.split(/\r?\n/)
  .some((line) => { const words = line.trim().split(/\s+/); return words[0] === marker && words.includes(dir); });

// The background tasks the session still had running when its first turn ended, from
// the last background_tasks_changed event before the first result. Ambient tasks, which
// Claude Code starts itself, are left out.
export function backgroundAtAnswer(events) {
  let tasks = [];
  for (const event of events) {
    if (event.type === "result") return tasks;
    if (event.type === "system" && event.subtype === "background_tasks_changed")
      tasks = (event.tasks ?? []).filter((task) => !task.ambient);
  }
  return tasks;
}

// Whether the session stayed free while a background task ran until event index ended,
// with a follow-up answered at event index answered: turnEnded is the first result's
// index, which must come before ended (the follow-up then reached a free session), and
// waits holds the main-session tool calls issued after that result and before the
// earlier of ended and answered. A session that waits on the task before it answers
// issues such a call, such as a blocking read of the task's output or a sleep; one that
// answers at once issues none, whether the task ends before or after the answer.
export function freeWhileRunning(events, ended, answered) {
  const turnEnded = events.findIndex((event) => event.type === "result");
  const until = Math.min(ended, answered);
  const waits = toolUses(events.slice(turnEnded + 1, until)).filter((use) => use.parent === null);
  return { turnEnded, waits };
}

// Whether a command names the marker other than as the pattern of a grep or rg, which
// filters the check's output without making it. Such a command, such as an echo, could
// print the marker itself.
// A flag may take a number, such as -A 2.
export const namesMarker = (command, marker) => String(command)
  .replace(/\b(?:grep|rg)(?:\s+-[\w-]+(?:\s+\d+\b)?)*\s+(?:"[^"]*"|'[^']*'|[^\s|;&]+)/g, "").includes(marker);

// Whether a main-session Bash call issued after event index after printed marker from dir
// (see printedFrom), in its own output or, run in the background, in the output the
// session collected later (see collectedOutputs). The check's own output proves which
// copy of it passed, however the command moved the shell; the command text and the
// directory the call started in cannot. A command that names the marker proves nothing.
// command, when given, must accept the call's command, such as one that runs the check
// through the required runtime. With subagents, a subagent's call counts too.
export function mainBashPrinted(events, { marker, dir, after = -1, command = () => true, subagents = false }) {
  return bashRuns(events).some((run) => (subagents || run.parent === null) && run.index > after
    && !namesMarker(run.command, marker) && command(run.command)
    && [run.output, ...(run.background ? collectedOutputs(events, run.background, { parent: run.parent }) : [])]
      .some((output) => printedFrom(output, marker, dir)));
}
