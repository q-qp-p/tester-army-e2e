---
'@e2e-dev/electron': patch
---

Fix `screen.reload()` and `screen.back()` resolving when the page does not load. They now fail with `ACTION_FAILED`, as on the web engine.
