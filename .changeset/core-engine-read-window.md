---
'@e2e-dev/core': patch
---

`@e2e-dev/core/engine` exports `ReadWindow`, the read timing a wait uses to give its last read the longest finished read's time and to tell a read the deadline cut off from one that hung, so an engine carries no copy of either rule.
