---
'e2e': patch
---

Fix `toBeGreaterThan`, `toBeGreaterThanOrEqual`, `toBeLessThan`, and `toBeLessThanOrEqual` failing with "requires a number" when the value is a bigint, as in `expect(10n).toBeGreaterThan(5)`.
