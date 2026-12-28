---
'@e2e-dev/mobile-experimental': patch
---

Speed up `scrollUntilVisible()` and the action that follows it on iOS simulators and Android emulators. Repeat swipes of the default duration go out as soon as the target is confirmed missing, and the next tap goes out once the screen stops moving instead of waiting out most of `transition`.
