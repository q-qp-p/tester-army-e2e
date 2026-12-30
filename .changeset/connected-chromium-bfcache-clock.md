---
'@e2e-dev/web': patch
---

Fix `context.clock` on a Chromium target that uses `connect`: a page that `screen.back()` or `screen.forward()` restores from the back/forward cache now gets the clock calls made while it was away.
