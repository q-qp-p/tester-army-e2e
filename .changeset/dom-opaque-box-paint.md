---
"@e2e-dev/dom": patch
---

Fix opaque background colors whose blue channel is 0 (such as black, red, and green) being read as transparent, which dropped empty colored boxes from the observation while other colors were kept.
