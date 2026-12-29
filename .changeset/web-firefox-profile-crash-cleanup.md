---
'@e2e-dev/web': patch
---

Fix `web({ browser: 'firefox' })` and `web({ browser: 'webkit' })` leaving the browser profile in `/tmp` when the test worker crashes or is interrupted during launch.
