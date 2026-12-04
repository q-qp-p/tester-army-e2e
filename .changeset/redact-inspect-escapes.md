---
'e2e': patch
'@e2e-dev/core': patch
---

A secret is redacted as `console.log` prints it inside a value. A value with `'`, `"`, and a backtick together, or with a control character, appeared in output and reports unmasked when it was printed that way. [Secrets](https://e2e.com/docs/reference/security)
