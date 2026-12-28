---
'e2e': patch
---

Fix `e2e explore` leaving configured secret values in the report and progress output when a model echoes them into a step, finding, or assessment. They now show as `<secret:name>`.
