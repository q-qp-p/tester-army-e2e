# @e2e-dev/electron

The Electron engine for [`e2e`](https://www.npmjs.com/package/e2e): an
Electron app's windows, read by the reader the web engines share and driven
with trusted input over the DevTools protocol, through the same
`@e2e-dev/core/engine` contract the browser, mobile, and desktop engines
implement. A test written against `screen`, `expect`, `app`, and `agent` runs
on an Electron target unchanged.

> [!NOTE]
> **Electron support is experimental.** The `electron()` options, the members
> it adds to `context`, and how the engine behaves can change in any release, including a
> patch, until it's stable. Pin `@e2e-dev/electron` to an exact version in
> `package.json`, with no `^`, and read the
> [release notes](https://github.com/e2e-inc/e2e/releases) before you upgrade.

It is also the reference for an engine built outside this repository, which
needs only `@e2e-dev/core/engine`. This one speaks the DevTools protocol
itself, with no automation library and never another engine.
Its page reader, `@e2e-dev/dom`, is internal to the first-party engines:
an outside engine should not depend on it.

## Install

```bash
npm install --save-dev e2e @e2e-dev/electron electron
```

The engine starts the `electron` package installed in the project, and
downloads its binary one time per run when it is missing. Run
`npx e2e doctor` to check.

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { electron } from '@e2e-dev/electron';

export default {
  targets: [{ name: 'electron', engine: electron({ app: { appPath: '.' } }) }],
} satisfies E2EConfig;
```

`app.appPath` is the app's directory or main script, and `app.launchArguments`
are the switches every launch gets, the app's own and Chromium's. For a packaged app, pass
`electron({ executablePath })` and leave out `appPath`.

```ts title="tests/sign-in.e2e.ts"
import { test } from '@e2e-dev/electron';
import { credentials, expect } from 'e2e';

test('signs in', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('textbox', 'Username').fill('ada');
  await screen.getByRole('textbox', 'Password').fill(credentials.user('ada').password);
  await screen.getByRole('button', 'Sign in').tap();
  await expect(screen.getByTestId('status')).toContainText('Signed in');
});
```

## How it works

- **Launch.** `app.open()` waits for the first window to load. Each context
  gets its own app process and an empty `app.userDataDir`, even when several
  contexts share one prepared engine. Both `app.open({ restart: true })` and
  `app.close()` preserve that directory.
- **Read.** One in-page read of the window's document by `@e2e-dev/dom`,
  the reader `web()` uses, so a window has the roles and names a web page has.
- **Act.** Trusted mouse and keyboard input, once the node is enabled, on
  screen, and topmost at its point.
- **Windows.** `screen` stays on the first window. Use `context.screens()`
  to list windows or `context.waitForScreen()` to wait for one. Each screen
  has its own `keyboard`, `mouse`, `locator()`, and `evaluate()`.
  `expect(screen)` checks the window's URL or title. Use `expect(locator)`
  to check an element's class.
- **App and context.** Use `app.evaluate()` for the main process and
  `app.menu` for the macOS menu bar. Handle dialogs and downloads with
  `context.onDialog()` and `context.waitForDownload()`.
- **Video.** The shown window's screencast, encoded to one `.webm` by ffmpeg,
  which the engine downloads on the first recording when the machine has none.
- **Secrets.** Password fields report no value, and screenshots show them as
  the app draws them.

## Limits

Not on Electron, because the platform has no such thing:

| What | Instead |
| --- | --- |
| `prompt()` | Electron does not implement it. Build the prompt in the page |
| Headless mode | On Linux CI, run under a virtual display such as `xvfb-run` |
| Menu accelerators from key presses sent to the page | On macOS, `screen.keyboard.press(key, { native: true })` or `app.menu.click`; elsewhere, call the menu item from `app.evaluate` |

Not supported yet:

| What | Until then |
| --- | --- |
| Content inside an `iframe` or `webview` | A `webview` guest is listed as a window: `context.waitForScreen()` |
| Routes and cookies | `session.defaultSession` in `app.evaluate` |
| Session save and restore | |

[The Electron guide](https://e2e.com/docs/electron) lists every difference
from the web.

## License

Apache-2.0
