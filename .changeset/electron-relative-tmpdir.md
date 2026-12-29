---
'@e2e-dev/electron': patch
---

Fix `app.open()` failing with `APP_NOT_OPEN` when `TMPDIR` is a relative path. `app.userDataDir` is now always an absolute path.
