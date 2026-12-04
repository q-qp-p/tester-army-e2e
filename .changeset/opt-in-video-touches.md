---
'@e2e-dev/mobile': minor
---

**Breaking:** `videoTouches` now defaults to `false`, so a video the mobile engine records through agent-device is the plain screen unless you set `videoTouches: true`. A device provider's own recording was never affected. Drawing the touch indicator ran while every recorded attempt's video stopped, including videos `retain-on-failure` then discarded, and could outlast `cleanupTimeout` and fail a run whose tests all passed.
