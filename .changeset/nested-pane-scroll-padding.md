---
'@e2e-dev/web': patch
---

Fix `click()` and other actions on Chromium scrolling a smooth-scrolling pane to the wrong position when the target is hidden in a list inside it and the pane has `scroll-padding` or the target has `scroll-margin`. The target is now centered as in Playwright.
