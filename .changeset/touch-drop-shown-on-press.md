---
'@e2e-dev/web': patch
---

Fix touch `dragTo()` on Chromium with `touchscreen: true` failing with `ACTION_FAILED` when the drop target is hidden until the source is touched. It now touches the source and waits for the target to show, as mouse `dragTo()` does.
