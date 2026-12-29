---
'@e2e-dev/web': patch
---

Fix `screen.mouse` ignoring arguments it does not support. `down({ button: 'right' })` and `up({ button: 'right' })` pressed the primary button, and `move(x, y, { steps })` moved in one step. These calls now fail with `INVALID_ARGUMENT`, as do `move` and `wheel` calls without two finite numbers.
