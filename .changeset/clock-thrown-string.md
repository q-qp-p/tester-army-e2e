---
'@e2e-dev/web': patch
---

Fix `context.clock.runFor`, `fastForward`, and `pauseAt` dropping the thrown value when a page timer throws a string or other non-error value. The `EVALUATE_FAILED` message now carries it.
