---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `screen.tree()` leaving out an empty element whose only visible content comes from `::before` or `::after`, such as a close button drawn with `content: "×"` or an icon-font glyph. It is now listed as a `box` like an empty element with a background or border.
