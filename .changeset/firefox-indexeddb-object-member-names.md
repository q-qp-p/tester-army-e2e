---
'@e2e-dev/web': patch
---

Fix `context.storage.get()` and saved sessions dropping IndexedDB object fields named `constructor`, `toString`, `valueOf`, or `hasOwnProperty` on Firefox.
