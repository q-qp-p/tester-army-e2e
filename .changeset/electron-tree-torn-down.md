---
'@e2e-dev/electron': patch
---

Fix `screen.tree()` and `screen.debug()` sometimes failing with `LOCATOR_NOT_FOUND: node became stale` when the window navigates to another page during the read.
