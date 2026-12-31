---
id: l006-no-ai-attribution
title: Omit AI attribution trailers and footers from commits and PRs
kind: bad
status: adopted
scope: instruction
tags:
  - gemini-md
  - git
rule: Never include AI attribution lines, Co-Authored-By trailers, or robot-emoji footers in git commits, pull requests, or PR comments.
metric:
  tool: factory
  rule: ai-attribution
created: "2026-12-31"
updated: "2026-12-31"
adopted: "2026-11-23T22:31:34+09:00"
evidence:
  - "commit:25a6dde186b2752985997b3420b475b6caf03001"
---

Pinned in `gemini/GEMINI.md` (`Workflow`: "No AI attribution/footers") and tracked deterministically by the `ai-attribution` detector.

## History

- 2026-11-23: adopted (`25a6dde186b2752985997b3420b475b6caf03001`, `2026-11-23T22:31:34+09:00`).
