---
'@e2e-dev/bidi': patch
---

`dragTo` and `swipeTo` on a `bidi()` target now drag with the pointer when the app cancels `dragstart`, as a list sorted by pointer does. Before, the action resolved after moving the pointer without pressing it, so the app saw no drag.
