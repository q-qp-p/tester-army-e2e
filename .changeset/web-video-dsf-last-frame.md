---
'@e2e-dev/web': patch
---

Fix web videos zooming in on the first and last second when `deviceScaleFactor` is above 1 and `screencast.size` is larger than the viewport, in browsers that e2e launches. Every frame now has the same scale.
