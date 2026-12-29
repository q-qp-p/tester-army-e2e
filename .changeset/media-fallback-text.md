---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` listing the fallback text of a `<canvas>`, `<video>`, or `<audio>`, such as "Your browser does not support the video tag.", which the browser never paints.
