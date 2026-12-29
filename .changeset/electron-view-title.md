---
'@e2e-dev/electron': patch
---

Fix `screen.title()`, `toHaveTitle()`, and `context.screens({ title })` giving a `WebContentsView` or `<webview>` guest with no document title the title of its host window. Such a screen now has an empty title.
