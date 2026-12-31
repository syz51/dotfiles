---
id: l005-force-push-explicit-lease
title: Block unsafe force-pushes and require explicit-SHA force-with-lease
kind: bad
status: adopted
scope: instruction
tags:
  - gemini-md
  - hooks
  - git
rule: Never force-push default branches, and require an explicit --force-with-lease=<ref>:<sha> whenever rewriting pushed history is authorized.
metric:
  tool: factory
  rule: force-push
created: "2026-12-31"
updated: "2026-12-31"
adopted: "2026-11-04T18:34:14+09:00"
evidence:
  - "commit:d4cef74fa435dd522b306afe14a19acb09ca1173"
  - "commit:25a6dde186b2752985997b3420b475b6caf03001"
---

Enforced at `$0` by `agents/hooks/guard-git-push.js` and pinned in `gemini/GEMINI.md` (`Basic safeguards`).

## History

- 2026-11-04: adopted (`d4cef74fa435dd522b306afe14a19acb09ca1173`, `2026-11-04T18:34:14+09:00`).
- 2026-11-23: migrated into self-contained `gemini/GEMINI.md` (`25a6dde186b2752985997b3420b475b6caf03001`).
