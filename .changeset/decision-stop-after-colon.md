---
'@e2e-dev/decision': patch
---

Fix `decisionExecutor()` dropping the final full stop of a value that follows a full-width colon, as in `在备注中输入：Done.`.
