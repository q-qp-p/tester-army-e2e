---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

Reduce runner startup time, worker memory, and worker IPC overhead by deferring browser driver, cache YAML, model adapter, and unused reporter imports until needed, fast-pathing plain `expect().toEqual()` checks, and trimming redundant worker IPC messages.
