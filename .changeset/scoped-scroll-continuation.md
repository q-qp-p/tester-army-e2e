---
'e2e': patch
'@e2e-dev/core': patch
---

Set `continuation: true` on repeat swipes of `locator.scrollUntilVisible()`, as `screen.scrollUntilVisible()` already does, so engines can shorten the wait between them.
