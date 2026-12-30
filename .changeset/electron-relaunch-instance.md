---
'@e2e-dev/electron': patch
---

Fix an app instance started by Electron's `app.relaunch()` that kept running after `app.close()`, or made the next `app.open()` fail with `APP_NOT_OPEN`. On macOS and Linux, the engine now ends it when the old instance quits.
