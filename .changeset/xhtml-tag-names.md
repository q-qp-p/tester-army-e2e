---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `getByLabel()` and `getByRole()` with a `name` missing elements on a page served as `application/xhtml+xml` when a label wraps a `<select>` or `<textarea>`, or a name contains a `<br>`. They now match as on an HTML page.
