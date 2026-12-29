---
'@e2e-dev/web': patch
---

Fix `context.storage.clear()` and `context.storage.set()` after the local browser crashes: they now start a fresh browser like `app.open()` does, instead of failing and leaving every later `app.open()` in the test failing too.
