---
'@e2e-dev/electron': patch
---

`dragTo` drops on its target when the target is not next to the source. Before, an HTML drag to a target further away started but never dropped, and the step still passed.
