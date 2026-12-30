---
'@e2e-dev/web': patch
---

Fix `toHaveScreenshot()` and `screen.screenshot()` capturing an iframe before its web fonts loaded. Chromium stored baselines with the iframe's text missing, and Firefox stored the iframe as solid black.
