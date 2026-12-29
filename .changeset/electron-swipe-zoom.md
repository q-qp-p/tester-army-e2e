---
'@e2e-dev/electron': patch
---

Fix `screen.swipe()` and locator `swipe()` scrolling the wrong distance in a window with a zoom factor. A swipe now scrolls the requested share of the viewport or element at every zoom.
