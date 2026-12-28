---
'e2e': patch
---

Keep a failed serial retry launch out of `Skipped After Failure` and each
test's failure count. A clean skip no longer fails a recovered group under
`failOnSkippedFailure`. The launch error stays in the group history.
