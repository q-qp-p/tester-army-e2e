---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` reading an `<input type="submit">`, `type="button"`, or `type="reset"` as empty. Such an input now reads its `value`, the caption it shows, as `getByText` finds it and as Playwright's `toHaveText` reads it, so `expect(screen.getByRole('button')).toHaveText('Saving…')` passes after a form changes the caption.
