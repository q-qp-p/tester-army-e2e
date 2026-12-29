---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `tap()`, `click()`, and other pointer actions on an element inside a CSS-zoomed iframe in WebKit. They failed with `ACTION_FAILED` on an element nothing covered, and pressed an overlay that covered the element. The check now looks at the point the pointer lands on.
