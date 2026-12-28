---
'e2e': patch
---

Fix the commands `e2e` suggests in Bun projects, which ran the project's own `e2e` script when it had one. They now use `bunx e2e`.
