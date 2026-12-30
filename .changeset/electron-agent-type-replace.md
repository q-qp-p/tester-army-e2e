---
'@e2e-dev/electron': patch
---

Fix the agent's `type` tool with `replace: true` adding to the field's text when the app handles Ctrl+A or Cmd+A itself. The field now holds only the new text, as on the web.
