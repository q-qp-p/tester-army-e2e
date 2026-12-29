---
'@e2e-dev/mobile': patch
---

Fix `fill()` on an iOS single-line field pressing Return for a line break in the value, which moved focus to the next field or submitted the form. It now fails with `UNSUPPORTED_CAPABILITY` before typing.
