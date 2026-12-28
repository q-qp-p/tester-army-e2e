---
'e2e': patch
'@e2e-dev/core': patch
---

Fix an agent step failing with `MODEL_PROVIDER_FAILED` when a project tool with `toModelOutput` throws, or when the agent calls a tool with `toModelOutput` after `complete_step` in the same turn. The agent now reads the failure as a tool error, and `toModelOutput` only receives results the tool returned.
