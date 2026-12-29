---
'@e2e-dev/web': patch
---

Fix a popup the app opens with a `javascript:` URL, such as `window.open('javascript:void(0)')` followed by `document.write()`, never showing in `context.screens()` on Chromium, which made `context.waitForScreen()` time out.
