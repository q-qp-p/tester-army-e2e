---
'@e2e-dev/web': patch
---

Fix `context.trackRequests()` marking a `navigator.sendBeacon()` request as failed with `net::ERR_ABORTED` when the page navigates before the server answers. The beacon now settles with the server's response. On Chromium its response body is not available.
