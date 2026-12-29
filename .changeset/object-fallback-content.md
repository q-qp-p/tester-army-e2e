---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByRole()` and `screen.tree()` missing the links, buttons, and text an `<object>` shows as fallback when its resource fails to load. An `<object>` that shows its resource still leaves its fallback out.
