---
'@e2e-dev/web': patch
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
---

`browser.locator(selector, { within })` runs a CSS or XPath selector inside another locator, as Playwright's `within.locator(selector)` does: `browser.locator('td.price', { within: row })`. `within` is any locator from `screen` or `browser` and keeps its frame. Engines get the parts: a `selector` expression takes an optional `scope`, `resolveExpression` and the mobile engine answer it over the scope's descendants, `expressionSelectors` lists the scope's selectors, and a fixture reads a test's locator with `context.expressionOf(api, locator)`. A second argument to `browser.locator` that is not an options object now throws `INVALID_LOCATOR`, so `['td', '.price'].map(browser.locator)`, which passes the index, needs `map((selector) => browser.locator(selector))`. A frame's `locator()` now throws `INVALID_LOCATOR` for any second argument instead of dropping a `within`. `@e2e-dev/web` now needs `@e2e-dev/core` and `e2e` 0.27.0 or newer. [locator](https://e2e.com/docs/reference/web#locator)
