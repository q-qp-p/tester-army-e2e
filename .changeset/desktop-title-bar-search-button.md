---
'@e2e-dev/desktop': patch
---

On macOS 27, `screen` and `desktop.windows()` leave out the Window sharing button and the small window macOS puts in the title bar of a recorded or shared window. A toolbar search field with no room to show reads as the `button` that opens it, not as a `textbox` no fill could reach.
