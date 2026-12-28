---
'@e2e-dev/mobile-experimental': patch
---

Fix taps that follow a scroll waiting longer than needed on iOS simulators.

A tap no longer waits again for a screen that already came to rest, and a slow swipe no longer ends with an extra pause.
