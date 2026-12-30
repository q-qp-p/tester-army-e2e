---
'@e2e-dev/electron': patch
---

Fix `screen.locator()` on `electron()` failing with `INVALID_LOCATOR` ("Maximum call stack size exceeded") when a valid CSS selector matches very many elements. The locator now fails with the documented error for windows with more than 50,000 elements.
