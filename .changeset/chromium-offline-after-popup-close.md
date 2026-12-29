---
'@e2e-dev/web': patch
---

Fix the opener tab reporting `navigator.onLine` as `true` on Chromium when a popup opens or closes while `context.setNetwork('offline')` is on.
