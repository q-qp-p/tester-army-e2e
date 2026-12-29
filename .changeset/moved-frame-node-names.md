---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByRole()` and `screen.tree()` dropping the accessible name of an element that the page moves into a same-origin iframe after a read, as a portal does. `getByRole('button', { name })` missed such a button, so `toHaveCount(0)` passed while it was on screen.
