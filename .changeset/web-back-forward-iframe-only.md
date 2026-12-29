---
'@e2e-dev/web': patch
---

Fix `screen.back()` and `screen.forward()` timing out in Chromium when the history move only navigates an iframe. They now resolve once the iframe moves.
