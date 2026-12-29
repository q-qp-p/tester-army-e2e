---
'@e2e-dev/electron': patch
---

Fix several Electron actions to behave like the web engine:

- `selectOption()` refuses an option marked `aria-disabled="true"` and a `<select>` with no box on screen.
- `setInputFiles([])` fires `input` and `change` on an input that has no files.
- `check()` and `uncheck()` on a hidden checkbox click a part of its label that is not a link.
- `selectOption({ label })` picks the first option whose label matches once white space is normalized, as on web, even when a later option matches exactly.
- `selectOption()` works through the label of a `<select>`, and `tap()` reaches an element styled `display: contents`.
- `pressSequentially()` and the agent's typing reach a focused select, button, link, checkbox, or range input.
