---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
---

Say where the page went when its own navigation replaces a `screen.navigate()`, or a `screen.reload()` on Firefox and WebKit.

The `ACTION_FAILED` message used to say only `net::ERR_ABORTED`. When the browser reports the page's navigation in time, it now ends with `the page replaced it with its own navigation to <url>`, without the query string. When the URL you navigate to has a query, hash, or credentials, it leaves out `to <url>`.
