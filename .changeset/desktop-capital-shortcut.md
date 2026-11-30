---
'@e2e-dev/desktop': patch
---

`press('ControlOrMeta+A')` now presses Command-A, as it does on the web and Electron engines. Before, a capital letter under Command, Control, or Option added Shift, so the app got a different shortcut, such as Command-Shift-A, and the press still succeeded. A capital letter alone, or with Shift, still types a capital.
