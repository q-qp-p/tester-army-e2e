---
'@e2e-dev/web': patch
---

Fix Chromium videos coming out narrower than the viewport, with a gray bar along the bottom, when the page shows a scrollbar in a headed or connected browser. Without `screencast.size`, videos now match the full viewport size.
