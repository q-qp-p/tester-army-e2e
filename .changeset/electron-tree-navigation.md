---
'@e2e-dev/electron': patch
---

Fix `screen.tree()` and `screen.debug()` failing with `LOCATOR_NOT_FOUND: node became stale` when the window loads another document during the read. The read now retries on the new document until the call's timeout.
