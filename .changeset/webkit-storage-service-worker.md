---
'@e2e-dev/web': patch
---

Fix `context.storage.get()` on WebKit failing with `storage read failed` when a service worker controls an open page and the context also holds storage for an origin with no open tab.
