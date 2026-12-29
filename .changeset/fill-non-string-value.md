---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `locator.fill()` failing with `ACTION_FAILED` and an internal protocol error when the value is not a string or a `Secret`, for example `process.env.PASSWORD!` with the variable unset. It now fails with `INVALID_ARGUMENT` before any action, as `pressSequentially()` does.
