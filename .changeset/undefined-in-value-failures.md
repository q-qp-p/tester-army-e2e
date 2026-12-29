---
'e2e': patch
---

Fix `expect` failure messages dropping `undefined` properties and showing `undefined` array items as `null`. `expect({ id: undefined }).toMatchObject({ id: null })` now fails with `expected {"id":"[undefined]"} to match object {"id":null}`.
