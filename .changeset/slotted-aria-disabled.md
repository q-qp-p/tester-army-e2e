---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `toBeDisabled`, `getByRole({ disabled })`, actions, and `screen.tree()` reading `aria-disabled` through a component's light DOM instead of its slots. A control slotted into a shadow `<div aria-disabled="true"><slot>` is now disabled, and one slotted under `aria-disabled="false"` is enabled, as in Chromium's and WebKit's accessibility tree.
