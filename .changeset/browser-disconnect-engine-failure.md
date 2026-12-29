---
'@e2e-dev/web': patch
---

Fix a crashed browser or a dropped `connect` transport failing the next screen call with `APP_NOT_OPEN`. It now fails with `ENGINE_FAILURE`, so the run reports an infrastructure fault instead of a test failure.
