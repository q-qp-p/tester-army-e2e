---
'@e2e-dev/desktop': patch
---

On an app that keeps running with no window, `desktop.keyboard.press()` and a screenshot now fail with `ACTION_FAILED` saying the app runs but has no window. A key, typing, or a screenshot sent to a window that closed while the app runs now fails with `ACTION_FAILED` too. Before, these failed with `APP_NOT_OPEN`, telling you to open an app that was still running.
