---
'@e2e-dev/electron': patch
---

Fix `app.open()` sometimes leaving the app closed when a tap closes the last window and the app quits. `app.open()` now waits for that quit and launches the app again, so the next action no longer fails with `APP_NOT_OPEN`.
