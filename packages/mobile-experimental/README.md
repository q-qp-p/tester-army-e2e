# @e2e-dev/mobile-experimental

An experimental mobile engine for [`e2e`](https://www.npmjs.com/package/e2e).
It drives iOS simulators, iPhones and iPads, Android emulators, and Android
phones through a Rust driver loaded into the test process, with no daemon.

It has the same API as [`@e2e-dev/mobile`](https://www.npmjs.com/package/@e2e-dev/mobile),
so a test written against `screen`, `expect`, `app`, `agent`, and `context`
runs on either one.

> [!WARNING]
> **This package is experimental.** Its API and behavior can change in any
> release, including a patch. Use `@e2e-dev/mobile` for production suites, and
> pin this package to an exact version.

## Set up

```bash
npm install --save-dev --save-exact e2e @e2e-dev/mobile-experimental
```

npm installs the native driver for your machine with it. There are builds for
macOS (arm64 and x64), Linux x64 with glibc 2.28 or later, and Windows x64. No
Rust toolchain is needed.

If you build from a checkout, rebuild the native driver after switching
revisions. The JavaScript package loads a local build before the installed driver.

- **iOS** needs a Mac with Xcode, and a simulator runtime or a paired iPhone
  or iPad.
- **Android** needs the Android SDK, on any of the three systems, and a device
  on Android 9 (API 28) or later. [apksim](#android-apps-without-an-emulator-apksim)
  needs the Android CLI instead.

Pick the engine in the config:

```ts title="e2e.config.ts"
import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile-experimental';

export default {
  targets: [
    { name: 'iphone', engine: mobile({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } }) },
    { name: 'pixel', engine: mobile({ platform: 'android', app: { bundleId: 'com.android.settings' } }) },
  ],
} satisfies E2EConfig;
```

`npx e2e doctor` checks the setup before a run.

### iPhones and iPads

A physical iPhone or iPad runs signed code only, so the engine signs its runner
with your Apple Development certificate. There is nothing to add to
`e2e.config.ts`: the engine finds the team in your keychain. If you have
certificates of several teams, it takes the one whose provisioning profile fits
the phone best, and otherwise the one with the newest certificate.

Without a certificate, sign in under Accounts in Xcode's settings and create one
under Manage Certificates.

These environment variables override what the engine finds. Simulators ignore
them.

| Variable | What it does |
| --- | --- |
| `E2E_IOS_TEAM_ID` | The team that signs: 10 capital letters and digits, under Membership details at developer.apple.com/account |
| `E2E_IOS_BUNDLE_PREFIX` | Start of the runner's bundle ids. Default: `dev.e2e.` and the team id in lowercase |
| `E2E_IOS_ALLOW_PROVISIONING_UPDATES` | `1` or `true` lets Xcode register the phone and create provisioning profiles in the team's account. Off by default |

### iOS locators

The tabs at the top of an iPad are `tab`s in locators, as the ones at the bottom
of an iPhone are. UIKit gives them no test id, so find them by name:
`screen.getByRole('tab', 'Library')`.

A SwiftUI `Menu` is a `button` in locators. Tapping a menu in a `List` presses
its trigger inside the row.

### Typing on a simulator during a run

A session disconnects the simulator's hardware keyboard. To type in that
simulator yourself afterwards, turn on I/O > Keyboard > Connect Hardware
Keyboard in the Simulator menu.

iOS 26 and earlier ignore Shift without that keyboard. A fill needs Shift for
capitals, for symbols such as `@`, and to replace what a field holds. The engine
attaches the keyboard for such a fill, so the software keyboard leaves and comes
back, which takes about a second. If the app moves the focus meanwhile, the fill
fails and types nothing.

### Settings a session leaves on a simulator

A session turns on two accessibility settings, `ApplicationAccessibilityEnabled`
and `AutomationEnabled` in `com.apple.Accessibility`, and leaves them on. Xcode's
own UI tests set the second one too. Without it, the switches in Apple's Settings
have no name and no state. An app that was open before picks it up when it starts
again.

### Keyboards on a simulator

Text is typed with the keys of a US keyboard. During a session, each keyboard
under Settings > General > Keyboard gets the US hardware layout, also after
`setLocale`. The keyboard on the screen stays the one of the language. Japanese,
Chinese, Korean, Vietnamese, and Thai keyboards change what is typed whatever
the layout, so a session shows the English one instead.

Closing the session puts the keyboards back. A run that was killed leaves the US
layout on.

On iOS, a coordinate tap, double tap, or long press is refused if the software
keyboard or its dock covers the point, or if the engine cannot place the
keyboard. Call `screen.keyboard.dismiss()`, then read the screen again before
tapping the underlying control.

### Names of Android controls

A button, tab, checkbox, or another control with no label of its own is named
by the text and descriptions inside it, joined with `, ` as on iOS. Controls and
fields nested in it are left out. So `getByRole('button', 'Save')` finds a
Jetpack Compose `Button` that holds `Text("Save")`.

Android describes a Compose tab or switch, and some React Native roles, in the
language of the device. The engine knows the English descriptions only. In
another language a Compose tab or switch is a `group` that takes no name from
its content, so find it by test ID or text there.

### Android app launch

Unlock the Android device before opening an app or deep link. The engine
reports a locked screen before launching or restarting the app.

An emulator that the engine boots leaves its lock screen by itself, unless the
lock has a PIN, pattern, or password.

### Swipes on a simulator and on Android

A swipe of 800 ms, the default for scrolling, takes 400 ms there. It ends just
as slowly, so the content stops where it would have. This is timing only and
changes no setting.

### Android apps without an emulator (apksim)

`apksim`, part of Google's [Android CLI](https://developer.android.com/tools/agents/android-cli),
runs an APK as a process on macOS or Linux. Name an instance to use it:

```ts
mobile({
  platform: 'android',
  device: 'apksim:demo',
  app: { bundleId: 'com.example.app', appPath: './app-debug.apk' },
});
```

Download it once with `ANDROID_CLI_APKSIM=1 android apksim -- instances`. The
first install creates the instance, and each instance has its own apps and runs
one at a time.

> [!WARNING]
> The app runs as you, with no sandbox: it can read and write your files. Run
> only APKs you trust. The engine never picks an instance by itself, so set
> `device`, `E2E_DEVICE`, or `--device`.

The app does not inherit the runner's environment, so API keys and CI tokens
there are not passed to it. It gets `HOME`, `PATH`, the user, temp, and locale
variables, `JAVA_HOME`, the Android SDK paths, and names that start with `XDG_`
or `DROIDSIM_`.

What to expect:

- Jetpack Compose and classic views work, with test tags and resource ids.
  React Native has no `testID` here. A WebView shows up as one element with
  nothing in it.
- An app whose activity extends `AppCompatActivity`, as a React Native one does,
  often crashes as it starts. Start it again, or use an Android emulator. An
  activity that extends `ComponentActivity` starts every time.
- apksim says less of a screen than Android does. It leaves out headings, hints,
  and the value of a slider. For classic views it also leaves out the `tab` role
  and what is checked or selected, so `check()` is refused and `toBeChecked()`
  fails. **`isChecked()` is `false` and `toBeChecked({ checked: false })` passes
  even when the box is checked.** Tap the control, and assert on what the app
  shows after it.
- A field's text is held back, as a password's is, until the field had the
  focus. apksim does not say which fields are passwords before that.
- `sensitive` input is refused with `UNSUPPORTED_CAPABILITY`. If an app crashes,
  apksim writes the text that was typed to
  `~/.apksim/run/<instance>/last_crash.txt`, and
  [SECURITY.md](https://github.com/e2e-inc/e2e/blob/main/SECURITY.md) keeps
  secrets out of logs. Use an Android emulator for passwords and other secrets.
- A fill into a password field counts as sensitive too, and so does one into a
  field whose text is still held back. If that field is no password, tap it,
  then retry until the driver knows its type:
  `await expect(() => field.fill('Ada')).toPass()`.
- An instance directory that other users can write in is refused. Run
  `chmod go-w` on it.
- The session ends the app it started when it closes.
- There is no home screen, lock, biometrics, clipboard, Wi-Fi or airplane mode,
  locale, video, or saved app state. Every permission is granted, and none can
  be denied.

## Move from `@e2e-dev/mobile`

Change every import, including `@e2e-dev/mobile/tools`: device tools take only
engines from their own package. `mobile()` takes the same options for local
devices, and the [mobile reference](https://e2e.com/docs/reference/mobile)
covers them. These parts differ:

- **Hosted devices:** `device` names local devices only. Device providers and
  the `/lease` entry stay in `@e2e-dev/mobile`.
- **Open sessions:** a run always opens a session of its own.
  `AGENT_DEVICE_SESSION`, a `session` that names an open one, and the other
  `AGENT_DEVICE_*` variables do nothing. For a physical iPhone, use the
  [`E2E_IOS_*` variables](#iphones-and-ipads).
- **Devices of a run:** a run holds its devices until it ends, also between
  tests. A second run by the same user takes other devices, or fails when none is
  free. Runs of `@e2e-dev/mobile` do not see this, so give the two engines
  different devices.
- **Raw driver:** `context.unstable_raw` and `unstable_deviceSession()` hold a
  `driver` in place of `client`. Its operations answer `{ ok: true, value }` or
  `{ ok: false, error }`. There is no `selection`, and the driver has no command
  for the system text size or animations.
- **Links into a closed app:** `screen.navigate()` starts the app with the link
  itself, so the app builds the screens behind the linked one. An iOS simulator
  does this for a custom scheme the app declares, when the target has no launch
  arguments. Otherwise, and on a physical iPhone, the app starts first and then
  gets the link.
- **Crashed apps on Android:** `app.open()` and `screen.navigate()` restart an app
  that shows its crash dialog, with the target's launch arguments and
  permissions.
- **Keyboard on Android:** the device's own keyboard stays in use and covers the
  lower part of the screen after a fill. `@e2e-dev/mobile` types with one that
  shows nothing. Call `screen.keyboard.dismiss()` before you tap something under
  the keyboard.
- **Names on Android:** a control with no label [takes its name from its
  content](#names-of-android-controls), and the tabs and switches of Jetpack
  Compose have the `tab` and `switch` roles on a device set to English.
- **Off-screen elements on Android:** the tree also lists elements that are
  scrolled out of view, as hidden ones. An action on a locator that matches one
  of them and one on the screen fails with `LOCATOR_AMBIGUOUS`. Add
  `{ visible: true }` to the locator to take the one on the screen.
- **Replay cache:** recordings carry over. Re-record an Android step that taps
  something the keyboard now covers.
- **Touches at a point:** `screen.swipe({ from, to })` waits for the screen to
  stop moving, for up to `transition`, also when a step read the screen since the
  last action. When a step read a sheet that just came in on an iOS simulator, it
  and `screen.tapAt()` wait until 650 ms after that read, because iOS drops
  touches on a sheet that is moving in. Without such a read they wait only for
  `transition`.
- **`context.foregroundApp()` on iOS** reads the device, so after
  `context.home()` it fails with `APP_NOT_OPEN` instead of naming the app the
  test opened.
- **Biometrics:** `context.setBiometrics()` and `context.enrollBiometrics()`
  fail with `UNSUPPORTED_CAPABILITY` for a sensor the simulator doesn't have,
  such as `touchid` on a Face ID iPhone. `fingerprint` works on an Android
  emulator only, because Android 14 and later have no
  `cmd fingerprint touch` for a phone.
- **Error codes:** some failures that were `ENGINE_FAILURE` have a code of
  their own. `context.alert()` with no alert and a link no app opens are
  `ACTION_FAILED`, opening an app that isn't installed is `TEST_SETUP_FAILED`,
  and a `device` that doesn't exist is `INVALID_CONFIG`.

## Entry points

| Import | What it has |
| --- | --- |
| `@e2e-dev/mobile-experimental` | `mobile()`, its types, and `test` with typed device methods on `context` |
| `@e2e-dev/mobile-experimental/engine` | `mobile()` and its types without the test runner, for `@e2e-dev/core` programs |
| `@e2e-dev/mobile-experimental/tools` | `mobileTools()`, `tvTools()`, `foldTools()`, and `unstable_deviceSession()` for agents |

## Building the driver

In a checkout of this repository, `cargo` builds the driver
(`crates/e2e-mobile-napi`) for your machine into this package's directory, and
the engine loads it from there. It needs [rustup](https://rustup.rs), and on
Windows the MSVC build tools:

```bash
pnpm install
pnpm build
pnpm --filter @e2e-dev/mobile-experimental run build:native
```

## License

Apache-2.0

The driver has code of others, whose licenses are in the platform packages'
`THIRD_PARTY_LICENSES.md`. This software is based in part on the work of the
Independent JPEG Group.
