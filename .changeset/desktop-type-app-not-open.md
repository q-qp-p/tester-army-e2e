---
'@e2e-dev/desktop': patch
---

`desktop.keyboard.type()` and the agent's `type` before `app.open()`, or after the app quit, now fail with `APP_NOT_OPEN` and say to open the app, as `press` does, instead of saying that no field has keyboard focus.
