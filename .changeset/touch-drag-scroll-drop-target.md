---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Fix touch `dragTo()` on Chromium with `touchscreen: true` failing with `ACTION_FAILED` when the drop target is outside the viewport. It now scrolls so that the source and the drop target are both on screen before the touch, as mouse `dragTo()` does.
