---
'e2e': patch
---

The numeric flags of `e2e run`, `e2e mcp`, and `e2e explore` take decimal digits only. An empty value, such as `--retries "$RETRIES"` with the variable unset, used to read as 0 and turn retries off without a word; it is now a usage error, exit 2, as an empty `--tag` is. `0x1` and `1e3` are refused the same way.
