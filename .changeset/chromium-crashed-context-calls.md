---
'@e2e-dev/web': patch
---

Fix `context.route()`, `context.unroute()`, `context.unrouteAll()`, `context.emulateMedia()`, `context.addInitScript()`, `context.clock`, `context.setNetwork()`, and `context.storage.get()` hanging until the test timeout after a Chromium tab crashed. They now fail at once with `ENGINE_FAILURE: the page crashed`, like other calls on a crashed tab, until `screen.navigate()` or `screen.reload()` recovers it.
