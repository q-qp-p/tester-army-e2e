---
'@e2e-dev/mobile': patch
---

Find a SwiftUI `Menu` with `getByRole('button')` on iOS, and press the button inside it on a tap, so a menu in a `List` row opens.

On iOS 26, some menus still refuse the tap. In a list row, that tap used to pass and leave the menu closed. It now fails with `ACTION_FAILED`.
