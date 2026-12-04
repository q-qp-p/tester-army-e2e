---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** `cache.strict` and `--strict-cache` now mean `agent.act` never calls a model. A step with no recording, a `gap` or `truncated` recording, an unreadable store, or an executor that declares `cache: 'off'` fails with the new `REPLAY_MISSING` (exit 2, no retry) where it used to run live. A step whose replay stopped partway reports `step.cache.mode: 'missed'` with the actions it replayed. Strict with the cache off is `INVALID_CONFIG`, except `--no-cache` over a config that sets `cache.strict`. `agent.assert`, `agent.waitFor`, and `agent.extract` still call their model, and so does `agent.act` where no cache is used: `e2e explore`, `e2e mcp` sessions, and `openHost` sessions. To keep a step live in CI, run its test without `--strict-cache`.
