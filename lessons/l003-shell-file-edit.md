---
id: l003-shell-file-edit
title: Use file edit tools instead of shell redirects or in-place sed/perl
kind: bad
status: adopted
scope: instruction
tags:
  - gemini-md
  - hooks
  - file-edits
rule: Edit repository files with structured Edit or Write tools instead of shell redirects, heredocs, tee, sed -i, perl -pi, or inline file-writing scripts.
metric:
  tool: factory
  rule: shell-file-edit
created: "2026-12-31"
updated: "2026-12-31"
adopted: "2026-11-07T07:47:23+09:00"
evidence:
  - "commit:4406a171ea1e59703aa68d4d555078a06cc7b2e6"
  - "commit:938301ffe260d175f297deb355cf2e1ebe933b7d"
---

Tracks shell-based file edits (`sed -i`, `perl -pi`, redirects, `tee`, and inline scripts writing non-scratch files) in `agents/factory/scoring/detectors.js` alongside PreToolUse write guards in `agents/hooks/guard-file-writes.js`.

## History

- 2026-11-07: adopted (`4406a171ea1e59703aa68d4d555078a06cc7b2e6`, `2026-11-07T07:47:23+09:00`).
- 2026-12-24: PreToolUse `guard-file-writes.js` added for worktrees, shared main checkouts, and secret files (`938301ffe260d175f297deb355cf2e1ebe933b7d`).
