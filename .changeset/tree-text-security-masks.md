---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
"@e2e-dev/electron": patch
---

Fix `screen.tree()` showing the characters that `-webkit-text-security` masks on screen. Text and names now read mask characters in their place, as Chromium's accessibility tree does, so `getByRole(..., { name })` matches masked content by its masks (for example `'••••'`), not by its hidden characters.
