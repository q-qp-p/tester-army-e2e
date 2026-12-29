---
'@e2e-dev/web': patch
---

Fix `web({ timezoneId })` with a miscased alias such as `'us/pacific'` failing every `app.open()` on Chromium with `Invalid timezone id`. Time zone names now match in any case, so `'europe/berlin'` and `'utc'` no longer fail with `INVALID_CONFIG`.
