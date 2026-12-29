---
'@e2e-dev/web': patch
---

Fix a pending `context.waitForResponse()` or `context.waitForRequest()` timing out with `ACTION_FAILED` when `context.storage.clear()` or `context.storage.set()` runs before the request. The wait now sees requests from the new browser context, as it does across `app.open({ restart: true })`.
