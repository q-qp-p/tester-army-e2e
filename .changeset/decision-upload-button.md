---
'@e2e-dev/decision': patch
---

Fix `decisionExecutor` never offering `upload` on an upload button that opens a file chooser for a hidden file input, so the step ended blocked with no file attached.
