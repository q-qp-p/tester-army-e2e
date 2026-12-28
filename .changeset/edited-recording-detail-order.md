---
'e2e': patch
'@e2e-dev/core': patch
---

Fix a step's cache detail reading `Edited recording preserved. at action 2 of 2, ...` for a hand-edited recording. The reason replay stopped now comes first and ends with a period, and the notices about an edited recording or an incomplete accessibility tree follow it.
