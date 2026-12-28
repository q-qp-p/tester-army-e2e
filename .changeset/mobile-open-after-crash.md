---
'@e2e-dev/mobile': patch
---

Fix `app.open()` on Android succeeding while the app is stuck behind its "keeps stopping" dialog. It now restarts the crashed app with the target's launch arguments and permissions.
