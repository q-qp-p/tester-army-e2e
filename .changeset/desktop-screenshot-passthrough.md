---
'@e2e-dev/desktop': patch
---

Pass desktop window screenshots through without decoding or re-encoding PNG bytes, and crop clipped captures directly on the native thread pool.
