---
'@e2e-dev/bidi': patch
---

`browser.cookies()` on a `bidi()` target no longer reports `sameSite: 'None'` for a cookie set with no SameSite. On Chromium it reads `'Lax'`, as on `@e2e-dev/web`; on Firefox the field is left out, so `browser.setCookies(await browser.cookies())` no longer fails there.
