---
'@e2e-dev/web': patch
---

Fix `screen.keyboard.press`, `screen.mouse`, and agent key presses failing with `ACTION_FAILED` on Chromium when the input closes its own popup tab. They now succeed, like the same input sent through a locator.
