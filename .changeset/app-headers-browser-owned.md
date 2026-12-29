---
'@e2e-dev/web': patch
---

Fix `web({ app: { headers } })` accepting headers the browser sets itself, such as `Cookie` and `Referer`, and then never sending them. The config now fails with `INVALID_CONFIG` naming the header.
