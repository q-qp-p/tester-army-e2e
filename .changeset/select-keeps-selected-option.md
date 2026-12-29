---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.tree()` and agent observations dropping the selected option of a `<select>` with more than 60 options when that option comes after the 60th. The selected option is now listed and marked `[selected]`.
