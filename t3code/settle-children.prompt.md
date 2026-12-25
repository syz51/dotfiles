# Settle idle subagent threads and prune finished T3 branches

T3 Code does not settle a thread's subagent children when the thread is settled, and
its storage cleanup removes the worktree of a merged or long-settled thread but keeps
the branch. This routine settles idle children and deletes those branches once their
commits are kept elsewhere. Follow these steps exactly. Start no subagents, and do not read or quote any thread's contents.

1. Plan. Run:

   ```sh
   uv run --no-project --python 3.11 python -B ~/.config/t3code/settle_children.py \
     --log ~/.local/state/t3-settle-children/settle.jsonl --phase plan
   ```

   It prints the thread ids to settle, one per line, and logs them. If the command
   fails, settle nothing: record its error and go to step 4.
2. Settle. For each printed id, call `t3_thread_organize` once with
   `action: "settle"` and that id verbatim as `threadId`, in parallel batches of up to
   30. Never archive, delete or unsettle a thread, and never settle an id the plan did
   not print. T3 refuses to settle a thread that became active; record such refusals
   and other errors without retrying.
3. Verify. Run the same command with `--phase verify` in place of `--phase plan`.
4. Prune. Run:

   ```sh
   uv run --no-project --python 3.11 python -B ~/.config/t3code/prune_branches.py \
     --log ~/.local/state/t3-settle-children/prune.jsonl
   ```

   It deletes the local branches of T3 threads whose worktrees are gone once they are
   merged, pushed, or abandoned with every thread on them archived or deleted. It
   prints each as `<repository> <branch>`, followed by `archived as <ref>` when it
   saved a pushed or abandoned branch's tip under that ref first. A repository it could not
   prune, or a failed remote lookup, makes it exit 1 with a `failed:` line on stderr
   naming the repository; everything else is still pruned.
   Delete no branch or worktree yourself.
5. Settle this thread. If nothing failed, the prune succeeded and verify listed only
   refused ids or none, call `t3_thread_organize` with `action: "settle"` and no
   `threadId` before writing the final report.
6. Report. Write the final report as the turn's last message with no trailing tool call,
   in at most five lines: ids planned, settled, refused or failed with the reasons, ids
   still listed after verify, branches pruned, any prune failures, and whether this
   thread was settled.
