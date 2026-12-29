---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the agent loop guard stopping a step that repeats one action on purpose. A step like "Increment the counter seven times" no longer gets a "going in circles" notice after three taps and a forced verdict after five: while each call gets a new result, the agent gets one notice at five calls and a verdict is asked for after twelve. A call that keeps getting results it already got is still stopped after five, and a clock or countdown that changes on its own does not count as a new result.
