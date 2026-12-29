---
'@e2e-dev/web': patch
---

Fix `swipe()` with `web({ touchscreen: true })` failing with `ACTION_FAILED` ("the frame it is in is still moving") on an element in a rotated iframe.
