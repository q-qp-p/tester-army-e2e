---
'@e2e-dev/desktop': patch
---

`e2e doctor` and the start of a run now refuse an `app.appPath` bundle whose executable is missing, as a build cut short can leave it, or has lost its execute permission, naming the file. Before, the bundle passed and the first `app.open()` failed when macOS refused to launch it.
