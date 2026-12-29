---
'@e2e-dev/electron': patch
---

Fix `context.waitForDownload()` failing when the download's name is longer than 255 bytes. The engine now shortens the saved file's name to fit, with its extension kept, and `suggestedFilename` keeps the full name.
