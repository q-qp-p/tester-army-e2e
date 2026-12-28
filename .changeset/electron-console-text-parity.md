---
'@e2e-dev/dom': patch
'@e2e-dev/electron': patch
---

Fix `app.logs`, `screen.logs`, and `app.errors` in `@e2e-dev/electron` so they read console values and error names the same way as `@e2e-dev/web` and Playwright.

A logged object or array no longer ends with `, …`, a getter property prints as `undefined`, and an array-like value lists only its indexed items. An uncaught error reports an inherited name apart from its message, and keeps an empty own `name` empty.
