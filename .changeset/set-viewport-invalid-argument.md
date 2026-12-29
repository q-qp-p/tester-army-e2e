---
'@e2e-dev/web': patch
---

Fix `context.setViewport` to fail with `INVALID_ARGUMENT` instead of `ENGINE_FAILURE` when a side is missing, fractional, or negative, so a bad size counts as a test error and not an infrastructure failure.
