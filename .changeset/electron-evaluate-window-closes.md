---
'@e2e-dev/electron': patch
---

Fix `screen.evaluate()` failing with `APP_NOT_OPEN` when its window closes during the call while the app stays open. It now fails with `ACTION_FAILED`, as the docs say.
