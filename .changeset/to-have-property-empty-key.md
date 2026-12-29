---
'e2e': patch
---

Fix `toHaveProperty` rejecting an array path that holds an empty string key, such as `['packages', '', 'name']` for a `package-lock.json`. A dotted path still rejects empty segments.
