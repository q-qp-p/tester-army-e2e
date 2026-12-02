---
'@e2e-dev/web': patch
---

The web engine no longer reads a `<noscript>` element's content into a name or label text. With scripts on, that content is raw markup the page never shows, so a link wrapping a lazy-loaded image read as `<img src="shoe.jpg" alt="Running shoe">Running shoe`: `getByRole('link', { name: 'Running shoe' })` found it and `toHaveAccessibleName('Running shoe')` then failed, and `getByLabel` missed a label holding a `<noscript>`. Names now match Chrome's accessibility tree and Playwright's `getByRole` and `getByLabel`.
