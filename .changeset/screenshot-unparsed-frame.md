---
'@e2e-dev/web': patch
---

Fix `screen.screenshot()` failing with `POLICY_DENIED` on Chromium right after the page adds an iframe or an iframe starts loading another site. The screenshot now waits for the frame's new document to start, and the failure screenshot of a test that fails at that moment is kept.
