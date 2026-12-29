---
'@e2e-dev/electron': patch
---

Fix `app.logs` and `app.errors` picking up what an app window's DevTools logs and throws when the app calls `webContents.openDevTools()`.
