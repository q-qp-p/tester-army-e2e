---
'@e2e-dev/web': patch
---

Fix `context.trackRequests()` on Chromium returning the real server's body, and requesting it from the server, for images and other static assets that `context.route()` fulfilled.
