---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Fail `agent.act` with `REPLAY_MISSING` (exit 2) instead of calling a model when a recording is missing or unusable under `cache.strict` / `--strict-cache`.

#### Migration

Record all `agent.act` steps before running with `--strict-cache`, or run uncached tests without `--strict-cache`. `agent.assert`, `agent.waitFor`, `agent.extract`, `e2e explore`, and `e2e mcp` still call models.
