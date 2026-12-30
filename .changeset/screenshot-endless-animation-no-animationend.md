---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` firing `animationend` on an endless CSS animation, so a page that reacts to `animationend` changed state only because of the screenshot. The page now gets `animationcancel` and then `animationstart`, as with Playwright's `animations: 'disabled'`.
