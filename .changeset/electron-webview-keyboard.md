---
'@e2e-dev/electron': patch
---

Fix `fill()`, `pressSequentially()`, `press()`, and `screen.keyboard` on a `webview` guest screen typing into the field the host window had focused, or into nothing. The keys now reach the guest, and the action fails with `ACTION_FAILED` when its `<webview>` element cannot take focus.
