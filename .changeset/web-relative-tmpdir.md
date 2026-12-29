---
'@e2e-dev/web': patch
---

Fix `web({ browser: 'firefox' })` and `web({ browser: 'webkit' })` failing to open with `ENGINE_FAILURE` when `TMPDIR` is a relative path.
