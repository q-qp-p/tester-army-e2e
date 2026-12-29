---
'@e2e-dev/web': patch
---

Fix `setInputFiles()` with a folder on Firefox, WebKit, and remote browsers failing with `ENGINE_FAILURE` when the folder holds a symlink to a missing file. The broken link is now skipped and the other files upload, as on local Chromium.
