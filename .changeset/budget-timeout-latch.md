---
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

A step that timed out no longer sends one more input to the app. The timeout and the check before each input read different clocks, so the next input could get through.
