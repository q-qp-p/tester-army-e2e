---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `screen.navigate()` failing with only `navigation to /path failed` when the URL has a query, hash, or credentials. The message now ends with the browser's reason, such as `net::ERR_ABORTED`, or `operation timed out`, and still leaves out the query, hash, and credentials.
