---
"@e2e-dev/dom": patch
---

Fix `screen.tree()` leaving out text that sits directly in a shadow root, such as `attachShadow({ mode: 'open' }).innerHTML = 'Order confirmed'`, and light text slotted into a block wrapper of a web component, such as `<div><slot></slot></div>`.
