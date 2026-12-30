# @e2e-dev/electron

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

- **Breaking:** `getByRole` in Electron now follows W3C accessible names for `listitem`, `status`, and `alert` and no longer treats bare `contenteditable` elements without an explicit role as `textbox`, matching `web()` and Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  #### Migration
  
  ```diff
  - screen.getByRole('listitem', 'Row text')
  - screen.getByRole('textbox') // bare <div contenteditable>
  + screen.getByRole('listitem').filter({ hasText: 'Row text' })
  + screen.locator('[contenteditable]') // or add role="textbox"
  ```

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

- **Breaking:** Remove `ToolContext.read()`, `StepExecutorContext.read()`, and the optional `EngineSessionHandle.readStyle()` hook. ([#3007](https://github.com/e2e-inc/e2e/pull/3007))
  
  #### Migration
  
  Move exact CSS checks into web tests. Read-only tools and executors can still call `observe()` for redacted text, the node tree, or screenshots.
  
  ```diff
  - const { style } = await getToolContext(options).read({ id }, { style: ['color'] });
  - return style.color;
  + const color = await context.evaluate(() => getComputedStyle(document.querySelector('[role="alert"]')!).color);
  + expect(color).toBe('rgb(255, 0, 0)');
  ```
  
  Remove `readStyle` from custom engines and drop imports of `ExecutorReadOptions`, `ExecutorReadResult`, `ComputedStyleProperty`, `ComputedStyleValues`, and `validateComputedStyleProperties`. Upgrade browser and Electron engines alongside `@e2e-dev/core`.

- **Breaking:** Remove the `electron` fixture, `expect(context)` window matchers, and the `Electron`, `ElectronWindow`, `ElectronExpectation`, `WindowMatcher`, and `ElectronLaunchOptions` types. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  #### Migration
  
  Use `app.open({ restart: true })` to restart. Replace `app.clearState()` with `context.storage.clear()`, then `app.open()`. Take screenshots and control recordings through `screen`.
  
  Replace `context.launch()` or `electron.launch()` with `app.open()`. Use `ElectronAppOpenOptions` for launch options. Register dialogs and wait for downloads on `context`.
  
  `app.open({ launchArguments, env, cwd })` overrides apply to one launch. After a close or restart, pass them again or the target's defaults apply.
  
  ```diff
  - test('opens settings', async ({ electron }) => {
  -   await electron.launch({ launchArguments: ['--dev'] });
  -   await electron.waitForWindow(() => electron.locator('#settings').tap());
  -   await expect(electron).toHaveTitle('Settings');
  + test('opens settings', async ({ app, context, screen }) => {
  +   await app.open({ launchArguments: ['--dev'] });
  +   const settings = await context.waitForScreen(() => screen.locator('#settings').tap());
  +   await expect(settings).toHaveTitle('Settings');
    });
  ```
  
  | Removed | Replacement |
  | --- | --- |
  | `app.back()` | `screen.back()` on the window you want |
  | `context.windows()` | `context.screens()` |
  | `context.waitForWindow()` | `context.waitForScreen()` |
  | `context.evaluate()` | `app.evaluate()` in the main process |
  | `context.menu` | `app.menu` |
  | `context.userDataDir` | `app.userDataDir` |
  | `absolutePath` on a download from `context.waitForDownload()` | `path`, which is absolute |
  
  Each screen has its own `keyboard`, `mouse`, `evaluate()`, and `waitForURL()`. Call `activate()` to switch the agent to that window. Electron rejects `screen.navigate()` with `UNSUPPORTED_CAPABILITY`.
  
  `screen.title()` reads the selected window. An empty document title falls back to the OS title. A renderer timeout fails with `ACTION_FAILED`.
  
  After a renderer crash, `context.screens({ title })` still matches the OS window title. Direct title reads and title assertions fail with `APP_NOT_OPEN` until reload.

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

- Fix `getByRole('link', { name })` on Chromium naming an image-map `<area href>` by its `title` instead of its `alt` text. The link is now named by `alt` when it has one, as in Playwright. ([#4053](https://github.com/e2e-inc/e2e/pull/4053))

- Fix `toHaveRole('link')` on an image-map `<area href>` and `toHaveRole('listbox')` on a `<datalist>` failing with `no role`. Both now read the role Playwright reads. ([#3808](https://github.com/e2e-inc/e2e/pull/3808))

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- Fix `isEnabled()`, `toBeEnabled()`, and `getByRole(..., { disabled: true })` treating `aria-disabled="true"` as disabled on an element whose role does not support it, such as a `<div>`, a `<li>`, or an `<a>` without `href`. As in Playwright, these elements read as enabled. ([#3790](https://github.com/e2e-inc/e2e/pull/3790))

- Fix `inputValue()` and `toHaveValue()` reading a custom `combobox`, `textbox`, or `searchbox` that is not a native form control as `""`, so `toHaveValue('')` passed after the user picked an option. They now read the text the widget shows, such as the option a select-only combobox displays, as Chromium reports its value. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Improve observation speed on large pages with non-ASCII text. ([#2978](https://github.com/e2e-inc/e2e/pull/2978))

- Fix `getByRole('region')` and `getByRole('form')` skipping a `<section>` or `<form>` whose `aria-label` is blank (`aria-label=""`) on Chromium and Electron. As in Playwright, an `aria-label` or `aria-labelledby` attribute now gives it the landmark role even when its value is empty. ([#4050](https://github.com/e2e-inc/e2e/pull/4050))

- Fail an agent's next observation with a dialog nothing answered, as every other step already failed. ([#2991](https://github.com/e2e-inc/e2e/pull/2991))

- Prevent timed-out steps from sending another input after the deadline. ([#2683](https://github.com/e2e-inc/e2e/pull/2683))

- Fix `isChecked()` throwing `ACTION_FAILED` on an element inside a `role="checkbox"`, `radio`, or `switch` button that has no `aria-checked` yet. It now returns `false`, as Playwright does, and `toBeChecked()` reports the button as unchecked. ([#3879](https://github.com/e2e-inc/e2e/pull/3879))

- Fix `screen.tree()` and `toHaveRole('form')` reading a named `<form>` as a textbox on Chromium and WebKit when it holds a control named `isContentEditable`. ([#4597](https://github.com/e2e-inc/e2e/pull/4597))

- Fix `isVisible()`, `toBeHidden()`, and `{ visible: true }` on Chromium and WebKit treating a `display: contents` element with text in the body of a closed `<details>` as visible. It is now hidden, as Firefox already reported. ([#4603](https://github.com/e2e-inc/e2e/pull/4603))

- Fix Electron console entries in `app.logs` showing a `Date` as `{}` and a `RegExp`, `Map`, `Set`, DOM node, or `Promise` as a list of its internal properties. These arguments now print as V8 describes them, such as the date string, `/^\d+$/g`, or `Map(1)`. ([#3298](https://github.com/e2e-inc/e2e/pull/3298))

- Fix `textContent()`, `toHaveText()`, and `toContainText()` reading `""` for an element in a `content-visibility: auto` row below the fold, such as a button in a long inbox list, and leaving those rows out of the list's own text. They now read the rows' text, as Playwright does. ([#3848](https://github.com/e2e-inc/e2e/pull/3848))

- Fix `getByRole()` giving an empty name to a button whose icon sets CSS `content: url(...) / "Dismiss"` on the element itself. The alternative text after `/` now names the element on Chromium, so `getByRole('button', { name: 'Dismiss' })` finds it, as in Playwright. ([#3920](https://github.com/e2e-inc/e2e/pull/3920))

- Fix `getByRole()` leaving out CSS alternative text after a gradient, such as `content: radial-gradient(...) / "unread"` on a button's `::after`, on Chromium. The text after `/` is now part of the name, so `getByRole('button', { name: 'Support unread' })` finds the button, as in Playwright. ([#4049](https://github.com/e2e-inc/e2e/pull/4049))

- Fix `getByRole('button', { expanded: true })` not finding an open `<details role="button">`. A `<details>` element now takes its expanded state from its `open` attribute, as Playwright does. ([#3883](https://github.com/e2e-inc/e2e/pull/3883))

- Fix `toBeExpanded()` failing and `.not.toBeExpanded()` passing on an open `<details>` element. `screen.tree()` now marks it `[expanded]`, because a `<details>` element of any role takes its expanded state from its `open` attribute, as Playwright does. ([#4560](https://github.com/e2e-inc/e2e/pull/4560))

- Fix `getByLabel()` finding nothing, and form fields losing their `<label>` names in `screen.tree()` and `getByRole()`, on pages that replace `window.Document`, as MooTools does. ([#3419](https://github.com/e2e-inc/e2e/pull/3419))

- Fix screenshots showing the text caret inside shadow roots that reset inherited styles. ([#2692](https://github.com/e2e-inc/e2e/pull/2692))

- Fix `getByRole()` filtering by a surrounding control's disabled or checked state instead of the matched element's state. `inputValue()` now reads a nested widget's own value, such as a meter inside a radio. ([#3761](https://github.com/e2e-inc/e2e/pull/3761))

- Fix `getByRole()` mixed-state evaluation for explicit role overrides and indeterminate radios, and exclude name-prohibited roles, `aria-placeholder`, and editor placeholders from strict role accessible names. ([#3272](https://github.com/e2e-inc/e2e/pull/3272))

- Fix strict `getByRole()` naming a `contenteditable` textbox by its `placeholder` attribute in Chromium and Electron. `getByRole('textbox', { name, exact: true })` now finds such an editor only by its `aria-label`, `aria-labelledby`, or `title`, as in Playwright. The agent's observation still shows the placeholder as its name. ([#3801](https://github.com/e2e-inc/e2e/pull/3801))

- Fix the agent's `type` tool with `replace: true` adding to the field's text when the app handles Ctrl+A or Cmd+A itself. The field now holds only the new text, as on the web. ([#4664](https://github.com/e2e-inc/e2e/pull/4664))

- Fix `screen.back()` sometimes returning before a cross-site frame went back, so a read right after it could still see the frame's later page. ([#3660](https://github.com/e2e-inc/e2e/pull/3660))

- Fix `app.open()` returning on the initial `about:blank` document before the first page loads. If Electron refuses `onDialog('accept')` or `onDialog('dismiss')`, the next step now fails with `ENGINE_FAILURE`. ([#3651](https://github.com/e2e-inc/e2e/pull/3651))

- Fix `check()` and `uncheck()` in Electron apps reversing a state the app set while the action waited for the control to become enabled, then failing with `ACTION_FAILED`. The state is now read again just before the click, so a box already in the wanted state is left alone. ([#3520](https://github.com/e2e-inc/e2e/pull/3520))

- Fail a click, check, tap, or key press at once, not at its timeout, when the DevTools connection to the app drops while the input waits for its window to close. ([#3659](https://github.com/e2e-inc/e2e/pull/3659))

- Fix `close()` on a `<webview>` guest screen timing out with `ACTION_FAILED`. The call now resolves, the screen reports `isClosed()`, and `context.screens()` no longer lists it. ([#4629](https://github.com/e2e-inc/e2e/pull/4629))

- Fix `click()`, `dblclick()`, `tapAt()`, locator `press()`, `screen.keyboard.press()`, native checkbox `check()` and `uncheck()`, and native radio `check()` failing with `ACTION_FAILED` when the action closes its own window and the app stays open. ([#3063](https://github.com/e2e-inc/e2e/pull/3063))
  
  Actions still fail with `ACTION_FAILED` if the app is quitting, if the `EnableNodeCliInspectArguments` fuse is off, or if `check()` or `uncheck()` leaves the control unchanged. On a custom ARIA control, `check()` and `uncheck()` can still fail with `ACTION_FAILED` when the change closes the window.

- Fix every object an Electron app passed to `console.*`, from a window or the main process, staying in the app's memory for the rest of the run. The engine now releases them once it has read the line, and `console.log(Symbol('id'))` is logged as `Symbol(id)` instead of `undefined`. ([#3524](https://github.com/e2e-inc/e2e/pull/3524))

- Fix `appLog` on `electron()` targets keeping the first 50 and last 49 characters of a long string logged inside an object or array, which could show part of a secret. Such a string is now written as `…`. ([#3086](https://github.com/e2e-inc/e2e/pull/3086))

- Fix `app.logs`, `screen.logs`, and `app.errors` in `@e2e-dev/electron` so they read console values and error names the same way as `@e2e-dev/web` and Playwright. ([#4385](https://github.com/e2e-inc/e2e/pull/4385))
  
  A logged object or array no longer ends with `, …`, a getter property prints as `undefined`, and an array-like value lists only its indexed items. An uncaught error reports an inherited name apart from its message, and keeps an empty own `name` empty.

- Fix `screen.keyboard`, `screen.mouse`, and `screen.screenshot()` on a window whose renderer crashed. They passed silently, failed with a raw protocol error, or timed out, and now fail with `APP_NOT_OPEN` as locator actions do. ([#4539](https://github.com/e2e-inc/e2e/pull/4539))

- Fix `screen.locator()` on `electron()` failing with `INVALID_LOCATOR` ("Maximum call stack size exceeded") when a valid CSS selector matches very many elements. The locator now fails with the documented error for windows with more than 50,000 elements. ([#4662](https://github.com/e2e-inc/e2e/pull/4662))

- Fix `app.logs` and `app.errors` picking up what an app window's DevTools logs and throws when the app calls `webContents.openDevTools()`. ([#4533](https://github.com/e2e-inc/e2e/pull/4533))

- Fix `Cannot find module 'devtools-protocol/types/protocol-mapping.js'` when type-checking a project that imports `@e2e-dev/electron` with `skipLibCheck: false`. ([#3968](https://github.com/e2e-inc/e2e/pull/3968))

- Fix `getByDisplayValue()` in Electron matching a checkbox, a radio button, or a custom ARIA widget by its value. It now matches only an input, a textarea, or a select, as on the web. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix Electron cleanup when a context's user-data directory cannot be deleted. The context's recordings and downloads are still removed, and the runtime's teardown no longer fails again with the same error. ([#3495](https://github.com/e2e-inc/e2e/pull/3495))

- Fix `e2e doctor` reporting that a run can start when `electron({ cwd })` names a directory that does not exist. It now fails with the same problem `e2e run` reports. ([#4569](https://github.com/e2e-inc/e2e/pull/4569))

- Fix `context.waitForDownload()` waiting until its timeout and failing with `ACTION_FAILED` when the app cancels the download inside its own `will-download` listener. The wait now fails at once with `ENGINE_FAILURE`, as it does for a download the app cancels later. ([#4624](https://github.com/e2e-inc/e2e/pull/4624))

- Fix `context.waitForDownload` waiting out its whole timeout when the server answers the download with an error status such as 500. It now fails at once with `ACTION_FAILED`, as on web Chromium, and so does a download that Electron interrupts for another reason, such as a 404. ([#4637](https://github.com/e2e-inc/e2e/pull/4637))

- Fix `app.getPath('downloads')` pointing at a folder that does not exist until the first browser download, so an app that writes its own file there failed with `ENOENT` under test. ([#4483](https://github.com/e2e-inc/e2e/pull/4483))

- Fix `screen.evaluate` and `app.evaluate` on `electron()` targets so the `EVALUATE_FAILED` error keeps every line of a thrown error's message, and the `message` of a thrown plain object, in place of only the first line or `Object`. ([#4488](https://github.com/e2e-inc/e2e/pull/4488))

- Fix `screen.evaluate()` failing with `APP_NOT_OPEN` when its window closes during the call while the app stays open. It now fails with `ACTION_FAILED`, as the docs say. ([#4631](https://github.com/e2e-inc/e2e/pull/4631))

- Fix `screen.reload()` and `screen.back()` resolving when the page does not load. They now fail with `ACTION_FAILED`, as on the web engine. ([#4522](https://github.com/e2e-inc/e2e/pull/4522))

- Fix a cancelled video recording start cancelling the shared ffmpeg download for every other concurrent caller. The shared download now keeps running, and a cancelled caller fails with `CANCELLED` instead of `ELECTRON_INSTALL_FAILED`. A download that takes longer than 5 minutes now fails with `ELECTRON_INSTALL_FAILED`, so the next recording starts a fresh one. ([#3142](https://github.com/e2e-inc/e2e/pull/3142))

- Fix input right after `app.open()` being lost. `app.open()` now waits until the first window has run its deferred and module scripts and drawn a frame, so an `autofocus` field has focus (on Linux) and handlers from a slow bundle are attached. ([#4641](https://github.com/e2e-inc/e2e/pull/4641))

- Fix `app.open()` hanging on startup dialogs, and locators missing closed shadow roots created by the first script, in apps launched with `appPath`. Packaged apps launched without `appPath` are unchanged. Traces also capture Chromium messages from the initial page load. ([#3513](https://github.com/e2e-inc/e2e/pull/3513))

- Fix `tap()`, `fill()`, and other Electron actions failing or hanging inside forms with fields named after DOM properties, such as `getRootNode` or `parentElement`. ([#3969](https://github.com/e2e-inc/e2e/pull/3969))

- Improve `fill`, `check`, `selectOption`, and `setInputFiles` on `@e2e-dev/electron` (label targets, `contenteditable`, `ElementInternals` switches, focus-reordered selects, and `webkitdirectory` directory uploads). ([#2514](https://github.com/e2e-inc/e2e/pull/2514))
  
  In-memory uploads now have no disk path (`webUtils.getPathForFile()` returns `""`); pass a file path when the app needs a disk-backed file.

- Fix `toBeInViewport()` failing on buttons inside a form with a field named `getRootNode`. ([#3760](https://github.com/e2e-inc/e2e/pull/3760))

- Fix `getByLabel()` matching elements without a label, such as buttons named by their own text. ([#2960](https://github.com/e2e-inc/e2e/pull/2960))
  
  `getByLabel()` now matches only elements labeled by `aria-label`, `aria-labelledby`, or a `<label>`, as on `web()` for exact string queries.

- Fix `screen.keyboard.down()` and `screen.mouse.down()` losing held state across window switches, and reject additional engine-owned Electron launch flags and invalid env var names. ([#2472](https://github.com/e2e-inc/e2e/pull/2472))

- Speed up locator actions and assertions in `@e2e-dev/electron`. Fix mouse moves and scrolling that could stall for a second at a time in hidden Linux windows. ([#3031](https://github.com/e2e-inc/e2e/pull/3031))
  
  Keep locators working after a `javascript:` link replaces the document. Treat arguments after `--` as app arguments when choosing Chromium switches.

- Fix `keyboard.press()` sometimes failing with `ACTION_FAILED` when the key closes its own window right after the window finished loading. ([#3659](https://github.com/e2e-inc/e2e/pull/3659))

- Fix `app.open()` silently dropping an unfinished last stderr line from `APP_NOT_OPEN` when another process keeps the app's stderr open. The error now gives the length of that line, without its text. ([#3998](https://github.com/e2e-inc/e2e/pull/3998))

- Fix `app.open()` sometimes omitting the last line of stderr when an Electron app quits during startup. ([#3543](https://github.com/e2e-inc/e2e/pull/3543))

- Fix `app.open()` returning on an app that was still quitting, and `app.evaluate` failing with "the app quit while app.evaluate ran" when its function returned as the app quit. ([#3514](https://github.com/e2e-inc/e2e/pull/3514))
  
  A click, tap, or key press sent to a window that just closed while the app stays open now fails with `ACTION_FAILED` instead of `APP_NOT_OPEN`.

- Allow agent steps, screenshots, video, and window titles in windows that show a local `file:` page outside the app's directory. ([#4448](https://github.com/e2e-inc/e2e/pull/4448))

- Add support for `app.logs`, `app.errors`, `screen.logs`, and `screen.errors` to read window console messages, main-process logs, uncaught errors, and renderer crashes. ([#2898](https://github.com/e2e-inc/e2e/pull/2898))
  
  ```ts
  await app.open();
  await screen.getByRole('button', 'Save').tap();
  
  expect(await app.errors.snapshot()).toEqual([]);
  const logs = await screen.logs.snapshot();
  ```
  
  See [Console logs and errors](https://e2e.com/docs/reference/electron#console-logs-and-errors).

- Fix `context.waitForDownload()` failing when the download's name is longer than 255 bytes. The engine now shortens the saved file's name to fit, with its extension kept, and `suggestedFilename` keeps the full name. ([#4531](https://github.com/e2e-inc/e2e/pull/4531))

- Add macOS native menu bar access (`app.menu`) and native key events (`screen.keyboard.press(key, { native: true })`) to `@e2e-dev/electron`. ([#2732](https://github.com/e2e-inc/e2e/pull/2732))
  
  ```ts
  const items = await app.menu.items();
  await app.menu.click(['File', 'Save']);
  await screen.keyboard.press('Meta+s', { native: true });
  ```
  
  Requires macOS Accessibility permission.

- Fix locator reads and assertions such as `count()` and `toBeVisible()` failing with `ENGINE_FAILURE` "Inspected target navigated or closed" when the window navigates to another site during the read. They now retry on the new page, as on web Chromium. ([#4635](https://github.com/e2e-inc/e2e/pull/4635))

- Fix locator reads and assertions such as `not.toBeVisible()`, `toBeHidden()`, and `toHaveCount(0)` passing while the app runs with no open window. They now fail with `APP_NOT_OPEN`, as screenshots and actions already do. ([#4638](https://github.com/e2e-inc/e2e/pull/4638))

- Fix `app.open()` sometimes leaving the app closed when a tap closes the last window and the app quits. `app.open()` now waits for that quit and launches the app again, so the next action no longer fails with `APP_NOT_OPEN`. ([#4558](https://github.com/e2e-inc/e2e/pull/4558))

- Fix `fill()` on `<input type="range">` for `electron()` targets to reject empty or non-numeric values with `ACTION_FAILED` instead of silently snapping the slider to its midpoint. ([#3072](https://github.com/e2e-inc/e2e/pull/3072))

- Fix `app.open()` failing with `APP_NOT_OPEN` when `TMPDIR` is a relative path. `app.userDataDir` is now always an absolute path. ([#4574](https://github.com/e2e-inc/e2e/pull/4574))

- Fix an app instance started by Electron's `app.relaunch()` that kept running after `app.close()`, or made the next `app.open()` fail with `APP_NOT_OPEN`. On macOS and Linux, the engine now ends it when the old instance quits. ([#4534](https://github.com/e2e-inc/e2e/pull/4534))

- Fix `screen.reload()` failing with `ACTION_FAILED` when it is called right after a window's renderer crashes. The reload now recovers the crashed window. ([#4576](https://github.com/e2e-inc/e2e/pull/4576))

- Use the `navigation` timeout budget for Electron `screen.reload()` so MCP navigation timeouts apply consistently with `@e2e-dev/web`. ([#3075](https://github.com/e2e-inc/e2e/pull/3075))

- Fix `context.storage.clear()` on a closed Electron context recreating its deleted user-data directory instead of failing with `INVALID_STATE`. ([#2884](https://github.com/e2e-inc/e2e/pull/2884))

- Fix `selectOption('Next day')` in Electron apps never matching an option labelled `Next&nbsp;day`, then timing out with an error that lists an identical-looking label. Option labels now match with whitespace normalized on both sides, and an exact match still wins. ([#3522](https://github.com/e2e-inc/e2e/pull/3522))

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix several Electron actions to behave like the web engine: ([#4523](https://github.com/e2e-inc/e2e/pull/4523))
  
  - `selectOption()` refuses an option marked `aria-disabled="true"` and a `<select>` with no box on screen.
  - `setInputFiles([])` fires `input` and `change` on an input that has no files.
  - `check()` and `uncheck()` on a hidden checkbox click a part of its label that is not a link.
  - `selectOption({ label })` picks the first option whose label matches once white space is normalized, as on web, even when a later option matches exactly.
  - `selectOption()` works through the label of a `<select>`, and `tap()` reaches an element styled `display: contents`.
  - `pressSequentially()` and the agent's typing reach a focused select, button, link, checkbox, or range input.

- Fix Electron launches timing out when the first page opens a dialog before the engine starts listening for it. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))

- Fix `APP_NOT_OPEN` leaving out the error and stack that the app's main script threw at load. ([#4530](https://github.com/e2e-inc/e2e/pull/4530))
  
  The message now quotes up to 20 lines of stderr instead of 10, and keeps a line that repeats later in the output.

- Fix `swipe()` on `electron({ touchscreen: true })` sometimes scrolling a few pixels short of its `distance` when the page did not keep scrolling after the finger lifted. ([#3663](https://github.com/e2e-inc/e2e/pull/3663))

- Fix `screen.swipe()` and locator `swipe()` scrolling the wrong distance in a window with a zoom factor. A swipe now scrolls the requested share of the viewport or element at every zoom. ([#4535](https://github.com/e2e-inc/e2e/pull/4535))

- Fix `electron({ touchscreen: true })` taps that could land on what was under an element before its transition started. ([#3662](https://github.com/e2e-inc/e2e/pull/3662))

- Fix `timeout: 0` gestures in `launch()` sessions allowing the next gesture to start before keys or mouse buttons are released. ([#2823](https://github.com/e2e-inc/e2e/pull/2823))

- Send touch input for `longPress()`, `dragTo()`, `swipe()`, `check()`, `uncheck()`, `screen.swipe()`, file-chooser taps in `setInputFiles()`, and agent long presses, drags, and swipes with `electron({ touchscreen: true })`. ([#3357](https://github.com/e2e-inc/e2e/pull/3357))
  
  Touch actions on an element wait for it to stop moving. A touch `swipe()` can coast past `distance`, and a `distance` above `0.65` splits into equal drags that each take `duration`. A touch `dragTo()` sends touch events rather than HTML drag and drop (`draggable="true"`).
  
  See [touchscreen](https://e2e.com/docs/reference/electron#touchscreen).

- Add `electron({ touchscreen: true })` to emulate a touchscreen in every window and every frame of an Electron app. ([#2909](https://github.com/e2e-inc/e2e/pull/2909))
  
  `tap()`, `doubleTap()`, `screen.tapAt()`, and `screen.doubleTapAt()` send touch input, while `click()`, `dblclick()`, `hover()`, `secondaryTap()`, and `screen.mouse` stay mouse input. On Electron 45 and newer, `navigator.maxTouchPoints` reads `1`; older releases read `0`.
  
  ```ts
  export default defineConfig({
    targets: [{ name: 'electron', engine: electron({ app: { appPath: '.' }, touchscreen: true }) }],
  });
  ```
  
  See [touchscreen](https://e2e.com/docs/reference/electron#touchscreen).

- Fix `screen.tree()` and `screen.debug()` failing with `LOCATOR_NOT_FOUND: node became stale` when the window loads another document during the read. The read now retries on the new document until the call's timeout. ([#4636](https://github.com/e2e-inc/e2e/pull/4636))

- Fix `screen.tree()` and `screen.debug()` sometimes failing with `LOCATOR_NOT_FOUND: node became stale` when the window navigates to another page during the read. ([#4639](https://github.com/e2e-inc/e2e/pull/4639))

- Fix Electron videos losing their end when the app's window sat still for a few minutes before the test finished. The recording now encodes a still window as it goes, so `video/video.webm` is no longer cut short when ffmpeg runs out of time to finalize it. ([#3518](https://github.com/e2e-inc/e2e/pull/3518))

- Fix videos that shrank a window much larger than the first one recorded, such as a main window opened after a splash window. The recording now goes on in a new video part large enough for both windows. ([#4566](https://github.com/e2e-inc/e2e/pull/4566))

- Fix `screen.title()`, `toHaveTitle()`, and `context.screens({ title })` giving a `WebContentsView` or `<webview>` guest with no document title the title of its host window. Such a screen now has an empty title. ([#4626](https://github.com/e2e-inc/e2e/pull/4626))

- Fix `fill()`, `pressSequentially()`, `press()`, and `screen.keyboard` on a `webview` guest screen typing into the field the host window had focused, or into nothing. The keys now reach the guest, and the action fails with `ACTION_FAILED` when its `<webview>` element cannot take focus. ([#4485](https://github.com/e2e-inc/e2e/pull/4485))

- Fix `screen.reload()` on a `<webview>` guest screen, which reloaded the host window and closed the guest's screen. It now reloads only the guest, and the screen stays open. ([#4526](https://github.com/e2e-inc/e2e/pull/4526))

- Fix `screen.mouse.wheel()` resolving before hidden Linux windows (`show: false`) apply the scroll. ([#2827](https://github.com/e2e-inc/e2e/pull/2827))

- Fix `EPERM` errors on Windows when `context.storage.clear()` or test teardown deletes app data that Electron's helper processes still hold open. ([#3650](https://github.com/e2e-inc/e2e/pull/3650))

- Fix `toHaveScreenshot` and agent screenshots of an Electron window with a zoom factor showing only part of the window or leaving most of the image blank. ([#4512](https://github.com/e2e-inc/e2e/pull/4512))

- Align engine packages with the required `Engine.platform` contract release (each engine already declares `platform`). ([#2589](https://github.com/e2e-inc/e2e/pull/2589))

- Fix the `INVALID_CONFIG` message from `web()`, `mobile()`, `desktop()`, and `electron()` to show where `app` belongs when it is missing. It now includes an example, tells you to move `app` into the engine call if `app` is set in the target, and shows how to move `app.command` and `app.readyUrl` into `services`. ([#4182](https://github.com/e2e-inc/e2e/pull/4182))

- Stop reading PNG screenshot headers in engines, letting `@e2e-dev/core` resolve screenshot dimensions and scale from the returned PNG bytes. ([#2955](https://github.com/e2e-inc/e2e/pull/2955))

- Fix `isEnabled()`, `toBeEnabled()`, `toBeDisabled()`, `getByRole(..., { disabled: true })`, and raw `role=...[disabled]` selectors in Chromium reading a `<fieldset disabled>` itself and every option of a `<select disabled>` as disabled. As in Playwright, only the controls inside the fieldset and the select itself are disabled. ([#3674](https://github.com/e2e-inc/e2e/pull/3674))

- Fix `toHaveAccessibleName()` reading an unlabelled file input as `""` or its `title`, and a labelled submit, reset, or button input as its `<label>`. A file input is now `Choose File`, and a button input is its value, its `Submit` or `Reset` default, or its `title`, never its `<label>`, as Playwright reads them. `getByRole()` no longer matches a labelled `<input type="button">` with no `value` or `title` by its label. The agent's observation still shows these as before. ([`8cc79d8`](https://github.com/e2e-inc/e2e/commit/8cc79d857040e2caa143614487f7410a8b26f823))

- Fix `screen.back()`, `screen.forward()`, and `screen.reload()` failing intermittently when called right after a navigation. ([#3317](https://github.com/e2e-inc/e2e/pull/3317))

- Add `{ fullPage, clip }` options to `screen.screenshot()` and `expect(screen).toHaveScreenshot()`. ([#2405](https://github.com/e2e-inc/e2e/pull/2405))
  
  ```ts
  await screen.screenshot('checkout', { fullPage: true });
  await expect(screen).toHaveScreenshot('header.png', { clip: { x: 0, y: 0, width: 800, height: 120 } });
  ```
  
  `clip` works on all PNG screenshot engines; `fullPage` works on `@e2e-dev/web` and `@e2e-dev/electron` (throws `UNSUPPORTED_CAPABILITY` elsewhere). For engine authors: `artifacts.screenshot` receives `{ fullPage, clip }`, `observe` receives `fullPage`, and `ObservationPixels.scroll` reports viewport offset.

- Fix `getByRole()` and `toHaveAccessibleName()` adding the text of an `aria-owns` target to a name when the target sits inside a hidden container. A tab with `aria-owns` that points to a badge in a `hidden` portal is now named "Events", not "Events10", as in Playwright. ([#3918](https://github.com/e2e-inc/e2e/pull/3918))

- Fix `toHaveAccessibleName()` reading the full name of an element hidden from the accessibility tree, such as a button under `aria-hidden="true"` or inside a `hidden` container. It now reads the empty name Playwright reads, so a name check catches an app shell left `aria-hidden` behind a closed drawer. ([#3845](https://github.com/e2e-inc/e2e/pull/3845))

- Fix `toHaveAccessibleName()` reading an empty name for a control that `getByRole()` found by its hidden `<label>`, `<legend>`, `<figcaption>`, or `<caption>`. It now reads that label's text, as Playwright does. ([#4155](https://github.com/e2e-inc/e2e/pull/4155))

- Fix `getByRole()` leaving out the default `Submit` name of an `<input type="image">` with no `alt`, `title`, or label when it names a row, cell, button, or link from its content. A row with `Statement` and such an image button is now `Statement Submit`, as in Playwright. ([#3802](https://github.com/e2e-inc/e2e/pull/3802))

- Fix `getByRole()` naming an element whose `aria-labelledby` points to a `<fieldset>`, `<figure>`, or `<table>` from all of its content, field labels and values included. It now reads only the `<legend>`, `<figcaption>`, or `<caption>`, as Playwright does, so `<button aria-labelledby="edit address">` is `Edit Home address`. ([#3805](https://github.com/e2e-inc/e2e/pull/3805))

- Fix the `INVALID_CONFIG` messages for `command` in a target or its `app`, and for `app.readyUrl`, to suggest `server()` with `autoStart: false`, so it starts only for targets that use it. The `command` messages also say when to add it to the target's `needs`. ([#4215](https://github.com/e2e-inc/e2e/pull/4215))

- Fix `toHaveAccessibleName` reading an empty name when the page defines its own `checkVisibility()` method on the element and it returns `false`, such as on a custom switch. The name read now uses the browser's own visibility check, as Playwright does. ([#4023](https://github.com/e2e-inc/e2e/pull/4023))

- Fix `getByRole()` and `toHaveAccessibleName()`, and raw `role=...[name=...]` selectors on Chromium, dropping the text of a nested element that lists itself in its own `aria-labelledby`. A menu item that holds `<a id="action" aria-labelledby="action file">Download</a>` is now named "Download Report", not "Report", as in Playwright. ([#3922](https://github.com/e2e-inc/e2e/pull/3922))

- Fix `getByRole('group', name)` and the `role=group[name="..."]` selector not finding a native `<optgroup>` by its `label` attribute. `getByRole('group', 'Friday').getByRole('option', 'Intro')` now finds the option in `<optgroup label="Friday">`, as Playwright does. ([#3740](https://github.com/e2e-inc/e2e/pull/3740))

- Fix `inputValue()` and `toHaveValue()` reading an `<option>` as its `value` attribute, whether or not it was selected, so a test aimed at an option instead of its `<select>` passed. Both now refuse an option as not a form control, as Playwright does. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix an option in a native `<select>` taking the alt text, `aria-label`, `title`, or SVG title of an icon inside it into its name, though the select does not draw the icon. `<option><img alt="Germany flag"> Deutsch</option>` is now named `Deutsch` by `getByRole()` and `toHaveAccessibleName()`, as in Playwright. ([#4047](https://github.com/e2e-inc/e2e/pull/4047))

- Fix an `<output>` inside a control's `<label>` becoming part of the control's accessible name. In `<label>Budget <input type="range"> <output>100</output></label>`, `getByRole('slider', { name: 'Budget' })` and `locator('role=slider[name="Budget"]')` now find the slider and `toHaveAccessibleName('Budget')` passes, as in Playwright. ([#3840](https://github.com/e2e-inc/e2e/pull/3840))

- Fix `toHaveAccessibleName()` reading an `aria-placeholder`, a `data-placeholder`, or a rich-text editor's `placeholder` as a field's name. Such a field with no label now has the empty name Playwright reads, while a native `<input placeholder>` keeps its placeholder name. The agent's observation still shows the placeholder as its name. ([#4095](https://github.com/e2e-inc/e2e/pull/4095))

- Fix `toHaveAccessibleName()` reading the `title` of a `<time>`, `<strong>`, `<code>`, `<mark>`, `role="generic"`, or other element whose role prohibits a name as its name. It now reads the empty name Playwright reads. The agent's observation still shows the title. ([#4097](https://github.com/e2e-inc/e2e/pull/4097))

- Export `ProviderRecordContext`, `ProviderRecording`, `ProviderRecordingResult`, and `ProviderRecordingStopContext` from `@e2e-dev/web` and `@e2e-dev/mobile`, and move platform-specific recording and launch-argument helpers out of `@e2e-dev/core/engine`. ([#2990](https://github.com/e2e-inc/e2e/pull/2990))

- Fix `screen.tree()` leaving out an empty element whose only visible content comes from `::before` or `::after`, such as a close button drawn with `content: "×"` or an icon-font glyph. It is now listed as a `box` like an empty element with a background or border. ([#4599](https://github.com/e2e-inc/e2e/pull/4599))

- Updated for the required `ok` and `statusText` fields on `WebResponse`, which the engine contract exports. These engines do not return `WebResponse`. ([#2695](https://github.com/e2e-inc/e2e/pull/2695))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix `getByRole()` with `name` and raw `role=...[name=...]` selectors on Chromium keeping the text of a `visibility: collapse` descendant in the accessible name, so a menu item with a collapsed shortcut hint was named `Save Ctrl+S` instead of `Save`. Such text is now left out, as Playwright and Chromium's accessibility tree do. As in Playwright, an `<option>` inside a `<select>` keeps its name at any `visibility`, and raw `role=` names keep the text of a `display: contents` element, as `getByRole()` already did. ([#3878](https://github.com/e2e-inc/e2e/pull/3878))

- Fix `toHaveScreenshot` masks and locator screenshots on Chromium and Electron landing in the wrong place on a right-to-left page that overflows to the left, when the screenshot covers the whole page. ([#4519](https://github.com/e2e-inc/e2e/pull/4519))

- Fix `toHaveScreenshot()` on Chromium and Electron drawing an endless CSS animation that fills backwards, or has a negative delay, at a frame of the animation. A blinking badge or a bouncing loader is now drawn without the animation, as in Playwright, so a change to it fails the comparison. ([#4122](https://github.com/e2e-inc/e2e/pull/4122))

- Fix screenshots on Chromium and Electron picking up the app's own popover styles, such as a `::backdrop` rule that dimmed the image with no popover open. ([#3441](https://github.com/e2e-inc/e2e/pull/3441))

- Fix screenshots on Chromium and Electron leaving a paused CSS animation at its current frame, so a scroll-reveal section below the fold was stored invisible in a `toHaveScreenshot()` baseline. A paused finite animation now jumps to its end for the capture, and a paused endless one is drawn at its start, as a running one is, as in Playwright. ([#3889](https://github.com/e2e-inc/e2e/pull/3889))

- Add `scale: 'css' | 'device'` to `toHaveScreenshot` and `expect.toHaveScreenshot` in `e2e.config.ts` to capture native device pixels without downscaling. ([#3202](https://github.com/e2e-inc/e2e/pull/3202))
  
  ```ts
  await expect(screen.getByRole('button', 'Pay')).toHaveScreenshot('pay-button.png', {
    scale: 'device',
  });
  ```
  
  See [Screenshot options](https://e2e.com/docs/reference/expect#screenshot-options).

- Scroll the matched element into view after `scrollUntilVisible()` finds it, even on the first check. On the web, an element already rendered below the fold scrolls into view without a swipe. On a device, the engine drags a clipped element toward the middle of its scroll container. If the element keeps moving, the search stops trying after at most 10 seconds and still succeeds if the element reads as visible. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  See [screen.scrollUntilVisible](https://e2e.com/docs/reference/screen#screen-scrolluntilvisible).

- Fix `screen.tree()` and agent observations dropping the selected option of a `<select>` with more than 60 options when that option comes after the 60th. The selected option is now listed and marked `[selected]`. ([#4594](https://github.com/e2e-inc/e2e/pull/4594))

- Fix `toBeDisabled`, `getByRole({ disabled })`, actions, and `screen.tree()` reading `aria-disabled` through a component's light DOM instead of its slots. A control slotted into a shadow `<div aria-disabled="true"><slot>` is now disabled, and one slotted under `aria-disabled="false"` is enabled, as in Chromium's and WebKit's accessibility tree. ([#4661](https://github.com/e2e-inc/e2e/pull/4661))

- Fix `inputValue()`, `isChecked()`, `isEnabled()`, `isDisabled()`, `toHaveValue()`, `toBeChecked()`, `toBeEnabled()`, `toBeDisabled()`, and `toBeEditable()` reading a `<label>` itself instead of the control it labels, so a page object could `fill()` or `check()` a field through its label but not verify it. These reads now follow a label to its control and an element inside a button to that button, as actions and Playwright do. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix `locator.boundingBox()` on a stroked SVG shape under a CSS perspective transform, which dropped the perspective and reported a smaller box in the wrong place. The box now follows the projected shape, as Playwright's does. ([#4104](https://github.com/e2e-inc/e2e/pull/4104))

- Fix `textContent()`, `toHaveText`, and `toContainText` adding the text of an SVG `<title>` or `<desc>` inside `<text>` when the element also holds an open shadow root. `<svg><text><title>Seat</title>19C</text></svg>` now reads `19C`, as `innerText` does. ([#4073](https://github.com/e2e-inc/e2e/pull/4073))

- Fix touch `swipe()` and `screen.swipe()`, between two points too, coasting too far or not at all when a busy machine sends the moves late. Apps on an Electron version with Chromium 150 or older keep the old behavior. ([#3947](https://github.com/e2e-inc/e2e/pull/3947))

- Fix state reads and actions on a `<label role="switch">` that wraps a checkbox stopping at the label. `isEnabled()`, `isChecked()`, `toBeDisabled()`, `click()`, and `check()` now follow the label to its checkbox, as Playwright does, so `click()` on a switch label whose checkbox is disabled waits for the checkbox to become enabled instead of passing without checking anything. ([#4125](https://github.com/e2e-inc/e2e/pull/4125))

- Fix `screen.tree()` showing the original text of a `<textarea>` after it was edited or cleared. A textarea now shows only its current `value`. ([#4585](https://github.com/e2e-inc/e2e/pull/4585))

- Fix `screen.tree()` naming a labelled submit, reset, or button `<input>` by its `<label>`. The tree now shows the name that `getByRole()` matches: the input's `value`, its `Submit` or `Reset` default, or its `title`. ([#4602](https://github.com/e2e-inc/e2e/pull/4602))

- Fix `screen.tree()` showing the characters that `-webkit-text-security` masks on screen. Text and names now read mask characters in their place, as Chromium's accessibility tree does, so `getByRole(..., { name })` matches masked content by its masks (for example `'••••'`), not by its hidden characters. ([#4583](https://github.com/e2e-inc/e2e/pull/4583))

- Fix `toHaveAccessibleName()` reading the text of a `status`, `alert`, or list item with no label as its name. An `<output>` that says `Changes saved.` now has the empty name Playwright reads, as `getByRole('status', { name: '' })` already found. The agent's observation still shows these by their text. ([#3739](https://github.com/e2e-inc/e2e/pull/3739))

- Fix `getByRole()` adding text that does not render to an accessible name in Chromium and Electron. Text inside a `content-visibility: hidden` element or the body of a closed `<details>` no longer joins a name, so a button reads `Appointments` and not `Appointments Loading` while its hidden loader is mounted, as in Playwright. The agent's observation shows these shorter names too. ([#3804](https://github.com/e2e-inc/e2e/pull/3804))

- Fix `toBeInViewport()` misreporting whether an element is in view inside scaled or rotated containers, inside `display: contents` wrappers, or when clipped by `<body>` or `<html>`. ([#3059](https://github.com/e2e-inc/e2e/pull/3059))
  
  It now matches `@e2e-dev/web` for `position: fixed` elements inside transformed or filtered ancestors, paint containment, nested SVGs, `content-visibility: hidden`, and top-layer dialogs and popovers.

- Fix `isVisible()`, `toBeVisible()`, and `{ visible: true }` reading a checkbox or radio with no size as visible when a visible label wraps it (as in Element Plus). It now reads hidden, as Playwright reads it. `getByRole()` still finds it, `check()` still clicks it through its label, and the agent still sees it. ([#3743](https://github.com/e2e-inc/e2e/pull/3743))

- Updated dependencies:
  - @e2e-dev/dom@0.0.1

## 0.1.1

### Patch Changes

- [#2505](https://github.com/e2e-inc/e2e/pull/2505) [`8fcd857`](https://github.com/e2e-inc/e2e/commit/8fcd857f537cfcd098ff35d0f56803ee5f4fafdf) Thanks [@kdy1](https://github.com/kdy1)! - `app.back()` returns once the window shows the page before: the document that loaded, or for an entry of the same document (a fragment or `pushState`, at the same URL too), the navigation to it. It used to return as the navigation started, so the next step could read the page it was leaving. With no page to go back to it fails with `NOT_ACTIONABLE`, as the reference now says. When the step's timeout runs out after the window was sent back, for example while the page before is still loading, it fails with `ACTION_MAY_HAVE_COMMITTED`.

- [#2568](https://github.com/e2e-inc/e2e/pull/2568) [`1619883`](https://github.com/e2e-inc/e2e/commit/161988329ee9dca3fb7348cca503464f135f0efc) Thanks [@21prnv](https://github.com/21prnv)! - `dragTo` drops on its target when the target is not next to the source. Before, an HTML drag to a target further away started but never dropped, and the step still passed.

- [#2599](https://github.com/e2e-inc/e2e/pull/2599) [`32d8043`](https://github.com/e2e-inc/e2e/commit/32d8043efcfdc8dfabce9372c00f74218b9a3352) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `electron()` types its platform as `'electron'`, so a test typed from a config with an Electron target can narrow its fixtures on `platform`.

- [#2512](https://github.com/e2e-inc/e2e/pull/2512) [`c182e1f`](https://github.com/e2e-inc/e2e/commit/c182e1fdbe79ba620d8d51383e37835216877ced) Thanks [@kdy1](https://github.com/kdy1)! - Text behind a modal dialog is found by `getByText`, as text behind inert content already was. A scoped query reaches the controls inside a `display: contents` wrapper. Node boxes sit where the page draws them under a page zoom, and a relative link reads against the page's `<base href>`.

- [#2506](https://github.com/e2e-inc/e2e/pull/2506) [`83a6319`](https://github.com/e2e-inc/e2e/commit/83a6319ffc857487641edc9c6735431c25ff535e) Thanks [@kdy1](https://github.com/kdy1)! - `electron.window({ url })` finds a window by its URL without reading the other windows' titles, and `electron.window({ title })` reads them in the order `electron.windows()` lists them, each within the lookup's time, so one busy window no longer holds up the match after it. A lookup that finds no window lists the open windows' titles or URLs. `electron.window()` refuses a matcher with no `title` or `url`, or one that is not a string or a RegExp, as `INVALID_ARGUMENT` (a RegExp from another realm is accepted), and every `electron` call reports a bad argument as the test's own mistake. `electron.evaluate()` and `window.evaluate()` refuse an argument that is not plain JSON as `INVALID_ARGUMENT`, as the web engine's `evaluate` does, instead of passing the app a different value. Arguments that used to pass and now fail: an object property that is `undefined` (`{ id, extra: undefined }`), a `Date`, a class instance, a non-finite number such as `Infinity`, and a function. Pass `undefined` properties left out, and a `Date` as `date.toISOString()`.

## 0.1.0

### Minor Changes

- [#2552](https://github.com/e2e-inc/e2e/pull/2552) [`10ab7c9`](https://github.com/e2e-inc/e2e/commit/10ab7c970f70784b10b4f7276f5e85d3f012e4fb) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Release:** First public release of the Electron engine. It is experimental: the `electron()` options, the `electron` fixture, and how the engine behaves can change in any release, so pin an exact version.

### Patch Changes

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/electron`, the Electron engine. `engine: electron()` launches an Electron app (the project's `electron` package running `app.appPath`, or a packaged app through `executablePath`) on an empty user-data directory per attempt, and reads its windows through Chromium's accessibility tree over the DevTools protocol: observation, the `screen` locators and actions, test ids, masked screenshots, the app's windows as tabs, and the `electron` fixture with `evaluate` in the main process, `windows`, `waitForWindow`, `window`, `waitForDownload`, `onDialog`, and `locator`. It records video (the shown window's screencast, encoded with an ffmpeg it downloads on the first recording when the machine has none), and supports `app.back()`, `toBeInViewport`, computed-style reads, and in-memory `setInputFiles`. It uses only the public engine contract and has no runtime dependency: it starts the app and speaks the DevTools protocol itself, the windows over a pipe that opens no port. A window that has loaded no page does not hold up the launch, and a packaged app built with the `EnableNodeCliInspectArguments` fuse off launches too, without `electron.evaluate`. The app is started with only the variables a process needs to start and draw, plus `electron({ env })`, never the run's whole environment. `electron.onDialog('accept' | 'dismiss' | handler)` answers the app's `alert` and `confirm` dialogs, as `browser.onDialog` does on the web; one no handler takes is dismissed and fails the test's next step. A window that shows a local file outside the app's directory is not observed, traced, or captured. `electron` is a required peer: the fixture's types come from it.

- [#2439](https://github.com/e2e-inc/e2e/pull/2439) [`d12ffed`](https://github.com/e2e-inc/e2e/commit/d12ffed96bb63eef96604c53e7400c1aab279467) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(electron)` asserts on the active window and retries, as `expect(browser)` does on the web: `toHaveURL`, `toHaveTitle`, and `toHaveClass(locator, cls)`, each with `.not` and `{ timeout }`. `electron.waitForURL(url)` waits for the window's URL. [Wait and assert on the window](https://e2e.com/docs/electron#wait-and-assert-on-the-window)

- [#2502](https://github.com/e2e-inc/e2e/pull/2502) [`c2e9494`](https://github.com/e2e-inc/e2e/commit/c2e9494d1713f1d0d22bb6a627350b213c1caa32) Thanks [@kdy1](https://github.com/kdy1)! - A failed download of ffmpeg for video fails with `ELECTRON_INSTALL_FAILED`, as a failed Electron download does, instead of `ENGINE_FAILURE`. A machine with no ffmpeg on its `PATH` is checked once per process, not once per recording, and an app's `package.json` that starts with a byte order mark passes the `app.appPath` check.

- [#2508](https://github.com/e2e-inc/e2e/pull/2508) [`04bfd41`](https://github.com/e2e-inc/e2e/commit/04bfd4143bdf5a4a4ec598daf175cc74ba80d5fc) Thanks [@kdy1](https://github.com/kdy1)! - A control the page hides and draws another way (a checkbox under a styled label, a switch behind a custom track, a custom widget) reads with the state the web engine gives it: disabled through a disabled `<fieldset>` when both are in the document's tree (around the host of a shadow tree it is slotted into, too), a disabled `<optgroup>`, its own `aria-disabled`, or an `aria-disabled` ancestor for a role it applies to (a widget, a link, a table row), its slot's included; checked by its own state when it is indeterminate, and by `aria-checked` for a tree item or an option too; an option selected by its own state; and its value, for a roleless editor (a hidden one by its text) and an option. A checkbox is shown through its label only when that label is in the same tree and draws it.

- [#2470](https://github.com/e2e-inc/e2e/pull/2470) [`3f81c69`](https://github.com/e2e-inc/e2e/commit/3f81c69f925b327e18188ed0f0fb4c88fbab9c48) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Runs that need the Electron binary at the same time, in one project or in projects that link to one `electron` package, now wait for one download. Each used to extract it over the other, so a run failed with `ELECTRON_INSTALL_FAILED` or went on with a half-written binary.
  
  A run whose `ELECTRON_OVERRIDE_DIST_PATH` points back to the package's own `dist` also waits for extraction to finish and can recover an interrupted download.

- [#2500](https://github.com/e2e-inc/e2e/pull/2500) [`8b379eb`](https://github.com/e2e-inc/e2e/commit/8b379ebacae60754aea7e0bb67ddb00e0c1b088e) Thanks [@kdy1](https://github.com/kdy1)! - A failed `app.open()` says why it failed instead of `TEST_TIMEOUT`: the launch keeps a moment of the operation's time to ask the app and end it. A launch whose window loaded just as the wait ran out still sets the app up. On macOS the engine starts the app with `-ApplePersistenceIgnoreState YES`, so an app the engine killed in an earlier test no longer stalls its next launch behind a "reopen windows?" alert. A launch failure quotes a stderr line over 500 characters by its length only, a dialog handler from one attempt never answers the next one's dialogs, and an attempt ends cleanly when its user-data directory cannot be removed.

- [#2406](https://github.com/e2e-inc/e2e/pull/2406) [`36683ed`](https://github.com/e2e-inc/e2e/commit/36683edb31e75a9668244d4dc230bd11d72b2a82) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The `electron` fixture covers what a real app's suite needs beside `screen`:
  
  - `electron.launch({ launchArguments, env, cwd })` launches the app with arguments, environment variables, and a working directory of one test (`electron({ cwd })` sets the directory for every test), and `electron.userDataDir` is there before the launch, so a test can put data in it first. [Per-test arguments](https://e2e.com/docs/electron#launch-with-per-test-arguments)
  - `electron.keyboard` and `electron.mouse` send input to the active window, wherever its focus is: `await electron.keyboard.press('Escape')`. [Keyboard and mouse](https://e2e.com/docs/electron#keyboard-and-mouse)
  - `electron.activeWindow()` returns the window `screen` reads, and a window has `evaluate(fn, arg)`, which runs in its page, and `reload()`. [Run code in a window](https://e2e.com/docs/electron#run-code-in-a-window)
  
  Fixes:
  
  - A button drawn as an icon font's glyph and text, such as `<button><i class="fa fa-search"></i> Scan</button>`, is named `Scan`, as on the web. The glyph was part of its name, so `getByRole('button', 'Scan')` found nothing.
  - `getByText` on text in a container such as a toolbar, inside elements the accessibility tree leaves out, taps the text. It tapped the middle of the container, which could miss the element that handles the click.
  - A step that starts while the active window closes, such as a sign-in popup that closes itself, reads the window active after it instead of failing with `APP_NOT_OPEN`.
  - `locator.focus()` succeeds when the element hands focus to a part of itself, as a grid row does to its editor. It failed with `ACTION_FAILED`.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `electron.evaluate` types the `electron` module its function receives with the project's own `electron` package, a required peer, in place of `any`.

- [#2503](https://github.com/e2e-inc/e2e/pull/2503) [`4fb6cef`](https://github.com/e2e-inc/e2e/commit/4fb6cefd2294d838ed67437011f24171fdd0e905) Thanks [@kdy1](https://github.com/kdy1)! - A video recording ends in its close time when ffmpeg stops reading frames, a window never answers the start of its screencast, or the app's main process is too busy to answer the end of it; each used to hold the end of the test for good. A recording whose ffmpeg fails before it writes any video fails with `ENGINE_FAILURE` and leaves no empty file, and a capture of a window that loaded a page outside the app's directory while it was taken is dropped.

- [#2504](https://github.com/e2e-inc/e2e/pull/2504) [`c04c8e1`](https://github.com/e2e-inc/e2e/commit/c04c8e1bb16a2f9a1ce6aeed224e36e8c37de318) Thanks [@kdy1](https://github.com/kdy1)! - `electron.waitForWindow()` and `electron.waitForDownload()` count their trigger's time in their timeout, as `browser.waitForPopup()` and `browser.waitForDownload()` do: a trigger that hangs fails the wait at its timeout, and a window or download that arrives after it is not taken. A wait whose step is cancelled ends as `CANCELLED` at once, runs no trigger when cancelled before it starts, and shows no window it opened. A download wait also ends in its time while the app's main process is too busy to answer. A download the engine saves is numbered around a file of that name the app wrote in the downloads folder itself, rather than replacing it.

- [#2408](https://github.com/e2e-inc/e2e/pull/2408) [`727071e`](https://github.com/e2e-inc/e2e/commit/727071ea3e063208cf60033b6358134c68d80f6f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows, `electron({ executablePath })` must name the app's `.exe`. A shortcut, a script, a folder, a path without `.exe`, or the launcher a Squirrel installer leaves beside the app now fails the config check and `e2e doctor`, with the file to name instead.

- [#2412](https://github.com/e2e-inc/e2e/pull/2412) [`5a2adf1`](https://github.com/e2e-inc/e2e/commit/5a2adf15f23715044959de5f37263f21c157eb0b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows and Linux, screenshots and video of a window the app showed and then hid with `hide()` work. A screenshot used to wait out the whole timeout, and a recording wrote no video. The engine now starts every window with `backgroundThrottling` off.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.
