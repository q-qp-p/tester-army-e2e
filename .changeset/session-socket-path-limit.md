---
'e2e': patch
---

Fix `e2e session open` failing with a bare `listen EINVAL` when the session directory path is too long for a Unix socket. It now fails with `INVALID_CONFIG` and says to set `E2E_SESSION_DIR` to a shorter directory. On Node 22, which silently truncated such socket paths, `e2e session open` now refuses them too.
