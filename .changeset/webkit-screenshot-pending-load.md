---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` on WebKit timing out while an image or frame on the page never finishes loading. The screenshot still waits for the web fonts that are loading.
