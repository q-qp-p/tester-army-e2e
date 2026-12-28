# @e2e-dev/mobile

The mobile engine for [`e2e`](https://www.npmjs.com/package/e2e), built on
[agent-device](https://github.com/callstack/agent-device): iOS simulators,
Android emulators, and connected phones through the same `@e2e-dev/core/engine` contract the browser engine
implements. A test written against `screen`, `expect`, `app`, and `agent` runs
on a device target unchanged; neither `e2e` nor `@e2e-dev/core` imports this package.
To drive a device from a program without the test runner, import `mobile` from
`@e2e-dev/mobile/engine` with [`@e2e-dev/core`](https://www.npmjs.com/package/@e2e-dev/core).

## Install

Run `npx e2e init` and choose **Mobile (iOS/Android)** for a Settings
example with optional AI testing. Init defaults to iOS on macOS and Android
elsewhere; change the platform in `e2e.config.ts` when needed.
Or add the packages to an existing project:

```bash
npm install --save-dev e2e @e2e-dev/mobile
```

`agent-device` needs Xcode with an iOS simulator runtime, or the Android SDK
with an emulator. A phone needs Developer Mode and runner signing on iOS, or
USB debugging authorized on Android (see [Physical devices](https://e2e.com/docs/mobile#physical-devices)). Run `npx e2e doctor` to check the setup before
a run.

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile';
import { mobileTools } from '@e2e-dev/mobile/tools';
import { gateway } from 'ai';

const iphone = mobile({ platform: 'ios', app: { bundleId: 'Settings' } });
const pixel = mobile({ platform: 'android', app: { bundleId: 'com.android.settings' } });

export default {
  targets: [
    { name: 'iphone', engine: iphone },
    { name: 'pixel', engine: pixel },
  ],
  workers: 1,
  agents: {
    default: {
      model: gateway('openai/gpt-6-luna-fast'),
      tools: mobileTools(iphone, pixel),
    },
  },
} satisfies E2EConfig;
```

A test written against `agent`, `app`, `screen`, and `context` runs on both
targets unchanged. Only a check that names a platform label (`General` on iOS,
`Network & internet` on Android) needs `platforms: ['ios']` or
`platforms: ['android']` on the test.

`mobile({ app })` takes the app under test, with `bundleId` or `appPath`:

| Key | Meaning |
| --- | --- |
| `bundleId` | Bundle id, package, or display name `app.open()` and `screen.navigate()` launch fresh. `context.storage.clear()` closes the app on empty data. |
| `appPath` | An iOS `.app` bundle or Android `.apk`, resolved against the project root. The engine does not install it: the suite calls `app.install()` (with no path, this build) once per device, unless a device provider already installed it. Without `bundleId`, the installed bundle id or package is the app a test launches. |
| `launchArguments` | Arguments every fresh launch of the pinned app carries (`app.open()`, the first `screen.navigate()`): the process arguments on iOS, `am start` arguments on Android. The warm-up passes none. |
| `permissions` | Permissions the pinned app holds on every fresh launch, `{ camera: 'grant', location: 'deny', notifications: 'reset' }`, set before the app starts and put back after `context.storage.clear()` reset them. |

`app.linkBase` is the base a path given to `screen.navigate()` joins: a
universal or App Link base, or a custom scheme such as `shopapp://`. By
default, `bundleId` (or `appPath` from the project root) names the app for
recordings and saved sessions. Set the target's `appIdentity` when that name
changes between runs, such as with a versioned file name.

`mobile()` options:

| Option | Meaning |
| --- | --- |
| `platform` | `'ios'` or `'android'`. |
| `device` | Simulator or emulator name or UDID, or a paired iPhone or iPad's name or a connected Android phone's name. A list is a pool: at most one worker per entry. `E2E_DEVICE` in the environment (`e2e run --device`) names one local device in its place. Omitted, every booted device of the platform is the pool, as many as the run has slots, a reachable paired iPhone or iPad included; with none booted, agent-device boots one (on iOS an iPhone over an iPad over an Apple TV, on Android a phone or tablet over a TV, then the newest OS, then name order). |
| `session` | agent-device session name prefix, `e2e` by default: worker `n` drives its device under `<session>-h<host>-p<pid>-<run id>-t<target hash>-<n>`, so every run and every `launch()` program drives sessions of its own. When an agent-device session of that exact name or address is already open on the target's platform (or named in `AGENT_DEVICE_SESSION`), a local target attaches to it instead: one worker on its device, nothing booted or closed, and `app.close()` refused. See [`session`](https://e2e.com/docs/reference/mobile#session). |
| `snapshot` | `'full'` (default, includes static text) or `'interactive'` (actionable nodes only). |
| `coordinates` | Android only, `'dp'` (default) or `'px'`. `'dp'` uses density-independent pixels for element boxes, `screen.viewport()`, screenshot clips, points, `context.unstable_raw`, and `unstable_deviceSession()`, matching iOS points (needs agent-device 0.21.47 or newer). `'px'` keeps the same surfaces in physical pixels for devices without display density (such as Revyl Android), older daemons, or existing suites. Passing `coordinates` on iOS fails to type-check and throws `INVALID_CONFIG`. |
| `settle` | Milliseconds the UI must hold still after an agent action before the agent observes again, default `150`; `false` skips the wait. A test's steps do not settle, except `screen.back()`; `expect` verifies their outcome. |
| `transition` | Milliseconds a test step may wait after the last action for the screen to finish changing before acting on a control, default `500`. Set `0` to turn off transition waits. See the [`transition` reference](https://e2e.com/docs/reference/mobile#transition) for when steps wait or act at once. |
| `videoTouches` | For recordings the mobile engine makes (not a device provider's own recording), whether the video draws agent-device's touch indicator where a test tapped, default `false`. `true` draws it while every recorded attempt's video stops, which counts against `cleanupTimeout`. |

Every optional `mobile()` value also accepts `undefined`, so a config passes
`device: process.env.E2E_DEVICE` straight through, with no conditional
spread.

## What the engine declares

- **Observation**: the accessibility tree, projected onto the role vocabulary
  (iOS `Button` becomes `button`, `TextField` becomes `textbox`, `Cell` becomes
  `listitem`; Android `android.widget.TextView` becomes `text`, `EditText`
  becomes `textbox`, `Switch` becomes `switch`), with rects, a viewport, and
  pixels on request. Element identifiers
  (`ABOUT`, `android:id/title`) are the node's `testId`, what `getByTestId`
  matches.
- **Actions**: tap, double tap, long press, fill, clear, check/uncheck (when
  the tree exposes the checked state, as switches do on both platforms),
  focus on editable fields, `Enter`, single-character keys, and `Backspace` on an
  enabled, editable text field (not on an Android device from BrowserStack,
  TestMu AI, or Revyl, or on Revyl iOS), swipe within a node, drag.
  `selectOption`, `setInputFiles`, `secondaryTap`,
  `modifiers` on `tap` or `doubleTap`, focus on a control, and other keys fail with
  `UNSUPPORTED_CAPABILITY`.
- **Location**: every `screen` query, plus agent-device selectors through
  `screen.locator('role=navigation-bar id=General')`.
- **Viewport swipe**, `screen.back()`, `app.open({ restart: true })`, `context.storage.clear()`,
  screenshots under the attempt artifact directory, and `storage` for local
  simulators, emulators, and `DeviceProvider`s implementing `storage`
  (`test.setup` / `session.save()` / `{ session }` and `@e2e-dev/core`
  `context.storage.get()` / `launch(engine, { app, storage })`). Hosted providers without `storage`,
  physical iOS devices, non-macOS iOS hosts, and remote daemons omit `storage`.

## Replay cache

Each cached `agent.act` step anchors on the app and screen title:
`app / <screen title>` for the app under test (regardless of bundle id) and
`<bundle id> / <screen title>` for other apps, such as
`com.apple.Preferences / General`. iOS uses the navigation bar title, and
Android uses the toolbar title. A step recorded on `app / General` replays
only when your app is back on General, and a flow using only tap, type, and
scroll replays with zero model calls. Pass `app.bundleId`, so every test
launches the app fresh and steps start on the same screen, and
prefer the grammar over the `open_app` tool inside a step: a tool call is a
replay gap.

## Device methods on `context`

Import `test` from this package to get typed device methods on `context`.
The runner records each call as a `context.<method>` step. Read the device
ID, name and session through `context.metadata`. Use `app` for installation
and lifecycle, and `screen` for navigation, selectors and the keyboard.

The `launch` fixture opens another context on a free device in the target's
pool. To choose a specific local device, use
`launch({ name: 'second', overrides: { device: 'iPhone 17 Pro' } })`.
The launch fails with `UNSUPPORTED_CAPABILITY` if the device is already in
use, reserved for another worker, or the target uses a cloud provider.

```ts
import { test } from '@e2e-dev/mobile';
import { expect } from 'e2e';

test('shows the version in dark mode', async ({ app, agent, context, screen }) => {
  await context.setAppearance('dark');
  await app.open();
  await agent.act('go to General, then About');
  await expect(screen.getByRole('button', /^iOS Version/)).toBeVisible();
  await expect(screen.locator('role=navigation-bar id=About')).toBeVisible();
});
```

Methods: `setNetwork`, `setAirplaneMode`, `setPermission`, `setLocation`,
`clearLocation`, `setAppearance`, `setLocale`, `setOrientation`, `fold`,
`setBiometrics`, `enrollBiometrics`, `clearKeychain`,
`foregroundApp`, `home`, `pressRemote`, `pressButton`, `shake`, `lock`,
`unlock`, `isLocked`, `alert`, `clipboard`, and `setClipboard`. `app` has
`open`, `close`, `install`, `uninstall`, and `isInstalled`. Back, the
keyboard, and agent-device selectors are on `screen`: `screen.back()`,
`screen.keyboard.type()` and `screen.keyboard.press()` for the focused
field, `screen.keyboard.dismiss()`, `screen.keyboard.isShown()`, and
`screen.locator(selector)`.

`context.unstable_raw` is the raw driver session, for what the methods do not
cover. Its `client` calls are not steps: the report and trace leave them out,
the cache does not replay them, their arguments reach the driver unredacted,
and nothing waits for the screen to settle. Reading it after the worker
disposes the session throws `INVALID_STATE`. It can change in any release
([reference](https://e2e.com/docs/reference/mobile#unstable_raw)).

`setNetwork('offline')` and `setAirplaneMode(true)` are Android only. An iOS
simulator shares the Mac's network, and simctl can only change its status
bar, so on iOS both fail with `UNSUPPORTED_CAPABILITY`; going back online
does nothing there, so a shared cleanup hook passes. On Android,
`setNetwork('offline')` turns off Wi-Fi alone, so the app can stay online
over cellular; `setAirplaneMode(true)` (Android 11 or later) takes it
offline.

`app.install(appPath, { app, reinstall })` puts a build on the device from a
test, for upgrade and fresh-install paths the engine's `app.appPath` cannot
express.
A plain install replaces the binary and keeps its data. With `reinstall: true`,
the engine removes `app` first, defaulting to the pinned app. The result
includes the bundle ID or package reported by the device, or the supplied
`app` if the device reports no ID. If neither exists it fails with
`ENGINE_FAILURE`. Use `app.open({ app })` to open an app by ID and
`screen.navigate(url)` for a link. `app.close()` terminates only the pinned
app that this context launched, even if another app is in front.

## Agent tools

`@e2e-dev/mobile/tools` exports `mobileTools(...engines)`: `open_app`
and `alert` (accept or dismiss a system alert). A swipe between two points is
the agent's built-in `swipe_at`. It takes at least one engine. Pass every device engine the
config declares: tool names are fixed, so two packs cannot be merged, and the
pack dispatches each call to the engine with a context open in the worker. Tools are
scoped to the platforms of those engines, so a suite that mixes web and device
targets can hand the pack to one agents entry's `tools`.

## Custom tools with a raw driver session

`unstable_deviceSession(...engines)` from `@e2e-dev/mobile/tools` gives a
custom tool the open context's raw driver session, for capabilities e2e
does not wrap yet. Its client is bound to the engine's daemon, lease, and
session. The client is typed as `DeviceSessionClient`, exported from `@e2e-dev/mobile`.
This API can change in any release, like `context.unstable_raw`
([reference](https://e2e.com/docs/reference/mobile#unstable_devicesession)).

## Secrets

`type_secret` and `screen.getByLabel(...).fill(secret)` fill declared secrets
on a device: a credential's password into a secure field, a `secrets` entry
into any editable input. The model never sees the value in text. Screenshots aren't
masked, so they show whatever the app shows.

## Documentation

Full documentation lives at [e2e.com/docs](https://e2e.com/docs).
