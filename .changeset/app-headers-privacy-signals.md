---
'@e2e-dev/web': patch
---

Fix `app.headers` dropping `Sec-GPC` and `DNT` without an error. Chromium now sends both to the app's origins, and Firefox sends `DNT`, so a test can simulate a user who opted out of tracking.
