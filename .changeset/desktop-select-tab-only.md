---
'@e2e-dev/desktop': patch
---

`selectOption` on a tab view now chooses among its tabs only. Before, it also looked at the active tab's content, so a label that matched a control inside the tab pressed that control and reported success, and a text there that matched a tab's label made the tab ambiguous.
