---
'@e2e-dev/web': patch
---

Fix `click()` and other taps that time out after the press kept landing on another element: the `ACTION_FAILED` error now names that element instead of saying only "it never became actionable".
