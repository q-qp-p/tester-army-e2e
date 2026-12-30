---
'@e2e-dev/electron': patch
---

Fix locator reads and assertions such as `not.toBeVisible()`, `toBeHidden()`, and `toHaveCount(0)` passing while the app runs with no open window. They now fail with `APP_NOT_OPEN`, as screenshots and actions already do.
