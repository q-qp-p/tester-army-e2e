---
'e2e': patch
---

Fix `--update-snapshots` failing with `INVALID_ARGUMENT` when the stored screenshot of `toHaveScreenshot()` is not a readable PNG, such as a Git LFS pointer that was never pulled. It now replaces the file with this run's screenshot.
