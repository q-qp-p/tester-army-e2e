---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix screenshots on Chromium and Electron picking up the app's own popover styles, such as a `::backdrop` rule that dimmed the image with no popover open.
