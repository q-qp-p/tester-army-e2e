---
'e2e': patch
'@e2e-dev/core': patch
---

A test or a `describe` picks the targets it runs on by name with the new `targets` option, as in `test('two users', { targets: ['chromium'] }, ...)`. Other targets leave the test out, reported unselected with the new skip cause `target-unavailable`. `platforms` can't tell two targets on one platform apart, such as two browsers, two viewports, or two builds of one app. A name that the config doesn't declare is a `COLLECTION_ERROR`.
