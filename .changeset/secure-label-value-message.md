---
'e2e': patch
'@e2e-dev/core': patch
---

Fix the `inputValue()` and `toHaveValue` failure messages on a node with no value, which said only that it is not a form control. They now also say the node may be the label of a secure field, such as a password input, whose value is withheld.
