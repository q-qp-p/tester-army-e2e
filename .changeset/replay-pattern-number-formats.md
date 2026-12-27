---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `pattern` replay checks failing on numbers with thousands separators. `{integer}` now matches `1,012`, and `{positive}` matches `1 234,56`, `1.234,56`, and `1,23,456.00`, so a cached step no longer goes stale when its number grows past 999.
