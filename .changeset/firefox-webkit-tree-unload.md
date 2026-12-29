---
'@e2e-dev/web': patch
---

Fix `screen.tree()`, agent observations, and locators failing with `LOCATOR_NOT_FOUND: node became stale` on Firefox and WebKit when the page starts to load another document during the read. The read now waits for the new document and reads it.
