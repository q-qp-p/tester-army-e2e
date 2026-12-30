---
'@e2e-dev/web': patch
---

Fix `app.close()` and `app.open({ restart: true })` in Chromium leaving open a popup that a tap opened just before the call.
