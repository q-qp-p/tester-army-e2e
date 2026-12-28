---
'e2e': patch
'@e2e-dev/core': patch
---

Fix secret values that span lines showing in an app command's startup failure output, in a failed test's `expect.soft` summary, and in what `run_code` logs or reports for a failed line.
