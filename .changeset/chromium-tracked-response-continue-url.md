---
'@e2e-dev/web': patch
---

Fix `context.trackRequests()` on Chromium reporting the original URL as `response.url` after a route rewrote the URL with `route.continue({ url })`. The tracked response now shows the URL that was sent, like `context.waitForResponse()`.
