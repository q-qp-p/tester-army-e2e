---
'@e2e-dev/web': patch
---

Fix `context.storage.get()` dropping `localStorage` keys that share a name with a `Storage` member, such as `length` on Chromium or `key`, `clear`, and `length` on Firefox.
