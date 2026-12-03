---
'@e2e-dev/core': patch
---

Fix secret redaction of output the runner streams (what a test or config prints, and `e2e mcp`'s output) passing part or all of a secret through when the output already held a `<secret:name>` marker and a secret value starting with `>` matched across its end. Streamed output now redacts these cases, and markers whose secret name holds a space, `<`, `>`, a line break, or other characters outside letters, digits, `_`, `.`, and `-`, the same way whole-text redaction does.
