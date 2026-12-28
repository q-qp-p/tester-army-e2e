---
'e2e': patch
'@e2e-dev/core': patch
---

Allow `agent.act` to replay recordings without a model. With caching enabled, `MODEL_UNAVAILABLE` now names the first call that needs a model.
