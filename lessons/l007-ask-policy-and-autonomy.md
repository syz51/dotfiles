---
id: l007-ask-policy-and-autonomy
title: Act autonomously on reversible work and tag board asks with policy reasons
kind: bad
status: adopted
scope: instruction
tags:
  - gemini-md
  - hooks
  - autonomy
rule: Carry authorized reversible work through without asking; ask only for reasons listed in ask-policy.json and write Reason:<name> in board asks.
metric:
  tool: factory
  rule: unnecessary-confirmation
created: "2026-12-31"
updated: "2026-12-31"
adopted: "2026-11-24T12:19:48+09:00"
evidence:
  - "commit:f6305ca7a5743438d1763a0e0c206689e5106ee7"
---

Pinned in `gemini/GEMINI.md` (`Autonomy`) and guarded for board asks by `agents/hooks/guard-asks.js` (`dotfiles-822`).

## History

- 2026-11-24: adopted (`f6305ca7a5743438d1763a0e0c206689e5106ee7`, `2026-11-24T12:19:48+09:00`).
