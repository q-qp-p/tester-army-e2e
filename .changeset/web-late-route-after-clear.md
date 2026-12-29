---
'@e2e-dev/web': patch
---

Fix Chromium tests failing with `Fetch.fulfillRequest: Fetch domain is not enabled` when `context.storage.clear()` runs while a `context.route()` handler is still deciding a request.
