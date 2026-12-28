---
'e2e': patch
---

Release the connection used by a `server()` readiness check as soon as
the status arrives, even when the server keeps streaming the body.
