---
"e2e": patch
---

Fix the terminal sometimes leaving out the failing line and its code frame for an assertion or action that times out, such as `expect(locator).toBeVisible()` with a short `timeout`. The Failed Tests block now shows the same line as the markdown report and `trace.md`.
