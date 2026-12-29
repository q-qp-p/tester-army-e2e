---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `fill()` and `clear()` on a `contenteditable` element inside a shadow root in WebKit. The text stayed the same, and the action still succeeded.
