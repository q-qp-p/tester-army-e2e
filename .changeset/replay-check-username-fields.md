---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` and `agent.assert` never caching a step verified on a field with an autofill hint, such as an input with `autocomplete="username"`. Only secure fields, such as password inputs, are still refused.
