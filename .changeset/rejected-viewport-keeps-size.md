---
'@e2e-dev/web': patch
---

Fix `context.setViewport` keeping a size the browser rejected, which made every later page operation in the test fail. The previous viewport now stays in place.
