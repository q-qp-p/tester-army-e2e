---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` on Chromium timing out when the page loads another document during the capture. The screenshot now captures the document that is showing, as on Firefox and WebKit.
