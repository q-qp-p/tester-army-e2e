---
'@e2e-dev/desktop': patch
---

Closing the last window of an app that keeps running, as most AppKit apps do, no longer fails with "the window stayed open", and reading its windows afterwards no longer fails as an app that does not answer. The driver now reads an app with no window as one with an empty window list.
