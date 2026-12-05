---
'e2e': patch
---

New `attempt-started` and `attempt-finished` events bracket each attempt of an ordinary or setup test, so a reporter sees a retry as it happens. An attempt whose worker died or whose `beforeAll` or `beforeEach` hook failed has no `attempt-finished`; `test-finished` closes it. A second Ctrl-C now leaves `reportFiles` and a non-interactive reporter's `onRunFinished` 5 seconds together to report how the run ended, where `onRunFinished` used to be abandoned at once.
