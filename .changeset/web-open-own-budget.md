---
'@e2e-dev/web': patch
---

Fix `app.open()` failing with the timeout of an earlier `app.open()` that gave up while the first tab was still opening. The later call now opens the app on its own budget.
