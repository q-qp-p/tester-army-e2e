---
'@e2e-dev/dom': patch
---

Fix `screen.waitForURL`, `context.route`, `waitForResponse`, and `waitForRequest` missing URLs on Chromium when a glob or an exact URL string has a `|` in its path. Chromium reports that `|` as `%7C`, and a `|` written as itself now matches both spellings.
