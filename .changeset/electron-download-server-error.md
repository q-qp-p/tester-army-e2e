---
"@e2e-dev/electron": patch
---

Fix `context.waitForDownload` waiting out its whole timeout when the server answers the download with an error status such as 500. It now fails at once with `ACTION_FAILED`, as on web Chromium, and so does a download that Electron interrupts for another reason, such as a 404.
