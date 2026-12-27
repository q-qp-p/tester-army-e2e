---
'e2e': patch
---

Send CLI telemetry in a detached background process so `e2e` commands exit without waiting on network flushes or project lookups.
