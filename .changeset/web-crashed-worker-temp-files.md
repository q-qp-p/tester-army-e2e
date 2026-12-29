---
"@e2e-dev/web": patch
---

Fix downloads and other per-test temporary files staying in the temp directory when a worker process crashes or exits before the test ends.
