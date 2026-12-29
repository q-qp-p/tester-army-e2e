---
'@e2e-dev/electron': patch
---

Fix `screen.reload()` on a `<webview>` guest screen, which reloaded the host window and closed the guest's screen. It now reloads only the guest, and the screen stays open.
