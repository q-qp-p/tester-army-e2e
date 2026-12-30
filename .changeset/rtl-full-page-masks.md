---
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `toHaveScreenshot` masks and locator screenshots on Chromium and Electron landing in the wrong place on a right-to-left page that overflows to the left, when the screenshot covers the whole page.
