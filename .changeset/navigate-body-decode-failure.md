---
'@e2e-dev/web': patch
---

Fix `screen.navigate()` on Chromium resolving to an empty page when the response body fails to load, for example a broken gzip body or invalid chunked encoding. It now fails with `ACTION_FAILED` and the network error.
