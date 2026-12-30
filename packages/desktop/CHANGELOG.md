# @e2e-dev/desktop

## 0.2.0

### Minor Changes

- **Breaking:** Pin `screen` and `app` to the first screen (first tab or window) instead of following the active tab or window, and add the `context` and `launch` fixtures for multi-screen and multi-user tests. ([#2689](https://github.com/e2e-inc/e2e/pull/2689))
  
  A test that opens a popup or second window and reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()` still compiles, but now reads the first screen (same for `context.screen` of a context `launch()` opened). Locators on `screen` that find nothing while another screen is active hint toward `context.waitForScreen()` and `context.screens()`.
  
  #### Migration
  
  ```ts
  // Before: screen followed the popup
  test('pays in the popup', async ({ app, screen, browser }) => {
    await app.open('/cart');
    await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
    await screen.getByRole('button', 'Confirm').tap();
  });
  
  // After: each popup or window is its own screen
  test('pays in the popup', async ({ screen, context }) => {
    await screen.navigate('/cart');
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    await popup.getByRole('button', 'Confirm').tap();
  });
  ```
  
  - `context.waitForScreen()` does not activate the new screen; call `popup.activate()` before `agent.act()`.
  - Tests that open a window in `beforeEach` or read a separate desktop dialog window must grab it with `context.screens({ title })`.
  - Rename any custom fixture called `context` or `launch`. Both names now belong to built-in fixtures.
  
  #### Multi-screen, keyboard, and multi-user APIs
  
  - **`context` and screens**: `context.screens({ title, url })`, `context.waitForScreen(() => trigger)`, `context.waitForScreen({ title, url })`, and `context.newScreen()` (web). Each screen exposes `title()`, `isClosed()`, `isActive()`, `activate()`, `close()`, plus `url()`, `locator()`, `evaluate()` on web, and `url()`, `locator()`, `evaluate()`, `reload()` on Electron.
  - **`screen.keyboard`**: `type()` and `press()` target focus on that screen (bringing the window forward on desktop); `screen.keyboard.dismiss()` hides the on-screen keyboard on mobile.
  - Use the [`launch` fixture](https://e2e.com/docs/reference/context#launch) to add users on the same target or another configured target. Each client has its own `screen`, `agent`, video and recordings. All steps appear in one report.
  - List saved sessions in the test's `sessions` option to run their setup tests first. Test filter candidates now expose `setupFiles`.
  - **Web**: `context.waitForResponse()`, `waitForRequest()`, and `waitForDownload()` listen across all tabs.
  
  Choose a unique name for each launch, even after closing a client. Names are case-insensitive. The test's own context is `default`. Both `default` and `video` are reserved.
  
  ```ts
  test('approve login', { targets: ['web'] }, async ({ screen, launch }) => {
    const phone = await launch({ name: 'buyer', target: 'ios' });
    await screen.navigate('/login');
    await phone.app.open();
    await phone.screen.getByRole('button', 'Approve').tap();
    await expect(screen.getByText('Welcome')).toBeVisible();
  });
  ```
  
  #### Removed web tab APIs
  
  Use `context.screens()`, `context.waitForScreen()`, `context.newScreen()` and `WebScreen` in place of `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()` and `BrowserTab`.
  
  #### For engine authors
  
  Declare `screens: { list, focus, close, open? }` and read `EngineCall.screenId` (`FIRST_SCREEN` or an id from `list`). Use `extend()` to add members to `context` and each `screen`. The `launch` fixture reuses the runtime on the same target. `@e2e-dev/web`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now require `@e2e-dev/core` and `e2e` 0.27.0+.

- **Breaking:** Stop reading off-screen row contents in macOS lists and tables until scrolled into view. ([#2825](https://github.com/e2e-inc/e2e/pull/2825))
  
  #### Migration
  
  ```diff
  - await screen.getByText('Row 150').tap();
  + await screen.getByRole('list').scrollUntilVisible(screen.getByText('Row 150'));
  + await screen.getByText('Row 150').tap();
  ```
  
  See [Visibility](https://e2e.com/docs/reference/desktop#visibility).

- **Breaking:** Move engine members flat onto `context`, move `locator()`/`frameLocator()` onto `screen`, move `basicAuth` into `web({ app })`, and ship engine contract 2. ([#2830](https://github.com/e2e-inc/e2e/pull/2830))
  
  Engine methods now live directly on `context` (`context.cookies()`, `context.setLocale()`, `context.waitForDownload()`), with `context.platform` narrowing types across multi-engine configs and `context.metadata` exposing runtime details. The runner and MCP `run_code` no longer inject `browser`, `device`, `electron` or `desktop`. User fixtures defined through `test.extend()` can still use those names.
  
  #### Migration for tests and configs
  
  ```ts
  // Before
  test('exports a report', async ({ app, screen, browser }) => {
    await app.open('/reports');
    await browser.locator('#export').tap();
    await browser.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
  });
  
  // After
  test('exports a report', async ({ screen, context }) => {
    await screen.navigate('/reports');
    await screen.locator('#export').tap();
    await context.waitForDownload(() => screen.getByRole('button', 'Confirm').tap());
  });
  ```
  
  ```ts
  // Before: @e2e-dev/core launch()
  await launch(web(), { app: { url: 'http://localhost:3000' }, onNotice: (message) => console.log(message) });
  
  // After
  await launch(web({ app: { url: 'http://localhost:3000' } }), {
    onEvent: (event) => {
      if (event.type === 'notice') console.log(event.message);
    },
  });
  ```
  
  - **`app.basicAuth`**: move `web({ basicAuth })` to `web({ app: { url, basicAuth: { username, password } } })` (`WebBasicAuth` is removed, and the password is redacted automatically).
  - **Test-scoped fixtures**: `screen` and `context` are test-scoped on every engine (move mobile `beforeAll`/`afterAll`/worker setup to `beforeEach` or test fixtures keyed on `context.metadata.deviceId`).
  - **Downloads and sessions**: `waitForDownload()` returns an absolute `path` (unredacted test copy, cleaned on context close). Every recording made before this release misses the cache once. A `read-write` run records it again, and `--strict-cache` fails with `REPLAY_STALE` (or `REPLAY_MISSING` when the app identity changed or with a custom `cache.store`) until then. Commit the new entries and delete the old ones. Saved sessions keyed on changed app identities also miss once.
  - **Report steps and errors**: step names move to `context.*` (`context.setLocale`, etc.), an open is `app.open`, and a navigation is `screen.navigate`. `UNSUPPORTED_ARTIFACT` is removed in favor of `UNSUPPORTED_CAPABILITY`.
  - **Additional capabilities**: the `launch` fixture works on mobile pools, `desktop({ attach: true })` works in test runs, `e2e run --device` sets `E2E_DEVICE`, `mobile()` exposes the agent `navigate` tool, standalone launches and MCP sessions can share an engine definition, `MobileMetadata`/`DesktopMetadata` drop redundant `platform` and type args, and `launch()` infers its types from the engine (`EngineContextOf`, `EngineOverridesOf`).
  
  #### Migration for engine authors (engine contract 2)
  
  Clean break from contract 1. See [Writing an engine](https://e2e.com/docs/writing-an-engine) and [Engine reference](https://e2e.com/docs/reference/engine):
  
  - Move the old `prepare()` allocation hook to `provision()`. Engines that still declare `prepare()` are rejected before allocation.
  - Call `start()` once per runtime and `runtime.launch({ overrides })` once per isolated context. Close each handle, then the runtime, with `dispose()`. Engines that need shared installation or allocation can implement `provision({ demand })` and return a `limit` or reserved `resources`. This removes `spiVersion`, `capabilities`, `init`, `startAttempt`, `settleAttempt`, `endAttempt`, `finish`, and the out-of-process engine protocol (`connectEngine`, `serveEngine`, transports, `engine-manifest-v1`).
  - Return device IDs in `reservedResources` from `provision()`. Call `getReservedResources(signal)` from `start()` whenever the runtime needs another device. A launch on another target gets its own runtime and passes `overrides` to `provision()`.
  - Return plain objects for context, app, and screen extensions. Set `domClasses: true` on the handle if locators read DOM class attributes, to enable `expect(locator).toHaveClass()`.
  - **App identity**: every engine must implement `appIdentity({ projectRoot })`. Keep credentials out of the name and return them from `redactions()`.
  - **Services**: name a runner service in `service` and read its value in `start({ services })`. `defineEngine` preserves a literal `service` name, and extending `EngineService<Name, Value>` types the `services` argument for standalone `launch()` and `prepare()`.
  - **Handle operations and extensions**: operations live on `EngineSessionHandle` with `EngineCall` last (`keyboard.*`, `screens.*`, `storage.*`, `artifacts.*`). `extend(step, screen)` replaces `fixtures` and `members`. `navigate({ url })` passes raw URLs (use `resolveNavigationUrl` with the app's URL). Binary payloads (`screenshot`, `VideoSegment`, `storage`, `download`) use `Blob`, and progress or unawaited errors use `onEvent`.

- **Breaking:** Move the app under test from the target's `app` into the engine factory, and start the app as a `server()` service instead of a target `command`. ([#3168](https://github.com/e2e-inc/e2e/pull/3168))
  
  #### Migration
  
  ```diff
  - import type { E2EConfig } from 'e2e';
  + import { defineConfig, server } from 'e2e';
  
  + const app = server({
  +   executable: 'pnpm',
  +   args: ({ port }) => ['dev', '--port', String(port)],
  +   autoStart: false,
  + });
  +
  - export default {
  + export default defineConfig({
  +   services: { app },
      targets: [{
  -     engine: web({ viewport }),
  -     app: {
  -       url: 'http://127.0.0.1:0',
  -       command: { executable: 'pnpm', args: ['dev', '--port', '{port}'] },
  -       identity: 'shop',
  -     },
  +     engine: web({ viewport, app: { service: 'app' } }),
  +     appIdentity: 'shop',
      }],
  - } satisfies E2EConfig;
  + });
  ```
  
  - **Engine factories**: `web({ app: { url | service, basicAuth, headers, credentialOrigins, permissions } })`, `mobile({ platform, app: { bundleId, appPath, launchArguments, permissions, linkBase } })`, `desktop({ app: { bundleId, appPath, launchArguments } })`, and `electron({ app: { appPath, launchArguments } })`. `web()` needs `app.url` or `app.service`, `mobile()` and `desktop()` need `bundleId` or `appPath`, and `electron()` needs `app.appPath` or `executablePath`. A target with `app` (or `web()` with top-level `headers` or `credentialOrigins`) fails with `INVALID_CONFIG`.
  - **`appIdentity` and replay cache**: `app.identity` moves onto the target as [`appIdentity`](https://e2e.com/docs/reference/config#appidentity) (or `launch(engine, { appIdentity })`). e2e reuses recordings and saved sessions only for the same app, named by `appIdentity` or by the engine when unset. Existing 0.26 recordings miss once, so `--strict-cache` fails. Run once without `--strict-cache`, commit the cache, then turn `--strict-cache` back on.
  - **`server()` and `ServiceStartContext`**: `server()` spawns a process, polls `readyPath` until it answers 200-499, and yields `{ url, port }`. Without `port`, each run picks a free one and passes `{ port, services }` to a sync or async `args` or `env` function. `reuseExisting` requires a fixed `port`. In `e2e mcp` and `e2e session`, open sessions share one running server until the last user closes. Service `start()` callbacks now also receive `projectRoot`, `env`, `notice`, and `fail`.
  - **Target `command` and `readyUrl`**: removed. Both fail with `INVALID_CONFIG` pointing to `server()`. Set `autoStart: false` on the server, and open it with `web({ app: { service } })` or list it in the target's `needs`, like `needs: { app }`, so it starts only for targets that use it, as `command` did. By default, a server also starts when you run only other targets, and if it can't start or crashes, their tests stop too.
  - **`app: { service }`**: starts the named service (even with `autoStart: false`) for selected targets that use it, and validates the name and `{ url: string }` shape in `defineConfig`.
  - **`environment`**: always defaults to `'test'`, dropping the old `'production'` default for non-loopback and non-`*.test` targets. Those targets now key replay cache and saved sessions on `'test'`, so they miss their cache once and won't restore saved sessions unless you set `environment: 'production'` (or `'staging'`).
  - **`app.basicAuth.password`**: takes `string | undefined` (plain string of at least 6 characters, not `secrets.get()`). An unset or empty password loads cleanly so unselected targets don't break a run, and fails with `INVALID_CONFIG` when that target starts. `web()` redacts it without a `secrets` entry. Engines can also declare `redactions()`.
  - **Reports**: target records carry `appIdentity` instead of `baseOrigin`. `e2e merge-reports` rejects shards that ran a target with different `appIdentity` values, and merges shards with the same `appIdentity` even across different URLs. Give each deployment its own `appIdentity` when their results shouldn't mix.
  - **`--since-last-run`**: with the same config, leaves out a test that passed under the same `appIdentity`, even if the URL changed.
  - **`agent.assert` evidence**: keeps a screenshot only when the executor observed the screen before its verdict.
  - **`@e2e-dev/core`**: `launch()` and `prepare()` take `appIdentity` and `environment` instead of `app`: `launch(web({ app: { url } }))`. For a served app, pass its value in `services`, like `launch(web({ app: { service: 'frontend' } }), { services: { frontend: { url } } })`.
  - **`e2e mcp`**: `open_session` drops `app`. Pass it in the engine options instead: `{engine: {package: "@e2e-dev/web", options: {app: {url}}}}`. Sessions on one config file share each service they need.
  
  See [`server()`](https://e2e.com/docs/reference/config#server) and [The app under test](https://e2e.com/docs/reference/config#the-app-under-test).

- **Breaking:** Stop painting password fields black in screenshots and stop withholding screenshots with `POLICY_DENIED` when a field can't be covered. ([#4450](https://github.com/e2e-inc/e2e/pull/4450))
  
  Reports, `toHaveScreenshot`, MCP sessions, and the images sent to your model provider now show password fields as the app draws them, usually as dots. Text snapshots still leave their values out. Electron screenshots also show embedded frames (`<iframe>`, `<frame>`, `<webview>`, `<embed>`, `<object>`) instead of painting them black. `mask` and `maskRegions` in `toHaveScreenshot` work as before.
  
  Reports and `artifacts.store` now label screenshots `redaction: 'incomplete'`. A store that keeps only `complete` artifacts skips them.
  
  #### Migration
  
  Update stored screenshots that show a password field with `e2e run --update-snapshots`, or paint over the field yourself and refresh affected baselines (explicit masks default to magenta, not black):
  
  ```diff
  - await expect(screen).toHaveScreenshot('sign-in.png');
  + await expect(screen).toHaveScreenshot('sign-in.png', {
  +   mask: [screen.getByLabel('Password')],
  + });
  ```
  
  See [Screenshots after a secret fill](https://e2e.com/docs/reference/security#screenshots-after-a-secret-fill).

- **Breaking:** Remove the `desktop` fixture and its `Desktop`, `DesktopWindow`, and `WindowMatcher` types. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  #### Migration
  
  Use `app.open({ restart: true })` to restart. Replace `app.clearState()` with `context.storage.clear()`, then `app.open()`. Take screenshots and control recordings through `screen`.
  
  Open the app before using a screen. Use `screen.keyboard` for `desktop.keyboard` and `app.close()` for `desktop.closeApp()`. Replace `windows()` with `context.screens()` and `window({ title })` with `context.waitForScreen({ title })`. Use `context.platform` for the OS.
  
  ```diff
  - test('opens settings', async ({ desktop, screen }) => {
  -   await desktop.waitForWindow(() => screen.getByText('Settings').tap());
  -   await desktop.keyboard.press('Escape');
  -   await desktop.closeApp();
  + test('opens settings', async ({ app, context, screen }) => {
  +   await app.open();
  +   const settings = await context.waitForScreen(() => screen.getByText('Settings').tap());
  +   await settings.keyboard.press('Escape');
  +   await app.close();
    });
  ```

- **Breaking:** Remove the `momentum` option from `screen.swipe()`, `locator.swipe()`, and `scrollUntilVisible()`, along with the `Momentum` type. Use `distance` to set what fraction of the container to scroll and `duration` to set each touch drag in milliseconds. Swipes default to `distance: 0.5` and `duration: 400`, and `scrollUntilVisible()` steps default to `distance: 0.65` and `duration: 800`. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  On web and mobile, `screen.swipe()` and `screen.scrollUntilVisible()` now scroll the container under the screen's center instead of the whole viewport. Mobile swipes run as one or more touch drags. Web swipes send one wheel event and ignore `duration`.
  
  #### Migration
  
  Replace `momentum` with `distance`. On the web, `'fast'` scrolled `1.5` viewports and `'slow'` scrolled `0.75`. Since `distance` caps at `1`, swipe twice on the web to move further than one container. On a device, screen swipes previously ignored `momentum`, and locator swipes scrolled `0.8` of the element for `'fast'` and `0.25` for `'slow'`. Lower `duration` on a device when you want a fling.
  
  ```diff
    // Web
  - await screen.swipe({ direction: 'down', momentum: 'fast' });
  + await screen.swipe({ direction: 'down', distance: 1 });
    // Device
  - await list.swipe({ direction: 'down', momentum: 'fast' });
  + await list.swipe({ direction: 'down', distance: 0.8 });
  - await screen.scrollUntilVisible(row, { momentum: 'none' });
  + await screen.scrollUntilVisible(row, { distance: 0.5 });
  ```
  
  For engine authors, `SwipeAction` now requires `distance` and `durationMs` instead of `momentum`. See [screen.swipe](https://e2e.com/docs/reference/screen#screen-swipe) and [Locator actions](https://e2e.com/docs/reference/engine#locator-actions).

### Patch Changes

- Improve first-run error diagnostics and `e2e doctor` failure output for `CONFIG_NOT_FOUND`, `CONFIG_LOAD_FAILED`, `INVALID_CONFIG`, `NO_TESTS`, `COLLECTION_ERROR`, and `BROWSER_INSTALL_FAILED`. ([#4283](https://github.com/e2e-inc/e2e/pull/4283))
  
  Errors now point to concrete fixes, including nested monorepo configs, TypeScript path aliases, ESM syntax and Windows native-binding recovery, misplaced `*.e2e.ts` test directories, proxy/TLS/disk browser install fixes, and macOS/Windows `e2e doctor` recovery steps.

- Speed up screenshot comparison (2.3-4.8x) and shrink native bindings (14-28 MB to 0.8-1.6 MB) by switching to `@swc/anyfiles-image`. ([#2653](https://github.com/e2e-inc/e2e/pull/2653))

- Speed up screenshot resize (~30%) and stop full-page screenshot encoding from blocking the worker event loop (~3 ms vs ~240 ms). ([#2653](https://github.com/e2e-inc/e2e/pull/2653))

- Add `{ within }` to `screen.locator(selector, { within })` to scope CSS or XPath queries inside another locator. ([#2334](https://github.com/e2e-inc/e2e/pull/2334))
  
  ```ts
  const price = screen.locator('td.price', { within: row });
  ```
  
  For engine authors: custom locator expressions accept optional `scope` and `customLocator(screen, expression, { within })` scopes engine locators; `@e2e-dev/web` now requires `@e2e-dev/core` and `e2e` 0.27.0+. See [locator](https://e2e.com/docs/reference/web#locator).

- Fix `desktop({ attach: true })` hanging `app.open()` on a locked screen instead of failing immediately with `the screen is locked`. ([#2776](https://github.com/e2e-inc/e2e/pull/2776))

- Fix `desktop({ attach: true })` opening an empty screen on macOS apps running with no window open (such as Finder). ([#2871](https://github.com/e2e-inc/e2e/pull/2871))

- Add `desktop({ attach: true })` to attach to an already-running macOS app without quitting it on close. ([#2729](https://github.com/e2e-inc/e2e/pull/2729))
  
  ```ts
  desktop({ attach: true, app: { bundleId: 'com.apple.finder' } })
  ```
  
  macOS-only; requires `e2e` and `@e2e-dev/core` 0.27.0+.

- Fix macOS `press` silently succeeding when a shortcut menu item is disabled in a background app (now fails with `ACTION_FAILED`). ([#2796](https://github.com/e2e-inc/e2e/pull/2796))

- On macOS without `physicalInput`, `press` now does Select All, Copy, Cut, and Paste (`ControlOrMeta+a`, `+c`, `+x`, `+v`) in the focused text field of an app in the background, and leaves the app there. Before, the key did nothing, or `press` failed because the app disables those menu items in the background. Copy and Cut keep the selected text for the test or `e2e mcp` session and never write the system clipboard; Paste inserts that text and never reads the clipboard. Copy or Cut with nothing selected, Paste with nothing copied, or Copy, Cut, or Paste in a password field fails with `ACTION_FAILED` and sends nothing. ([#2872](https://github.com/e2e-inc/e2e/pull/2872))

- Fix a desktop context losing its app when it opened while the previous context was still closing. ([#3172](https://github.com/e2e-inc/e2e/pull/3172))
  
  The screen now stays taken until the previous context has restored the clipboard and quit its app. An open before then fails with `UNSUPPORTED_CAPABILITY`.

- Fix reading macOS menu bar status items for non-Dock system agents such as Control Center (`com.apple.controlcenter` with `attach: true`), which previously returned no status items. ([#3256](https://github.com/e2e-inc/e2e/pull/3256))

- Fix a desktop app that quits before it shows a window leaving the processes it started running. The end of the test, `app.close()`, and the next `app.open()` now quit them, as they do for an app that is still running. ([#3479](https://github.com/e2e-inc/e2e/pull/3479))

- Fix `screen` reporting the first desktop window as closed after it reappears in `context.screens()`. ([#3185](https://github.com/e2e-inc/e2e/pull/3185))

- Fix desktop handle disposal ignoring the caller timeout during cleanup. ([#2885](https://github.com/e2e-inc/e2e/pull/2885))

- Preserve and restore the macOS clipboard across `ControlOrMeta+c` and `ControlOrMeta+x` shortcuts in desktop sessions. See [Clipboard](https://e2e.com/docs/reference/desktop#clipboard). ([#2870](https://github.com/e2e-inc/e2e/pull/2870))

- Fix macOS windows with very long tables or lists (such as Activity Monitor) truncating reads and failing locators with `NODE_STALE`. ([#2829](https://github.com/e2e-inc/e2e/pull/2829))

- Fix `not.toBeVisible()` passing on macOS when the desktop engine could not read the window's accessibility root. ([#4356](https://github.com/e2e-inc/e2e/pull/4356))

- Fix `fill()` on macOS numeric sliders failing with `ACTION_FAILED` when the app stores the value with 32-bit floating-point precision. ([#3250](https://github.com/e2e-inc/e2e/pull/3250))
  
  Decimal values such as `"0.6"` now verify against single-precision floating-point rounding while clamped or rejected writes still fail.

- Require a target for the desktop `launch` fixture in `createTest(config)` and `test.extend<{}, {}, typeof config>()`. ([#2842](https://github.com/e2e-inc/e2e/pull/2842))
  
  Desktop targets host one context per test, so calling `launch({ name })` on desktop is now caught at compile time instead of failing at run time with `UNSUPPORTED_CAPABILITY`.

- Add `screen.mouse` (`move`, `down`, `up`) for step-by-step physical drags that can pause before releasing the mouse button when `desktop({ physicalInput: true })` is enabled. ([#3211](https://github.com/e2e-inc/e2e/pull/3211))
  
  ```ts
  const box = await screen.getByTestId('timeline').boundingBox();
  const y = box!.y + box!.height / 2;
  await screen.mouse.move(box!.x + box!.width * 0.25, y);
  await screen.mouse.down();
  await screen.mouse.move(box!.x + box!.width * 0.5, y);
  await expect(screen.getByTestId('preview')).toHaveText('50%');
  await screen.mouse.up();
  await expect(screen.getByTestId('committed')).toHaveText('50%');
  ```
  
  See [screen.mouse](https://e2e.com/docs/reference/desktop#screen-mouse).

- Fix `context.screens({ url })` and `context.waitForScreen({ url })` matching desktop windows by their app name or window title. ([#3187](https://github.com/e2e-inc/e2e/pull/3187))

- Pass desktop window screenshots through without decoding or re-encoding PNG bytes, and crop clipped captures directly on the native thread pool. ([#2956](https://github.com/e2e-inc/e2e/pull/2956))

- Improve the error when launching a macOS app that always runs (such as Finder) to point to `desktop({ attach: true })` instead of raw `Launchd job spawn failed`. ([#2871](https://github.com/e2e-inc/e2e/pull/2871))

- Speed up macOS accessibility snapshots by about 10% by asking the app under test for less per window. ([#4357](https://github.com/e2e-inc/e2e/pull/4357))

- Stabilize node IDs for anonymous and look-alike sibling nodes across unchanged desktop snapshots so repeated observations and actions do not regenerate subtrees and trigger full-tree diffs. ([#3259](https://github.com/e2e-inc/e2e/pull/3259))

- Add support for macOS menu bar status items (exposed as `menuitem` under `menubar`) and menu-bar-only apps with no window or Dock icon. ([#2745](https://github.com/e2e-inc/e2e/pull/2745))

- Fix macOS 27 window reads including system Window-sharing overlays and reporting collapsed toolbar search buttons as `textbox` instead of `button`. ([#2614](https://github.com/e2e-inc/e2e/pull/2614))

- Support `tap()` on macOS toolbar pop-up and menu buttons with open menus surfaced in window snapshots, list bounded available option names on missing-option `selectOption()` errors when exposed on macOS and Windows, and support selecting preset options on editable and non-editable combo boxes (failing with `ACTION_FAILED`, and suggesting `fill()` for editable macOS combo boxes, instead of `UNSUPPORTED_CAPABILITY` or agent `POLICY_DENIED` when no preset matches or no dropdown list exists). ([#3251](https://github.com/e2e-inc/e2e/pull/3251))

- Allow `screen.keyboard.type()` and the agent's untargeted `type` (with `replace: false`) to type into focused read-only controls (such as Terminal.app) and windows with no focused editable field (such as Calculator). ([#3257](https://github.com/e2e-inc/e2e/pull/3257))
  
  Calls with `replace: true` still fail with `ACTION_FAILED` unless the focused control is an editable text field, so select-all and delete never reach a button, list, or read-only terminal.

- Add experimental Windows x64 support to `@e2e-dev/desktop` (with `@e2e-dev/desktop-win32-x64`). ([#2625](https://github.com/e2e-inc/e2e/pull/2625))
  
  ```ts
  targets: [{ name: 'win', engine: desktop({ app: { appPath: 'build/App.exe' } }) }]
  ```
  
  `desktop()` now reports its platform as `macos` or `windows` based on the host OS. See [Desktop](https://e2e.com/docs/desktop).

- Add macOS native menu bar access (`app.menu`) and native key events (`screen.keyboard.press(key, { native: true })`) to `@e2e-dev/electron`. ([#2732](https://github.com/e2e-inc/e2e/pull/2732))
  
  ```ts
  const items = await app.menu.items();
  await app.menu.click(['File', 'Save']);
  await screen.keyboard.press('Meta+s', { native: true });
  ```
  
  Requires macOS Accessibility permission.

- Align engine packages with the required `Engine.platform` contract release (each engine already declares `platform`). ([#2589](https://github.com/e2e-inc/e2e/pull/2589))

- Fix the `INVALID_CONFIG` message from `web()`, `mobile()`, `desktop()`, and `electron()` to show where `app` belongs when it is missing. It now includes an example, tells you to move `app` into the engine call if `app` is set in the target, and shows how to move `app.command` and `app.readyUrl` into `services`. ([#4182](https://github.com/e2e-inc/e2e/pull/4182))

- Stop reading PNG screenshot headers in engines, letting `@e2e-dev/core` resolve screenshot dimensions and scale from the returned PNG bytes. ([#2955](https://github.com/e2e-inc/e2e/pull/2955))

- Fix the `INVALID_CONFIG` messages for `command` in a target or its `app`, and for `app.readyUrl`, to suggest `server()` with `autoStart: false`, so it starts only for targets that use it. The `command` messages also say when to add it to the target's `needs`. ([#4215](https://github.com/e2e-inc/e2e/pull/4215))

- Export `ProviderRecordContext`, `ProviderRecording`, `ProviderRecordingResult`, and `ProviderRecordingStopContext` from `@e2e-dev/web` and `@e2e-dev/mobile`, and move platform-specific recording and launch-argument helpers out of `@e2e-dev/core/engine`. ([#2990](https://github.com/e2e-inc/e2e/pull/2990))

- Updated for the required `ok` and `statusText` fields on `WebResponse`, which the engine contract exports. These engines do not return `WebResponse`. ([#2695](https://github.com/e2e-inc/e2e/pull/2695))

- Fix `getByRole(role, { expanded: false })` matching non-expandable controls (such as plain buttons) on Electron, desktop, and mobile targets. ([#2585](https://github.com/e2e-inc/e2e/pull/2585))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Scroll the matched element into view after `scrollUntilVisible()` finds it, even on the first check. On the web, an element already rendered below the fold scrolls into view without a swipe. On a device, the engine drags a clipped element toward the middle of its scroll container. If the element keeps moving, the search stops trying after at most 10 seconds and still succeeds if the element reads as visible. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  See [screen.scrollUntilVisible](https://e2e.com/docs/reference/screen#screen-scrolluntilvisible).

- Fix Windows controls in windows disabled by a Win32, WinForms, or WPF modal dialog reading as enabled and accepting taps. ([#2819](https://github.com/e2e-inc/e2e/pull/2819))

## 0.1.1

### Patch Changes

- [#2522](https://github.com/e2e-inc/e2e/pull/2522) [`fe8e9bc`](https://github.com/e2e-inc/e2e/commit/fe8e9bce98340c48db2ddafb9b69681132aec169) Thanks [@kdy1](https://github.com/kdy1)! - Closing the last window of an app that keeps running, as most AppKit apps do, no longer fails with "the window stayed open", and reading its windows afterwards no longer fails as an app that does not answer. The driver now reads an app with no window as one with an empty window list.

- [#2522](https://github.com/e2e-inc/e2e/pull/2522) [`fe8e9bc`](https://github.com/e2e-inc/e2e/commit/fe8e9bce98340c48db2ddafb9b69681132aec169) Thanks [@kdy1](https://github.com/kdy1)! - On an app that keeps running with no window, `desktop.keyboard.press()` and a screenshot now fail with `ACTION_FAILED` saying the app runs but has no window. A key, typing, or a screenshot sent to a window that closed while the app runs now fails with `ACTION_FAILED` too. Before, these failed with `APP_NOT_OPEN`, telling you to open an app that was still running.

- [#2523](https://github.com/e2e-inc/e2e/pull/2523) [`432e7df`](https://github.com/e2e-inc/e2e/commit/432e7df07f466d302a8e203b37b03a488f0191e4) Thanks [@kdy1](https://github.com/kdy1)! - Quitting the app now also quits the processes it started whose environment macOS hides, such as `/bin/sh` and the tools it runs, which the launch token alone did not find.

- [#2523](https://github.com/e2e-inc/e2e/pull/2523) [`432e7df`](https://github.com/e2e-inc/e2e/commit/432e7df07f466d302a8e203b37b03a488f0191e4) Thanks [@kdy1](https://github.com/kdy1)! - Quitting the app, at the end of every test or with `desktop.closeApp()`, now also quits the processes the app started that carry its launch token, such as a helper tool, instead of leaving them running into the next test. A killed worker's leftovers were already swept this way.

## 0.1.0

### Minor Changes

- [#2323](https://github.com/e2e-inc/e2e/pull/2323) [`3d27c26`](https://github.com/e2e-inc/e2e/commit/3d27c26bf205d5ed771603037bceca7efe4e6aa4) Thanks [@kdy1](https://github.com/kdy1)! - **Breaking:** the desktop engine no longer runs agent-desktop. It drives macOS through its own Rust driver, loaded into the test process through NAPI-RS and shipped for each Mac in `@e2e-dev/desktop-darwin-arm64` and `@e2e-dev/desktop-darwin-x64`, which npm installs with the engine. Nothing is downloaded on the first run, and the `desktop({ binary })` option is gone: remove it from your config. Keys and typing now reach an app in the background, so `press` and the keyboard capability no longer need physical input. Without `physicalInput`, a `ControlOrMeta` shortcut reaches only the app's menu bar, so Copy, Paste, and Select All still need `physicalInput: true`. An open context menu or pop-up menu is read as part of its window, and a row scrolled out of its list reads as hidden. `desktop.keyboard.press(key)` presses a key into an app with no control that takes keyboard focus, and `getAttribute` reads a node's `label` and `identifier`. Apple's own apps, Mac App Store apps, and builds signed with `restrict`, whose environment macOS hides, can be launched by `appPath` as well as by `bundleId`; they get `-E2EDesktopLaunch=<token>` as their last launch argument, which is how the engine finds the copy it launched. On Windows and Linux, a run that includes a desktop target now stops with `UNSUPPORTED_CAPABILITY` instead of `INVALID_CONFIG`: the config is valid, and the engine does not support the OS.

- [#2403](https://github.com/e2e-inc/e2e/pull/2403) [`aaf9231`](https://github.com/e2e-inc/e2e/commit/aaf923188e5a96966f6a2861a2a69558cc421faa) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** the `desktop` fixture now works like `browser` and `electron`. `desktop.useWindow()` is gone: `desktop.windows()` returns window handles with `title()`, `isActive()`, `isClosed()`, `activate()`, and `close()`, `desktop.waitForWindow(trigger)` runs the step that opens a window and makes it active, and `desktop.window({ title })` waits for a window by title. When the active window closes, `screen` reads the focused window again instead of failing. `desktop.press(key)` is now `desktop.keyboard.press(key)`, beside a new `desktop.keyboard.type(text)`. The `headed` option is now `physicalInput`, since it turns on the real pointer and keyboard, which the run's `--headed` does not.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.

### Patch Changes

- [#2526](https://github.com/e2e-inc/e2e/pull/2526) [`8295190`](https://github.com/e2e-inc/e2e/commit/8295190a5445bc1237aa5c3f052cc549d56cda0f) Thanks [@kdy1](https://github.com/kdy1)! - `e2e doctor` and the start of a run now refuse an `app.appPath` bundle whose executable is missing, as a build cut short can leave it, or has lost its execute permission, naming the file. Before, the bundle passed and the first `app.open()` failed when macOS refused to launch it.

- [#2521](https://github.com/e2e-inc/e2e/pull/2521) [`f2e7336`](https://github.com/e2e-inc/e2e/commit/f2e7336a498b994fa78004376b64e140c55dc723) Thanks [@kdy1](https://github.com/kdy1)! - `press('ControlOrMeta+A')` now presses Command-A, as it does on the web and Electron engines. Before, a capital letter under Command, Control, or Option added Shift, so the app got a different shortcut, such as Command-Shift-A, and the press still succeeded. A capital letter alone, or with Shift, still types a capital.

- [#2368](https://github.com/e2e-inc/e2e/pull/2368) [`c8aca6d`](https://github.com/e2e-inc/e2e/commit/c8aca6de53c72683ba49ff2625992854725822ed) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `app.open()` now says why a launch left no window to drive. When the launched process exits and a copy of the app was already running, the error names that copy and says to quit it first, since a single-instance app hands the launch to it. When the window cannot be read through accessibility, the error says how many windows the last read listed, how many were unreadable, and the failure the last read answered with.

- [#2467](https://github.com/e2e-inc/e2e/pull/2467) [`3e95b05`](https://github.com/e2e-inc/e2e/commit/3e95b0503520115911fd7306246b43efe2e85054) Thanks [@Varshith-Kali](https://github.com/Varshith-Kali)! - `app.open()` reports an unreadable window the same way every time. The launch wait's last read now gets as long as the slowest finished read, within the operation's budget, so "a read ran out of time" only appears when a read was slow, not when the wait ended mid-read.

- [#2525](https://github.com/e2e-inc/e2e/pull/2525) [`dbcfec1`](https://github.com/e2e-inc/e2e/commit/dbcfec109328c593737f7cec3fcfa5f81caaa860) Thanks [@kdy1](https://github.com/kdy1)! - A locator before `app.open()`, or after `desktop.closeApp()`, now fails at once with `APP_NOT_OPEN`, as on the Electron engine. Before, the engine read an empty screen, so a negative assertion such as `not.toBeVisible()` passed on an app that was not running, and a tap waited out its timeout. An app that runs with no window still reads as empty.

- [#2527](https://github.com/e2e-inc/e2e/pull/2527) [`6f47ce8`](https://github.com/e2e-inc/e2e/commit/6f47ce8bec10a9dafa126531f7b2dbac77f2c59b) Thanks [@kdy1](https://github.com/kdy1)! - An expanded row of an outline (`NSOutlineView`) now reads as expanded, so `getByRole('treeitem', { expanded: true })` finds it. AppKit says so through the row's `AXDisclosing`, which the driver did not read.

- [#2374](https://github.com/e2e-inc/e2e/pull/2374) [`0c95a8e`](https://github.com/e2e-inc/e2e/commit/0c95a8e79f4e810b5fa1d23c40b03085b1f45007) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `press` and typing no longer fail with "did not keep keyboard focus" on a control that changes size as it takes focus, such as a search field that grows, when no name or id tells the control apart from its siblings. The driver checks focus by the control itself rather than by its position, which also saves a read of the whole window on every press.

- [#2528](https://github.com/e2e-inc/e2e/pull/2528) [`a8b5668`](https://github.com/e2e-inc/e2e/commit/a8b56682a6a4984c62c4508d024ad8e67eb7d36d) Thanks [@kdy1](https://github.com/kdy1)! - `selectOption` on a tab view now chooses among its tabs only. Before, it also looked at the active tab's content, so a label that matched a control inside the tab pressed that control and reported success, and a text there that matched a tab's label made the tab ambiguous.

- [#2347](https://github.com/e2e-inc/e2e/pull/2347) [`75a9508`](https://github.com/e2e-inc/e2e/commit/75a950897c74a098ff99b13161f245b75620f0e1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A tap on a button of a SwiftUI alert no longer fails with `UNSUPPORTED_CAPABILITY` after the button was pressed and the alert closed.

- [#2525](https://github.com/e2e-inc/e2e/pull/2525) [`dbcfec1`](https://github.com/e2e-inc/e2e/commit/dbcfec109328c593737f7cec3fcfa5f81caaa860) Thanks [@kdy1](https://github.com/kdy1)! - `desktop.keyboard.type()` and the agent's `type` before `app.open()`, or after the app quit, now fail with `APP_NOT_OPEN` and say to open the app, as `press` does, instead of saying that no field has keyboard focus.

- [#2521](https://github.com/e2e-inc/e2e/pull/2521) [`f2e7336`](https://github.com/e2e-inc/e2e/commit/f2e7336a498b994fa78004376b64e140c55dc723) Thanks [@kdy1](https://github.com/kdy1)! - Typing (`keyboard.type`, `pressSequentially`, and the agent's `type`) now waits, up to the key settle time, for the app to take the last key before it answers. Before, a read right after it, such as `inputValue()`, could miss the last character.

- [#2255](https://github.com/e2e-inc/e2e/pull/2255) [`d4086b5`](https://github.com/e2e-inc/e2e/commit/d4086b54930c4ea00d14a799556384989bd1173d) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `screen.scrollTo(edge)` and `locator.scrollTo(edge)`, which scroll the page or a list to its `'top'`, `'bottom'`, `'left'`, or `'right'` edge, as far as it goes. On the web the screen scrolls the page, or the pane under the viewport's center when the page does not scroll; a locator scrolls its node or the nearest ancestor that scrolls. A device drags until a drag moves nothing. The engine contract gains the `scrollTo` action kind, outside SPI v1, which the web and mobile engines declare, so both now need `@e2e-dev/core` and `e2e` 0.25.1 or newer; the desktop engine does not declare it, so `scrollTo` there fails with `UNSUPPORTED_CAPABILITY`.

## 0.0.1

### Patch Changes

- [#1953](https://github.com/e2e-inc/e2e/pull/1953) [`a2d0363`](https://github.com/e2e-inc/e2e/commit/a2d0363128c95288b8e43d50029dc7a14b40c002) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/desktop`, the desktop engine. `engine: desktop()` drives a native app on macOS through agent-desktop's accessibility commands: observation, the `screen` locators and actions, test ids, secret fills over stdin, masked screenshots, and the `desktop` fixture. The app runs in the background and gets only a few variables of the run's environment. The engine downloads its pinned agent-desktop release on the first run.

- [#2056](https://github.com/e2e-inc/e2e/pull/2056) [`53f5cf6`](https://github.com/e2e-inc/e2e/commit/53f5cf603180e258c126f9afb6159f1cdd55ecf0) Thanks [@kdy1](https://github.com/kdy1)! - `desktop()` fixes. `e2e run --headed` launches the app in the foreground. `selectOption` refuses an editable combo box, `press` refuses a key agent-desktop cannot press, and a screenshot that cannot mask a password field fails with `POLICY_DENIED`. A read retries instead of passing as an empty screen, and keys and clicks no longer land on a control or window other than the one meant. `desktop()` returns `DesktopEngine`, so a config that infers its type declares under pnpm.

- [#2091](https://github.com/e2e-inc/e2e/pull/2091) [`202f121`](https://github.com/e2e-inc/e2e/commit/202f1216673f16a194f42b10e1d6ff85671d1288) Thanks [@kdy1](https://github.com/kdy1)! - More `desktop()` fixes. `@e2e-dev/desktop` now needs `@e2e-dev/core` and `e2e` 0.25.0 or later: it reports the `readonly` state `toBeEditable` reads. A read on a locked screen, a read cut short, or one agent-desktop says may be retried reads again instead of passing as an empty screen or failing for good; a minimized window, a control with no size, and everything under a hidden node read as hidden. Window titles come from accessibility, so they are right without Screen Recording permission. Node ids stay put across partial and interactive reads, and a key goes to a look-alike field only when its name and developer id still match. Screenshots: one withheld for a password field fails with `POLICY_DENIED` (a window deeper than `maxDepth` too); `toHaveScreenshot` captures again after a capture that failed; agent-desktop's raw capture never stays in the system temporary directory; static text and a window locator count as in view. `desktop({ maxDepth })` takes 1 to 50, `desktop(null)` is refused, quit shortcuts such as `ControlOrMeta+q` are refused before focus moves, `press` reaches a window on another Space, and `app.open()` works again after a failed launch. The cleanup of a killed worker's state tells it from a later process with its id, in any time zone.

- [#2147](https://github.com/e2e-inc/e2e/pull/2147) [`1501cf1`](https://github.com/e2e-inc/e2e/commit/1501cf114344a97cdee8454b775eddc48672ce23) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `app.url` takes a `file:` URL: one file on this machine, which a browser the engine launches opens with no server, such as `pathToFileURL('dist/index.html').href`. A host or a directory is `INVALID_APP_URL`. On such a target, `app.open`, `browser.goto`, and the agent's `navigate` take a `file:` URL only for a file in that file's directory or below it, with symbolic links resolved; a file outside it and any directory stay `POLICY_DENIED`, and so does every `file:` URL on a target whose app is not a file. When a link or a script in the page takes the browser outside that directory, no agent step, trace, or failure report is given the screen there, and the agent is sent no screenshot of a file app at all: `agent.assert` with `vision: true` judges from the tree, `vision: 'only'` is `POLICY_DENIED`, and neither `agent.assert` nor a failure keeps a screenshot. A `video` you turn on still records wherever the browser goes. A file has no site, origin, or readiness poll: frames that load another document stay out of observations, `environment` defaults to `'test'`, an `app.command` beside it needs `app.readyUrl`, and a `web()` target with a browser provider, `connect`, `headers`, or `basicAuth` refuses it. An engine opens a file app only when it declares `fileApps: true` on `@e2e-dev/core/engine`, which `web()` does; for any other engine a file `app.url` fails at config load, and `validateApp` is told with `fileApp: true`. `mobile()` and `desktop()` do not declare it.

- [#2175](https://github.com/e2e-inc/e2e/pull/2175) [`6ad8924`](https://github.com/e2e-inc/e2e/commit/6ad89248445f03b66038b7f0d299a3a002e73f99) Thanks [@satya164](https://github.com/satya164)! - An engine fixture is now `undefined` on a target whose engine doesn't have it, so a test with `device` can be run on web. Before, the run failed with `COLLECTION_ERROR`. The fixtures of every target are typed with the config's type as the third type argument: `test.extend<{}, {}, typeof config>()`, with `as const satisfies E2EConfig` on the config object. With `platforms` on a test, its fixtures are typed for the targets that run it.

- [#1903](https://github.com/e2e-inc/e2e/pull/1903) [`11de64b`](https://github.com/e2e-inc/e2e/commit/11de64b8bf4921436fe65c0c8dbe07b593a48187) Thanks [@luke-h1](https://github.com/luke-h1)! - `app.launchArguments` and `device.openApp({ launchArguments })` also take an object of argument name to string, number, boolean, or list of strings, such as `{ AppleLanguages: ['fr'], AppleLocale: 'fr_FR' }`. Write a name without its leading dash: `{ AppleLocale: 'fr_FR' }`, not `{ '-AppleLocale': 'fr_FR' }`. A dashed name in `app.launchArguments` fails at config load with `INVALID_CONFIG`, and one passed to `device.openApp` fails that call with `INVALID_ARGUMENT`. On iOS, `mobile()` sends each entry as `-name value`, and so does `desktop()` on macOS. On Android, each entry is an `am start` extra of the value's type: `--es`, `--ez`, `--ei` (`--el` beyond Java's `int`), `--ef`, or `--esa` for a list. An Android object fails when it holds one of Apple's arguments, such as `AppleLocale`, or a list that `am start` would change: an empty list, or an item that is empty, holds a comma, or ends in a backslash. A list of strings still goes to the launch command as given. `EngineAppInfo.launchArguments` stays a list of strings. An engine that declares `launchArgumentValues: true` receives an object in `EngineAppInfo.launchArgumentValues`; for any other engine an object fails at config load. `@e2e-dev/core/engine` exports the types, the shape check `checkLaunchArguments`, and `appleUserDefaults`, which spells an object as `-name value` arguments for an iOS or macOS app.

- [#2149](https://github.com/e2e-inc/e2e/pull/2149) [`7838198`](https://github.com/e2e-inc/e2e/commit/7838198caf77703bfa34d951cde2ed70a0d092d3) Thanks [@michal-e2e](https://github.com/michal-e2e)! - **Breaking:** Tests get a built-in `request` fixture for HTTP calls. `await request.post('/api/orders', { json: { sku: 'A1' } })` sends a request to a path on the app URL or to an absolute URL, shows in the report as a step, and stops at its `timeout` or the action timeout. It returns a `WebResponse`, the type `browser.waitForResponse` and `route.fetch()` return, which `@e2e-dev/core` and `e2e` now export too. It does not send the browser's cookies. A project fixture already named `request` now extends the built-in one, and one declared with its own type through `test.extend<{ request: ... }>({ request: ... })` no longer compiles, so rename it. An engine can no longer contribute a fixture named `request`.
