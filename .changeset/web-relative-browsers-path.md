---
'@e2e-dev/web': patch
---

Fix `e2e run` failing with "is not installed" when `E2E_BROWSERS_PATH` is a relative path and the run starts outside the project root. A relative `E2E_BROWSERS_PATH` now resolves against the project root in `e2e run`, `e2e doctor`, and the first-run download.
