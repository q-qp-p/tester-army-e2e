---
'@e2e-dev/web': patch
---

Fix `setInputFiles()` failing with `ACTION_FAILED` on Firefox and WebKit when a path is a symlink to a file. The file now uploads under the name of the link, as on Chromium.
