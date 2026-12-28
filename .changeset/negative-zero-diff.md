---
'e2e': patch
---

Fix `expect` failure messages printing `-0` as `0`, and `NaN` and `Infinity` as `null`. `expect([-0, 0]).toEqual([0, 0])` now fails with `expected [-0,0] to equal [0,0]`.
