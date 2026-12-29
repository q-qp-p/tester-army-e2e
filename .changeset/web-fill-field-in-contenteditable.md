---
'@e2e-dev/web': patch
---

Fix `fill()` and `clear()` on an `<input>` or `<textarea>` inside a `contenteditable` element in Chromium and WebKit. They now change the field instead of typing into the surrounding editable text.
