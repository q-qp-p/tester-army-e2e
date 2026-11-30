---
'@e2e-dev/desktop': patch
---

An expanded row of an outline (`NSOutlineView`) now reads as expanded, so `getByRole('treeitem', { expanded: true })` finds it. AppKit says so through the row's `AXDisclosing`, which the driver did not read.
