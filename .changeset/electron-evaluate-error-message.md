---
'@e2e-dev/electron': patch
---

Fix `screen.evaluate` and `app.evaluate` on `electron()` targets so the `EVALUATE_FAILED` error keeps every line of a thrown error's message, and the `message` of a thrown plain object, in place of only the first line or `Object`.
