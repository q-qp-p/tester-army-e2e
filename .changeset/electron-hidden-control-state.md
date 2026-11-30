---
'@e2e-dev/electron': patch
---

A control the page hides and draws another way (a checkbox under a styled label, a switch behind a custom track, a custom widget) reads with the state the web engine gives it: disabled through a disabled `<fieldset>` when both are in the document's tree (around the host of a shadow tree it is slotted into, too), a disabled `<optgroup>`, its own `aria-disabled`, or an `aria-disabled` ancestor for a role it applies to (a widget, a link, a table row), its slot's included; checked by its own state when it is indeterminate, and by `aria-checked` for a tree item or an option too; an option selected by its own state; and its value, for a roleless editor (a hidden one by its text) and an option. A checkbox is shown through its label only when that label is in the same tree and draws it.
