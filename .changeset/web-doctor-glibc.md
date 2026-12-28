---
'@e2e-dev/web': patch
---

Fix `e2e doctor` and `e2e-web install` passing on Linux when the system glibc is too old to start Firefox.

Both now fail and name the glibc version the browser needs and the one you have. A run fails with `UNSUPPORTED_CAPABILITY` and the same message. `e2e-web install` also says when an installed browser still lacks system libraries.
