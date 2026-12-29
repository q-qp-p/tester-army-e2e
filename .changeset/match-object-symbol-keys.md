---
'e2e': patch
---

Fix `expect(value).toMatchObject()` passing whatever the symbol-keyed properties of the expected object hold. Symbol keys such as a Sequelize `Op.or` must now be present and match, as string keys do.
