---
'e2e': patch
---

Fix a worker fixture keeping its first instance when a later `test.extend()` overrides a worker fixture it names. A `client` built from `account` was shared between `test` and `adminTest = test.extend({ account })`, so whichever file ran second got the other file's client. Each chain that overrides a fixture the worker fixture names, directly or through another fixture, now gets its own instance.
