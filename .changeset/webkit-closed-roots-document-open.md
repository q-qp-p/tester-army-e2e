---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix screen queries and `screen.tree()` on WebKit missing elements in a closed shadow root that a page attaches after `document.open()`, or that a `window.open()` popup attaches.
