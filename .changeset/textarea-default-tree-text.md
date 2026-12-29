---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.tree()` showing the original text of a `<textarea>` after it was edited or cleared. A textarea now shows only its current `value`.
