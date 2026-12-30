---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `fill()` on Chromium typing over a whole editor when the editor's focus handler rebuilds its content around the element you filled. `fill()` now finds the element again and fills only that part.
