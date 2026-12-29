---
'e2e': patch
---

Fix `toHaveScreenshot()` with `scale: 'device'` leaving a one-pixel strip of a `mask` locator visible in headless web runs when the element sits at a fractional position and the device scale factor is not 1.

On the web and in Electron, a `scale: 'device'` baseline with such a mask can change by a row or column of the mask color. Update it with `e2e run --update-snapshots`.
