---
'@e2e-dev/electron': patch
---

Fix `APP_NOT_OPEN` leaving out the error and stack that the app's main script threw at load.

The message now quotes up to 20 lines of stderr instead of 10, and keeps a line that repeats later in the output.
