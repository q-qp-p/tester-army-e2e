---
'@e2e-dev/web': patch
---

Fix `e2e doctor --headed` passing the `browser` check for local Chromium on Linux when there is no display server. It now fails and tells you to run headless or under `xvfb-run`, since `e2e run --headed` cannot start Chromium there.
