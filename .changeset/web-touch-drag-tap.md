---
'@e2e-dev/web': patch
---

Fix the first `tap()` or `check()` after a touch `dragTo()` on `web({ browser: 'chromium', touchscreen: true })` sending no click on Linux. Chromium read the end of the drag as a fling and used the next tap to stop it.
