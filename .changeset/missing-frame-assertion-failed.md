---
'e2e': patch
---

Fix `expect(locator)` matchers such as `toHaveText`, `toHaveValue`, `toBeEnabled`, and `toHaveScreenshot` failing with `LOCATOR_NOT_FOUND` when the locator is under a frame that is not in the document. They now keep polling for the frame and fail with `ASSERTION_FAILED` at the timeout, so `expect.soft` keeps the failure and the test continues.
