# @e2e-dev/bidi

An experimental browser engine for [`e2e`](https://www.npmjs.com/package/e2e)
that drives Chromium or Firefox over the W3C
[WebDriver BiDi](https://w3c.github.io/webdriver-bidi/) protocol, through the
same `@e2e-dev/core/engine` contract every other engine implements. Firefox
speaks BiDi itself. For Chromium, the engine runs the
[chromium-bidi](https://github.com/GoogleChromeLabs/chromium-bidi) mapper in a
child process over the browser's DevTools endpoint. It uses no chromedriver,
geckodriver, or Playwright.

> [!NOTE]
> **The BiDi engine is experimental.** It covers a subset of
> `@e2e-dev/web`'s `browser` fixture, and its options and behavior can change in
> any release, including a patch. Pin `@e2e-dev/bidi` to an exact version.

## Install

```bash
npm install --save-dev e2e @e2e-dev/bidi
```

The engine downloads a pinned Chrome for Testing or Firefox build, checked
against its SHA-256, the first time a run needs it. `executablePath` launches
another build instead.

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { bidi } from '@e2e-dev/bidi';

export default {
  targets: [
    { name: 'chromium', engine: bidi(), app: { url: 'http://localhost:3000' } },
    { name: 'firefox', engine: bidi({ browser: 'firefox' }), app: { url: 'http://localhost:3000' } },
  ],
} satisfies E2EConfig;
```

Import `test` from `@e2e-dev/bidi`. The docs page lists the options, what the
`browser` fixture covers, and what isn't supported yet:
[e2e.com/docs/bidi](https://e2e.com/docs/bidi).

## License

Apache-2.0
