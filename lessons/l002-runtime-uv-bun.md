---
id: l002-runtime-uv-bun
title: Enforce uv for Python and bun for JavaScript across agent sessions
kind: bad
status: adopted
scope: instruction
tags:
  - gemini-md
  - runtimes
rule: Run Python through uv run and JavaScript through bun, bunx, or vp instead of bare python, pip, pytest, node, npm, or pnpm.
metric:
  tool: factory
  rule: package-runner
created: "2026-12-25"
updated: "2026-12-25"
adopted: "2026-12-25T01:46:32+09:00"
evidence:
  - "commit:fc78dd0399127b964f9c94e2bf33682a0453025e"
---

Consolidates global runtime instructions and guards under harness-neutral `agents/` (`dotfiles-924`).

## History

- 2026-12-25: adopted (`fc78dd0399127b964f9c94e2bf33682a0453025e`, `2026-12-25T01:46:32+09:00`).
