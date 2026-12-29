---
'@e2e-dev/web': patch
---

Fix `e2e-web install` failing every download through an `E2E_DOWNLOAD_HOST` mirror or proxy that gzip-compresses the browser archive in transit.
