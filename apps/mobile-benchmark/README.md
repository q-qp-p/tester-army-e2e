# @e2e-dev/mobile-benchmark

An Expo app (iOS and Android) of self-contained scenarios that are hard to
automate on a device, and the e2e suites written against them. Every
scenario isolates one awkward mobile surface: a merged accessibility tree, a
hidden one, native alerts stacked on modals, a keyboard covering the submit
button, virtualized lists whose off-screen rows are not in the tree, a
WebView, an OS permission dialog, out-of-process payment sheets. A test
either handles that surface or fails for exactly that reason.

The app is copied from `apps/mobile-benchmark` in the e2e-inc monorepo,
where the same scenarios gate the autonomous QA agent. Keep diffs against
that source minimal so scenarios port both ways. Scenarios distilled from
real production apps name no company: describe the surface, never the
source.

## Layout

The Expo project sits at the package root, unlike `web-benchmark`, because
Expo's tooling (Metro, CNG, autolinking) reads `app.json` and `package.json`
from the directory it runs in.

- `src/examples.ts`: the catalog. Every scenario's `component`, `name`,
  `description`, and optional `platform` / `screenOptions`. One component
  per scenario in `src/Examples/`; the home list renders one row per
  scenario, its test id the scenario name, and pushes each as its own stack
  screen. The deep link `e2e-benchmark://<name lowercased, spaces replaced by hyphens>`
  (`e2e-benchmark://login-form`) opens a scenario directly.
- `modules/apple-pay-lab`: the local Expo module (PassKit, iOS only) behind
  the two Apple Pay scenarios.
- `modules/native-lab`: the local Expo module behind the four native
  screens. It presents screens written in SwiftUI and UIKit on iOS, and
  starts activities written in Jetpack Compose and Android views on
  Android, so the one build also holds screens with no React Native in
  them.
