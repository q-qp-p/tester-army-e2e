---
'@e2e-dev/electron': patch
---

Fix `context.waitForDownload()` waiting until its timeout and failing with `ACTION_FAILED` when the app cancels the download inside its own `will-download` listener. The wait now fails at once with `ENGINE_FAILURE`, as it does for a download the app cancels later.
