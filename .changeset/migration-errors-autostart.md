---
'e2e': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
---

Fix the `INVALID_CONFIG` messages for `command` in a target or its `app`, and for `app.readyUrl`, to suggest `server()` with `autoStart: false`, so it starts only for targets that use it. The `command` messages also say when to add it to the target's `needs`.