- `e2e.config.ts` + `tests/`: the deterministic suite, locators only.
- `e2e.agent.config.ts` + `tests-agent/`: the agentic suite, derived from the
  deterministic config. One `agent.act` per scenario with the catalog
  description as its goal and a deterministic check on the success message.
  Control Inventory, Tap After Scroll, Stack Transitions, and the
  [hard cases](#hard-cases) have deterministic tests only;
  `MOBILE_WITHOUT_AGENT` in `scripts/check-benchmark-coverage.ts` lists them.
  A scenario whose tree is merged or hidden on purpose tells the model so
  and is judged from a screenshot; one whose surface renders out of process
  (PassKit, the photo picker) says the sheet is not in the tree, and the
  model asks for the screenshot itself; the photo picker seeds its receipt
  into every booted simulator first. Scenarios the
  harness cannot finish yet are declared with a `gap` and skip with that
  reason, so every run shows what is still missing.

The deterministic suite runs in CI in two tiers
(`.github/workflows/mobile.yml`). A non-draft pull request that changes
mobile-specific files (`mobile` in `.github/filters.yml`) runs the
[quick tier](#quick-tier), so no job it waits on takes more than twenty
minutes. Every test runs daily on `main` with the pinned driver, daily again
with the driver's nightly (`nightly-agent-device.yml`), and on a manual run:
`gh workflow run mobile.yml --ref <branch>`. No pull request runs them all,
so a change to this app or its tests
[runs them on a Mac first](#every-test-before-a-pull-request). Both tiers use
an iOS simulator on a macOS runner and an Android emulator on Linux, with the
Expo build cached per native fingerprint and its JS bundle repacked on a hit.
The agentic suite runs there too, for this repository's branches and in the
nightly run on `main`, where a fork's change first meets it. It replays
the recordings committed under `.e2e/cache/` and calls the model for a step
with none. Both platforms' entries are recorded on a Mac with `test:agent`
(below), an iPhone 17 Pro simulator on the pinned iOS runtime and a Pixel 7
API 36 emulator, and committed in the same pull request as the scenario
change. Android runs with `--strict-cache`, so an `agent.act` never calls
the model: a recording that no longer replays fails its step as
`REPLAY_STALE`, and a step with none, or with a `gap` or `truncated` one, as
`REPLAY_MISSING`. The scenarios tagged `live` type a value read off the
screen, which records as a gap, so the strict
pass leaves them out and a second pass runs them with the model.
iOS replays leniently, and strict mode waits on the scenarios below. Three
have no iOS recording, so the model runs them on every run, while every
Android scenario has one. The iOS recordings of the `live` scenarios and of
Apple Pay Billing Address stop at a gap. Of the other iOS recordings, two
hand off on every run and three more on the CI simulator only.

- Vision Only and Product Catalog: no iOS recording is committed.
- Stripe PaymentSheet: no recording is committed. The card form's fields are
  not in the tree after the Card tab is tapped on the sheet.
- Debounced Search: the replay looks before the debounced results render,
  and relocation settles on the search field's wrapper, which reads
  "Benchmark Target" too, instead of waiting for the result row.
- Choice Controls: the keyboard the notes field raises covers the Mushrooms
  checkbox, which iOS then drops from the tree.
- Login Form (CI only): the CI simulator reads the screen's route as its
  title, `Login Form`, where a Mac reads the back button's `Benchmark
  Examples`, so the recorded start route does not match.
- Photo Picker (CI only, until a CI run shows otherwise): the recorded tap
  names the photo by its capture time, `Photo, October 15, 10:27 AM`.
- Permission Prompt (CI only): every recorded action replays, but the
  recorded end state, `Microphone enabled`, does not show.

Each job posts its run to the pull request as one comment (`e2e ios:
44 passed`, `e2e android agent: ...`) through `@e2e-dev/github`, like the web
benchmark's two. A fork's pull request has a read-only token and manual or
nightly runs have no pull request, so there the run goes to the job summary
only. The second pass over failed tests updates the same report, so a test it
recovered reads as flaky.

## Running

Native projects are generated with CNG (`ios/` and `android/` are ignored);
`expo run:*` prebuilds them on first use.

Built with Xcode 27, an app without UIKit scenes crashes at launch on iOS 27
(#1894). The SDK 57 template has none, so `app.json` turns them on with
`expo-build-properties`' `ios.enableSceneSupport`. An `ios/` generated
before that still crashes: regenerate it with
`pnpm --filter @e2e-dev/mobile-benchmark exec expo prebuild --platform ios --clean`.
On SDK 58, whose template has scenes, remove the `expo-build-properties`
plugin entry and dependency.

```bash
pnpm build                                              # from the repo root, once
pnpm --filter @e2e-dev/mobile-benchmark ios              # build + install on the booted simulator
pnpm --filter @e2e-dev/mobile-benchmark android          # same for the running emulator
pnpm --filter @e2e-dev/mobile-benchmark test             # tests/ on both targets
AI_GATEWAY_API_KEY=... pnpm --filter @e2e-dev/mobile-benchmark test:agent
```

`e2e.experimental.config.ts` runs the same `tests/` on
`@e2e-dev/mobile-experimental`, to compare it with `@e2e-dev/mobile`. Build its
native driver first (needs [rustup](https://rustup.rs)):

```bash
pnpm --filter @e2e-dev/mobile-experimental run build:native
cd apps/mobile-benchmark
node node_modules/e2e/dist/cli/bin.js run --config e2e.experimental.config.ts --target ios-simulator
```

The `unstable_raw` test in `tests/device-fixture.e2e.ts` fails there: it reads
`client`, which the experimental engine replaces with `driver`.

The configs pin the app by bundle id (`dev.e2e.benchmark`) and expect it
installed. With several Android devices attached, `E2E_MOBILE_BENCHMARK_ANDROID_DEVICE`
picks one by serial. To install a build first, point `E2E_MOBILE_BENCHMARK_IOS_APP` at
a simulator `.app` or `E2E_MOBILE_BENCHMARK_ANDROID_APP` at an `.apk`; the
`build` fixture in `tests/fixtures.ts` installs it once per device. `eas build --profile benchmark` produces
both (link your own Expo project first with `eas init`).

Run one target or one file at a time from the package directory while
authoring:

```bash
cd apps/mobile-benchmark
node node_modules/e2e/dist/cli/bin.js run tests/login-form.e2e.ts --target ios-simulator
```

Android note: the Android Gradle Plugin's prefab step fails on very new JDKs
(observed on JDK 26). Build with JDK 17 through 21.

### Quick tier

`QUICK` from `tests/fixtures.ts` tags a test, or a `describe` with all its
tests, for the tier a pull request runs:

```ts
test('a tap lands once on a screen that never stops animating', QUICK, async ({ screen }) => {
```

```bash
pnpm --filter @e2e-dev/mobile-benchmark test:quick
```

The tier holds the tests every pull request ran before the hard cases were
added, and one test for each hard-case screen. Tag a test that passes on the
simulator and the emulator with no `knownGap` or `flakyGap` there, takes
seconds, and fails when the screen's main difficulty is mishandled.
`grep -rn QUICK tests` lists the tier: a third of the tests, about ten
minutes on two simulators. Keep it there. Every test takes forty minutes in
CI, which is why a pull request does not run them. A regression on any other
test shows in the daily run on `main` with the pinned driver. The marks
describe the pinned driver: a nightly driver that closes a gap fails its own
run with `UNEXPECTED_PASS` until the pin moves.

### Every test, before a pull request

A pull request that changes this app, a test, a mark, or the driver version
runs every test before it is opened, and says so under `## Verified`:

```bash
cd apps/mobile-benchmark
E2E_MOBILE_BENCHMARK_IOS_DEVICE=<udid>,<udid> node node_modules/e2e/dist/cli/bin.js run --target ios-simulator
node node_modules/e2e/dist/cli/bin.js run --target android-emulator --output .e2e/android
```

One worker runs per simulator listed. On an M-series Mac the iOS run takes
about 35 minutes on two simulators and the Android run about 55 on one
emulator; they can run side by side. The CI devices are slower than a Mac,
and a test that depends on timing can fail there alone. To run every test on
them, start a manual run on the branch (above), which no check waits on.

The lock test in `tests/device.e2e.ts` needs the Android screen lock set to
Swipe: `context.lock()` fails on None, and `context.unlock()` refuses a PIN,
pattern, or password. A new emulator's lock is None; switch it to Swipe in
Settings > Security > Screen lock, or with
`adb shell locksettings set-disabled false`, as the CI job does.

## Scenario contract

Every scenario ends in a deterministic success state. Where the
accessibility tree is intact, the terminal element carries
`testID="success-message"`. The adversarial scenarios (Broken Accessibility,
Vision Only, Flattened Registration Form, Flattened Login) omit test ids and
hide or merge the tree on purpose, so success is only visible in pixels.

Control Inventory is the exception: it is not a hard surface and has no
success state. It holds plain controls with every state exposed, for the
deterministic suite (`tests/controls.e2e.ts`, `tests/device-fixture.e2e.ts`);
the agentic suite leaves it out. Tap After Scroll is the same kind of
screen: a long list under a fixed header that shows the last pressed row
and the press count, for `tests/scroll-and-tap.e2e.ts`.

Stack Transitions lives only in this repo, since the e2e-inc monorepo does
not include it. It checks that a test tap waits for a native stack push to
finish when the new screen places its Continue button in the same spot as the
old one, both with a header and without one. Its deterministic tests live in
`tests/stack-transitions.e2e.ts`. Agent steps wait for the screen to settle
before reading it, so the agentic suite leaves this scenario out.

## Hard cases

Twenty-eight more screens live only in this repo. Each isolates situations
that mobile test tools get wrong, taken from open-source test suites, the
tools' own test apps, their issue trackers, and this engine's fix history.
A wrong outcome is counted on screen: a tap that lands on the wrong control
raises a visible counter, so a test proves that an action reported as done
reached its target and touched nothing else. The agentic suite leaves them
out for now.

They come in three layers, so one build covers the ways a mobile screen is
drawn: React Native core, the libraries most apps add to it, and each
platform's own toolkits.

### React Native core

These use React Native core only, so adding one changes no native code and
CI repacks the cached build.

| Screen | What it pins | Tests |
| --- | --- | --- |
| Late Overlay | An alert, a save-password sheet, and a banner that arrive after the tap that caused them | `late-overlay` |
| Hit Testing | A transparent modal, a button inside a pressable card, links inside text, a menu that overflows its parent | `hit-testing` |
| Never Settles | Looping animations and text that changes every 100 ms | `never-settles` |
| Busy App | A blocked JavaScript thread, a submit that hangs, a slow result, a burst of updates | `busy-app` |
| Moving Targets | A list pushed down, a button swapped in place, a wizard that remounts its button | `moving-targets` |
| Horizontal Scrollers | A carousel in a page, a carousel in a pager, swipeable tabs, an inverted chat list | `horizontal-scrollers` |
| List Edges | Sticky section headers, a row the list edge cuts off, a bottom bar over the last row | `list-edges` |
| Drag And Drop | A drop zone, rows reordered by a handle, a slider thumb, a row swiped open | `drag-and-drop` |
| Tap Timing | A real double tap, short and long holds, ten taps in a row, press-in controls | `tap-timing` |
| Visibility Edges | Boxes that are clipped, covered, transparent, empty, or off screen | `visibility-edges` |
| Code Entry | One-time codes, an in-app PIN pad, a phone formatter, text in several scripts | `code-entry` |
| Keyboard Traps | An autofocused pushed screen, a first tap the keyboard eats, Enter chains, a chat composer | `keyboard-traps` |
| Accessibility States | Expanded, selected, disabled, busy, mixed, adjustable, and labelled controls | `accessibility-states` |
| App Lifecycle | Relaunch, home and back, deep links warm and cold | `app-lifecycle` |

### Libraries

Each is built on the library an app would reach for, so the views, gesture
recognizers, and animations under test are that library's own. A new
library changes the native fingerprint, and CI rebuilds the app once.

| Screen | Built on | What it pins | Tests |
| --- | --- | --- | --- |
| Gesture Handler | `react-native-gesture-handler`, `react-native-reanimated` | Gesture buttons in a gesture scroll view, a card dragged on the UI thread, rows that swipe open, a long press, a double tap, a list that animates its layout | `gesture-handler` |
| Bottom Sheet | `@gorhom/bottom-sheet` | A sheet resting over a list, a modal with a backdrop, a list and a text field inside a sheet, a sheet opened from another | `bottom-sheet` |
| Recycled Lists | `@shopify/flash-list` | A feed of 2,000 rows with like toggles, sticky section headers, a carousel inside every row, a three column grid | `recycled-lists` |
| Keyboard Controller | `react-native-keyboard-controller` | A ten field form that scrolls itself clear of the keyboard, a toolbar above it, a composer that rides it | `keyboard-controller` |
| Animation Loops | `Animated`, `react-native-reanimated` | Gliding buttons, a banner that pushes rows up and down, a carousel on a timer, a list that re-sorts, a cover that comes and goes | `animation-loops` |
| Native Pickers | `@react-native-community/datetimepicker`, `@react-native-picker/picker`, `@react-native-community/slider`, `@react-native-segmented-control/segmented-control` | Date and time in a calendar, a wheel, a popover, or a dialog, a select with eight options, a slider, segments, a switch | `native-pickers` |
| Stack Presentations | `@react-navigation/native-stack` | A form sheet with two detents, three kinds of modal, a list under a header search bar, a form that guards its unsaved text, a pushed screen left three ways | `stack-presentations` |
| Drawer And Tabs | `@react-navigation/drawer`, `@react-navigation/material-top-tabs`, native bottom tabs | A drawer over a screen that counts presses under it, eight top tabs that scroll, four bottom tabs with a badge and a list that scrolls back to its top | `drawer-and-tabs` |
| System Menus | `@react-native-menu/menu`, `Alert`, `ActionSheetIOS`, `Share` | A menu of five actions opened by a press or a long press, an alert with three buttons, a prompt, an action sheet, the share sheet, a page sheet | `system-menus` |
| Leaving The App | `expo-web-browser`, `Linking`, `expo-notifications`, `expo-clipboard` | A sign in session, an in-app browser, links to settings and a web page, a notification banner, the clipboard | `leaving-the-app` |

### Native screens

Four screens hold no React Native: `modules/native-lab` draws them with the
platform's toolkits, the way a native app or a native screen inside a React
Native app is built. Each has several cases behind one menu, and a status
panel that counts what was pressed.

| Screen | Drawn with | Cases | Tests |
| --- | --- | --- | --- |
| Native SwiftUI (iOS) | SwiftUI in its own navigation stack | Form, pickers, sheets, menus, list, semantics, motion | `native-swiftui` |
| Native UIKit (iOS) | UIKit view controllers | Table, collection, controls, alerts, presentation, motion | `native-uikit` |
| Native Compose (Android) | Jetpack Compose in a separate activity | Form, dialogs, list, pager, semantics, motion | `native-compose` |
| Native Views (Android) | Android views in a separate activity | Form, dialogs, list, pager, motion | `native-views` |

### Screens that never stop moving

Animation Loops and the `motion` case of each native screen run animations
that never end. A tool that waits for a still screen never acts there, and
one that does not wait may act on a position that is already stale. Their
tests hold the engine to both:

- A read, a tap, a fill, and a scroll each work while the loops run.
- A tap on a moving control presses that control. The screen counts presses
  on it and on everything around it.
- Five taps with the loops on take at most 2.5 seconds longer than five taps
  with the loops off. An engine that waits out a timeout before every action
  passes each tap and fails this. The limit is a difference, not a ratio: a
  tap on a physical phone takes about a second either way, so the same wait
  that triples the time on a simulator only doubles it there.
- A scroll to the end of a list whose rows keep changing comes to an end.

Each of these tests first proves the thing moves: its box or its text has to
change within ten seconds. A frozen animation then fails as itself, and a
tap on a control that stood still cannot pass as a tap on a moving one.

The CI emulator runs with system animations off, the lab's too. React
Native's `Animated` does not read that setting; Reanimated does, so its loops
here pass `ReduceMotion.Never`. So do the layout animations of the Gesture
Handler screen: with the setting on, an added item was in the tree but never
drawn. On the Compose and Views screens the
setting stops the progress indicators and the endless shape animation, while
the text rewritten every frame and the gliding button keep moving, so those
two are what the motion proof reads there. A mark for the emulator has to
come from a run in that state.

### Known gaps

A test for behavior the engine gets wrong today starts with `knownGap`
from `tests/fixtures.ts`:

```ts
knownGap(context, { ios: 'the tap is refused as covered by the paragraph the link sits in' });
```

It marks the test as expected to fail on that platform (`ios`, `android`),
only on a physical device of it (`iosDevice`, `androidDevice`), or only on a
simulator or emulator (`iosSimulator`, `androidEmulator`), with the reason
in the report. The suite stays green, and the day the engine handles
the case the test fails with `UNEXPECTED_PASS`: delete the mark.
`grep -rn -E "knownGap|flakyGap" tests` lists what the engine cannot do yet.

A device key stands for everything that differs between the lab's two
devices of a platform, not only for being physical. The lab's simulators are
an iPhone 17 Pro on iOS 26 in US English; its iPhone is an iPhone 16 on
iOS 27 in British English. A reason names the iOS version or the screen size
when that is the cause. A simulator on iOS 27 therefore fails the marks whose
reason says iOS 26 with `UNEXPECTED_PASS`. Where a test only reads what the
system writes, it accepts both forms: "January 20" and "20 January",
"Favorite" and "Favourite", an alert that reads as a group on a simulator
and as an alert on the phone.

The mark covers a failed assertion and a failed action, such as a tap that
is refused or finds no node. It does not cover an infrastructure error
(`ENGINE_FAILURE`) or `UNSUPPORTED_CAPABILITY`, so a call that fails with
one of those is asserted through `outcome`:
`expect(await outcome(context.alert('accept'))).toBe('done')`. The mark also
covers every step after it. Where the steps before the gap must keep
working, call `knownGap` right before the step its reason names: a failure
above the mark is then a real one. A gap that
fails only on some runs cannot be marked either way; `flakyGap` skips the
test there with the reason and how many runs passed.
`e2e.experimental.config.ts` turns the marks off, so that engine's failures
are its own list.

A reason that names the driver describes a gap in agent-device, not in the
engine: a fill it fails because the app rewrote the text, a system prompt it
presses and then reports as failed. The engine carries no workaround for
those. The fix goes to the driver, the nightly driver run fails a `knownGap`
mark with `UNEXPECTED_PASS` once it has landed, and the mark goes when the
pin moves. A `flakyGap` skips its test, so no run reports its fix: after a
driver bump, run the test with the mark removed before deleting it.

A test that expects a count to stay at zero reads it after a later press has
shown on screen. Read right after the tap, the tree can still hold the old
count, and a marked test then passes by accident.

`unsupported` takes the same keys and skips a test the device has no way to
run, whatever the engine: the host sets the clipboard, permissions,
appearance, locale, location, and Face ID of a simulator, resets its
keychain, clears its app data, and shakes it, and does none of that to a
physical phone. It stays on for the experimental engine. Call it right
before the step the device cannot take, so the steps before it still run
there.

### API coverage

`scripts/check-benchmark-coverage.ts` (in `pnpm check`) reads the engine's
public interfaces and fails when a member of `context`, `app`, `screen`,
`keyboard`, a locator, `expect`, or `agent` is called by no test here. An
API the benchmark cannot exercise is listed there with its reason. The check
reads the tests as text: a locator or matcher method counts once any call of
that name appears, so `rows.filter()` on an array would count for a locator's.
`tests/api-inventory.e2e.ts` holds the calls no scenario needs.

The Login Form and Flattened Login account is declared as the `benchmark`
credential in `e2e.config.ts`, so tests reach it through
`credentials.user('benchmark')`.

| Scenario                    | What it gates                                                               |
| --------------------------- | --------------------------------------------------------------------------- |
| Login Form                  | Form filling, validation errors, credential handling                        |
| Infinite Scroll List        | Paginated scrolling to a target deep in a list                              |
| Modal Flow                  | RN `Modal` + native `Alert` stacking                                        |
| Bottom Tabs                 | Tab navigation and acting inside a tab                                      |
| Text Input Variations       | Secure, numeric, and multiline inputs gating a submit button                |
| Broken Accessibility        | `accessible={true}` merges the whole screen into one a11y node              |
| Vision Only                 | A11y tree fully hidden (canvas/Flutter-style app), pure vision              |
| Gestures                    | Long-press, swipe, double-tap                                               |
| Async States                | Initial loading, pull-to-refresh, transient toast                           |
| Debounced Search            | Debounced input + async results                                             |
| Huge Virtualized List       | Long scroll jumps sized from scroll extent (virtualized rows)               |
| Flattened Registration Form | Vision-focused typing into an `accessible={true}` merged form               |
| Flattened Login             | Credential fill via focused typing when `accessible={true}` hides the tree  |
| Sticky Chrome Target        | Off-screen tap scrolled clear of a sticky footer                            |
| WebView Accessibility       | Browser semantics projected into the native a11y tree; fill + submit a web form |
| Permission Prompt           | OS permission dialog (outside the app a11y tree) + denied-state recovery    |
| Photo Picker                | Selecting a seeded photo via the out-of-process system photo picker         |
| Product Catalog             | Near-identical repeated cards, drill-in detail, stepper, cart verification  |
| Error Recovery              | Retryable error banner, then a destructive-confirm modal                    |
| Choice Controls             | Radio group, checkboxes, switch, keyboard-dismiss-gated submit              |
| Stripe PaymentSheet         | Stripe SDK-owned test checkout sheet with native keyboard and moving refs   |
| Sequential Onboarding       | Auto-focused wizard steps where the keyboard covers Continue                |
| Apple Pay (iOS)             | Out-of-process PassKit sheet the agent must authorize                       |
| Apple Pay Billing (iOS)     | PassKit sheet requiring a billing address filled from vision before paying  |
| Stack Transitions           | Test tap during a native stack push when the target button stays in place   |
| Control Inventory           | Plain controls, one exercise per runner verb, read, and matcher             |
| Tap After Scroll            | A fixed header proves each row press after long scrolls in both directions  |

### Apple Pay fixture

`modules/apple-pay-lab` presents the PassKit sheet. The app carries the
`com.apple.developer.in-app-payments` entitlement for the placeholder
`merchant.dev.e2e.benchmark` merchant id; simulators do not validate the
merchant against a provisioning profile, so the sheet presents with
simulated test cards. It renders out of process and never appears in the
app's own accessibility tree, which is what the scenario gates.

### Stripe PaymentSheet fixture

The scenario calls `initPaymentSheet` and `presentPaymentSheet` from
`@stripe/stripe-react-native`, so the sheet, card fields, validation, focus,
and keyboard handling are Stripe's own. It uses Stripe's public React Native
example backend for disposable test-mode customers and PaymentIntents; no
secret and no real charge is involved, but it needs network access to that
demo backend.

## Adding a scenario

1. Create `src/Examples/YourCase.tsx`. Keep it deterministic (fixed data,
   fixed timings) and end in a persistent success state.
2. Register it in `src/examples.ts` with a description of what the agent
   must do; the description is the agentic suite's goal.
3. Add it to `tests-agent/scenarios.e2e.ts`, and to `tests/` when locators
   alone can finish it. If the case is about degraded accessibility, hide or
   merge the tree on purpose and skip test ids: that is the point. A
   scenario with deterministic tests only goes on `MOBILE_WITHOUT_AGENT`.
4. Tag one of its tests `QUICK` ([Quick tier](#quick-tier)).
5. If it came from a real app, describe the surface, not the company.
