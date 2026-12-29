---
'@e2e-dev/web': patch
---

Fix `context.waitForDownload` and `context.waitForDownloads` on Chromium failing with `ENGINE_FAILURE` (exit code 3) when the browser cancels a download, for example after a 404 or 500 answer. They now fail with `ACTION_FAILED`, as an app failure, except on a browser provider without `downloads`.
