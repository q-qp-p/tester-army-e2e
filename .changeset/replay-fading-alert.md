---
'@e2e-dev/core': patch
---

Fix the replay of a step whose last action answers an alert, such as a permission prompt, while the alert is still fading out. The replay now waits for the alert to go, and still fails if it stays.
