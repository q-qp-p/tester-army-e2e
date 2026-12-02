---
'@e2e-dev/electron': patch
---

`app.back()` returns once the window shows the page before: the document that loaded, or for an entry of the same document (a fragment or `pushState`, at the same URL too), the navigation to it. It used to return as the navigation started, so the next step could read the page it was leaving. With no page to go back to it fails with `NOT_ACTIONABLE`, as the reference now says. When the step's timeout runs out after the window was sent back, for example while the page before is still loading, it fails with `ACTION_MAY_HAVE_COMMITTED`.
