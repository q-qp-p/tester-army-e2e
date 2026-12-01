---
'@e2e-dev/desktop': patch
---

Quitting the app, at the end of every test or with `desktop.closeApp()`, now also quits the processes the app started that carry its launch token, such as a helper tool, instead of leaving them running into the next test. A killed worker's leftovers were already swept this way.
