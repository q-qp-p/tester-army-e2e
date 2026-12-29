---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `isVisible()`, `toBeHidden()`, and `{ visible: true }` on Chromium and WebKit treating a `display: contents` element with text in the body of a closed `<details>` as visible. It is now hidden, as Firefox already reported.
