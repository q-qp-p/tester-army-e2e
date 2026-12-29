---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `toBeExpanded()` failing and `.not.toBeExpanded()` passing on an open `<details>` element. `screen.tree()` now marks it `[expanded]`, because a `<details>` element of any role takes its expanded state from its `open` attribute, as Playwright does.
