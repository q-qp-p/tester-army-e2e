---
'@e2e-dev/web': patch
---

Fix `count()`, `toHaveCount(0)`, and `not.toBeVisible()` finding no match for a `screen.locator()` scoped with `within` or filtered with `has` while the page re-renders its scope. The locator now reads the page again instead.
