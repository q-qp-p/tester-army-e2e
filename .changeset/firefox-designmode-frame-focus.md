---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `fill()`, `clear()`, `press()`, `pressSequentially()`, and `focus()` on the body of a `designMode` frame in Firefox. The keys went to the field that had focus before, or nothing changed, and the action still succeeded. The frame now takes focus and the keys.
