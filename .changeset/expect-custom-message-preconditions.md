---
'e2e': patch
---

Fix `expect(value, message)` dropping the custom message when a value matcher receives a value it cannot check, such as `toMatchObject` on `null` or `toHaveLength` on a number.
