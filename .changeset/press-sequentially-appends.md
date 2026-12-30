---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `pressSequentially()` typing at the start of a prefilled text field, textarea, or contenteditable element, or replacing its whole value on WebKit. On the web, `focus()` and `pressSequentially()` now put the caret at the end of a field that did not have focus, so the typed text is appended.
