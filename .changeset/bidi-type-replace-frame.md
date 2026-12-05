---
'@e2e-dev/bidi': patch
---

An agent's `typeText` with `replace` on a `bidi()` target now clears a field inside an iframe before it types. Before, the new text was added after the old.
