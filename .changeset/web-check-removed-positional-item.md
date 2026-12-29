---
'@e2e-dev/web': patch
---

Fix `check()` and `uncheck()` failing with `ACTION_FAILED` on a positional locator such as `first()` when the click removes the control. The removed control counts as done instead of the next match being judged in its place.
