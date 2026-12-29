---
'@e2e-dev/electron': patch
---

Fix `app.getPath('downloads')` pointing at a folder that does not exist until the first browser download, so an app that writes its own file there failed with `ENOENT` under test.
