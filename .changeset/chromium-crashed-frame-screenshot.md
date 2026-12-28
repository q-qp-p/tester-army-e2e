---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` on Chromium waiting about 8 seconds and then failing with `POLICY_DENIED` after an out-of-process iframe crashed. The crashed frame shows only the browser's placeholder, so the page is captured without waiting for it.
