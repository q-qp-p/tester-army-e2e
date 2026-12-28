---
'@e2e-dev/web': patch
---

Fix `context.screens({ title })` leaving out a tab whose page was busy for more than 1 second, and `context.waitForScreen()` spending up to 1 second of its timeout on each listing while another tab was busy.

A busy tab is now listed with the title the browser holds for it, and a listing no longer waits for it again while it stays busy.
