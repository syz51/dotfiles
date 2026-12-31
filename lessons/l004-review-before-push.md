---
id: l004-review-before-push
title: Run diff-review before pushing or merging non-trivial edits
kind: bad
status: adopted
scope: instruction
tags:
  - gemini-md
  - review
rule: In interactive sessions, commit and run one read-only diff-review on origin/<base>...<SHA> before pushing or merging files outside review-scope.toml; daemon-dispatched managed workers are exempt.
metric:
  tool: factory
  rule: review-skipped
created: "2026-12-31"
updated: "2026-12-31"
adopted: "2026-11-25T20:51:08+09:00"
evidence:
  - "commit:50b24431cda405f5a482a832f53aead5a5adfd4e"
---

Pins the interactive pre-push `diff-review` requirement and managed-worker exemption in `gemini/GEMINI.md` (`Review` section) and `agents/factory/scoring/review-scope.toml`.

## History

- 2026-11-25: adopted (`50b24431cda405f5a482a832f53aead5a5adfd4e`, `2026-11-25T20:51:08+09:00`).
