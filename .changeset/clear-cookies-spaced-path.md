---
'@e2e-dev/web': patch
---

Fix `context.clearCookies({ name, domain, path })` leaving a matching cookie in Chromium when its path has a space or another character that URLs escape.
