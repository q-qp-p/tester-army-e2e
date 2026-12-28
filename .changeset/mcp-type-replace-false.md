---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `type` (and `type_at`) with a target and `replace: false` silently overwriting existing field text instead of focusing the target and inserting at the caret.

When `replace: false` is passed with a target, `e2e mcp` test lines now emit `tap()` followed by `screen.keyboard.type()` instead of `fill()`.
