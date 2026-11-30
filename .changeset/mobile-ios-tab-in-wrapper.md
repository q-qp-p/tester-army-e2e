---
'@e2e-dev/mobile': patch
---

On iOS, a tab bar or segmented control button that XCTest nests in an `Other` wrapper reads as a `tab`, as it does without the wrapper. XCTest reports the app that way once a document picker has closed, so `getByRole('tab', 'Search')` stopped finding a tab bar item for the rest of the session and the tree showed it as a `button`.
