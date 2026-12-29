---
'@e2e-dev/electron': patch
---

Fix `e2e doctor` reporting that a run can start when `electron({ cwd })` names a directory that does not exist. It now fails with the same problem `e2e run` reports.
