---
'@e2e-dev/web': patch
---

Fix losing the video of a run stopped with Ctrl+C in the terminal. The interrupted test now keeps its video instead of failing cleanup with `video segment video.webm could not be finalized`.
