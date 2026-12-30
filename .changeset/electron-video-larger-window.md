---
'@e2e-dev/electron': patch
---

Fix videos that shrank a window much larger than the first one recorded, such as a main window opened after a splash window. The recording now goes on in a new video part large enough for both windows.
