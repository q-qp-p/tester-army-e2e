---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.tree()` naming a labelled submit, reset, or button `<input>` by its `<label>`. The tree now shows the name that `getByRole()` matches: the input's `value`, its `Submit` or `Reset` default, or its `title`.
