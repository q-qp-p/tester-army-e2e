---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `swipe()` and `scrollUntilVisible()` on a list taller than the short scroll pane it sits in, which first jumped the pane to its end. Swipes and taps now aim at the part of the element its scroll pane shows.
