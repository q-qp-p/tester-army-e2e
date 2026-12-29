---
'@e2e-dev/web': patch
---

Fix `context.clock.pauseAt` accepting a time before the clock's current time when no page is open. It now fails with `INVALID_ARGUMENT`, as it already did with a page open.
