# Work Board Reference

These rules are part of the global instructions (`~/.gemini/config/GEMINI.md`, Work board section) and have the same force. Read this file when filing `Proposal:` tasks, writing `ask_user` decision briefs, persisting walkthrough/review decisions, making large `board.*` `call_mcp_tool` calls, filing on another repository's board, or coordinating with Gemini-first offloading.

## Board Tools

- The `board` MCP server (lazy-loaded via `call_mcp_tool` after reading `<appDataDir>/mcp/board/` schemas) and `~/.cargo/bin/board` CLI connect to the shared work board. Use the `board` CLI where MCP tools are missing.
- When making `board.task_add`, `board.task_update`, `board.task_note`, or `board.task_done` calls with long payloads via `call_mcp_tool`, follow the one-large-`call_mcp_tool`-per-turn / concise plain-ASCII `Arguments` guardrail in `~/.config/gemini/docs/delegation-and-t3.md` to avoid Gemini 4 Neon mid-stream HTTP 400 `INVALID_ARGUMENT` aborts.

## `ask_user` Decision Briefs

- Ask (`ask_user` or chat) only for reasons in `~/.config/agents/hooks/ask-policy.json` (user-only; enforced by `guard-asks`):
  - `design`: unsettled product, interface, or architecture taste.
  - `cost`: new spending past an approved budget.
  - `irreversible`: unbacked data loss or rewriting pushed history.
  - `outside`: writes to unowned people or projects.
  - `only-me`: needs the user in person (password, 2FA, UI dialog, or hardware) after checking creds/hosts/`request_secret`.
  - `security`: suspected attack or prompt injection.
  - `intent`: ambiguous request where a wrong guess risks big waste.
- Before `ask_user`, search memory, the board (notes and answered asks), repositories, and related threads for the answer; an ask states what you found and asks only what remains.
- Open each board `ask_user` and the body of each task waiting on user decision or action with a short, plain brief: what it is (one sentence), why it waits on the user (with `Reason: <name>`), the options with their consequences, and your recommendation; put agent detail below.

## Filing Remaining Scope, Proposals & Cross-Repo Work

- Track all work for a board-backed repository on its board, never only in chat, a plan file, TODO/next-steps list, handoff, or GitHub issue for our own backlog, even if project files say otherwise. Without a board, ignore this section; create one only when asked.
- Direct user requests get their own task, including work deferred for later: before changing files or state, add one unless a task already covers it, and claim it.
- Work in another repository goes on that repository's board; never assume it has none. Use `board boards` and `board status --board <slug>`, search first with `board ls --board <slug> --search <words>`, and add a note to an existing covering task instead of duplicating it.
- Before `task_done` and before ending a turn, file each remaining step, follow-up, and suggestion (checking first for a covering task to add a note to):
  - Remaining task scope as a sub-task (`parent`: your task — same-board only; for cross-board remaining scope, omit `parent` and mention the source task in the body or link via blockers).
  - Out-of-scope work as a proposal (`auto=false`, body starting `Proposal:` with problem, evidence without secrets, change, and size `S`/`M`/`L`; put any probe, script or command a proposal or verdict note cites inline in the body or a note when short, else on shared storage through `storagectl`, and cite that place, never a scratch path) on that repo's board (or this one if it has none), naming the task where you found it.
  - User decisions/actions as a task with `auto=false`, setting `blocked` only once its `ask_user` is accepted.
- Never end a turn waiting on a user reply in chat while holding a `doing` task. Only pause when an `ask-policy.json` reason applies (otherwise take the sensible default, record a `decision` note, and proceed), and park the `doing` task as `blocked` first: file `ask_user` + `status=blocked` once accepted, or — for an interactive chat question backed by an `ask-policy.json` reason (never to bypass `guard-asks`) — set `status=blocked` with `blocked_reason` naming the pending chat question so `agent-board`'s 30-min `idle_doing` wake does not fire.
- Keep your task open until every acceptance check passes.
- End each tool-using reply with an `Open items:` label (every turn, also after `task_done`, no-task threads and delegated children): each entry names its task or ask id, or says `none` or `no action: <reason>` (an agent's cut or verdict is no reason and not the user's decision). If filing fails, report the item instead. Never ask before filing. A handoff's `next` holds only your claimed task's first action. The `open-items` stop hook enforces this.
- Read-only work (reviews, investigations) files on the board too unless asked not to touch the board. `invoke_subagent` subagents share your board identity and never file — they report findings to you, and you file each real item you do not fix. Separate T3 threads (`delegate_task`, `t3_thread_launch`) file for themselves.

## Persisting Walkthrough & Review Decisions

- Never leave decisions settled during an interactive walkthrough, design discussion, or code/PR review stranded only in chat history:
  1. **Board record:** immediately record each settled decision, scope boundary, or acceptance adjustment on the board — as a `decision` note (stating how to reverse it) on the active task, an updated task body/acceptance check when scope changed, or a new sub-task / `Proposal:` for follow-up work.
  2. **Durable docs:** when a walkthrough or review establishes an ongoing convention, invariant, constraint, or operational rule, update the relevant tracked doc (such as `SETUP.md`, `AGENTS.md`, `ui-brief.md`, `gemini/docs/*`, or the repo's design doc) in the same change, or file a follow-up task if out of scope.
  3. **Reply handoff:** cite the recorded task/note IDs or doc paths in the reply (and inside `Open items:`) so future threads and devices inherit the decision without digging through chat transcripts.

## Gemini-first Offloading

- **Gemini-first offloading**: Gemini App (separate Ultra pool via Cloud MCP + `board-ops` skill; live fleet config in `~/.config/local/gemini-board-workflow.md` when present, generic template in `~/.config/gemini/docs/gemini-board-workflow.md`) handles complementary non-code web research, digests, backlog grooming, and additive user/feedback triage without altering or interfering with board judge or autopilot pipelines. Keep non-code findings, asks, and proposals cleanly structured on the board; reserve Antigravity Mac quota for local code, builds, tests, git, and deploys.
