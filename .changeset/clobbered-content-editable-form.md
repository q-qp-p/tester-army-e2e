---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.tree()` and `toHaveRole('form')` reading a named `<form>` as a textbox on Chromium and WebKit when it holds a control named `isContentEditable`.
