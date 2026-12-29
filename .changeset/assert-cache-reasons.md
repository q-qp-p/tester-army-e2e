---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the cache info of `agent.assert` steps that called the judge without saying why.

A retry now reports `retry` in both cache modes instead of `end-mismatch`, `no-entry`, or nothing. An assertion recording that cannot be read, such as an invalid edit or two files for the same step, reports `invalid-entry` and what is wrong with it. A passing assertion whose judge named no valid replay check reports `no-change`, so the run summary counts it as not saved, or `kept` when the step already has a recording.
