# @e2e-dev/desktop

The desktop engine for [`e2e`](https://www.npmjs.com/package/e2e): native
macOS and Windows apps, read and driven through the accessibility tree (UI
Automation on Windows) by a Rust driver
loaded into the test process (NAPI-RS), through the same
`@e2e-dev/core/engine` contract the browser and mobile engines implement. A
test written against `screen`, `expect`, `app`, and `agent` runs on a desktop
target unchanged.

> [!NOTE]
> **Desktop support is experimental.** The engine API and behavior
> can change in any release, including a
> patch, until it's stable. Pin `@e2e-dev/desktop` to an exact version in
> `package.json`, with no `^`, and read the
> [release notes](https://github.com/e2e-inc/e2e/releases) before you upgrade.

The engine runs on macOS 13 or later, and on Windows 10 or later on x64. Its
platform label is the OS the config loads on, `macos` or `windows`. A config
with a desktop target still loads elsewhere, and its other targets run there when you pick them
with `--target`. A run that includes the desktop target stops with
`UNSUPPORTED_CAPABILITY` before any test starts.

## Install

```bash
npm install --save-dev e2e @e2e-dev/desktop
```

npm installs the driver built for your machine with it
(`@e2e-dev/desktop-darwin-arm64`, `@e2e-dev/desktop-darwin-x64`, or
`@e2e-dev/desktop-win32-x64`); no Rust toolchain is needed.

On macOS, the app that starts e2e (your terminal, IDE, or CI agent) needs
Accessibility permission, and Screen Recording for screenshots, in System
Settings > Privacy & Security. Windows asks for no permission, but e2e must
run in a signed-in desktop session. Run `npx e2e doctor` to check.

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { desktop } from '@e2e-dev/desktop';

export default {
  targets: [{ name: 'mac', engine: desktop({ app: { appPath: 'build/MyApp.app' } }) }],
  credentials: {
    ada: { username: 'ada', password: process.env.ADA_PASSWORD ?? '' },
  },
} satisfies E2EConfig;
```

On Windows, `app.appPath` names an `.exe`. `app.bundleId` names an installed
app instead (`'com.apple.calculator'` or an app name on macOS, an executable
name such as `'mspaint'` on Windows), and `app.launchArguments` are passed to
every launch.

```ts title="tests/sign-in.e2e.ts"
import { test } from '@e2e-dev/desktop';
import { credentials, expect } from 'e2e';

test('signs in', async ({ app, screen }) => {
  await app.open();
  const ada = credentials.user('ada');
  await screen.getByRole('textbox', 'Username').fill(ada.username);
  await screen.getByRole('textbox', 'Password').fill(ada.password);
  await screen.getByRole('button', 'Sign in').tap();
  await expect(screen.getByTestId('status')).toContainText('Signed in');
});
```

## How it works

- `screen` stays on the first window. Use `context.screens()` to list
  windows or `context.waitForScreen()` to wait for one, then send keys with
  that screen's `keyboard`. The native driver version is in
  `context.metadata.driverVersion`.
- `app.open()` starts the app in the background (in the foreground with
  `e2e run --headed` or `desktop({ physicalInput: true })`). It leaves a
  running app alone. Use `app.open({ restart: true })` to relaunch it or
  `app.close()` to quit. A copy you opened yourself is never read,
  driven, or quit; an app that runs one copy at a time hands the launch to
  it, so the launch fails and names that copy. Every test ends with the app
  quit.
- The app gets only a few variables of the run's environment (on macOS
  `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `TMPDIR`, `LANG`, `LC_*`, and
  `__CF_USER_TEXT_ENCODING`; on Windows the system's folders, such as
  `SystemRoot`, `TEMP`, and `PATH`), and `E2E_DESKTOP_LAUNCH`, the token the
  engine finds its copy by. An app whose
  environment macOS hides (its own apps, Mac App Store apps, and
  builds signed with `restrict`) gets the token as its last argument too,
  `-E2EDesktopLaunch=<token>`.
- An observation is one snapshot of the app's window. Roles map
  onto the ARIA names other engines use (`textbox`, `checkbox`, `combobox`,
  `button`); the developer id (`AXIdentifier` on macOS, `AutomationId` on
  Windows) is the node's test id, so `getByTestId` finds it.
- Actions go through the accessibility API, and keys and typing into the
  app's own event queue (its window's message queue on Windows), so they
  leave your pointer, focus, and typing alone. On Windows, some actions can
  still bring the app forward, as in WPF and WinUI apps and in an app that
  runs as administrator. A shortcut with a modifier, other than Shift with a letter, fails as
  unsupported there unless `physicalInput` is on.
  `desktop({ physicalInput: true })` brings the app forward and allows physical
  input: `doubleTap`, `hover`, point-addressed taps, and keys through the
  real keyboard.
- A fill passes its text to the driver in the test process, and the driver
  hands it to the app under test through the accessibility API; no helper
  process sees it. A secure field reports no value, and screenshots show it as
  the app draws it.
- On macOS, an app's status items in the menu bar are read with its window,
  and an app with no Dock icon opens on them alone.
- Not supported yet: the app's own menus (File, Edit), and web content (a browser window, an
  Electron app, a web view).
- The engine limits each target to one runtime. The runner schedules one worker per
  desktop target, and each runtime opens one context at a time. Different
  targets can run together. If they use `physicalInput: true`, set
  `workers: 1` so they take turns using the pointer and keyboard.

## Building the driver

In a checkout, `pnpm --filter @e2e-dev/desktop build:native` builds the
driver (`crates/e2e-desktop-napi`, a Rust crate in the repository's Cargo
workspace) with `cargo` for this machine into this package's directory, and
the engine loads it from there. It needs a Rust toolchain from
[rustup](https://rustup.rs), on Windows the MSVC build tools, and the
workspace installed (`pnpm install`).

## License

Apache-2.0
