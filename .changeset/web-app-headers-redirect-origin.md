---
'@e2e-dev/web': patch
---

Fix a cross-origin `fetch` on Chromium that failed CORS when `app.headers` was set and a redirect brought it back to the app. The redirected request now keeps its `Origin` header, as on Firefox and WebKit.
