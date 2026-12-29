---
'e2e': patch
---

Write each test's trace page, `<output>/results/<test>/trace.md`, as soon as the test finishes instead of when the whole run ends.

A failure in a long run can be read while the rest of the suite is still going, and a run that is killed leaves the pages of the tests that finished. See [trace](https://e2e.com/docs/reference/config#trace).
