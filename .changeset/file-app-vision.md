---
'e2e': patch
'@e2e-dev/core': patch
---

Allow agent screenshots, `vision`, and failure screenshots on `file:` apps.

Agent steps now also read a local page the app itself opens outside its directory. The agent's `navigate` still opens only files inside it.
