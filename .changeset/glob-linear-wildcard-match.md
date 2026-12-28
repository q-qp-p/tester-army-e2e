---
'e2e': patch
---

Fix test file glob matching stalling on wildcard-heavy patterns by matching segments without constructing regular expressions.
