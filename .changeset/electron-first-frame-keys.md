---
'@e2e-dev/electron': patch
---

Fix input right after `app.open()` being lost. `app.open()` now waits until the first window has run its deferred and module scripts and drawn a frame, so an `autofocus` field has focus (on Linux) and handlers from a slow bundle are attached.
