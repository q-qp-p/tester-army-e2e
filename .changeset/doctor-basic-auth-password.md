---
'@e2e-dev/web': patch
---

Fix `e2e doctor` passing a `web()` target whose `app.basicAuth.password` is unset or empty. Doctor now fails it with the same message that `e2e run` gives.
