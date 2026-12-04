---
'@e2e-dev/html-reporter': patch
---

A step that `cache.strict` failed reads "not replayed" in the HTML report, where it read "live" as if the model had run it.
