---
'@e2e-dev/electron': patch
---

Fix locator reads and assertions such as `count()` and `toBeVisible()` failing with `ENGINE_FAILURE` "Inspected target navigated or closed" when the window navigates to another site during the read. They now retry on the new page, as on web Chromium.
