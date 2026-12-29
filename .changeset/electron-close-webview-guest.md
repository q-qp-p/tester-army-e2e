---
'@e2e-dev/electron': patch
---

Fix `close()` on a `<webview>` guest screen timing out with `ACTION_FAILED`. The call now resolves, the screen reports `isClosed()`, and `context.screens()` no longer lists it.
