---
'@e2e-dev/web': patch
---

Fix `context.route()` and `context.setNetwork()` failing with `APP_NOT_OPEN` on Chromium when called right after a popup tab closes. They now apply to the tabs that are still open.
