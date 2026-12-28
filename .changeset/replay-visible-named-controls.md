---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `agent.act` refusing a `visible` replay check on a dialog or a control whose accessible name is not its text, such as a dialog with `aria-label="Settings"` or an icon button with `aria-label="Remove item"`. Such a step now caches instead of running the model on every run.
