---
'@e2e-dev/web': patch
---

Fix `web({ browser: provider })` in `worker` scope failing every remaining test of a worker slot once its browser dropped. A restarted worker that cannot connect to the browser leased at prepare now leases a replacement.
