---
'@e2e-dev/web': patch
---

Fix `e2e doctor` reporting that the run can start when `E2E_DOWNLOAD_HOST` is malformed and the browser still needs a download. The browser check now fails with the same `INVALID_CONFIG` message that `e2e run` gives.
