---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` showing the bare text in the body of a closed `<details>` element, such as a collapsed FAQ answer, as text on the page. The text now shows only after the details open.
