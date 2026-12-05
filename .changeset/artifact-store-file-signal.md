---
'@e2e-dev/core': patch
'e2e': patch
---

An `artifacts.store` call gets the file's path as `artifact.file` and a `signal` as its second argument. The runner no longer reads an artifact into memory for the store, so a long video can stream from disk. Each `put` and `putLink` is abandoned after 5 minutes with its signal aborted and no `ref` recorded, so a hung upload no longer holds the test. `artifact.bytes` still works, reading the file on first access, and is deprecated.
