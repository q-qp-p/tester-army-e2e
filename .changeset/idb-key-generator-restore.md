---
'@e2e-dev/web': patch
---

Fix `context.storage.set()` restarting IndexedDB autoIncrement keys, so a restored store no longer reuses the keys of deleted records.
