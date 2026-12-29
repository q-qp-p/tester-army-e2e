---
'@e2e-dev/electron': patch
---

Fix `screen.keyboard`, `screen.mouse`, and `screen.screenshot()` on a window whose renderer crashed. They passed silently, failed with a raw protocol error, or timed out, and now fail with `APP_NOT_OPEN` as locator actions do.
