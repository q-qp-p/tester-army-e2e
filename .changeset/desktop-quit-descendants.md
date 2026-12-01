---
'@e2e-dev/desktop': patch
---

Quitting the app now also quits the processes it started whose environment macOS hides, such as `/bin/sh` and the tools it runs, which the launch token alone did not find.
