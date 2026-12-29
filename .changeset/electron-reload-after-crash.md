---
'@e2e-dev/electron': patch
---

Fix `screen.reload()` failing with `ACTION_FAILED` when it is called right after a window's renderer crashes. The reload now recovers the crashed window.
