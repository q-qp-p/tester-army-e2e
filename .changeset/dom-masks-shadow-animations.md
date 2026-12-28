---
'@e2e-dev/dom': patch
---

Fix screenshots on Chromium and Electron not stopping animations inside shadow roots, which could make two captures of the same screen differ.
