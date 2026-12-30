# @e2e-dev/web

## 0.18.0

### Minor Changes

- **Breaking:** Drive Chromium directly over CDP in `web()`. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  - Unnarrowed Chromium locator queries collecting more than 50,000 candidate elements fail without retrying as `ENGINE_FAILURE`.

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

- **Breaking:** Remove Playwright (`playwright-core`) from `@e2e-dev/web` and run Chromium, Firefox, and WebKit directly over CDP. ([#4005](https://github.com/e2e-inc/e2e/pull/4005))
  
  - Chromium downloads a pinned Chrome for Testing build. Firefox and WebKit download pinned standalone `e2e-browser` CDP builds from `downloads.e2e.com`, verified with SHA-256. Both run headless on macOS arm64, Linux x64, Linux arm64, and Windows x64 (also used on Windows arm64); other hosts, `--headed`, and `touchscreen: true` fail with `UNSUPPORTED_CAPABILITY`.
  - On Linux, Firefox requires glibc 2.39 or newer (Ubuntu 24.04+), and WebKit requires a non-root user and unprivileged user namespaces.
  - Firefox and WebKit fail with `UNSUPPORTED_CAPABILITY` for `file:` app URLs. WebKit also fails with `UNSUPPORTED_CAPABILITY` when you set `timezoneId`.
  - `web({ browser: 'firefox', webMcp: true })` now fails with `INVALID_CONFIG` (`webMcp` is Chromium-only), and Firefox `app.permissions` no longer accepts `local-network-access`, `push`, or `screen-wake-lock`.
  - `surfaceOf(context)` now returns a `CdpLiveSurface` instead of `PlaywrightLiveSurface`. `page()` and `browser()` return a `CdpSession`, and `contextId()` and `targetId()` return the context and target IDs.
  - The browser cache moves from `PLAYWRIGHT_BROWSERS_PATH` and `ms-playwright` to `E2E_BROWSERS_PATH`. The defaults are `~/.cache/e2e/browsers` on Linux, `~/Library/Caches/e2e/browsers` on macOS, and `%LOCALAPPDATA%\e2e\browsers` on Windows.
  
  #### Migration
  
  Use `screen` and `context` methods or send CDP commands through `surfaceOf`.
  
  ```diff
  - const page = surfaceOf(context)!.page();
  - const title = await page.title();
  + const session = surfaceOf(context)!.page();
  + const { result } = await session.send<{ result: { value: string } }>('Runtime.evaluate', {
  +   expression: 'document.title',
  + });
  ```
  
  Update the browser cache path in CI.
  
  ```diff
  - path: ~/.cache/ms-playwright
  - key: playwright-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('package-lock.json') }}
  + path: ~/.cache/e2e/browsers
  + key: e2e-browsers-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('package-lock.json') }}
  ```
  
  If you set `PLAYWRIGHT_BROWSERS_PATH`, set `E2E_BROWSERS_PATH` instead.
  
  Replace `PLAYWRIGHT_DOWNLOAD_HOST` with `E2E_DOWNLOAD_HOST` for browser mirrors. Set `NODE_USE_ENV_PROXY=1` alongside `HTTPS_PROXY` for browser downloads through a proxy.
  
  Serve local apps over HTTP or HTTPS for Firefox and WebKit, and remove `timezoneId` from WebKit targets.
  
  See [Installing browsers](https://e2e.com/docs/reference/web#installing-browsers) and [surfaceOf](https://e2e.com/docs/reference/web#surfaceof).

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

- **Breaking:** Send `app.headers` on a redirect only when it lands on the app's origin or one in `app.credentialOrigins`, matching `app.basicAuth`. ([#4444](https://github.com/e2e-inc/e2e/pull/4444))
  
  They are no longer forwarded when a redirect leaves those origins, such as to an identity provider, or when `app.url` on `http:` or an apex domain redirects to `https:` or `www`. A redirect from another origin back to an allowed one now carries them.
  
  #### Migration
  
  Use the final URL as `app.url`, or list each redirect target that needs the headers:
  
  ```diff
    web({
      app: {
        url: 'https://preview.example.com',
        headers: { 'x-preview-token': process.env.PREVIEW_TOKEN ?? '' },
  +     credentialOrigins: ['https://login.preview.example.com'],
      },
    });
  ```
  
  See [`credentialOrigins`](https://e2e.com/docs/reference/web#credentialorigins).

- **Breaking:** Move tab navigation from `context` to `screen`. Open the first tab with `app.open()` or `screen.navigate(url)`. On web, read `app.baseUrl` from `WebApp`. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  `app.open()` activates an open first tab without changing its URL. Use `screen.navigate('/')` to go home. `app.open({ restart: true })` replaces all tabs in the same browser context. `app.close()` closes every tab and keeps the browser context. Replace `app.open(path)`, `context.goto(path)`, and `screen.goto(path)` with `screen.navigate(path)`. Move `keyboard`, `mouse`, `url()`, `title()`, `evaluate()`, `waitForURL()`, `reload()`, `back()`, and `forward()` from `context` to `screen`. Check the tab with `expect(screen).toHaveURL()` and `expect(screen).toHaveTitle()`. Check a class with `expect(locator).toHaveClass(expected)`.
  
  For browser assertions, let `expect(screen)` infer its return type. The web engine no longer exports `BrowserExpectation`.
  
  #### Migration
  
  ```diff
  - test('lists drafts', async ({ context }) => {
  -   await context.goto('/drafts');
  + test('lists drafts', async ({ screen }) => {
  +   await screen.navigate('/drafts');
    });
  ```
  
  - `screen.navigate(url, { timeout })` and the initial `app.open()` wait for `DOMContentLoaded`. Use locator assertions for readiness. On web, use `screen.navigate(url, { waitUntil: 'load' })` to keep the default wait of the removed `browser.goto()`. Web also supports `'networkidle'`.
  - Open the app before calling `context.newScreen(url?)`. Call `navigate()` and `back()` on the tab you want. The `screen` fixture stays on the first tab.
  - Replace `surfaceOf(engine)` with `surfaceOf(context)` to access that client's live CDP surface. Passing a `web()` engine now throws `INVALID_CONFIG`. Custom executors no longer have direct page access through the engine. Use `ctx.actions` inside an executor.
  - Enable `web({ webMcp: true })` and use `screen.webMcp.listTools()` and `screen.webMcp.callTool()` on the tab that owns the tools.
  - `FrameScreen` now extends `ScreenQueries`. Use the parent screen for navigation and input. For a screenshot inside a frame, pass a locator to `expect()`. Pass only a selector to `frame.locator()`.
  - Use `path` in place of the removed `absolutePath` on web downloads from `waitForDownload()` and `waitForDownloads()`.
  - On web, pass `overrides` to `launch(engine, { overrides })` or the test fixture `launch({ name, overrides })`. `WebLaunchOptions` accepts `viewport`, `locale`, `timezoneId` and local `dedicatedProcess`. Use `prepare(web({ app: { url } }))` to share a browser across launches.
  
  `screen.title()` reads only the selected tab. If the renderer does not answer before the action timeout, the read fails with `ACTION_FAILED`.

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

- **Breaking:** Change `screen.back()`, `screen.forward()`, and the agent's `back` to fail with `ACTION_FAILED` when a `web()` tab has no page in that direction. ([#2964](https://github.com/e2e-inc/e2e/pull/2964))
  
  The URL stays the same. Before, these calls resolved without moving, so a test could pass on the wrong page.
  
  #### Migration
  
  A test that calls `back()` or `forward()` with nowhere to go now fails. Remove the call, or navigate to a page first so there is one to go to.
  
  ```diff
    await screen.navigate('/orders');
  - await screen.forward();
  ```
  
  See [reload, back, forward](https://e2e.com/docs/reference/web#reload-back-forward).

- **Breaking:** Require `ok` and `statusText` on `WebResponse` and `PageResponse`. ([#3404](https://github.com/e2e-inc/e2e/pull/3404))
  
  #### Migration
  
  Update custom responses and test doubles. Use an empty string when the server sends no reason phrase.
  
  ```diff
    return {
      status,
  +   ok: status >= 200 && status <= 299,
  +   statusText: message ?? '',
  ```

### Patch Changes

- Improve first-run error diagnostics and `e2e doctor` failure output for `CONFIG_NOT_FOUND`, `CONFIG_LOAD_FAILED`, `INVALID_CONFIG`, `NO_TESTS`, `COLLECTION_ERROR`, and `BROWSER_INSTALL_FAILED`. ([#4283](https://github.com/e2e-inc/e2e/pull/4283))
  
  Errors now point to concrete fixes, including nested monorepo configs, TypeScript path aliases, ESM syntax and Windows native-binding recovery, misplaced `*.e2e.ts` test directories, proxy/TLS/disk browser install fixes, and macOS/Windows `e2e doctor` recovery steps.

- Fix `toHaveValue`, `inputValue()`, `toBeChecked`, and `isChecked()` reading an `<input>`, `<select>`, or `<option>` moved into the page from a same-origin iframe as empty or unchecked. Such a control keeps the iframe's prototypes, and its value and checked state are now read like any other control's. ([#3613](https://github.com/e2e-inc/e2e/pull/3613))

- Fix `toHaveValue`, `inputValue()`, and `toBeEditable` failing with "not a form control" on a `contenteditable` editor copied or moved from another frame or window, such as a draft cloned into a print-preview popup. The editor now reads as a `textbox` whose value is its rendered text. ([#3561](https://github.com/e2e-inc/e2e/pull/3561))

- Fix `boundingBox()` measuring the original points of an SVG `<polyline>` or `<polygon>` with `vector-effect="non-scaling-stroke"` whose `points` an SVG animation such as `<set>` changes. It now measures the points the shape currently draws, as Playwright does. ([#4043](https://github.com/e2e-inc/e2e/pull/4043))

- Fix `web({ app: { headers } })` accepting headers the browser sets itself, such as `Cookie` and `Referer`, and then never sending them. The config now fails with `INVALID_CONFIG` naming the header. ([#4495](https://github.com/e2e-inc/e2e/pull/4495))

- Fix `app.headers` dropping `Sec-GPC` and `DNT` without an error. Chromium now sends both to the app's origins, and Firefox sends `DNT`, so a test can simulate a user who opted out of tracking. ([#4381](https://github.com/e2e-inc/e2e/pull/4381))

- Fix `screen.tree()` and `getByLabel()` failing when a page stores its own data in a `labels` property of an element that is not a form control, such as `card.labels = ['urgent']` on a custom element. ([#3466](https://github.com/e2e-inc/e2e/pull/3466))

- Add `app.logs` and `app.errors` to read console output and uncaught errors during a test on `@e2e-dev/web`. ([#2113](https://github.com/e2e-inc/e2e/pull/2113))
  
  ```ts
  await screen.navigate('/checkout');
  const logs = app.logs.watch();
  
  await screen.getByRole('button', 'Place order').tap();
  await expect(screen.getByText('Order placed')).toBeVisible();
  
  expect(await app.errors.snapshot()).toEqual([]);
  expect((await logs.snapshot()).filter((entry) => entry.level === 'error')).toEqual([]);
  ```
  
  A custom engine supports them by setting `logs` and `errors` on its session handle and sending `console` and `pageError` events, which now take `location`, `error`, `traceOnly`, and the `debug` level. Web `console` events that `launch({ onEvent })` receives now carry the location in `location`, not at the end of `text`. They also include `console.debug()` and `console.trace()` messages with the new `debug` level, so a handler that switches over every `level` needs a case for it. When a page throws a value that isn't an `Error`, such as `throw 'Request failed: 500'`, its `pageError` event now has the whole text in `message` and an empty `name`.
  
  See [`app.logs`](https://e2e.com/docs/reference/app#logs) and [`app.errors`](https://e2e.com/docs/reference/app#errors).

- Fix `app.open()` on Chromium navigating the first tab to `app.url`, and losing its state, when it was the first call after a persistent remote browser (`connect.reconnectEndpoint` or an attempt-scoped `BrowserProvider`) dropped its connection. It now reconnects first and keeps the tab's current URL. ([#3458](https://github.com/e2e-inc/e2e/pull/3458))

- Fix `getByRole('link', { name })` on Chromium naming an image-map `<area href>` by its `title` instead of its `alt` text. The link is now named by `alt` when it has one, as in Playwright. ([#4053](https://github.com/e2e-inc/e2e/pull/4053))

- Fix `toHaveRole('link')` on an image-map `<area href>` and `toHaveRole('listbox')` on a `<datalist>` failing with `no role`. Both now read the role Playwright reads. ([#3808](https://github.com/e2e-inc/e2e/pull/3808))

- Roles and ARIA boolean states are read without case sensitivity, as browsers read them. A template that writes `role="Button"` or `aria-checked="TRUE"` now reports the role and the checked, expanded, pressed, selected, and disabled states, where the tree used to drop them while `getByRole` already matched. A recording made from such a page can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`. ([#2878](https://github.com/e2e-inc/e2e/pull/2878))

- Fix `isEnabled()`, `toBeDisabled`, `toBeEditable`, and `fill()` inside an ancestor with `aria-disabled="true"`, such as a locked `role="group"`. A `contenteditable` editor there no longer reads as disabled, and an image-map `<area href>` link and a `<datalist>` now read as disabled, as in Playwright. ([#3880](https://github.com/e2e-inc/e2e/pull/3880))

- Fix `isEnabled()`, `toBeEnabled()`, `click()`, `fill()`, `getByRole(..., { disabled: true })`, and raw `role=...[disabled]` selectors treating `aria-disabled="true"` as disabled on an element whose role does not support it, such as a `<div>`, a `<li>`, an `<a>` without `href`, or a contenteditable editor. As in Playwright, these elements are enabled. ([#3790](https://github.com/e2e-inc/e2e/pull/3790))

- Fix `inputValue()` and `toHaveValue()` reading a custom `combobox`, `textbox`, or `searchbox` that is not a native form control as `""`, so `toHaveValue('')` passed after the user picked an option. They now read the text the widget shows, such as the option a select-only combobox displays, as Chromium reports its value. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix `getByRole('banner')` and `getByRole('contentinfo')` on Chromium missing a `<header>` or `<footer>` inside an element whose `role` list starts with a non-sectioning role, such as `role="feed region"`. The element's first supported role now decides whether it scopes the landmark, as in Playwright. ([#3887](https://github.com/e2e-inc/e2e/pull/3887))

- Improve observation speed on large pages with non-ASCII text. ([#2978](https://github.com/e2e-inc/e2e/pull/2978))

- Fix `getByRole('region')` and `getByRole('form')` skipping a `<section>` or `<form>` whose `aria-label` is blank (`aria-label=""`) on Chromium and Electron. As in Playwright, an `aria-label` or `aria-labelledby` attribute now gives it the landmark role even when its value is empty. ([#4050](https://github.com/e2e-inc/e2e/pull/4050))

- Fix `tap()`, `click()`, `doubleTap()`, `secondaryTap()`, `check()`, and `uncheck()` on Chromium pressing again after an element moved away and the first press landed in an iframe under it. They now fail with an `ACTION_FAILED` error that says the input may have reached the app, and when every press was blocked until the timeout, the error says why the element could not take the action. ([#3949](https://github.com/e2e-inc/e2e/pull/3949))

- Fix a crashed browser or a dropped `connect` transport failing the next screen call with `APP_NOT_OPEN`. It now fails with `ENGINE_FAILURE`, so the run reports an infrastructure fault instead of a test failure. ([#4536](https://github.com/e2e-inc/e2e/pull/4536))

- Fail an agent's next observation with a dialog nothing answered, as every other step already failed. ([#2991](https://github.com/e2e-inc/e2e/pull/2991))

- Add `{ within }` to `screen.locator(selector, { within })` to scope CSS or XPath queries inside another locator. ([#2334](https://github.com/e2e-inc/e2e/pull/2334))
  
  ```ts
  const price = screen.locator('td.price', { within: row });
  ```
  
  For engine authors: custom locator expressions accept optional `scope` and `customLocator(screen, expression, { within })` scopes engine locators; `@e2e-dev/web` now requires `@e2e-dev/core` and `e2e` 0.27.0+. See [locator](https://e2e.com/docs/reference/web#locator).

- Fix `toHaveText`, `toContainText`, and `textContent()` reading an `<input type="submit">`, `type="button"`, or `type="reset"` as empty. Such an input now reads its `value`, the caption it shows, as `getByText` finds it and as Playwright's `toHaveText` reads it, so `expect(screen.getByRole('button')).toHaveText('Saving…')` passes after a form changes the caption. ([#4219](https://github.com/e2e-inc/e2e/pull/4219))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `text-transform: capitalize` that also holds an open shadow root reading words in a different case than Chromium draws them. `<button lang="ja">日本語help</button>` now reads `日本語Help`. ([#3628](https://github.com/e2e-inc/e2e/pull/3628))

- Fix `check()` and `uncheck()` reversing a state the app set while the action waited for the control to become actionable, such as a disabled box the app checks and then enables. The action now reads the state again just before the click and clicks nothing when it already matches. ([#3447](https://github.com/e2e-inc/e2e/pull/3447))

- Fix `isChecked()` throwing `ACTION_FAILED` on an element inside a `role="checkbox"`, `radio`, or `switch` button that has no `aria-checked` yet. It now returns `false`, as Playwright does, and `toBeChecked()` reports the button as unchecked. ([#3879](https://github.com/e2e-inc/e2e/pull/3879))

- Speed up locator actions such as `check()`, `click()`, and `fill()` on Chromium on large pages when the locator uses only test ids, placeholders, text, and CSS selectors without pseudo-classes. Such an action now takes about as long as `count()` when the page did not change after the locator found its element, not twice as long. ([#3673](https://github.com/e2e-inc/e2e/pull/3673))

- Update `agent.act` to reduce the time spent checking whether a scroll target is in view during Chromium swipes. ([#3296](https://github.com/e2e-inc/e2e/pull/3296))

- Fix `click()`, `tap()`, and other pointer actions on Chromium failing with `ACTION_FAILED` ("it is still moving") on an animated child of a still button, such as a bouncing cart badge. As in Playwright, the action now waits for the enclosing button, checkbox, or radio to stop moving, not the child. ([#3831](https://github.com/e2e-inc/e2e/pull/3831))

- Fix `getByRole()` inside a `frameLocator()` on Chromium matching nothing when the `<iframe>` or one of its ancestors has `aria-hidden="true"`. As in Playwright, `aria-hidden` in the parent document no longer hides the frame's own content from role queries. ([#3899](https://github.com/e2e-inc/e2e/pull/3899))

- Fix `route.fetch()` on Chromium with `app.basicAuth` dropping the cookies a `401` challenge sets. The cookies are now stored in the browser and sent on the authenticated retry, as in Playwright. ([#3786](https://github.com/e2e-inc/e2e/pull/3786))

- Fix `app.basicAuth` on Chromium leaving the browser's HTTP cache on, so a fetch could return a stale cached response. `basicAuth` now disables the cache, as Playwright's `httpCredentials` does. ([#3803](https://github.com/e2e-inc/e2e/pull/3803))

- Fix locator assertions, `locator.waitFor()`, and `expect(screen).toHaveTitle()` in Chromium giving up up to 250 ms before their timeout while the page's main thread is busy. An element or title that appears inside the timeout no longer fails the step. ([#3852](https://github.com/e2e-inc/e2e/pull/3852))

- Fix `screen.screenshot()` on Chromium failing with `POLICY_DENIED` while the page runs a long script for more than 2 seconds. The screenshot now waits for the page within the action timeout, and a page that stays busy past it fails with `ACTION_FAILED` as a timeout. ([#3445](https://github.com/e2e-inc/e2e/pull/3445))

- Fix `context.waitForDownload` and `context.waitForDownloads` on Chromium failing with `ENGINE_FAILURE` (exit code 3) when the browser cancels a download, for example after a 404 or 500 answer. They now fail with `ACTION_FAILED`, as an app failure, except on a browser provider without `downloads`. ([#4489](https://github.com/e2e-inc/e2e/pull/4489))

- Speed up local Chromium page navigation, snapshots, and large document reads by reducing DevTools message serialization overhead. ([#4004](https://github.com/e2e-inc/e2e/pull/4004))

- Fix `click()` and other pointer actions on Chromium failing with "it is not visible" on a `display: contents` element with `visibility: hidden` whose child sets `visibility: visible`, which `toBeVisible()` and Playwright treat as visible. ([#3886](https://github.com/e2e-inc/e2e/pull/3886))

- Fix `click()`, `dblclick()`, `check()`, and other mouse clicks on Chromium failing with `ACTION_FAILED` ("the frame it is in is still moving") on a still element inside an iframe that the host page keeps moving, such as a floating player. As in Playwright, a mouse click now waits only for the element to stop moving inside its frame. Touch actions still wait for the frame to stop moving. ([#3865](https://github.com/e2e-inc/e2e/pull/3865))

- Fix `click()` on Chromium timing out when its handler calls `history.back()` to a same-document entry, or when a Navigation API router intercepts the navigation, while the page still loads a resource. The click now resolves once the URL changes, as in Playwright, instead of waiting for the page or the router's handler to finish loading. ([#3905](https://github.com/e2e-inc/e2e/pull/3905))

- Fix `context.clock.runFor()` and the other clock calls on Chromium resolving when a page timer throws an error whose message contains "frame was detached". The call now fails with `EVALUATE_FAILED`, as it does for any other timer error. ([#3604](https://github.com/e2e-inc/e2e/pull/3604))

- Fix `context.clock.runFor()` on Chromium skipping `setInterval` ticks when the delay is less than 1 ms. ([#3971](https://github.com/e2e-inc/e2e/pull/3971))

- Fix `context.clock.install()` on Chromium sometimes starting `performance.now()` 1 to 3 ms ahead of `Date.now()`, so after `context.clock.pauseAt()` a `requestAnimationFrame` callback could fire one tick early. Both clocks now start together at install, as in Playwright. ([#3694](https://github.com/e2e-inc/e2e/pull/3694))

- Fix `context.clock.runFor()` on Chromium leaving the last tick of a fractional `setInterval` (such as `1000 / 60`) pending when it is due exactly at the end of the run. Interval ticks now add up the same way as in Playwright. ([#4012](https://github.com/e2e-inc/e2e/pull/4012))

- Fix a `setInterval` on Chromium's running fake clock falling behind its schedule after each late wake-up, which lost the last tick before a timeout due at the same time. Interval ticks now stay on their original schedule, as in Playwright. ([#4061](https://github.com/e2e-inc/e2e/pull/4061))

- Fix `context.clock` calls on Chromium timing out on a page with a `loading="lazy"` iframe that has not loaded, and `runFor()` and `fastForward()` advancing a still-loading iframe twice. A clock call now skips a frame without a document, which picks up the clock when its document starts, as in Playwright. ([#4129](https://github.com/e2e-inc/e2e/pull/4129))

- Fix `context.clock` on Chromium leaving `performance.getEntries()`, `getEntriesByName()`, and `getEntriesByType()` native, so a `performance.mark()` start time with a real timestamp was compared with the faked `performance.now()`. These methods now return no entries while the clock is installed, as in Playwright. ([#3909](https://github.com/e2e-inc/e2e/pull/3909))

- Fix `performance.mark()` and `performance.measure()` on Chromium using real time while `context.clock` is installed, so a countdown that starts from a mark ran off by the real time the page was open. Their times now follow the fake clock, like `performance.now()`. ([#4130](https://github.com/e2e-inc/e2e/pull/4130))

- Fix Chromium pages ignoring a replaced `Date.now` and throwing `TypeError` on a replaced `performance.now` after a `context.clock` call. Apps can now wrap both functions, as in Playwright. ([#3914](https://github.com/e2e-inc/e2e/pull/3914))

- Fix `context.clock.runFor()` on Chromium firing a timer or `requestAnimationFrame` callback scheduled less than 1 ms ahead 1 ms late, so a 60 Hz `setInterval` and `requestAnimationFrame` animation could end one frame behind. As in Playwright, only a zero delay now waits 1 ms while the clock runs timers. ([#3904](https://github.com/e2e-inc/e2e/pull/3904))

- Fix `app.close()` and `app.open({ restart: true })` in Chromium leaving open a popup that a tap opened just before the call. ([#4521](https://github.com/e2e-inc/e2e/pull/4521))

- Speed up Chromium page navigation, document reads, and actions by reducing the script parsed in each document. ([#4003](https://github.com/e2e-inc/e2e/pull/4003))

- Fix Chromium keeping every object a page passes to `console.*` in memory for the life of the page. Logged objects can now be garbage collected once Chromium's own console history drops them. ([#3435](https://github.com/e2e-inc/e2e/pull/3435))

- Fix `app.logs` on Chromium printing the non-index properties of a logged array-like value as extra items, for example the `index` and `input` of a `match()` result or the `value` of a `classList`. The text now lists only the indexed items, as Playwright's `ConsoleMessage.text()` does. ([#4063](https://github.com/e2e-inc/e2e/pull/4063))

- Fix Chromium console entries in `app.logs` showing a `Date` as `{}` and a `RegExp`, `Map`, `Set`, `URL`, DOM node, or `Promise` as a list of its internal properties. These arguments now print as the browser describes them, such as the date string, `/^\d+$/g`, or `Map(1)`. ([#3436](https://github.com/e2e-inc/e2e/pull/3436))

- Fix `app.logs` on Chromium adding `, …` to a logged object with more than 5 properties or an array with more than 100 items. The text now lists the kept properties only, as Playwright's `ConsoleMessage.text()` does. ([#3691](https://github.com/e2e-inc/e2e/pull/3691))

- Fix `click()` and `tap()` on a contenteditable inside a `role=button` or link container on Chromium succeeding when another element in that container covers it. The action now fails with `ACTION_FAILED` like other covered targets, instead of clicking the covering element. ([#3800](https://github.com/e2e-inc/e2e/pull/3800))

- Fix `context.route()`, `context.unroute()`, `context.unrouteAll()`, `context.emulateMedia()`, `context.addInitScript()`, `context.clock`, `context.setNetwork()`, and `context.storage.get()` hanging until the test timeout after a Chromium tab crashed. They now fail at once with `ENGINE_FAILURE: the page crashed`, like other calls on a crashed tab, until `screen.navigate()` or `screen.reload()` recovers it. ([#4620](https://github.com/e2e-inc/e2e/pull/4620))

- Fix `screen.screenshot()` on Chromium waiting about 8 seconds and then failing with `POLICY_DENIED` after an out-of-process iframe crashed. The crashed frame shows only the browser's placeholder, so the page is captured without waiting for it. ([#3440](https://github.com/e2e-inc/e2e/pull/3440))

- On Chromium, a `trackRequests()` entry for a request that the page's Content Security Policy blocked now has `error: 'csp'`, as in Playwright, instead of `'failed'`. Network traces show the same reason. ([#4037](https://github.com/e2e-inc/e2e/pull/4037))

- Fix `:hover` staying at the drag source after `dragTo()` on Chromium when the page re-renders on drop. The pointer now hovers the drop point, as in Playwright, so the row dropped into a re-rendered list shows its hover state. ([#4048](https://github.com/e2e-inc/e2e/pull/4048))

- Fix `dragTo()` on Chromium sending a short pointer move toward the unscrolled target before scrolling a target below the viewport into view. Pointer drags now move straight into the target and then to its center, so apps that pick a drag direction from the first move get the same result as in Playwright. ([#3906](https://github.com/e2e-inc/e2e/pull/3906))

- Fix `dragTo()` on Chromium clicking the source element when it fails because the drop target is covered. The drop target is now waited for before the source is pressed, so the failed drag sends no input. ([#3459](https://github.com/e2e-inc/e2e/pull/3459))

- Fix `dragTo()` on Chromium failing with `ACTION_FAILED` when the app re-renders the drop target as the drag starts. The drop now goes to the one element the target locator matches at that point. ([#3461](https://github.com/e2e-inc/e2e/pull/3461))

- Fix `app.errors` on Chromium reporting the class name of an uncaught error whose own `name` is set to `''`. The entry now has an empty `name`, as Playwright's `pageerror` does, and keeps the error's `message`. ([#3813](https://github.com/e2e-inc/e2e/pull/3813))

- On Chromium, a request with an empty body, such as `fetch(url, { method: 'POST', body: '' })`, had a `postData` of `""`. It now has no `postData`, the same as on Firefox and in Playwright. ([#4036](https://github.com/e2e-inc/e2e/pull/4036))

- Fix `app.errors` on Chromium giving an empty `name` for an uncaught error that a function constructor built, such as `AxiosError` from older axios versions. The entry now has the error's own `name`, as Playwright reports it. A thrown plain object still has an empty `name`. ([#3692](https://github.com/e2e-inc/e2e/pull/3692))

- Fix `screen.evaluate()` on Chromium so that an error thrown by code it started, such as a timer, reaches the page's `window.onerror` with its message instead of `Script error.`, and a rejection it leaves unhandled fires `unhandledrejection`, as in Playwright. ([#3693](https://github.com/e2e-inc/e2e/pull/3693))

- Fix `context.clock.fastForward()` on Chromium firing a timer early when given a fractional duration. It now drops the fraction, as WebKit does, so `fastForward(1000 / 60)` advances 16 ms and leaves a 17 ms timer pending. ([#3434](https://github.com/e2e-inc/e2e/pull/3434))

- Fix `locator.fill()` in Chromium failing with "the page changed while the input was sent" when the app replaces a date, time, color, or range input with a focused copy as it takes focus. The action now finds the replacement within its timeout and fills it, as it already did for text fields. ([#4018](https://github.com/e2e-inc/e2e/pull/4018))

- Fix `locator.fill()` and `locator.clear()` in Chromium failing with `ACTION_FAILED` when the app replaces the field with a focused copy as it takes focus. The action now finds the replacement within its timeout and fills it. ([#3686](https://github.com/e2e-inc/e2e/pull/3686))

- Fix `locator.fill()` and `locator.clear()` in Chromium failing with `LOCATOR_NOT_FOUND` when a focus handler replaces the field with a new one that the locator does not match. The action now fills the field that has focus, as in Playwright. ([#4034](https://github.com/e2e-inc/e2e/pull/4034))

- Fix `locator.fill()` and `locator.clear()` in Chromium failing with "the page changed while the input was sent" when the app replaces the field with a focused copy in a microtask after it takes focus. The action now finds the replacement within its timeout and fills it, as it already did when the field is replaced synchronously. ([#3855](https://github.com/e2e-inc/e2e/pull/3855))

- Fix `locator.fill()` and `locator.clear()` in Chromium acting on the whole value of an input or textarea whose focus handler moves the caret. They now work from that caret, as in Playwright: `fill()` inserts the text there and `clear()` keeps the text before it. ([#3686](https://github.com/e2e-inc/e2e/pull/3686))

- Fix `fill()` and `clear()` on a `<textarea>` below the fold in Chromium leaving it partly out of view. The whole textarea now scrolls into view, as in Playwright. ([#3827](https://github.com/e2e-inc/e2e/pull/3827))

- Fix `locator.fill()` and `locator.clear()` in Chromium keeping the old text of a `<textarea>` whose focus handler moves the caret to the end when nothing is selected. The textarea now has its whole value selected when it takes focus, as in Playwright, so `fill()` replaces it. ([#3835](https://github.com/e2e-inc/e2e/pull/3835))

- Fix `fill()` and `clear()` on Chromium refusing an element as read-only because its `contenteditable` container has `aria-readonly="true"`. The element's own `aria-readonly` decides, as in `toBeEditable()` and Playwright, so a grid cell with `aria-readonly="false"` in a read-only grid is filled. ([#3788](https://github.com/e2e-inc/e2e/pull/3788))

- Fix `locator.focus()`, `locator.press()`, and `locator.pressSequentially()` in Chromium failing with `ACTION_FAILED` when the element's focus handler moves focus to another field, as a search box that opens a popover does. As in Playwright, the action now succeeds and the keys go to the field that holds focus. ([#3687](https://github.com/e2e-inc/e2e/pull/3687))

- Fix `locator.fill()`, `clear()`, `focus()`, `press()`, and `pressSequentially()` in Chromium failing with "the page changed while the input was sent" or "the tab closed while the input was sent" when moving focus to the element makes the app remove or reload its frame. The action now finds the element in the new frame within its timeout and acts on it, as Playwright does. ([#4025](https://github.com/e2e-inc/e2e/pull/4025))

- Fix non-exact and regex `getByLabel()` on Chromium for forms with controls named `ariaLabelledByElements`. ([#3933](https://github.com/e2e-inc/e2e/pull/3933))

- Fix `screen.navigate()` to a `#fragment` of the current page on Chromium returning before the page reached the fragment when the app had another navigation pending, so `screen.url()` right after it read the old URL. ([#4017](https://github.com/e2e-inc/e2e/pull/4017))

- Fix `click()` and other actions on Chromium missing an element in an iframe inside a modal dialog under a transformed ancestor, inside an inline element with a `transform`, or under a `perspective` wrapper. ([#4026](https://github.com/e2e-inc/e2e/pull/4026))

- Fix a failing assertion on a `frameLocator()` locator on Chromium sometimes failing with `LOCATOR_NOT_FOUND` ("the frame has no document to read yet") instead of `ASSERTION_FAILED` with the text it observed, when its last read ran out of time before it reached the frame. ([#3437](https://github.com/e2e-inc/e2e/pull/3437))

- Fix `click()` and other pointer actions on Chromium failing with "something covers the frame" on an iframe control under a fixed header of the host page. When the frame is covered at the control, the retry now also scrolls inside the iframe to move the control, as Playwright does. ([#3866](https://github.com/e2e-inc/e2e/pull/3866))

- Fix `filter({ has })` and `filter({ hasNot })` on Chromium failing with `UNSUPPORTED_CAPABILITY` when both locators come from the same `frameLocator()`. The inner locator now reads inside each match in that frame, as Playwright reads it. ([#3602](https://github.com/e2e-inc/e2e/pull/3602))

- Fix `click()` and other pointer actions on Chromium failing with "it is disabled" on an offscreen iframe control that the page enables once it scrolls into view. The action now scrolls the control into view before it waits for it to turn enabled, as Playwright does. ([#3868](https://github.com/e2e-inc/e2e/pull/3868))

- Fix `fill()`, `tap()`, and other actions through a `frameLocator()` on Chromium failing at once with `LOCATOR_NOT_FOUND` ("the frame has no document to read yet") when the app re-mounts the iframe as the action starts. The action now waits for the new frame until its timeout. ([#3612](https://github.com/e2e-inc/e2e/pull/3612))

- Fix `screen.navigate()` with `waitUntil: 'networkidle'` on Chromium timing out when only the URL hash changes and a request is still open. If the page already reached network idle, the navigation now completes at once, as in Playwright. ([#3829](https://github.com/e2e-inc/e2e/pull/3829))

- Fix `hover()` on Chromium failing with `ACTION_FAILED` when the app answers the pointer's move by covering the element, such as a tooltip that opens over its button. ([#3457](https://github.com/e2e-inc/e2e/pull/3457))

- Fix `hover()` on Chromium during a manual HTML5 drag (`hover()`, `mouse.down()`, `hover()`, `mouse.up()`) failing when the app's `dragstart` hides the target, or moving the pointer a second time when `dragstart` shifts it. The hover now moves the pointer once and resolves, as in Playwright. ([#4124](https://github.com/e2e-inc/e2e/pull/4124))

- Fix `hover()` on Chromium failing with `ACTION_FAILED` ("the frame it is in is still moving") on a still element inside an iframe that the host page keeps moving, such as a floating player. As with `click()`, a hover now waits only for the element to stop moving inside its frame, as in Playwright. ([#4032](https://github.com/e2e-inc/e2e/pull/4032))

- Fix `hover()` on Chromium failing with `LOCATOR_AMBIGUOUS`, or hovering another element after `first()`, when the hover inserts a second match above the element and moves it. `hover()` now moves to the same element again, as in Playwright. ([#4020](https://github.com/e2e-inc/e2e/pull/4020))

- Fix `hover()` on Chromium failing with `ACTION_FAILED` when the app answers the pointer by moving the element and covering it, for example with a drawer. A hover that reached the element now succeeds, as in Playwright. ([#3897](https://github.com/e2e-inc/e2e/pull/3897))

- Preserve invalid `Date` values, sparse array holes, shared `ArrayBuffer` references, and typed-array view offsets in Chromium `context.storage` snapshots, bump the serialized storage envelope to `version: 2` (while continuing to read `version: 1` snapshots), and keep those snapshots restorable through Playwright contexts. ([#3274](https://github.com/e2e-inc/e2e/pull/3274))

- Fix Chromium `app.errors` and `screen.errors` folding an error name with a space that the error's class supplies, such as `get name() { return 'Media Error'; }`, into the message. The entry now has `name: 'Media Error'` and `message: 'Audio disconnected'` instead of an empty name. ([#3579](https://github.com/e2e-inc/e2e/pull/3579))

- Fix an init script on Chromium reading the host locale and color scheme in a tab from `context.newScreen()` or a popup. It now sees the `web({ locale, colorScheme })` values from the first document, matching Playwright. ([#3847](https://github.com/e2e-inc/e2e/pull/3847))

- Fix a source or `{ path }` init script on Chromium running at the top level of the page. A top-level `const` in `context.addInitScript` or `web({ initScripts })` no longer collides with the page's own declaration, and a top-level `return` no longer fails the script, matching Playwright. ([#3834](https://github.com/e2e-inc/e2e/pull/3834))

- Fix `click()` and `check()` on Chromium pressing a link inside an inline element, such as a consent `<label>` that starts with its checkbox and ends with a Terms link. They now press the first piece of the element's content that is in the viewport, here the checkbox, as Playwright does. ([#3923](https://github.com/e2e-inc/e2e/pull/3923))

- Fix a `:is()` or `:where()` selector that mixes a `:scope` branch with a plain one, such as `:is(:scope > .fee, li)`, matching the `within` element itself on Chromium. Only the `:scope` branch can match that element now, as in Playwright. ([#4019](https://github.com/e2e-inc/e2e/pull/4019))

- Fix a popup the app opens with a `javascript:` URL, such as `window.open('javascript:void(0)')` followed by `document.write()`, never showing in `context.screens()` on Chromium, which made `context.waitForScreen()` time out. ([#4556](https://github.com/e2e-inc/e2e/pull/4556))

- Fix `screen.keyboard.press('++ArrowRight')` failing with `INVALID_ARGUMENT` in Chromium when a chord starts with a literal `+`. As in Playwright, a `+` at the start of a key name is the `+` key. ([#4014](https://github.com/e2e-inc/e2e/pull/4014))

- Fix `screen.keyboard.press('ArrowUp+ArrowRight')` and other chords with ([#3759](https://github.com/e2e-inc/e2e/pull/3759))
  multiple non-modifier keys in Chromium.

- Fix layout selectors on Chromium ordering matches differently from Playwright when a selector combines two layout pseudo-classes or nests one in `:is()`, so `first()` picked a different element. `button:below(#front):above(#exit)` now orders by the last layout condition, and `:is(button:above(#exit))` keeps its layout order. ([#3824](https://github.com/e2e-inc/e2e/pull/3824))

- Fix Chromium screenshot retries across mid-navigation frame resets, make concurrent session disposal wait for teardown without rethrowing prior failures, keep idle video recordings fed during long static stretches, and include the underlying network cause in HTTP(S) CDP connection errors. ([#3276](https://github.com/e2e-inc/e2e/pull/3276))

- Fix a `:light()` inside `:is()` or `:where()`, such as `footer :is(a, :light(button))`, also matching buttons inside an open shadow root on Chromium, so `first().click()` could click a widget's shadow button. It now keeps `:light()` to the light DOM, as Playwright does. ([#4142](https://github.com/e2e-inc/e2e/pull/4142))

- Fix `css:light=` and `:light()` selectors finding nothing on Chromium when scoped with `within` or `filter({ has })` under an element inside an open shadow root. They now search from that element, as Playwright does. ([#3817](https://github.com/e2e-inc/e2e/pull/3817))

- Fix `app.permissions: { 'local-network-access': 'grant' }` on Chromium leaving the `local-network` and `loopback-network` permissions denied. It now grants all three, as Playwright does, and still grants `local-network-access` alone on an older Chromium that has no other names. ([#3822](https://github.com/e2e-inc/e2e/pull/3822))

- Fix `dblclick()` and `click({ count })` on Chromium waiting for the page to answer each press before sending the next. A page that re-renders after the first press, for example a gallery that shows a selection bar, could take the later presses on another element. All presses are now sent together, as in Playwright. ([#4067](https://github.com/e2e-inc/e2e/pull/4067))

- Fix `context.trackRequests()` on Chromium leaving a request `pending` forever when a navigation cancelled it before its response, so `waitFor()` for a settled request timed out. The request is now recorded as `failed` with `net::ERR_ABORTED`, as in Playwright. ([#4042](https://github.com/e2e-inc/e2e/pull/4042))

- Fix `navigate()` with `waitUntil: 'networkidle'` timing out on Chromium when the page's `load` event never fires, for example while an iframe document stays open after `document.open()`. It now resolves once the network is idle, as Playwright does. ([#3823](https://github.com/e2e-inc/e2e/pull/3823))

- Fix the opener tab reporting `navigator.onLine` as `true` on Chromium when a popup opens or closes while `context.setNetwork('offline')` is on. ([#4537](https://github.com/e2e-inc/e2e/pull/4537))

- Fix locators, actions, and screenshots on Chromium failing with `EVALUATE_FAILED` or misbehaving when the page replaces, deletes, or extends JavaScript and DOM built-ins, as Prototype.js, MooTools, and top-level classes named `Map` or `Element` do. ([#3954](https://github.com/e2e-inc/e2e/pull/3954))

- Fix `scrollIntoView()` and pointer actions on Chromium settling before newly started CSS entrance animations begin moving. ([#3269](https://github.com/e2e-inc/e2e/pull/3269))

- Fix Chromium popups opened with `window.open(url, name, 'width=480,height=640')` laying out at the context viewport: such a popup now gets the size it asks for, as in the other browsers. A popup that names no size keeps the context viewport. ([#3433](https://github.com/e2e-inc/e2e/pull/3433))

- Fix `context.waitForResponse()` on Chromium returning an empty body for a `<link rel="prefetch">` response. `text()` and `json()` now return the prefetched bytes, as in Playwright. ([#3908](https://github.com/e2e-inc/e2e/pull/3908))

- Fix `click()` on Chromium for a button that sets `aria-disabled` as the pointer enters it. It failed with `it is disabled` and the click was lost. Now the click goes through, as in Playwright. A button that becomes natively `disabled` as the pointer enters is still refused. ([#4074](https://github.com/e2e-inc/e2e/pull/4074))

- Fix `locator.press()`, `locator.focus()`, and `locator.pressSequentially()` in Chromium failing with `LOCATOR_NOT_FOUND` when the app replaces the element with a different one as it takes focus, as a grid cell that turns into an editor does. The keys now go to whatever element has focus, as in Playwright. ([#3853](https://github.com/e2e-inc/e2e/pull/3853))

- Fix `locator.press()`, `locator.focus()`, and `locator.pressSequentially()` in Chromium failing with `ACTION_FAILED` when the app replaces the field as it takes focus, as an editor built on first focus does. The action now finds the replacement within its timeout and sends the keys to it. ([#3629](https://github.com/e2e-inc/e2e/pull/3629))

- Fix `locator.press()` and `locator.focus()` in Chromium leaving focus on a child editor that the element mounts on its first focus. Focus now returns to the element before the key goes out, as in Playwright, so a grid cell gets its own arrow keys. ([#3854](https://github.com/e2e-inc/e2e/pull/3854))

- Fix Chromium `role=form` selectors that mistake unnamed forms for landmarks when form controls are named `ariaLabelledByElements`, and preserve their actual label references. ([#3958](https://github.com/e2e-inc/e2e/pull/3958))

- Fix `pressSequentially()` and `screen.keyboard.type()` on Chromium succeeding on a read-only `<input role="combobox">` while the typed text was dropped. They now fail with `ACTION_FAILED`, as on WebKit and Firefox. ([#3442](https://github.com/e2e-inc/e2e/pull/3442))

- Fix `screen.tree()` timing out, and each traced action waiting about 750 ms with no screen in its trace step, on a Chromium persistent context after a CDP reconnect, until the page loaded a new document. The recovered page now keeps the load state its document already reached. ([#3596](https://github.com/e2e-inc/e2e/pull/3596))

- Fix `route.continue({ headers })` on Chromium dropping the page's `Authorization` header from a same-origin redirect, so the redirected endpoint saw an anonymous request. The header now stays on a same-origin redirect, as in Playwright. ([#4119](https://github.com/e2e-inc/e2e/pull/4119))

- Fix `context.waitForRequest()` and `waitForResponse().request` on Chromium reporting the page's original body and headers for a redirect that replays `route.continue({ postData, headers })` overrides, such as a `307`. They now show what the redirect sent. ([#3587](https://github.com/e2e-inc/e2e/pull/3587))

- Fix a `context.route()` handler sometimes running for the target of a cross-origin redirect on Chromium, so a route that counts, changes, or mocks requests saw the redirect hop on some requests. The handler now runs only for the first request and the redirect is followed without routing, as in Playwright. ([#4035](https://github.com/e2e-inc/e2e/pull/4035))

- Fix `reload()`, `back()`, and `forward()` failing on Chromium with `ACTION_FAILED: navigation failed` when the page loads and then its own script redirect fails, for example `location.replace()` to a server that is down. They now resolve like Playwright, and the page shows the browser's error page. ([#3825](https://github.com/e2e-inc/e2e/pull/3825))

- Fix `fill()`, `focus()`, `screen.keyboard.type()`, and XPath locators in Chromium on pages that replace `window.Document`, as MooTools does. They failed with `ACTION_FAILED` or `INVALID_LOCATOR`. ([#3419](https://github.com/e2e-inc/e2e/pull/3419))

- Fix `context.setViewport()` on headless Chromium firing the page's `resize` event before `window.outerWidth` and `outerHeight` change, so a layout chosen from the outer size in a `resize` handler stayed one viewport behind. The handler now reads the new outer size, as in Playwright. ([#4126](https://github.com/e2e-inc/e2e/pull/4126))

- Fix `context.route()` on Chromium failing the next step with `Fetch.fulfillRequest: session detached` when the tab that sent the request closed before the handler called `route.fulfill()`, `route.continue()`, or `route.abort()`. The request is gone, so the decision now resolves and reports nothing, as it does when a navigation cancels the request. ([#3569](https://github.com/e2e-inc/e2e/pull/3569))

- Fix `route.fallback()` on Chromium waiting until the older route has answered the request. It now returns at once, and the older route runs after the handler ends, so code after `await route.fallback()` runs first, as in Playwright. ([#3796](https://github.com/e2e-inc/e2e/pull/3796))

- Fix `route.fallback()` on Chromium handing the request to an older route that `context.unroute()` removed after the request started. The removed route is now skipped, as in Playwright. ([#3798](https://github.com/e2e-inc/e2e/pull/3798))

- Fix `route.fetch()` on Chromium skipping the response's `Set-Cookie` headers when it rejects because the upstream body fails to decompress, so a session cookie that the response renewed was lost. The cookies are now stored before `route.fetch()` rejects, as in Playwright. ([#4140](https://github.com/e2e-inc/e2e/pull/4140))

- Fix `context.route()` on Chromium missing requests that a service worker sends to the network, such as a fetch it forwards with `event.respondWith(fetch(event.request))`. `waitForRequest` and `waitForResponse` still hear page requests only. ([#3454](https://github.com/e2e-inc/e2e/pull/3454))

- Fix Chromium evaluating `:nth-match()` and layout pseudo-classes such as `:below()` once per scope element in a `:scope` selector after `>>`. As in Playwright, they now count from the parent of the scope, so `tr >> :scope > :nth-match(td, 2)` matches only the second `td` of a table body, not the second cell of every row. ([#3793](https://github.com/e2e-inc/e2e/pull/3793))

- Fix a selector after `>>` whose `:scope` follows a sibling combinator, such as `article >> h2 + :scope > button`, matching nothing on Chromium. It now matches the buttons of the articles after the heading, as Playwright does. ([#4128](https://github.com/e2e-inc/e2e/pull/4128))

- Fix `screenshot()` on Chromium capturing fallback text when a web font loaded after half of the timeout, or after 5 seconds. The screenshot now waits for the page's fonts for the whole timeout, as Playwright does, and times out if they are still loading. ([#4078](https://github.com/e2e-inc/e2e/pull/4078))

- Fix `screen.screenshot()` on Chromium timing out when the page loads another document during the capture. The screenshot now captures the document that is showing, as on Firefox and WebKit. ([#4567](https://github.com/e2e-inc/e2e/pull/4567))

- Fix `screen.screenshot()` and `toHaveScreenshot()` on Chromium capturing fallback text while a web font is still loading. The capture now waits for the page's fonts to load first, as Playwright does. ([#3709](https://github.com/e2e-inc/e2e/pull/3709))

- Fix `click()`, `hover()`, and other pointer actions on Chromium scrolling a partly visible target to the center of the viewport. They now scroll only as far as Playwright does: to the nearest edge for a partly visible target, to the center for a hidden one, and they honor `scroll-padding` and `scroll-margin`. ([#3869](https://github.com/e2e-inc/e2e/pull/3869))

- Fix `click()` and `hover()` on Chromium failing with `ACTION_FAILED` on a page that turns off pointer events while it scrolls. A retry now leaves a target that is already in view where it is, as Playwright does, so the page can turn pointer events back on. ([#4024](https://github.com/e2e-inc/e2e/pull/4024))

- Fix `selectOption()` on Chromium selecting an option marked `aria-disabled="true"`. It now waits for the option to become enabled and fails on timeout, as on Firefox and WebKit. ([#3670](https://github.com/e2e-inc/e2e/pull/3670))

- Fix `selectOption({ label })` on Chromium picking a later option with the exact label over an earlier option whose label matches after whitespace normalization, such as `Main&nbsp;Street` for `'Main Street'`. It now selects the first matching option in document order, as on Firefox and WebKit. ([#3670](https://github.com/e2e-inc/e2e/pull/3670))

- Fix `selectOption()` on Chromium not matching an option whose label contains a nonbreaking space, such as `Next&nbsp;day` for `'Next day'`. Labels now match with whitespace normalized on both sides, as on Firefox and WebKit. ([#3456](https://github.com/e2e-inc/e2e/pull/3456))

- Fix a CSS selector list without spaces, such as `a,button`, inside a `has` filter ordering its matches differently on Chromium when some sit inside an open shadow root, so `last()` there picked a different element than outside the filter. It now keeps document order, as `a, button` and Playwright do. ([#4039](https://github.com/e2e-inc/e2e/pull/4039))

- Improve Chromium `screen.locator()` and `check()` parity with Playwright for raw `role=` accessible names and disabled states, anchored regex and light-DOM text selectors, empty-prefix syntax validation, shorthand quotes, case-insensitive pseudo-classes, fallback ARIA role lists, and forms with an `ownerDocument` control. ([#3273](https://github.com/e2e-inc/e2e/pull/3273))

- Fix Chromium finding no `<template>`, `<style>`, `<script>`, or other unrendered element for a scope-relative selector run `{ within }` a locator that is not a selector, such as `getByTestId()` or `getByRole()`. `screen.locator(':scope > template', { within: screen.getByTestId('products') })` now matches the same elements as Playwright's `getByTestId('products').locator(':scope > template')`, so `count()` and `toBeAttached()` agree with Playwright. ([#4040](https://github.com/e2e-inc/e2e/pull/4040))

- Fix service workers on Chromium ignoring `web({ userAgent, locale })`: their requests now send the configured `User-Agent` and `Accept-Language` headers, and `navigator.language` reports the locale. `navigator.userAgent` inside a service worker still reports the browser's own. ([#3453](https://github.com/e2e-inc/e2e/pull/3453))

- Fix `web({ browser: 'chromium', timezoneId })` not applying to a service worker that runs in a different renderer process from the page, for example when only the page is cross-origin isolated. The service worker now reads the configured time zone instead of the host's. ([#3821](https://github.com/e2e-inc/e2e/pull/3821))

- Fix a page controlled by a service worker hanging on every `fetch()` after the worker updates on Chromium. Chromium restarts the old worker during the update and holds it until it is resumed, which `web()` now does. ([#3600](https://github.com/e2e-inc/e2e/pull/3600))

- Fix Chromium `screen.locator()` with `:text-is()` or `text="..."` matching a shadow host by the text placed directly in its open shadow root. `text="$20"` no longer matches a `<bank-amount>` host whose shadow root holds `$20`, so it finds only the `$20` cell and does not fail with a strict mode error, as in Playwright. ([#3792](https://github.com/e2e-inc/e2e/pull/3792))

- Fix several workers on one `web({ connect: { cdpEndpoint } })` browser on Chromium letting another worker's new popups and workers run before that worker set them up, which could skip its init scripts and other setup. ([#3448](https://github.com/e2e-inc/e2e/pull/3448))

- Fix a `SharedWorker` never starting on Chromium, which left the page waiting for its first message. ([#3446](https://github.com/e2e-inc/e2e/pull/3446))

- Fix a CSS selector wrapped in a single-selector `:is()` or `:where()` returning its matches in a different order on Chromium when some sit inside an open shadow root, so `first()` picked a different element. `:is(.seat)` now orders matches like `.seat`, as Playwright does. ([#3820](https://github.com/e2e-inc/e2e/pull/3820))

- Fix `click()` and other actions on Chromium scrolling a target in a smooth-scrolling pane only to the edge of the pane's `scroll-padding` when the target was hidden under that padding. The target now scrolls to the center of the padded area, as in Playwright. ([#4085](https://github.com/e2e-inc/e2e/pull/4085))

- Speed up pointer actions on Chromium when elements or their ancestors run paint-only CSS animations such as `color`, `background-color`, or `box-shadow`, while keeping full stability checks for geometric, `opacity`, `filter`, and SVG hit-region animations. ([#3343](https://github.com/e2e-inc/e2e/pull/3343))

- Fix `context.storage.get()` and `session.save()` on Chromium sometimes failing with "the browser could not access origin storage" when a tab or frame moved to another origin during the read, such as a silent-renew iframe or a redirect. The storage of the origin it left is now read in the background instead. ([#3438](https://github.com/e2e-inc/e2e/pull/3438))

- Fix Chromium `screen.locator()` not decoding CSS hex escapes in a quoted `:text-is()`, `:has-text()`, `:text()`, or `:text-matches()` argument. A selector built with `CSS.escape()`, such as `td:text-is("\32 026-12-03")`, now matches the `2026-12-03` cell, as in Playwright. ([#3791](https://github.com/e2e-inc/e2e/pull/3791))

- Fix Chromium `screen.locator()` keeping a CSS line continuation (a backslash followed by a newline) in a quoted `:has-text()`, `:text-is()`, `:text()`, or `:text-matches()` argument. The backslash and the newline are now removed, so `article:has-text("Inv\<newline>oice 18")` matches `<article>Invoice 18</article>`, as in Playwright. ([#4029](https://github.com/e2e-inc/e2e/pull/4029))

- Fix `screen.title()` on Chromium returning `''` inside a route handler that holds a page navigation. It now returns the loading title, such as `Loading https://example.com/report`, as Playwright does. ([#3911](https://github.com/e2e-inc/e2e/pull/3911))

- Fix `screen.title()` on Chromium waiting for a navigation to a slow server, and timing out when the server answered after the action timeout. It now returns the loading title, such as `Loading https://example.com/report`, at once, as Playwright does. ([#4057](https://github.com/e2e-inc/e2e/pull/4057))

- Fix `screen.title()` on Chromium reading empty while a navigation commits or a dialog closes. It now waits for the page to settle and fails with `OPERATION_TIMEOUT` if the navigation hangs. Inside a route or dialog handler that holds the page, it still returns `''` instead of waiting on itself. ([#3536](https://github.com/e2e-inc/e2e/pull/3536))

- Fix `tap()` with `touchscreen: true` on Chromium failing with "the click was held back" when the app removes the tapped element in its own `pointerdown` or `pointerup` handler, such as an autocomplete option or a modal backdrop. The tap now passes, as in Playwright. ([#4133](https://github.com/e2e-inc/e2e/pull/4133))

- Fix `context.trackRequests()` on Chromium reporting the original URL as `response.url` after a route rewrote the URL with `route.continue({ url })`. The tracked response now shows the URL that was sent, like `context.waitForResponse()`. ([#4508](https://github.com/e2e-inc/e2e/pull/4508))

- Fix `locator.pressSequentially()` in Chromium refusing a focused `<select>` with `ACTION_FAILED`. The typed text now reaches the listbox or dropdown, which picks the option whose label starts with it, as in Playwright. ([#3599](https://github.com/e2e-inc/e2e/pull/3599))

- Fix `locator.pressSequentially()` with a `delay` in Chromium failing with `LOCATOR_NOT_FOUND` ("node became stale") when the app re-renders the focused field while the text is typed, after part of it had landed. Typing now goes on into the copy that holds focus. ([#3611](https://github.com/e2e-inc/e2e/pull/3611))

- Fix `or()` inside `filter({ has })` on Chromium putting light-DOM matches before earlier matches in a shadow root, so `.first()` there could pick a different element than the same locator outside the filter. The union now keeps document order in both places. ([#3608](https://github.com/e2e-inc/e2e/pull/3608))

- Fix `window.outerWidth` and `window.outerHeight` on headless Chromium staying at the browser's default window size: the window now follows `web({ viewport })` and `context.setViewport()`, as in the other browsers. ([#3432](https://github.com/e2e-inc/e2e/pull/3432))

- Fix `screen.locator(selector, { within })` on Chromium failing with `ENGINE_FAILURE` on a page with more than 50,000 matches even when `.first()`, `.last()`, `.nth()`, or `filter({ hasText })` picks one, when `within` is a `locator()` of selectors only. The position now applies in the page before the limit, as it does without `within`. ([#3585](https://github.com/e2e-inc/e2e/pull/3585))

- Fix Chromium leaving `<style>`, `<script>`, `<template>`, `<link>`, and `<meta>` elements out of `count()`, `all()`, `toHaveCount()`, and other list reads of a selector run with `{ within }` a selector locator, while `nth()` counted them. `screen.locator(':scope > *', { within: list })` now matches the same children as Playwright's `list.locator(':scope > *')`. ([#3794](https://github.com/e2e-inc/e2e/pull/3794))

- Fix `screen.navigate(url, { waitUntil: 'networkidle' })` timing out on Chromium when the page starts a dedicated `Worker`. ([#3451](https://github.com/e2e-inc/e2e/pull/3451))

- Fix `screen.navigate(url, { waitUntil: 'networkidle' })` on Chromium finishing while a dedicated `Worker` still has a request in flight. ([#3478](https://github.com/e2e-inc/e2e/pull/3478))

- Fix `context.clearCookies()` with a filter on Chromium failing with `ENGINE_FAILURE` and clearing nothing when the filter matched a cookie without a name, such as one set by `Set-Cookie: legacy-session`. It now clears the matched cookies, as Playwright does. ([#3819](https://github.com/e2e-inc/e2e/pull/3819))

- Fix `context.clearCookies({ name, domain, path })` leaving a matching cookie in Chromium when its path has a space or another character that URLs escape. ([#4506](https://github.com/e2e-inc/e2e/pull/4506))

- Fix `click()`, `hover()`, and `tap()` on Chromium scrolling a pane sideways when the element was only above or below the visible part. They now scroll only along the axis where the element is not fully in view, as Playwright does. ([#3717](https://github.com/e2e-inc/e2e/pull/3717))

- Fix `click()`, `hover()`, and `tap()` on Chromium scrolling the page for an item in an open popover or modal dialog whose DOM parent has `overflow: hidden`, which closed menus that hide on scroll. An element in the top layer is no longer treated as clipped by its DOM parents, as in Playwright. ([#3719](https://github.com/e2e-inc/e2e/pull/3719))

- Fix `click()` and `tap()` on Chromium clicking a different element when the one it found moved as the pointer reached it, such as `getByRole('button').first()` in a list that re-sorts on hover. The click now retries on the same element at its new place, as Playwright does, and locates it again only when the app removed it. ([#3720](https://github.com/e2e-inc/e2e/pull/3720))

- Fix `click()`, `hover()`, and `tap()` on Chromium scrolling to an element that is still moving and then acting on it. They now wait for the element to stop moving before they scroll to it, as Playwright does, so an element that keeps moving until it is scrolled into view fails with `ACTION_FAILED` after the timeout. ([#3718](https://github.com/e2e-inc/e2e/pull/3718))

- Fix `click()`, `hover()`, and `tap()` on Chromium acting on an element that a `requestAnimationFrame` animation still moves while an installed `context.clock` runs. They now wait for it to stop moving, as they do without the clock and as Playwright does. ([#3721](https://github.com/e2e-inc/e2e/pull/3721))

- Fix `click()` and other taps that time out after the press kept landing on another element: the `ACTION_FAILED` error now names that element instead of saying only "it never became actionable". ([#4601](https://github.com/e2e-inc/e2e/pull/4601))

- Fix `screen.tree()` and `toHaveRole('form')` reading a named `<form>` as a textbox on Chromium and WebKit when it holds a control named `isContentEditable`. ([#4597](https://github.com/e2e-inc/e2e/pull/4597))

- Fix `context.clock.pauseAt` accepting a time before the clock's current time when no page is open. It now fails with `INVALID_ARGUMENT`, as it already did with a page open. ([#4516](https://github.com/e2e-inc/e2e/pull/4516))

- Fix `context.clock.pauseAt()` on Chromium dropping a time set with `setFixedTime()` on an open page, so `Date.now()` and `new Date()` moved with `runFor()` and `fastForward()`. They now stay at the fixed time while the timers advance, as Playwright does. ([#3816](https://github.com/e2e-inc/e2e/pull/3816))

- Fix `context.clock.runFor`, `fastForward`, and `pauseAt` dropping the thrown value when a page timer throws a string or other non-error value. The `EVALUATE_FAILED` message now carries it. ([#4542](https://github.com/e2e-inc/e2e/pull/4542))

- Fix `screen.tree()` showing the bare text in the body of a closed `<details>` element, such as a collapsed FAQ answer, as text on the page. The text now shows only after the details open. ([#4549](https://github.com/e2e-inc/e2e/pull/4549))

- Fix `isVisible()`, `toBeHidden()`, and `{ visible: true }` on Chromium and WebKit treating a `display: contents` element with text in the body of a closed `<details>` as visible. It is now hidden, as Firefox already reported. ([#4603](https://github.com/e2e-inc/e2e/pull/4603))

- Fix `route.request` and `context.waitForRequest()` on Chromium leaving out the `web({ app: { headers } })` a request carries, while `waitForResponse()` showed them. All three views now list the configured headers, as Playwright's `extraHTTPHeaders` do. ([#3665](https://github.com/e2e-inc/e2e/pull/3665))

- Fix `context.clock` on a Chromium target that uses `connect`: a page that `screen.back()` or `screen.forward()` restores from the back/forward cache now gets the clock calls made while it was away. ([#4579](https://github.com/e2e-inc/e2e/pull/4579))

- Fix `textContent()`, `toHaveText()`, and `toContainText()` reading `""` for an element in a `content-visibility: auto` row below the fold, such as a button in a long inbox list, and leaving those rows out of the list's own text. They now read the rows' text, as Playwright does. ([#3848](https://github.com/e2e-inc/e2e/pull/3848))

- Fix `getByRole()` on Chromium naming a row or other container around a contenteditable element differently from Playwright. `<tr><td>Owner</td><td contenteditable>Bob<br>Jones</td></tr>` is now named `Owner Bob Jones`, not `Owner BobJones`, and the `aria-label` or `title` of the contenteditable element is now used in the name. ([#4107](https://github.com/e2e-inc/e2e/pull/4107))

- Improve engine isolation across navigation and startup: ([#3080](https://github.com/e2e-inc/e2e/pull/3080))
  
  - Add `APP_UNREACHABLE` to `ENGINE_ERROR_CODES` so engines classify unreachable targets directly and core attaches its recovery hint (the app's service, or how to start one) without parsing browser-specific error text.
  - Forward engine-specific `screen.navigate(url, options)` options through `EngineNavigateOptions.options` and share one `navigationLabel` rule across HTTP(S) URLs and custom-scheme deep links, so `@e2e-dev/mobile` uses core's `screen.navigate` directly.
  - Align MCP `open_session` and `e2e explore` startup to call `app.open()` whenever the engine implements `openApp`, treating an unconfigured target as nothing to open yet.

- Fail with `SESSION_INVALID` instead of `INVALID_STATE` when a storage `Blob` to restore holds no storage the engine wrote, a malformed cookie or origin included, and leave the open context as it was. ([#2969](https://github.com/e2e-inc/e2e/pull/2969))

- Fix `getByRole()` giving an empty name to a button whose icon sets CSS `content: url(...) / "Dismiss"` on the element itself. The alternative text after `/` now names the element on Chromium, so `getByRole('button', { name: 'Dismiss' })` finds it, as in Playwright. ([#3920](https://github.com/e2e-inc/e2e/pull/3920))

- Fix `getByRole()` leaving out CSS alternative text after a gradient, such as `content: radial-gradient(...) / "unread"` on a button's `::after`, on Chromium. The text after `/` is now part of the name, so `getByRole('button', { name: 'Support unread' })` finds the button, as in Playwright. ([#4049](https://github.com/e2e-inc/e2e/pull/4049))

- Fix `tap()`, `toBeVisible()` and other locator reads failing with `EVALUATE_FAILED` (`RangeError: Maximum call stack size exceeded`) on a page whose DOM is nested about 1,500 levels deep, which Chromium still renders. ([#3638](https://github.com/e2e-inc/e2e/pull/3638))

- Fix `getByRole('button', { expanded: true })` not finding an open `<details role="button">`. A `<details>` element now takes its expanded state from its `open` attribute, as Playwright does. ([#3883](https://github.com/e2e-inc/e2e/pull/3883))

- Fix `toBeExpanded()` failing and `.not.toBeExpanded()` passing on an open `<details>` element. `screen.tree()` now marks it `[expanded]`, because a `<details>` element of any role takes its expanded state from its `open` attribute, as Playwright does. ([#4560](https://github.com/e2e-inc/e2e/pull/4560))

- Fix `e2e doctor` passing a `web()` target whose `app.basicAuth.password` is unset or empty. Doctor now fails it with the same message that `e2e run` gives. ([#4563](https://github.com/e2e-inc/e2e/pull/4563))

- Fix `e2e doctor` passing `web({ chromiumSandbox: true })` on a Linux host where the Chromium sandbox cannot start. The `browser` check now fails and names the option, so the problem shows up before `e2e run`. ([#4517](https://github.com/e2e-inc/e2e/pull/4517))

- Fix `e2e doctor` reporting that the run can start when `E2E_DOWNLOAD_HOST` is malformed and the browser still needs a download. The browser check now fails with the same `INVALID_CONFIG` message that `e2e run` gives. ([#4518](https://github.com/e2e-inc/e2e/pull/4518))

- Fix `getByLabel()` finding nothing, and form fields losing their `<label>` names in `screen.tree()` and `getByRole()`, on pages that replace `window.Document`, as MooTools does. ([#3419](https://github.com/e2e-inc/e2e/pull/3419))

- Fix `getByRole()` filtering by a surrounding control's disabled or checked state instead of the matched element's state. `inputValue()` now reads a nested widget's own value, such as a meter inside a radio. ([#3761](https://github.com/e2e-inc/e2e/pull/3761))

- Extract the internal browser in-page reader into `@e2e-dev/dom` for `@e2e-dev/web` (no public API or behavior change). ([#2686](https://github.com/e2e-inc/e2e/pull/2686))

- Share observation tree projection from `@e2e-dev/dom` across browser engines (no public API or behavior change). ([#2691](https://github.com/e2e-inc/e2e/pull/2691))

- Fix `getByRole()` mixed-state evaluation for explicit role overrides and indeterminate radios, and exclude name-prohibited roles, `aria-placeholder`, and editor placeholders from strict role accessible names. ([#3272](https://github.com/e2e-inc/e2e/pull/3272))

- Fix `dragTo()` on Chromium failing with `ACTION_FAILED` on a drag source marked `aria-disabled="true"`. Like Playwright, it no longer waits for the source to be enabled. ([#3667](https://github.com/e2e-inc/e2e/pull/3667))

- Fix `dragTo()` on Chromium dropping onto another element when the drag's first move shifts or covers the iframe that holds the target. It now drops on the target where it moved to, and waits for a cover over the frame to go away instead of dropping on the cover. ([#3590](https://github.com/e2e-inc/e2e/pull/3590))

- Fix `dragTo()` on Chromium dropping at the exact centre of a target with a fractional height, so a list that compares `pointerup` with the row's middle inserted after the row. Like Playwright, the drop point is now the centre rounded to hundredths of a pixel. ([#4030](https://github.com/e2e-inc/e2e/pull/4030))

- Fix `dragTo()` on Chromium moving a pointer drag to the target's new place when the drag's first move inside the source moved the target, so a column resize handle dragged onto the next handle went too far. Pointer drags now end at the target point found before that move, as in Playwright. ([#4064](https://github.com/e2e-inc/e2e/pull/4064))

- Fix `dragTo()` on Chromium moving the pressed pointer over the midpoint between the source and the target. It now starts the drag inside the source and then moves straight to the target, so a sortable list that swaps items as the pointer enters them ends in the same order as with Playwright. ([#3729](https://github.com/e2e-inc/e2e/pull/3729))

- Fix `dragTo()` on Chromium rounding the drop point to whole pixels. Like Playwright, it now drops at the exact centre of the target, so a list that compares the drop position with the middle of an odd-height row inserts on the same side. ([`b4b28f0`](https://github.com/e2e-inc/e2e/commit/b4b28f0be8bf45e7808482c896cfe3dc441cb83a))

- Fix `dragTo()` on Chromium failing with `ACTION_FAILED` when the app removes or hides the drop target after the source is pressed and renders it again a moment later. Like Playwright, it now waits for the target locator to match a shown element again until the action's timeout. ([#3732](https://github.com/e2e-inc/e2e/pull/3732))

- Fix `dragTo()` on Chromium dropping on a target that only the drag's start shows. Like Playwright, it now waits for the target to show before moving the pressed source, and fails if the target stays hidden. ([#3667](https://github.com/e2e-inc/e2e/pull/3667))

- Fix `dragTo()` on Chromium timing out when the drop target is hidden until the source is pressed. It now presses the source and waits for the target to show. ([#3642](https://github.com/e2e-inc/e2e/pull/3642))

- Fix `toHaveText`, `toContainText`, and `textContent()` on a Dutch `text-transform: capitalize` element that also holds an open shadow root reading only the `i` of an initial `ij` in upper case. `<h2 lang="nl">ijsselmeer</h2>` now reads `IJsselmeer`, as Chromium draws it. ([#4134](https://github.com/e2e-inc/e2e/pull/4134))

- Fix `inputValue()` and `toHaveValue` reading a `contenteditable` editor as empty after a user presses Enter in it. The blank lines it renders are now part of its value, as `innerText` reads them; an editor holding only the `<p><br></p>` of an empty line still reads `''`. ([#3597](https://github.com/e2e-inc/e2e/pull/3597))

- Fix strict `getByRole()` naming a `contenteditable` textbox by its `placeholder` attribute in Chromium and Electron. `getByRole('textbox', { name, exact: true })` now finds such an editor only by its `aria-label`, `aria-labelledby`, or `title`, as in Playwright. The agent's observation still shows the placeholder as its name. ([#3801](https://github.com/e2e-inc/e2e/pull/3801))

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix `getByRole()` and `toHaveAccessibleName()` adding the `title` of an empty `display: contents` element to the name of the control around it, such as an empty badge wrapper slotted into a button ("Book Discount"). The element now adds nothing, as in Playwright and Chrome's accessibility tree. ([#4150](https://github.com/e2e-inc/e2e/pull/4150))

- Fix `click({ modifiers: [] })` and `tap({ modifiers: [] })` still sending a key held with `screen.keyboard.down()`. An empty list now releases the held modifiers for that click and restores them afterward, as in Playwright. `modifiers: []` beside `position` now fails with `INVALID_ARGUMENT`, like any other `modifiers` list there, because that path cannot release held keys yet. ([#3666](https://github.com/e2e-inc/e2e/pull/3666))

- Align engine packages with the required `Engine.platform` contract release (each engine already declares `platform`). ([#2589](https://github.com/e2e-inc/e2e/pull/2589))

- Fix the `INVALID_CONFIG` message from `web()`, `mobile()`, `desktop()`, and `electron()` to show where `app` belongs when it is missing. It now includes an example, tells you to move `app` into the engine call if `app` is set in the target, and shows how to move `app.command` and `app.readyUrl` into `services`. ([#4182](https://github.com/e2e-inc/e2e/pull/4182))

- Stop reading PNG screenshot headers in engines, letting `@e2e-dev/core` resolve screenshot dimensions and scale from the returned PNG bytes. ([#2955](https://github.com/e2e-inc/e2e/pull/2955))

- Fix `screen.keyboard.press('Escape')` during a `screen.mouse` HTML drag on Chromium: the drag is now cancelled, so `screen.mouse.up()` no longer drops the item. ([#3584](https://github.com/e2e-inc/e2e/pull/3584))

- Fix `screen.evaluate()` failing with `INVALID_ARGUMENT` when it returns a plain object created in a same-origin iframe, such as `screen.evaluate('frames[0].draft')`. ([#3582](https://github.com/e2e-inc/e2e/pull/3582))

- Fix `screen.evaluate()` turning `-0` into `0` in its result on every browser and in its argument on Chromium, so `screen.evaluate(() => Math.round(-0.2))` now returns `-0`. ([#3643](https://github.com/e2e-inc/e2e/pull/3643))

- Fix `screen.evaluate()` to throw `INVALID_ARGUMENT` when a result inherits from ([#3758](https://github.com/e2e-inc/e2e/pull/3758))
  a custom prototype rooted at `null`, including instances of classes that extend
  `null`, instead of silently dropping inherited fields.

- Fix `screen.evaluate()` hiding a page global named `arg` from the evaluated code, so `screen.evaluate('arg.district')` read the test's argument, or `undefined`, instead of `window.arg`. ([#3634](https://github.com/e2e-inc/e2e/pull/3634))

- Fix `screen.evaluate()` on Chromium copying an object its argument reaches more than once, so `screen.evaluate((s) => s.stores.indexOf(s.selected), { stores: [store], selected: store })` returned `-1`. The page now gets one object for each object in the argument, as on Firefox and WebKit. ([#3637](https://github.com/e2e-inc/e2e/pull/3637))

- Fix `screen.evaluate()` copying an object its result reaches more than once, so `s.selected === s.items[0]` was `false` and a store whose snapshots share data could take seconds to return or time out. The result now has one object for each object the page returned, as in Playwright. ([#3695](https://github.com/e2e-inc/e2e/pull/3695))
  
  A result that would hold more than 268,435,456 values, counting a shared object at each place it appears, now fails with `INVALID_ARGUMENT`. Such a result could not be returned before either.

- Fix a failed `dragTo()` on Chromium clicking its source when pressing the source covered the drop target. A drag or mouse `longPress()` given up after the press now releases the button without activating what it pressed. ([#3592](https://github.com/e2e-inc/e2e/pull/3592))

- Speed up screenshots on large web pages, especially ones with many shadow roots. ([#2981](https://github.com/e2e-inc/e2e/pull/2981))

- Speed up repeated `@e2e-dev/web` observations when an agent reads the same page or frame multiple times. ([#2982](https://github.com/e2e-inc/e2e/pull/2982))

- Fix `isEnabled()`, `toBeEnabled()`, `toBeDisabled()`, `getByRole(..., { disabled: true })`, and raw `role=...[disabled]` selectors in Chromium reading a `<fieldset disabled>` itself and every option of a `<select disabled>` as disabled. As in Playwright, only the controls inside the fieldset and the select itself are disabled. ([#3674](https://github.com/e2e-inc/e2e/pull/3674))

- Fix `toHaveAccessibleName()` and `getByRole()` naming a `<figure>` or `<fieldset>` after its `<figcaption>` or `<legend>` when its `aria-labelledby` target is empty. It now gets the empty name, as in Playwright and Chrome's accessibility tree. ([#4117](https://github.com/e2e-inc/e2e/pull/4117))

- Fix `getByRole()` and `toHaveAccessibleName()` naming a control from a whole `<figure>` inside its `<label>` or `aria-labelledby` target, such as an image choice card ("Visa logo Visa card"). The figure now gives only its `<figcaption>` ("Visa card"), as in Playwright. ([#4138](https://github.com/e2e-inc/e2e/pull/4138))

- Fix `toHaveAccessibleName()` reading an unlabelled file input as `""` or its `title`, and a labelled submit, reset, or button input as its `<label>`. A file input is now `Choose File`, and a button input is its value, its `Submit` or `Reset` default, or its `title`, never its `<label>`, as Playwright reads them. `getByRole()` no longer matches a labelled `<input type="button">` with no `value` or `title` by its label. The agent's observation still shows these as before. ([`8cc79d8`](https://github.com/e2e-inc/e2e/commit/8cc79d857040e2caa143614487f7410a8b26f823))

- Fix `file:` app observations reading child frames that navigated away from blank/`srcdoc` or reporting a stale local file location. ([#2746](https://github.com/e2e-inc/e2e/pull/2746))

- Fix `fill()` on Chromium typing over a whole editor when the editor's focus handler rebuilds its content around the element you filled. `fill()` now finds the element again and fills only that part. ([#4663](https://github.com/e2e-inc/e2e/pull/4663))

- Fix `fill()`, `clear()`, `press()`, `pressSequentially()`, and `focus()` on the body of a `designMode` frame in Firefox. The keys went to the field that had focus before, or nothing changed, and the action still succeeded. The frame now takes focus and the keys. ([#4606](https://github.com/e2e-inc/e2e/pull/4606))

- Fix `context.storage.get()` and saved sessions dropping IndexedDB object fields named `constructor`, `toString`, `valueOf`, or `hasOwnProperty` on Firefox. ([#4554](https://github.com/e2e-inc/e2e/pull/4554))

- Fix `context.storage.get()` and saved sessions on Firefox losing IndexedDB dates, maps, sets, regular expressions, errors, buffers, typed arrays, and blobs, or failing to save or restore them. ([#4540](https://github.com/e2e-inc/e2e/pull/4540))

- Fix `tap({ position })` offsets for bordered HTML elements inside zoomed SVG foreign objects on Firefox. ([#3955](https://github.com/e2e-inc/e2e/pull/3955))

- Fix `screen.tree()`, agent observations, and locators failing with `LOCATOR_NOT_FOUND: node became stale` on Firefox and WebKit when the page starts to load another document during the read. The read now waits for the new document and reads it. ([#4619](https://github.com/e2e-inc/e2e/pull/4619))

- Fix `boundingBox()` and pointer actions on stroked SVG shapes under CSS `zoom` in Firefox, which returned an unzoomed box that missed the shape. ([#4623](https://github.com/e2e-inc/e2e/pull/4623))

- Fix `toHaveText`, `toContainText`, and `textContent()` on a block styled with a `::first-letter` `text-transform` that also holds an open shadow root ignoring that transform. `<p>paid<status-mark></status-mark></p>` under `p::first-letter { text-transform: uppercase }` now reads `Paid`, as `innerText` does. ([#4071](https://github.com/e2e-inc/e2e/pull/4071))

- Fix `toHaveText`, `toContainText`, and `textContent()` on a block styled with a `::first-line` `text-transform` that also holds an open shadow root ignoring that transform. `<p>How to export data<sla-badge></sla-badge></p>` under `p::first-line { text-transform: uppercase }` now reads `HOW TO EXPORT DATA`, as `innerText` does. ([#4145](https://github.com/e2e-inc/e2e/pull/4145))

- Fix `context.clock.pauseAt()` occasionally staying unpaused after a navigation when the browser clock ticked between replay calls, and clear any earlier `setFixedTime()` when pausing. ([#3286](https://github.com/e2e-inc/e2e/pull/3286))

- Fix `screen.back()`, `screen.forward()`, and `screen.reload()` failing intermittently when called right after a navigation. ([#3317](https://github.com/e2e-inc/e2e/pull/3317))

- Fix `tap()` and other element actions acting at once on a disabled form-associated custom element, such as a design-system button inside `<fieldset disabled>`, or on content inside it, while the browser drops the click. The action now waits until the element is enabled, as it does for a native `<button>`. ([#4580](https://github.com/e2e-inc/e2e/pull/4580))

- Fix `frameLocator()` on Chromium reading a selector that matches a non-iframe element, such as a placeholder `<div>`, as a missing frame. It now fails at once with `INVALID_LOCATOR`, as Playwright does, so `count()` no longer returns `0` and `toHaveCount(0)` no longer passes. ([#3683](https://github.com/e2e-inc/e2e/pull/3683))

- Fix `frameLocator()` on Chromium finding no frame when the `<iframe>` has `role="document"`, as an embedded document preview does. Locators inside such a frame now match, as in Playwright. ([#3683](https://github.com/e2e-inc/e2e/pull/3683))

- Fix `frameLocator()` on Chromium failing with `INVALID_LOCATOR` for a `<frame>` in a `<frameset>` page. It now enters the frame, as Playwright does, so locators and actions inside a legacy frameset page work. ([#4056](https://github.com/e2e-inc/e2e/pull/4056))

- Fix `screen.tree()` and the agent's observation listing nothing on a `<frameset>` page. The documents in its same-site `<frame>` elements are now listed like iframe content. ([#4544](https://github.com/e2e-inc/e2e/pull/4544))

- Fix `route.fulfill()` taking the first `content-type` header when `headers` sets it twice in different case, such as `{ ...defaults, 'Content-Type': 'application/problem+json' }`. The last one now wins, as in Playwright. ([#3797](https://github.com/e2e-inc/e2e/pull/3797))

- Fix `route.fulfill()` on Chromium leaving out `Vary: Origin` when it adds `Access-Control-Allow-Origin` to a cross-origin response. It now adds `Origin` to `Vary`, or appends it to a `Vary` the handler set, as Playwright does. ([#3799](https://github.com/e2e-inc/e2e/pull/3799))

- Add `{ fullPage, clip }` options to `screen.screenshot()` and `expect(screen).toHaveScreenshot()`. ([#2405](https://github.com/e2e-inc/e2e/pull/2405))
  
  ```ts
  await screen.screenshot('checkout', { fullPage: true });
  await expect(screen).toHaveScreenshot('header.png', { clip: { x: 0, y: 0, width: 800, height: 120 } });
  ```
  
  `clip` works on all PNG screenshot engines; `fullPage` works on `@e2e-dev/web` and `@e2e-dev/electron` (throws `UNSUPPORTED_CAPABILITY` elsewhere). For engine authors: `artifacts.screenshot` receives `{ fullPage, clip }`, `observe` receives `fullPage`, and `ObservationPixels.scroll` reports viewport offset.

- Fix `e2e-web install` failing every download through an `E2E_DOWNLOAD_HOST` mirror or proxy that gzip-compresses the browser archive in transit. ([#4484](https://github.com/e2e-inc/e2e/pull/4484))

- Fix `keyboard.press('Shift+ArrowDown')` on Chromium leaving Shift down when `keyboard.down('Shift')` already held it. The press now releases every modifier it names, as Playwright does, so a later `click()` is no longer a Shift-click. ([#3666](https://github.com/e2e-inc/e2e/pull/3666))

- Fix `getByRole()` and `toHaveAccessibleName()` adding the text of an `aria-owns` target to a name when the target sits inside a hidden container. A tab with `aria-owns` that points to a badge in a `hidden` portal is now named "Events", not "Events10", as in Playwright. ([#3918](https://github.com/e2e-inc/e2e/pull/3918))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root adding a space around a hidden block. `$<div hidden="until-found">Coupon</div>120` and a `visibility: hidden` block now read `$120`, as `innerText` does. ([#4147](https://github.com/e2e-inc/e2e/pull/4147))

- Fix `toHaveAccessibleName()` reading the full name of an element hidden from the accessibility tree, such as a button under `aria-hidden="true"` or inside a `hidden` container. It now reads the empty name Playwright reads, so a name check catches an app shell left `aria-hidden` behind a closed drawer. ([#3845](https://github.com/e2e-inc/e2e/pull/3845))

- Fix `getByRole()` and `toHaveAccessibleName()` leaving out a hidden `<figcaption>` or `<legend>` when they name a cell, row, or button that holds the `<figure>` or `<fieldset>`. The hidden caption is now part of the name, so `getByRole('cell', { name: 'ACME Rising', exact: true })` finds a cell that holds a figure with the hidden caption "Rising", as Playwright does. ([#4044](https://github.com/e2e-inc/e2e/pull/4044))

- Fix `getByRole()` on Chromium adding a selected option inside a hidden group of a custom listbox to the name of the row or control around it. `getByRole('row', 'Priority New')` now finds a row whose listbox also keeps a hidden selected `Legacy` option, as Playwright does. ([#4106](https://github.com/e2e-inc/e2e/pull/4106))

- Fix `toHaveAccessibleName()` reading an empty name for a control that `getByRole()` found by its hidden `<label>`, `<legend>`, `<figcaption>`, or `<caption>`. It now reads that label's text, as Playwright does. ([#4155](https://github.com/e2e-inc/e2e/pull/4155))

- Fix `locator.isVisible()` and `toBeHidden()` for options in hidden list box groups on WebKit. ([#4280](https://github.com/e2e-inc/e2e/pull/4280))

- Fix exact `getByLabel()` missing a field whose `<label>` is hidden, such as `<label for="code" hidden>Reference code</label>`. A hidden label still labels its field, as the substring and `RegExp` forms and Playwright's `getByLabel` already read it. ([#3605](https://github.com/e2e-inc/e2e/pull/3605))

- Fix `textContent()`, `toHaveText`, and `toContainText` on a `visibility: hidden` element reading its hidden text beside a child that sets `visibility: visible`. `<div style="visibility:hidden">$3150 <span style="visibility:visible">Pending</span></div>` now reads `Pending`, as `innerText` does. ([#3635](https://github.com/e2e-inc/e2e/pull/3635))

- Fix `getByRole()` and `toHaveAccessibleName()` skipping the text of a hidden `aria-labelledby` target that has an open shadow root but does not slot that text. A button labelled by a hidden tooltip host that holds "Copy link" is now named "Copy link", as in Playwright. ([#3702](https://github.com/e2e-inc/e2e/pull/3702))

- Fix `textContent()`, `toHaveText`, and `toContainText` on an element that is not rendered and also sets `visibility: hidden` dropping text such as `<noscript>` content. `<div hidden style="visibility:hidden">Shipping help. <noscript>Enable JavaScript.</noscript></div>` now reads its full DOM text, as `innerText` does and as the same element without `visibility: hidden` already reads. ([#4072](https://github.com/e2e-inc/e2e/pull/4072))

- Fix `hover()` on Chromium failing with `ACTION_FAILED` when the app answers the pointer by mounting the element anew under a tooltip. A hover that reached the element now succeeds. ([#3591](https://github.com/e2e-inc/e2e/pull/3591))

- Fix `context.storage.set()` restarting IndexedDB autoIncrement keys, so a restored store no longer reuses the keys of deleted records. ([#4504](https://github.com/e2e-inc/e2e/pull/4504))

- Fix `pressSequentially()` and `screen.keyboard.type()` failing with `ACTION_FAILED` on the editable `<body>` of an iframe rich-text editor (a `contenteditable` body or a `designMode` document). The text now goes into the editor. ([#3449](https://github.com/e2e-inc/e2e/pull/3449))

- Fix `getByRole()` leaving out the default `Submit` name of an `<input type="image">` with no `alt`, `title`, or label when it names a row, cell, button, or link from its content. A row with `Statement` and such an image button is now `Statement Submit`, as in Playwright. ([#3802](https://github.com/e2e-inc/e2e/pull/3802))

- Fix `toBeFocused()` passing on an element in an iframe, such as the body of an iframe rich-text editor, while focus is in another document. An element now counts as focused only when its document has focus, as in Playwright. ([#3668](https://github.com/e2e-inc/e2e/pull/3668))

- Fail `context.storage.get()` and session saves with `UNSUPPORTED_CAPABILITY` when IndexedDB holds a value that browser storage cannot restore, such as a `CryptoKey` or `FileList`. Before, the value was saved as a plain object, so the restored session broke. ([#4570](https://github.com/e2e-inc/e2e/pull/4570))

- Fix `context.addInitScript()` passing its argument through the page's `JSON.parse`, so an earlier init script that replaced `JSON.parse` changed the argument. ([#3842](https://github.com/e2e-inc/e2e/pull/3842))

- Fix `context.addInitScript()` and `screen.webMcp.callTool()` reading each property of their argument twice, so a getter ran twice and the page received a different value than the one checked. ([#3839](https://github.com/e2e-inc/e2e/pull/3839))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root dropping the line breaks of a block at the start or end of an inline child. `From<span style="display: inline-block"><b style="display: block">Kyoto</b></span>JST` now reads `From Kyoto JST`, as `innerText` does. ([#4146](https://github.com/e2e-inc/e2e/pull/4146))

- Fix Chromium screenshots showing the text caret of a field whose inline style sets `caret-color` with `!important`. Screenshots now hide that caret too, as Playwright does, and the field's inline style is restored after the capture. ([#4058](https://github.com/e2e-inc/e2e/pull/4058))

- Fix exact `getByLabel()` missing a field whose `<label>` splits one word across flex or grid items, such as `<span>계정</span><span>번호</span>`. The label now also matches as the joined word, as Playwright's `getByLabel` reads it. ([#3627](https://github.com/e2e-inc/e2e/pull/3627))

- Fix exact `getByLabel()` matching a field by its `<label>` when an `aria-label` names it, which made a page with a header `aria-label="Search"` box and a labelled member search fail with `LOCATOR_AMBIGUOUS`. A field now matches by its `aria-labelledby` text, else its `aria-label`, else its `<label>`, as Playwright's `getByLabel` reads it. ([#3664](https://github.com/e2e-inc/e2e/pull/3664))

- Fix `toHaveAccessibleName()` and `screen.tree()` reading only the visible text of a `<label>` or `<legend>` that has its own `aria-label`, `aria-labelledby`, or `title`. The control or fieldset now takes that label's accessible name, the same name `getByRole()` already matched. ([#3705](https://github.com/e2e-inc/e2e/pull/3705))

- Fix the first `getByRole()`, `getByLabel()`, or other locator read on Chromium taking tens of seconds on a page with thousands of form controls, such as a table with a checkbox and a button on each row. ([#3467](https://github.com/e2e-inc/e2e/pull/3467))

- Fix exact `getByLabel` locators with `.filter()` after `first()`, `last()`, or `nth()` dropping the filter when used as a parent scope, `filter({ has })`, or `within`. ([#2334](https://github.com/e2e-inc/e2e/pull/2334))

- Fix exact `getByLabel()` missing a field whose `<label>` holds an `<img alt>`, an `aria-hidden` marker, or hidden text, such as `getByLabel('Email *')` for `Email <span aria-hidden="true">*</span>`. A `<label>` or `aria-labelledby` target now matches by its text content, as Playwright's `getByLabel` reads it, and still by the text it shows. ([#3664](https://github.com/e2e-inc/e2e/pull/3664))

- Fix exact `getByLabel()` missing a field whose label marks a word break with a zero-width space or a soft hyphen (`&shy;`). `getByLabel('Coworker')` now matches `<label>Co&shy;worker</label>`, as the substring form already did. ([#3624](https://github.com/e2e-inc/e2e/pull/3624))

- Fix `getByRole()` and `toHaveAccessibleName()` reading a row or cell name from the content of a `<button>`, `<output>`, or form-associated custom element that a `<label>` names. The control now adds its label text, so `getByRole('row', { name: 'Notifications' })` finds a row whose custom switch is labelled "Notifications". ([#3701](https://github.com/e2e-inc/e2e/pull/3701))

- Fix `getByRole()` and the `role=` selector on Chromium naming a row or other content-named element by the `alt` of an `<input type="image">` inside it when that input has a `<label>`. `getByRole('row', { name: 'Invoice Download' })` now finds a row whose image button has `alt="PDF"` and is labelled "Download", as Playwright does. ([#3907](https://github.com/e2e-inc/e2e/pull/3907))

- Fix `getByRole()` naming an element whose `aria-labelledby` points to a `<fieldset>`, `<figure>`, or `<table>` from all of its content, field labels and values included. It now reads only the `<legend>`, `<figcaption>`, or `<caption>`, as Playwright does, so `<button aria-labelledby="edit address">` is `Edit Home address`. ([#3805](https://github.com/e2e-inc/e2e/pull/3805))

- Fix `getByRole('banner')` and `getByRole('contentinfo')` on Chromium finding no `<header>` or `<footer>` inside a `<section>` or `<article>` with an explicit non-sectioning role, such as `<section role="tabpanel">`. The header and footer are now page landmarks there, as in Playwright and Chrome, and `screen.tree()` reports them the same way. ([#4015](https://github.com/e2e-inc/e2e/pull/4015))

- Set `web({ dedicatedProcess: true })` to give each test client its own local browser process. By default, clients share the browser and keep separate cookies and storage. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))
  
  To give one client its own process, pass `overrides` to the [`launch` fixture](https://e2e.com/docs/reference/context#launch). Switching process isolation keeps existing recordings reusable.
  
  ```ts
  const bob = await launch({ name: 'bob', overrides: { dedicatedProcess: true } });
  ```

- Name every lease a browser or device provider could not release, and every warmed session mobile could not close (a refused close only when `DeviceProvider.release()` failed too), in the `provision` error when preparation fails part-way. Releasing what a run prepared now stops waiting once its cleanup budget ends, and the error names each lease still pending. ([#2980](https://github.com/e2e-inc/e2e/pull/2980))

- Fix `count()`, `isVisible()`, and assertions that accept zero matches, such as `toBeHidden()` and `toHaveCount(0)`, reading a `frameLocator()` iframe as empty on Chromium while it still loads its first document. They now wait for that document, as on Playwright. ([#3699](https://github.com/e2e-inc/e2e/pull/3699))

- Fix `expect(locator).toHaveScreenshot()` comparing only the part inside the viewport of a match larger than the viewport. Engines that capture `fullPage`, such as web and Electron, now compare the whole match, as Playwright does. On a page past the size the browser captures in one screenshot, such as 32,767 pixels in Firefox, the web engine now refuses the full-page capture with `UNSUPPORTED_CAPABILITY`, and the match is compared inside the viewport as before. ([#3713](https://github.com/e2e-inc/e2e/pull/3713))

- Fix mouse input from `tap()`, `click()`, `hover()`, and `longPress()` on Chromium passing without reaching an element in a cross-site iframe that had only just loaded. These actions now wait until the iframe receives the mouse, and fail with an `ACTION_FAILED` error if it never does. ([#3976](https://github.com/e2e-inc/e2e/pull/3976))

- Fix `e2e mcp` recording no test line for actions inside verified iframes by using `screen.frameLocator()`. Inside frames, configured usernames, secret fills, and file uploads leave only a comment because the destination can change on replay. ([#3237](https://github.com/e2e-inc/e2e/pull/3237))

- Fix `screen.tree()` listing the fallback text of a `<canvas>`, `<video>`, or `<audio>`, such as "Your browser does not support the video tag.", which the browser never paints. ([#4591](https://github.com/e2e-inc/e2e/pull/4591))

- Fix the `INVALID_CONFIG` messages for `command` in a target or its `app`, and for `app.readyUrl`, to suggest `server()` with `autoStart: false`, so it starts only for targets that use it. The `command` messages also say when to add it to the target's `needs`. ([#4215](https://github.com/e2e-inc/e2e/pull/4215))

- Fix `click({ modifiers })` on Chromium releasing a modifier held with `keyboard.down()` before it presses the requested one. Like Playwright, it now presses and releases modifiers in Alt, Control, Meta, Shift order, so swapping Shift for Control keeps one modifier held throughout. ([#3728](https://github.com/e2e-inc/e2e/pull/3728))

- Fix `getByRole()` and `screen.tree()` dropping the accessible name of an element that the page moves into a same-origin iframe after a read, as a portal does. `getByRole('button', { name })` missed such a button, so `toHaveCount(0)` passed while it was on screen. ([#4595](https://github.com/e2e-inc/e2e/pull/4595))

- Fix `getByText()`, `filter({ hasText })`, and raw `text=` and `role=` selectors on Chromium reading a `value` getter that the page defines on an `<input type="button">`, `submit`, or `reset`, such as a customized built-in that returns an internal id. They now match the caption the button shows, as Playwright does. ([#4022](https://github.com/e2e-inc/e2e/pull/4022))

- Fix `check()` skipping the click when the page defines a `checked` getter on the box, such as a tri-state "select all". Also fix `selectOption()` on Chromium failing to match an option whose `value` getter the page redefines, and writing through a `selectedIndex` setter the page defines. Both actions now use the native state, as Playwright does. ([#3832](https://github.com/e2e-inc/e2e/pull/3832))
  
  On Chromium, `role=` selectors with `[checked]` or `[selected]` now read the native state too, so they agree with `isChecked()`.

- Fix `check()` and `uncheck()` failing with "Not a checkbox or radio button" on a native checkbox or radio whose page code overrides `type`, such as a customized built-in `<input is="..." type="checkbox">` switch. They now read the native input type, as Playwright does. ([#4016](https://github.com/e2e-inc/e2e/pull/4016))

- Fix `toHaveAccessibleName` reading an empty name when the page defines its own `checkVisibility()` method on the element and it returns `false`, such as on a custom switch. The name read now uses the browser's own visibility check, as Playwright does. ([#4023](https://github.com/e2e-inc/e2e/pull/4023))

- Fix `inputValue()`, `toHaveValue`, `isChecked()`, and `toBeChecked` reading a `value` or `checked` accessor that the page defines on the element, such as the unmasked digits an input-mask library returns. They now read the value the field shows and its native checked state, as Playwright does. ([#3832](https://github.com/e2e-inc/e2e/pull/3832))

- Fix `setInputFiles()` on Chromium succeeding without setting the files when the page overrides `files` on the input, such as a customized built-in `<input is="...">`. Also fix `selectOption({ label })` on Chromium matching the `label` the page overrides on an option instead of its native label. Both now use the native accessors, as Playwright does. ([#4013](https://github.com/e2e-inc/e2e/pull/4013))

- Fix `fill()` and `clear()` on Chromium trusting a `type` or `readOnly` getter that the page defines on the field. They now use the native state, as Playwright does, so a writable field is no longer refused and a read-only one fails with `ACTION_FAILED` instead of passing with nothing typed. `screen.keyboard.type()` now refuses such a read-only field too. ([#3970](https://github.com/e2e-inc/e2e/pull/3970))

- Fix a native `<option>` with a `label` attribute being named by its text, so `getByRole('option', 'Compact layout')` and `screen.tree()` now name `<option label="Compact layout">Compact</option>` by its label, as Chromium and Playwright do. ([#3576](https://github.com/e2e-inc/e2e/pull/3576))

- Fix `screen.navigate()` on Chromium resolving to an empty page when the response body fails to load, for example a broken gzip body or invalid chunked encoding. It now fails with `ACTION_FAILED` and the network error. ([#4525](https://github.com/e2e-inc/e2e/pull/4525))

- Fix `toHaveAccessibleName()` and `getByRole()` repeating the text of a `<label>` nested inside another label of the same control, such as a toggle component inside a settings row label ("Notifications On On"). The control is now named "Notifications On", as in Playwright and Chrome's accessibility tree. ([#4131](https://github.com/e2e-inc/e2e/pull/4131))

- Fix screenshots, `context.setNetwork()`, `context.emulateMedia()`, `context.route()`, and `reload()` failing for the rest of a Chromium test with site isolation after a cross-site iframe that held a frame from the page's own site navigated back to the page's site, as 3-D Secure payment flows do. ([#3465](https://github.com/e2e-inc/e2e/pull/3465))

- Fix `click()` and other actions on Chromium scrolling a smooth-scrolling pane to the wrong position when the target is hidden in a list inside it and the pane has `scroll-padding` or the target has `scroll-margin`. The target is now centered as in Playwright. ([#4434](https://github.com/e2e-inc/e2e/pull/4434))

- Fix `getByRole()` and `toHaveAccessibleName()`, and raw `role=...[name=...]` selectors on Chromium, dropping the text of a nested element that lists itself in its own `aria-labelledby`. A menu item that holds `<a id="action" aria-labelledby="action file">Download</a>` is now named "Download Report", not "Report", as in Playwright. ([#3922](https://github.com/e2e-inc/e2e/pull/3922))

- Fix `getByRole()` and `toHaveAccessibleName()` naming a cell, row, or button that holds a nested table with a `<caption>` from the nested table's cells. The nested table now adds only its caption, so `getByRole('cell', { name: 'Tracking events', exact: true })` finds a cell whose detail table has the caption "Tracking events", as Playwright does. ([#3785](https://github.com/e2e-inc/e2e/pull/3785))

- Fix `getByRole('cell', { name })` and `role=cell[name=...]` on Chromium leaving out the `summary` of a nested table without a `<caption>`. The nested table now adds its summary to the cell name, so a cell that holds `Summary <table summary="Sales by region">` is named "Summary Sales by region", as in Playwright. ([#4081](https://github.com/e2e-inc/e2e/pull/4081))

- Add per-step network capture to `@e2e-dev/web` traces and a Network tab to `@e2e-dev/html-reporter`. ([#2881](https://github.com/e2e-inc/e2e/pull/2881))
  
  - With tracing on, `@e2e-dev/web` records `fetch`, `xhr`, `document`, `eventsource`, `ping`, and `beacon` requests with timing in every browser, plus bounded uncompressed 4xx/5xx response bodies. 2xx/3xx bodies are never captured.
  - `@e2e-dev/html-reporter` shows network rows under each step and an attempt-level Network tab with resource type and error filters and search.
  
  See [Debugging](https://e2e.com/docs/debugging) and [Security](https://e2e.com/docs/reference/security).

- Fix a pending `context.waitForRequest()` or `context.waitForResponse()` on Chromium waiting until its timeout after the browser died or its CDP connection closed. It now fails at once with `ENGINE_FAILURE`. ([#3460](https://github.com/e2e-inc/e2e/pull/3460))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that holds an open shadow root reading the markup of a `<noscript>` fallback. `<article>Trail pack<bag-icon></bag-icon><noscript><img src="pack.jpg"></noscript></article>` now reads `Trail pack`, as `innerText` does. ([#4139](https://github.com/e2e-inc/e2e/pull/4139))

- Fix a Chromium CSS selector with `:scope` inside `:nth-child(... of ...)` matching nothing under a scope. `locator(':nth-child(1 of :scope > a)', { within: locator('nav') })` now finds the first direct link of the `<nav>`, as in Playwright, because the nested `:scope` refers to the scope element. ([#4079](https://github.com/e2e-inc/e2e/pull/4079))

- Fix `getByRole()` and `screen.tree()` missing the links, buttons, and text an `<object>` shows as fallback when its resource fails to load. An `<object>` that shows its resource still leaves its fallback out. ([#4565](https://github.com/e2e-inc/e2e/pull/4565))

- Fix `getByRole('group', name)` and the `role=group[name="..."]` selector not finding a native `<optgroup>` by its `label` attribute. `getByRole('group', 'Friday').getByRole('option', 'Intro')` now finds the option in `<optgroup label="Friday">`, as Playwright does. ([#3740](https://github.com/e2e-inc/e2e/pull/3740))

- Fix `inputValue()` and `toHaveValue()` reading an `<option>` as its `value` attribute, whether or not it was selected, so a test aimed at an option instead of its `<select>` passed. Both now refuse an option as not a form control, as Playwright does. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix an option in a native `<select>` taking the alt text, `aria-label`, `title`, or SVG title of an icon inside it into its name, though the select does not draw the icon. `<option><img alt="Germany flag"> Deutsch</option>` is now named `Deutsch` by `getByRole()` and `toHaveAccessibleName()`, as in Playwright. ([#4047](https://github.com/e2e-inc/e2e/pull/4047))

- Fix an `<output>` inside a control's `<label>` becoming part of the control's accessible name. In `<label>Budget <input type="range"> <output>100</output></label>`, `getByRole('slider', { name: 'Budget' })` and `locator('role=slider[name="Budget"]')` now find the slider and `toHaveAccessibleName('Budget')` passes, as in Playwright. ([#3840](https://github.com/e2e-inc/e2e/pull/3840))

- Fix `context.addInitScript()` and `screen.evaluate()` calling a function with no arguments when no argument is given. The function now gets one `undefined` argument, as in Playwright, so `arguments.length` and rest parameters see it. ([#3843](https://github.com/e2e-inc/e2e/pull/3843))

- Fix `setInputFiles()` with a file or directory path on Chromium running the input's `change` handler without user activation, so `requestFullscreen()` in an upload handler failed. A path upload now gives the page user activation, as a payload upload does and as in Playwright. ([#4132](https://github.com/e2e-inc/e2e/pull/4132))

- Reduce CDP round-trips during Chromium page observations when a document has no child iframes. ([#3412](https://github.com/e2e-inc/e2e/pull/3412))

- Reduce runner startup time, worker memory, and worker IPC overhead by deferring browser driver, cache YAML, model adapter, and unused reporter imports until needed, fast-pathing plain `expect().toEqual()` checks, and trimming redundant worker IPC messages. ([#4363](https://github.com/e2e-inc/e2e/pull/4363))

- Fix `toHaveAccessibleName()` reading an `aria-placeholder`, a `data-placeholder`, or a rich-text editor's `placeholder` as a field's name. Such a field with no label now has the empty name Playwright reads, while a native `<input placeholder>` keeps its placeholder name. The agent's observation still shows the placeholder as its name. ([#4095](https://github.com/e2e-inc/e2e/pull/4095))

- `@e2e-dev/smol` boots the `mcr.microsoft.com/playwright:v1.66.0-noble` image. ([#3318](https://github.com/e2e-inc/e2e/pull/3318))
  
  A cookie set with a `url` now gets the RFC 6265 default path, the URL's directory without its final slash: `https://example.com/api/login` sets path `/api`, not `/api/`. Pass `domain` and `path` to choose another scope.

- Fix the raw `role=cell` selector on Chromium matching the cells of a `<tr role="presentation">` or of a row in a presentational `<tbody>`, `<thead>`, or `<tfoot>`. `screen.locator('role=cell')` now counts the same cells as `getByRole('cell')` and Playwright. ([#3787](https://github.com/e2e-inc/e2e/pull/3787))

- Fix a button or link containing an icon marked `role="presentation"` or `role="none"` taking the icon's `alt` or `title` into its name, so `getByRole('button', { name: 'Close' })` and `locator('role=button[name="Close"]')` now find `<button><img role="presentation" alt="icon">Close</button>`. ([#3468](https://github.com/e2e-inc/e2e/pull/3468))

- Fix a button or link that holds an `<svg role="presentation">` or `<svg role="none">` taking the icon's `<title>` into its name, and any svg's `<desc>` text, so `getByRole('button', 'Bookmark guide')`, `toHaveAccessibleName()`, and `screen.tree()` now read `<button><svg role="presentation"><title>Star icon</title></svg>Bookmark guide</button>` as Chromium does. ([#3621](https://github.com/e2e-inc/e2e/pull/3621))

- Fix `pressSequentially()` typing at the start of a prefilled text field, textarea, or contenteditable element, or replacing its whole value on WebKit. On the web, `focus()` and `pressSequentially()` now put the caret at the end of a field that did not have focus, so the typed text is appended. ([#4546](https://github.com/e2e-inc/e2e/pull/4546))

- Fix `toHaveAccessibleName()` reading the `title` of a `<time>`, `<strong>`, `<code>`, `<mark>`, `role="generic"`, or other element whose role prohibits a name as its name. It now reads the empty name Playwright reads. The agent's observation still shows the title. ([#4097](https://github.com/e2e-inc/e2e/pull/4097))

- Fix `BrowserProvider.cdpHeaders()` getting no `request.attemptId` for an attempt-scoped provider (`scope: 'attempt'`), on the first connection and on reconnect, so a provider can pick per-attempt CDP credentials. ([#3463](https://github.com/e2e-inc/e2e/pull/3463))

- Export `ProviderRecordContext`, `ProviderRecording`, `ProviderRecordingResult`, and `ProviderRecordingStopContext` from `@e2e-dev/web` and `@e2e-dev/mobile`, and move platform-specific recording and launch-argument helpers out of `@e2e-dev/core/engine`. ([#2990](https://github.com/e2e-inc/e2e/pull/2990))

- Fix `screen.tree()` leaving out an empty element whose only visible content comes from `::before` or `::after`, such as a close button drawn with `content: "×"` or an icon-font glyph. It is now listed as a `box` like an empty element with a background or border. ([#4599](https://github.com/e2e-inc/e2e/pull/4599))

- Fix the `name` and `description` filters of the `role=` selector in `screen.locator()` on Chromium for CSS generated content and referenced elements. CSS `content` alternative text, a hidden or block `::before`, a hidden `aria-owns` target, the `<label>` of an `aria-describedby` target, and the value of a `<select>` or `<input>` that `aria-labelledby` points to now give the same text as in Playwright. ([#4028](https://github.com/e2e-inc/e2e/pull/4028))

- Fix the `description` filter of the `role=` selector in `screen.locator()` on Chromium for form help text. An empty `aria-describedby` target no longer falls back to `title`, a repeated id is read once, a progressbar is read by its text, and a closed `<details>` gives only its summary, as in Playwright. ([#3898](https://github.com/e2e-inc/e2e/pull/3898))

- Fix the `role=` selector in `screen.locator()` on Chromium leaving out the value of a text input, select, or slider that `aria-labelledby` references directly. `screen.locator('role=button[name="Ship to Berlin"]')` now finds a button labelled by a `Ship to` span and an input with the value `Berlin`, as in Playwright and `getByRole()`. ([#4069](https://github.com/e2e-inc/e2e/pull/4069))

- Fix the `role=` selector in `screen.locator()` on Chromium naming a row differently from `getByRole()` and Playwright when the row holds a custom listbox, a native select with a hidden placeholder option, a file input, a labelled button, or a button labelled by a hidden element. `screen.locator('role=row[name="Ada Choose File"s]')` now finds a row with a name cell and a file input. ([#3881](https://github.com/e2e-inc/e2e/pull/3881))

- Fix the `role=` selector in `screen.locator()` on Chromium missing an SVG element other than `<svg>` named by its child `<title>`. `screen.locator('role=button[name="Seat A1"]')` now finds `<g role="button"><title>Seat A1</title></g>`, as `getByRole()` and Playwright do. ([#3741](https://github.com/e2e-inc/e2e/pull/3741))

- Fix a Chromium reconnect to a persistent remote browser (`connect.reconnectEndpoint` or an attempt-scoped `BrowserProvider`) leaving its new CDP WebSocket open when the call ran out of time while the reconnect was still setting up. The same now holds for the first connection. ([#3462](https://github.com/e2e-inc/e2e/pull/3462))

- Fix `route.continue({ headers })` restoring inherited body headers such as `Content-Type` when a redirect changes a POST to a GET. ([#4280](https://github.com/e2e-inc/e2e/pull/4280))

- Fix `context.setViewport` keeping a size the browser rejected, which made every later page operation in the test fail. The previous viewport now stays in place. ([#4528](https://github.com/e2e-inc/e2e/pull/4528))

- Say where the page went when its own navigation replaces a `screen.navigate()`, or a `screen.reload()` on Firefox and WebKit. ([#4463](https://github.com/e2e-inc/e2e/pull/4463))
  
  The `ACTION_FAILED` message used to say only `net::ERR_ABORTED`. When the browser reports the page's navigation in time, it now ends with `the page replaced it with its own navigation to <url>`, without the query string. When the URL you navigate to has a query, hash, or credentials, it leaves out `to <url>`.

- `request` takes more of what `fetch` and Playwright take. `body` accepts a `URLSearchParams`, a `FormData`, a `Blob`, an `ArrayBuffer`, a `DataView`, or a typed array such as a `Buffer`, beside a string. `params` adds query parameters, which a step label never shows. `signal` ends a call when it aborts, with `ACTION_FAILED`. `headers` accepts a `Headers` or an iterable of `[name, value]` pairs such as a `Map`. Non-string values become strings at runtime; TypeScript rejects `null` and `undefined`. `route.fetch()` and `context.waitForResponse()` now return `ok` and `statusText` in every browser. ([#2695](https://github.com/e2e-inc/e2e/pull/2695))
  
  In `e2e mcp`, `run_code` has `request` in scope and its calls join the `test_lines` draft. A drafted line now writes an argument it cannot spell, such as a `FormData` or a `Buffer` passed to any fixture, as an expression that throws when the test runs. Before, it wrote `undefined`, and the line ran without the argument. A cancelled `run_code` call now also ends a call its code made before the first `await`. A failed `run_code` call now says a line that failed may have acted before it failed, as a `request` that timed out may have. Before, it said the app was where the passing lines left it. A header entry keeps its name when only the value should follow a configured username.
  
  A `Secret` handle passed as the whole `headers` now fails with `POLICY_DENIED`. Before, its name and purpose were sent as headers.

- Web records the dimensions passed to a successful `context.setViewport()` call even if the caller changes the size object while the resize is pending. It also records the configured device scale factor. Step reports omit invalid viewport metadata and discard extra fields supplied by an engine. ([#2891](https://github.com/e2e-inc/e2e/pull/2891))

- Fix agent replay across browser profiles. The effective browser and viewport now distinguish recordings, as do locale and timezone on web. Previously cached steps for custom profiles may need recording again. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))

- Speed up `getByText()` and `filter({ hasText })` on large web pages. ([#4226](https://github.com/e2e-inc/e2e/pull/4226))

- Fix `screen.scrollUntilVisible()` and viewport swipes taking a step of the viewport's size, and skipping entries, in a scroll container that rests at its starting edge with its content toward negative offsets, such as a `flex-direction: column-reverse` feed or a `writing-mode: vertical-rl` pane. ([#3594](https://github.com/e2e-inc/e2e/pull/3594))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix `getByRole()` with `exact: false` missing names whose upper case differs in length or letter, such as `STRASSE` for "Straße" or `IŞIK` for "ışık". The substring match now compares upper-cased text, as Playwright does. ([#3625](https://github.com/e2e-inc/e2e/pull/3625))

- Fix `getByRole()` with `name` and raw `role=...[name=...]` selectors on Chromium keeping the text of a `visibility: collapse` descendant in the accessible name, so a menu item with a collapsed shortcut hint was named `Save Ctrl+S` instead of `Save`. Such text is now left out, as Playwright and Chromium's accessibility tree do. As in Playwright, an `<option>` inside a `<select>` keeps its name at any `visibility`, and raw `role=` names keep the text of a `display: contents` element, as `getByRole()` already did. ([#3878](https://github.com/e2e-inc/e2e/pull/3878))

- Fix `getByRole()` with a `name` that contains a zero-width space or soft hyphen finding nothing, even when the name is the element's own text. The query name now drops those characters, as the accessible name it matches does. ([#3626](https://github.com/e2e-inc/e2e/pull/3626))

- Fix `route.fetch()` on Chromium sending no `Accept-Encoding` header. It now sends `accept-encoding: gzip,deflate,br` when the request has none, the same as Playwright, so servers that compress by `Accept-Encoding` answer as they would in the browser. ([#3807](https://github.com/e2e-inc/e2e/pull/3807))

- Fix `route.fetch()` on Chromium dropping `content-encoding` and reporting the decoded `content-length` for a compressed response. Its `headers` now keep the upstream values, as on Playwright, and `body()` stays decoded. ([#3696](https://github.com/e2e-inc/e2e/pull/3696))

- Fix `route.fetch()` on Chromium returning the raw bytes as a successful response when the upstream body does not match its `content-encoding`. It now throws `failed to decompress '<encoding>' encoding`, as on Playwright and Firefox. ([#3888](https://github.com/e2e-inc/e2e/pull/3888))

- Fix the status text of a `route.fulfill()` response on Chromium to match Playwright: `418` is `I'm a teapot`, `306` is `Switch Proxy`, and `509` is `Unknown`. ([#3814](https://github.com/e2e-inc/e2e/pull/3814))

- Fix `toHaveScreenshot` masks and locator screenshots on Chromium and Electron landing in the wrong place on a right-to-left page that overflows to the left, when the screenshot covers the whole page. ([#4519](https://github.com/e2e-inc/e2e/pull/4519))

- Fix `screen.back()` and `screen.forward()` on Chromium returning before `load` when they move between entries of the same document, such as one `history.pushState()` added. They now wait for `load`, as documented and as on Playwright. `screen.navigate()` to a fragment of the current page waits for its `waitUntil` event the same way. ([#3697](https://github.com/e2e-inc/e2e/pull/3697))

- Fix Chromium `click()`, `check()`, `hover()`, `fill()`, `scrollTo()`, touch `swipe()`, and other actions timing out on a control in an `<iframe sandbox>` that does not allow scripts. ([#3676](https://github.com/e2e-inc/e2e/pull/3676))

- Fix `click()` and other actions on Chromium failing with "it is still moving" on an element in a sandboxed iframe without `allow-scripts` when a repeating CSS animation holds the element still between short moves. They now act on it while it stands still, as Playwright does. ([#3806](https://github.com/e2e-inc/e2e/pull/3806))

- Fix `count()`, `toHaveCount(0)`, and `not.toBeVisible()` finding no match for a `screen.locator()` scoped with `within` or filtered with `has` while the page re-renders its scope. The locator now reads the page again instead. ([#4588](https://github.com/e2e-inc/e2e/pull/4588))

- Fix a scoped CSS locator that starts with `:scope ~` or `:scope +` on Chromium listing a later sibling's shadow-root matches in the wrong order. `locator(':scope ~ article button', { within })` now lists the light-DOM matches of all later siblings before their shadow-root matches, and a selector list keeps document order, as in Playwright. ([#4080](https://github.com/e2e-inc/e2e/pull/4080))

- Add `screen.logs` and `screen.errors` to read console entries and uncaught errors for a single tab or window. ([#2897](https://github.com/e2e-inc/e2e/pull/2897))
  
  ```ts
  const popup = await context.waitForScreen(() => screen.getByRole('link', 'Receipt').tap());
  await expect(popup.getByText('Paid')).toBeVisible();
  expect(await popup.errors.snapshot()).toEqual([]);
  ```
  
  See [screen.logs and screen.errors](https://e2e.com/docs/reference/context#screen-logs-and-screen-errors).

- Fix `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` firing `animationend` on an endless CSS animation, so a page that reacts to `animationend` changed state only because of the screenshot. The page now gets `animationcancel` and then `animationstart`, as with Playwright's `animations: 'disabled'`. ([#4547](https://github.com/e2e-inc/e2e/pull/4547))

- Fix endless CSS animations on Chromium ignoring `animation-play-state` after any screenshot, so a ticker's Pause button or hover-to-pause stopped working. After `screen.screenshot()`, `locator.screenshot()`, `toHaveScreenshot()`, or an agent observation, the animation now goes on from where it was. ([#3671](https://github.com/e2e-inc/e2e/pull/3671))

- Fix `toHaveScreenshot()` on Chromium and Electron drawing an endless CSS animation that fills backwards, or has a negative delay, at a frame of the animation. A blinking badge or a bouncing loader is now drawn without the animation, as in Playwright, so a change to it fails the comparison. ([#4122](https://github.com/e2e-inc/e2e/pull/4122))

- Fix a Chromium screenshot taken while the page navigates timing out. The wait for web fonts before a screenshot now stops as soon as the page starts to navigate, as in Playwright, and a screenshot whose page loaded another document during that wait is taken again once the new document has painted. ([#3746](https://github.com/e2e-inc/e2e/pull/3746))

- Fix screenshots on Chromium and Electron picking up the app's own popover styles, such as a `::backdrop` rule that dimmed the image with no popover open. ([#3441](https://github.com/e2e-inc/e2e/pull/3441))

- Fix screenshots on Chromium and Electron leaving a paused CSS animation at its current frame, so a scroll-reveal section below the fold was stored invisible in a `toHaveScreenshot()` baseline. A paused finite animation now jumps to its end for the capture, and a paused endless one is drawn at its start, as a running one is, as in Playwright. ([#3889](https://github.com/e2e-inc/e2e/pull/3889))

- Add `scale: 'css' | 'device'` to `toHaveScreenshot` and `expect.toHaveScreenshot` in `e2e.config.ts` to capture native device pixels without downscaling. ([#3202](https://github.com/e2e-inc/e2e/pull/3202))
  
  ```ts
  await expect(screen.getByRole('button', 'Pay')).toHaveScreenshot('pay-button.png', {
    scale: 'device',
  });
  ```
  
  See [Screenshot options](https://e2e.com/docs/reference/expect#screenshot-options).

- Fix screenshots on Chromium drawing CSS scroll-driven animations (`animation-timeline: scroll()` or `view()`) without their scroll progress. `screen.screenshot()`, `locator.screenshot()`, and `toHaveScreenshot()` now show a reading-progress bar or a `view()` fade-in as the page shows it. ([#3623](https://github.com/e2e-inc/e2e/pull/3623))

- Fix `screen.screenshot()` failing with `POLICY_DENIED` on Chromium right after the page adds an iframe or an iframe starts loading another site. The screenshot now waits for the frame's new document to start, and the failure screenshot of a test that fails at that moment is kept. ([#3580](https://github.com/e2e-inc/e2e/pull/3580))

- Fix `toBeInViewport()` on Chromium for an element in an iframe sandboxed without `allow-scripts`, which ignored clipping by the top-level viewport and read a half-visible button as fully in view. The ratio now counts every viewport the element is in, as in Playwright. ([#4127](https://github.com/e2e-inc/e2e/pull/4127))

- Scroll the matched element into view after `scrollUntilVisible()` finds it, even on the first check. On the web, an element already rendered below the fold scrolls into view without a swipe. On a device, the engine drags a clipped element toward the middle of its scroll container. If the element keeps moving, the search stops trying after at most 10 seconds and still succeeds if the element reads as visible. ([#2178](https://github.com/e2e-inc/e2e/pull/2178))
  
  See [screen.scrollUntilVisible](https://e2e.com/docs/reference/screen#screen-scrolluntilvisible).

- Speed up `screen.scrollUntilVisible()` on Chromium by skipping redundant pointer moves on continuation viewport swipes when the pointer already rests at the viewport center with no button held. ([#3342](https://github.com/e2e-inc/e2e/pull/3342))

- Fix `screen.tree()` and agent observations dropping the selected option of a `<select>` with more than 60 options when that option comes after the 60th. The selected option is now listed and marked `[selected]`. ([#4594](https://github.com/e2e-inc/e2e/pull/4594))

- `selectOption` for an option the select does not have now fails with "selectOption found no option labeled ..." instead of "did not become actionable in time", so a run or an agent no longer reads a visible, enabled select as blocked. ([#2766](https://github.com/e2e-inc/e2e/pull/2766))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that holds a `<select>`: on Chromium the option text no longer runs into the text before it when an open shadow root is beside the select, and on Firefox the option text is no longer dropped. `<label>Plan<select><option>Standard</option></select></label>` now reads `Plan Standard` in both browsers. ([#4070](https://github.com/e2e-inc/e2e/pull/4070))

- Fix `getByRole()` on Chromium dropping a control's own text from its name when its `aria-labelledby` lists a `<label>` for it and the control itself. `<label id="org" for="picker">Organization</label><button role="combobox" id="picker" aria-labelledby="org picker">Acme</button>` is now named `Organization Acme`, as Playwright names it. ([#3921](https://github.com/e2e-inc/e2e/pull/3921))

- Fix `getByRole()` on Chromium dropping a control's own value from its name when its `ariaLabelledByElements` lists the control itself. A combobox showing `West` with `ariaLabelledByElements = [regionLabel, combobox]` is now named `Region West`, as Playwright names it. ([#4055](https://github.com/e2e-inc/e2e/pull/4055))

- Fix `context.setViewport` to fail with `INVALID_ARGUMENT` instead of `ENGINE_FAILURE` when a side is missing, fractional, or negative, so a bad size counts as a test error and not an infrastructure failure. ([#4622](https://github.com/e2e-inc/e2e/pull/4622))

- Fix `screen.tree()` leaving out `selection="..."` for a focused `contenteditable` editor inside a shadow root, such as a web component's rich text field. ([#3577](https://github.com/e2e-inc/e2e/pull/3577))

- Fix `textContent()`, `toHaveText`, and `toContainText` running the labels on both sides of a `display: block` SVG together when the element contains an open shadow root. `Urgent<svg style="display: block"></svg>High` now reads `Urgent High`, as Playwright's `innerText()` does. ([#4137](https://github.com/e2e-inc/e2e/pull/4137))

- Fix `toBeFocused()` failing on a custom element whose shadow tree holds focus, such as a field that uses `delegatesFocus`. The host now counts as focused, as it matches `:focus` and Playwright's `toBeFocused()` passes on it. ([#3668](https://github.com/e2e-inc/e2e/pull/3668))

- Fix `textContent()`, `toHaveText`, and `toContainText` adding a space where an SVG holds a `visibility="hidden"` `<text>` when the element contains an open shadow root. `JR<svg><text visibility="hidden">Kyoto</text></svg>12` now reads `JR12`, as Playwright's `innerText()` does. ([#4136](https://github.com/e2e-inc/e2e/pull/4136))

- Fix `textContent()`, `toHaveText`, and `toContainText` on Chromium joining MathML tokens when the element holds an open shadow root. `Copay <math><mn>25</mn><mo>+</mo><mn>10</mn></math> USD` now reads `Copay 25 + 10 USD`, as Playwright's `innerText()` does. ([#4141](https://github.com/e2e-inc/e2e/pull/4141))

- Fix a locator scoped to a shadow host on Chromium, such as `screen.locator('button', { within: screen.locator('x-drawer') })` or `x-drawer >> button`, listing the shadow matches of slotted components before the host's own shadow matches, so `first()` picked the wrong element. Matches now follow Playwright's order. ([#3700](https://github.com/e2e-inc/e2e/pull/3700))

- Fix `textContent()`, `toHaveText`, and `toContainText` reading the branches of an SVG `<switch>` that the browser does not render when the element contains an open shadow root. A `<switch>` with a French and an English `<text>` now reads only the English one in an English browser, as Playwright's `innerText()` does. ([#4143](https://github.com/e2e-inc/e2e/pull/4143))

- Fix `getByText()` on Chromium matching a shadow host whose shadow root holds the text split across its children or as bare text. `getByText('USD 42.00')` no longer matches `<x-price>` whose shadow root is `<span>USD </span><b>42.00</b>`, as in Playwright. ([#3742](https://github.com/e2e-inc/e2e/pull/3742))

- Fix `toHaveText`, `toContainText`, and `textContent()` dropping a space or line break that an open shadow root draws between two runs of text, so `<p>Shared by<note-separator></note-separator><span>Mina</span></p>` with a root holding `' '` now reads `Shared by Mina`. ([#3588](https://github.com/e2e-inc/e2e/pull/3588))

- Fix `toHaveText`, `toContainText`, and `textContent()` missing text an open shadow root renders, which `filter({ hasText })` already matched. ([#3400](https://github.com/e2e-inc/e2e/pull/3400))
  
  A host such as `<cart-total>` now reads `Total: $5.00` instead of an empty string, so `not.toContainText` on it no longer passes by accident. Text in a closed shadow root stays unread, as in Playwright.

- Fix the first locator read or observation on Chromium taking seconds, or timing out, on a page with thousands of `content-visibility: auto` rows or closed `<details>` elements. `getByRole('button').count()` on 8,000 such rows drops from about 13 s to 0.3 s, so a `tap()` on the last row no longer times out. ([#3641](https://github.com/e2e-inc/e2e/pull/3641))

- Fix a `role=` selector on Chromium keeping `aria-hidden` text in a name read through `aria-labelledby` from a `<slot>` that has assigned content, such as a required-field asterisk, so `role=textbox[name="Guest"]` found nothing. It now finds the field, as in Playwright. ([#4149](https://github.com/e2e-inc/e2e/pull/4149))

- Fix `toBeDisabled`, `getByRole({ disabled })`, actions, and `screen.tree()` reading `aria-disabled` through a component's light DOM instead of its slots. A control slotted into a shadow `<div aria-disabled="true"><slot>` is now disabled, and one slotted under `aria-disabled="false"` is enabled, as in Chromium's and WebKit's accessibility tree. ([#4661](https://github.com/e2e-inc/e2e/pull/4661))

- Fix `inputValue()`, `isChecked()`, `isEnabled()`, `isDisabled()`, `toHaveValue()`, `toBeChecked()`, `toBeEnabled()`, `toBeDisabled()`, and `toBeEditable()` reading a `<label>` itself instead of the control it labels, so a page object could `fill()` or `check()` a field through its label but not verify it. These reads now follow a label to its control and an element inside a button to that button, as actions and Playwright do. ([#3669](https://github.com/e2e-inc/e2e/pull/3669))

- Fix `toHaveAccessibleName()` reading an empty name for a `<details>` `<summary>`. A summary now takes its name from its content, as in Playwright, and `screen.tree()` shows that name. ([#3706](https://github.com/e2e-inc/e2e/pull/3706))

- Fix `locator.boundingBox()` in Firefox and WebKit returning a box far larger than the shape for some SVG arcs with `vector-effect: non-scaling-stroke`, such as progress rings. ([#4434](https://github.com/e2e-inc/e2e/pull/4434))

- Fix `focus()` on a contenteditable on Chromium not blurring a focused SVG or MathML element first, so that element's `focusout` reported the editor as `relatedTarget`. The element is now blurred first and `relatedTarget` is `null`, as in Playwright. ([#4041](https://github.com/e2e-inc/e2e/pull/4041))

- Fix `locator.boundingBox()` on Chromium leaving out the stroke of an SVG shape whose `stroke-width` uses `calc()`, so a `<line>` with `stroke-width="calc(2px + 2%)"` had a height of 0. The box now includes the stroke, as Playwright's does. ([#4102](https://github.com/e2e-inc/e2e/pull/4102))

- Fix `getByRole()` with `name` and `toHaveAccessibleName()` leaving out the `<desc>` text of a hidden SVG that names an element through `aria-labelledby`. `<button aria-labelledby="chart">` with `<svg id="chart" style="display:none"><desc>Sales</desc><text>Up 20%</text></svg>` is now named "Sales Up 20%", as in Playwright and Chrome. ([#4021](https://github.com/e2e-inc/e2e/pull/4021))

- Fix `press()` and `focus()` on Chromium moving focus off the focused field when the target is an SVG element that cannot take focus, such as `<g role="button">` without `tabindex`. Focus and the pressed key now stay on the field, as in Playwright. ([#3809](https://github.com/e2e-inc/e2e/pull/3809))

- Fix `locator.boundingBox()` on the web for a rotated SVG path with an elliptical arc and `vector-effect: non-scaling-stroke`, which was about 20 pixels off at the top. The box now follows the arc's painted extent, as Playwright's does. ([#4060](https://github.com/e2e-inc/e2e/pull/4060))

- Fix `locator.boundingBox()` on the web for an SVG shape with a percentage `stroke-width` in an `<svg>` that CSS resizes: the stroke was sized from the `width` and `height` attributes, so it came out too thin. The stroke is now sized from the CSS size of the `<svg>`, as in Playwright. ([#4103](https://github.com/e2e-inc/e2e/pull/4103))

- Fix `locator.boundingBox()` on the web leaving out the stroke of an SVG shape, so a horizontal `<line>` with a 12-pixel stroke had a height of 0. The box now includes the stroke, as Playwright's does. ([#3633](https://github.com/e2e-inc/e2e/pull/3633))

- Fix `locator.boundingBox()` on a stroked SVG shape under a CSS perspective transform, which dropped the perspective and reported a smaller box in the wrong place. The box now follows the projected shape, as Playwright's does. ([#4104](https://github.com/e2e-inc/e2e/pull/4104))

- Fix `textContent()`, `toHaveText`, and `toContainText` ignoring CSS `text-transform` on SVG `<text>` when the element read also holds an open shadow root, so a chart label styled `uppercase` reads `MON`, as it is drawn, instead of `Mon`. ([#3632](https://github.com/e2e-inc/e2e/pull/3632))

- Fix `getByRole()` and `role=` selectors on Chromium naming an SVG by the text of its child `<title>` when that `<title>` has an `aria-label`. The SVG now takes the `aria-label` as its name, as Playwright does. ([#4077](https://github.com/e2e-inc/e2e/pull/4077))

- Fix `textContent()`, `toHaveText`, and `toContainText` adding the text of an SVG `<title>` or `<desc>` inside `<text>` when the element also holds an open shadow root. `<svg><text><title>Seat</title>19C</text></svg>` now reads `19C`, as `innerText` does. ([#4073](https://github.com/e2e-inc/e2e/pull/4073))

- Fix touch `swipe()` and `screen.swipe()`, between two points too, coasting too far or not at all when a busy machine sends the moves late. This applies to Chromium browsers launched locally, not ones attached with `connect` or a provider. ([#3947](https://github.com/e2e-inc/e2e/pull/3947))

- Fix `locator.scrollUntilVisible()` and `locator.swipe()` on Chromium scrolling a scrollable pane inside the locator's element when that pane covers the element's center. The wheel now goes to a point of the element where it scrolls the element itself. ([#3583](https://github.com/e2e-inc/e2e/pull/3583))

- Fix `swipe()` and `scrollUntilVisible()` on a list taller than the short scroll pane it sits in, which first jumped the pane to its end. Swipes and taps now aim at the part of the element its scroll pane shows. ([#4610](https://github.com/e2e-inc/e2e/pull/4610))

- Fix state reads and actions on a `<label role="switch">` that wraps a checkbox stopping at the label. `isEnabled()`, `isChecked()`, `toBeDisabled()`, `click()`, and `check()` now follow the label to its checkbox, as Playwright does, so `click()` on a switch label whose checkbox is disabled waits for the checkbox to become enabled instead of passing without checking anything. ([#4125](https://github.com/e2e-inc/e2e/pull/4125))

- Fix `isEnabled()`, `isChecked()`, `toBeEnabled()`, `toBeChecked()`, `check()`, and `uncheck()` on text inside a non-button `role="switch"` element acting on the switch. They now act on the text itself, as Playwright does, so `toBeEnabled()` passes on the label text of an `aria-disabled` switch and `check()` on that text fails with "Not a checkbox or radio button". ([#3919](https://github.com/e2e-inc/e2e/pull/3919))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root adding a space after a `display: table-cell` or `table-row` child. `<span style="display: table-cell">$1800</span>/mo` now reads `$1800/mo`, and cells and rows are separated as `innerText` separates them. ([#4148](https://github.com/e2e-inc/e2e/pull/4148))

- Fix `getByRole('table', { name })`, `role=table[name=...]`, and `toHaveAccessibleName()` so a `<table>` with an empty `<caption>` has an empty name, not the name from its `title` attribute, as in Playwright. ([#4082](https://github.com/e2e-inc/e2e/pull/4082))

- Fix `getByRole('table', { name })` and `role=table[name=...]` on Chromium so a `<table>` without a `<caption>` takes its name from its `summary` attribute, as in Playwright. ([#3902](https://github.com/e2e-inc/e2e/pull/3902))

- Fix `getByText()` with a regex on Chromium dropping an element when only a deeper descendant matches. `getByText(/^Error/)` now finds both `<div>Error: <span>failed with <code>Error 500</code></span></div>` and the `<code>`, as in Playwright, because only a match in a direct child or in the element's shadow root leaves the element out. ([#3912](https://github.com/e2e-inc/e2e/pull/3912))

- Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `-webkit-text-security` that also holds an open shadow root reading the real text. `<member-id style="-webkit-text-security: disc">AB123456</member-id>` now reads the masking dots, as `innerText` does. ([#4144](https://github.com/e2e-inc/e2e/pull/4144))

- Fix `screen.tree()` showing the original text of a `<textarea>` after it was edited or cleared. A textarea now shows only its current `value`. ([#4585](https://github.com/e2e-inc/e2e/pull/4585))

- Fix touch `dragTo()` on Chromium with `touchscreen: true` failing with `ACTION_FAILED` when the drop target is outside the viewport. It now scrolls so that the source and the drop target are both on screen before the touch, as mouse `dragTo()` does. ([#4582](https://github.com/e2e-inc/e2e/pull/4582))

- Fix touch `dragTo()` on Chromium with `touchscreen: true` failing with `ACTION_FAILED` when the drop target is hidden until the source is touched. It now touches the source and waits for the target to show, as mouse `dragTo()` does. ([#4572](https://github.com/e2e-inc/e2e/pull/4572))

- Fix `swipe()` with `web({ touchscreen: true })` failing with `ACTION_FAILED` ("the frame it is in is still moving") on an element in a rotated iframe. ([#4564](https://github.com/e2e-inc/e2e/pull/4564))

- Fix `tap({ modifiers })` with `web({ touchscreen: true })` on Chromium tapping a disabled element that the page enables while a modifier key is held. The tap now fails on the disabled element like `click({ modifiers })`. ([#3810](https://github.com/e2e-inc/e2e/pull/3810))

- Fix `context.trackRequests()` on Chromium returning an empty body for a `<link rel="prefetch">` response, so `response.json()` threw. The tracked response now reads the prefetched bytes from the browser cache, as `waitForResponse()` and Playwright do. ([#4121](https://github.com/e2e-inc/e2e/pull/4121))

- Fix `context.trackRequests()` recording a routed request as the page sent it: the entry kept the original `postData` after `route.continue({ postData })` changed the body, and on Chromium it had no `cookie` header although the browser sent one. A tracked request now shows the `route.continue` overrides and the cookies that were sent, like `waitForRequest()` and Playwright. ([#4120](https://github.com/e2e-inc/e2e/pull/4120))

- Fix `context.trackRequests()` on Chromium returning the real server's body, and requesting it from the server, for images and other static assets that `context.route()` fulfilled. ([#4505](https://github.com/e2e-inc/e2e/pull/4505))

- Fix `screen.tree()` dropping an element that holds its items through `aria-owns`, such as a `role="tree"` whose items a virtualized list renders elsewhere, and listing those items at the document root. The tree now lists each owned element under its owner when the owner comes first in the page and leaves it in place otherwise, as Playwright's `ariaSnapshot()` does. ([#3617](https://github.com/e2e-inc/e2e/pull/3617))

- Fix `screen.tree()` naming a labelled submit, reset, or button `<input>` by its `<label>`. The tree now shows the name that `getByRole()` matches: the input's `value`, its `Submit` or `Reset` default, or its `title`. ([#4602](https://github.com/e2e-inc/e2e/pull/4602))

- Fix `screen.tree()` leaving out everything inside an inline `<svg>`. The tree now lists the controls, links and text an SVG draws (a map pin with `role="button"`, a chart label) under the SVG's image, where `getByRole()` already found them. ([#3581](https://github.com/e2e-inc/e2e/pull/3581))

- Fix `screen.tree()` leaving out MathML formulas, such as the `x = 42` in `<math><mi>x</mi><mo>=</mo><mn>42</mn></math>` or the hidden MathML copy of a KaTeX formula. The tree now lists each formula as one node with its text, which `toHaveText()` and `getByText()` already read. ([#4600](https://github.com/e2e-inc/e2e/pull/4600))

- Fix `screen.tree()` listing a web component's slotted content beside its shadow root instead of where the slot renders it. A dialog drawn in a shadow root now holds the body and buttons slotted into it, as Chromium's accessibility tree and Playwright's `ariaSnapshot()` show them, and a light child no slot takes is left out. ([#3630](https://github.com/e2e-inc/e2e/pull/3630))

- Fix `screen.tree()` showing the characters that `-webkit-text-security` masks on screen. Text and names now read mask characters in their place, as Chromium's accessibility tree does, so `getByRole(..., { name })` matches masked content by its masks (for example `'••••'`), not by its hidden characters. ([#4583](https://github.com/e2e-inc/e2e/pull/4583))

- Fix `toHaveAccessibleName()` reading the text of a `status`, `alert`, or list item with no label as its name. An `<output>` that says `Changes saved.` now has the empty name Playwright reads, as `getByRole('status', { name: '' })` already found. The agent's observation still shows these by their text. ([#3739](https://github.com/e2e-inc/e2e/pull/3739))

- Fix `getByRole()` adding text that does not render to an accessible name in Chromium and Electron. Text inside a `content-visibility: hidden` element or the body of a closed `<details>` no longer joins a name, so a button reads `Appointments` and not `Appointments Loading` while its hidden loader is mounted, as in Playwright. The agent's observation shows these shorter names too. ([#3804](https://github.com/e2e-inc/e2e/pull/3804))

- Fix `web({ userAgent })` on Chromium making the page report a mobile device when the agent string contains `Mobile`. `navigator.userAgentData.mobile` now stays `false` and `Sec-CH-UA-Mobile` stays `?0`, as on Playwright. ([#3698](https://github.com/e2e-inc/e2e/pull/3698))

- Fix `context.waitForRequest()` returning the request as the page sent it after a route changed it with `route.continue({ url, method, headers, postData })`. The returned request now shows the overrides that were sent, like `waitForResponse().request`. ([#3884](https://github.com/e2e-inc/e2e/pull/3884))

- Fix `fill()` and `clear()` on incompatible inputs and `setInputFiles()` with too many files in Firefox and WebKit so they fail the test (exit 1). On all three browsers, `screen.navigate()` now fails with `ACTION_FAILED` when the response is HTTP 204 or starts a download. ([#3398](https://github.com/e2e-inc/e2e/pull/3398))

- Fix a cross-origin `fetch` on Chromium that failed CORS when `app.headers` was set and a redirect brought it back to the app. The redirected request now keeps its `Origin` header, as on Firefox and WebKit. ([#4555](https://github.com/e2e-inc/e2e/pull/4555))

- Fix `screen.back()` and `screen.forward()` timing out in Chromium when the history move only navigates an iframe. They now resolve once the iframe moves. ([#4550](https://github.com/e2e-inc/e2e/pull/4550))

- Fix `back()` and `forward()` timing out when an attached Chromium browser restores a page from the back-forward cache. ([#3652](https://github.com/e2e-inc/e2e/pull/3652))

- Speed up `e2e doctor` and web run startup when browsers are already installed on Linux or when using headless Chromium on macOS. ([#3236](https://github.com/e2e-inc/e2e/pull/3236))

- Fix `app.open()` and `screen.navigate()` after a local Chromium crash. They launch a fresh browser in the existing `e2e session` or `e2e mcp` session. ([#3972](https://github.com/e2e-inc/e2e/pull/3972))

- Fix `context.screens({ title })` leaving out a tab whose page was busy for more than 1 second, and `context.waitForScreen()` spending up to 1 second of its timeout on each listing while another tab was busy. ([#4382](https://github.com/e2e-inc/e2e/pull/4382))
  
  A busy tab is now listed with the title the browser holds for it, and a listing no longer waits for it again while it stays busy.

- Fix `tap()`, `click()`, `press()`, and other actions on Chromium that start a navigation waiting for the new page's `DOMContentLoaded`. They now resolve once the navigation commits, as in Playwright, so a tap that opens a streamed page no longer fails with `ACTION_FAILED` while the page's HTML is still arriving. ([#3570](https://github.com/e2e-inc/e2e/pull/3570))

- Fix Chromium shadow-slot hit-testing, `display: contents` layout/scrolling, `.sr-only` checkbox rounding, offscreen `dragTo()`, and `scrollTo()` container settling. ([#3285](https://github.com/e2e-inc/e2e/pull/3285))
  
  Slotted shadow DOM controls, `display: contents` hosts and text nodes, `.sr-only` checkboxes, offscreen HTML5 drag targets, and snap-scrolling or row-unmounting `scrollTo()` containers now resolve and settle reliably.

- Fix `click()` and `tap()` on Chromium refusing plain text inside an `aria-disabled="true"` group as disabled while `toBeEnabled()` passes on it. As in `toBeEnabled()`, an inherited `aria-disabled` now disables only the widgets below it, and text inside a button or check control, or in a control's label, still counts as part of that control. ([#3618](https://github.com/e2e-inc/e2e/pull/3618))

- Fix `locator.blur()` on Chromium running the page's `blur` handler without user activation, so a handler that calls `showPicker()` or `window.open()` works as it does in Playwright. ([#4109](https://github.com/e2e-inc/e2e/pull/4109))

- Fix `check()` and `uncheck()` on Chromium passing when the app cancels the click and renders an unchanged copy of the control in its place. The action now reads the control its locator matches after the click and fails with `ACTION_FAILED` when that control never reaches the wanted state, unless the replaced box reported its change. ([#3622](https://github.com/e2e-inc/e2e/pull/3622))

- Fix `locator.selectOption()`, `locator.check()`, and `locator.uncheck()` on Chromium rejecting a `<select>`, checkbox, or radio button that the app moved into the page from a same-origin iframe with `ACTION_FAILED`, including a visually hidden checkbox inside its `<label>`. ([#3680](https://github.com/e2e-inc/e2e/pull/3680))

- Fix `selectOption()` and `setInputFiles()` with file payloads on Chromium running the page's `change` handler without user activation, so a handler that calls `requestFullscreen()` or `window.open()` works as it does after `tap()`. ([#3589](https://github.com/e2e-inc/e2e/pull/3589))

- Fix `locator.setInputFiles()` on Chromium uploading only the first of several files through a file chooser whose input the app made single after it opened the chooser. The call now fails with `INVALID_ARGUMENT`, as it does with Playwright. ([#3704](https://github.com/e2e-inc/e2e/pull/3704))

- Fix `locator.clear()` and `locator.fill('')` on Chromium sending no Delete to a field that is already empty, so recipient and tag editors that remove the last chip on Delete kept it. ([#3688](https://github.com/e2e-inc/e2e/pull/3688))

- Fix `locator.setInputFiles([])` on Chromium emptying the `FileList` that the app kept from the previous selection. The input now gets a new empty list, as it does with Playwright. ([#3710](https://github.com/e2e-inc/e2e/pull/3710))

- Fix `locator.clear()` and `locator.fill('')` on Chromium passing without clearing a number input that holds text it cannot parse, such as a lone `-`, which kept the input invalid. ([#3620](https://github.com/e2e-inc/e2e/pull/3620))

- Fix `locator.click()` and other pointer actions on Chromium landing on a different row when the page re-renders a list in reaction to the action's own scroll, such as a chat that loads older messages at the top. The action now presses the target right after it scrolls to it, as Playwright does, so it opens the message it was given and not message 1. ([#4118](https://github.com/e2e-inc/e2e/pull/4118))

- Fix `context.clock` on Chromium holding back timers that come due together while the clock runs in real time, such as after `install()` or `setFixedTime()`. A page with 250 timers due at once delayed a later 100 ms timer by about a second; every due timer now fires without a 4 ms gap between them, as with Playwright's clock. ([#3578](https://github.com/e2e-inc/e2e/pull/3578))

- Fix `context.clock` on Chromium firing a timer whose delay is past 2147483647 ms on `runFor(0)`. Like Playwright's clock, it now treats such a delay as 1 ms. ([#3601](https://github.com/e2e-inc/e2e/pull/3601))

- Fix `context.clock` on Chromium restarting `performance.now()` in a new document while `Date` kept the time the running clock had run. After a reload, `Date.now()` and `performance.timeOrigin + performance.now()` now agree, as with Playwright's clock. ([#3603](https://github.com/e2e-inc/e2e/pull/3603))

- Fix `app.logs` on Chromium recording a getter property of a logged object as `accessor`, for example `{qty: 10, value: accessor}`. The property now shows as `undefined`, as in Playwright's console message text. ([#4045](https://github.com/e2e-inc/e2e/pull/4045))

- Fix Chromium `context.setCookies()` to keep explicit `secure` values on URL-form cookies and reject `sameSite: 'None'` without an effective `secure: true` flag with `INVALID_ARGUMENT`. ([#3282](https://github.com/e2e-inc/e2e/pull/3282))

- Fix `setInputFiles()` with a directory on Chromium failing with `ACTION_FAILED` after a timeout when the app's `change` handler stops the event, although the app received the files. ([#3567](https://github.com/e2e-inc/e2e/pull/3567))

- On Chromium, `dragTo()` no longer fails with "another element would receive the click" when the app's `dragstart` shows a drop hint over a target that was clear before the press. The drop lands at the target's point, as in Playwright. ([#4038](https://github.com/e2e-inc/e2e/pull/4038))

- Fix `web({ connect })` failing on an `http://user:password@host` CDP endpoint and printing the password in the error, `report.json`, and `trace.md`. ([#4475](https://github.com/e2e-inc/e2e/pull/4475))
  
  e2e now sends the URL credentials as basic auth to discovery and the WebSocket handshake, and reports a connection failure without the endpoint.

- Fix `click()`, `hover()`, and `tap()` on Chromium pressing the nearest whole pixel instead of the element's centre. Like Playwright, the pointer now lands on the exact centre, so a seek bar at a fractional position reads 50.00% instead of 50.03%. ([#3864](https://github.com/e2e-inc/e2e/pull/3864))

- Fix a click on a file input on Chromium holding the file chooser so the input never fired `cancel`. Outside `locator.setInputFiles()`, the browser now handles the chooser as it does with Playwright: a headless browser closes it and the input fires `cancel`, and a headed browser opens the native file picker. ([#3707](https://github.com/e2e-inc/e2e/pull/3707))

- Fix `locator.fill()` and `locator.clear()` on Chromium rejecting an input, textarea, or `contenteditable` element that the app moved into the page from a same-origin iframe with "Element is not an <input>, <textarea> or [contenteditable] element". Such a `contenteditable` element inside a `<label>` is now filled itself, not the label's control. `locator.focus()`, `locator.blur()`, and `locator.press()` on such an element now focus or blur it instead of leaving focus where it was, and the agent's `type` with `replace: true` now clears such a field first. ([#3614](https://github.com/e2e-inc/e2e/pull/3614))

- Enforce Chromium CSS `interactivity: inert`, ancestor iframe actionability, and async focus-redirect guards on `fill()` and `selectOption()`. ([#3333](https://github.com/e2e-inc/e2e/pull/3333))
  
  Direct form mutations now reject controls inside hidden, zero-size, or inert ancestor iframes (including iframes hidden asynchronously during focus), honor CSS `interactivity: inert` across flat-tree ancestors, and drain chained focus-handler microtasks before inserting or clearing text.

- Fix `locator.fill()` and `locator.clear()` on Chromium refusing a `contenteditable` element with `aria-readonly="true"` and no ARIA role that takes it. They now read `aria-readonly` as `toBeEditable()` does, only on roles such as `textbox` that support it. ([#3615](https://github.com/e2e-inc/e2e/pull/3615))

- Fix `locator.fill()` on Chromium failing with `ACTION_FAILED` for a valid CSS color, such as `rebeccapurple` or `rgb(102, 51, 153)`, on an `<input type="color">`. The input stores the color as hex, as it does with Playwright. ([#3598](https://github.com/e2e-inc/e2e/pull/3598))

- Fix `locator.fill()` on Chromium running the `change` handler of a date, time, color, or range input without user activation. A handler that opens a picker with `showPicker()` or another call that needs a user gesture now works, as it does after a person picks the value. ([#3606](https://github.com/e2e-inc/e2e/pull/3606))

- Fix `fill()` on Chromium refusing a date, time, color, or range input whose own focus handler opens a modal dialog or makes the field read-only, disabled, or hidden. The value is now set and `input` and `change` fire, as in Playwright. ([#3915](https://github.com/e2e-inc/e2e/pull/3915))

- Fix `locator.fill()` on Chromium running the `focus` handler microtasks of a date, time, color, or range input before the new value is set. A focus handler that reads the value in a microtask now sees the filled value, as in Playwright. ([#3682](https://github.com/e2e-inc/e2e/pull/3682))

- Fix `locator.fill()` and `locator.clear()` on Chromium failing with `ACTION_FAILED` ("did not keep keyboard focus") on the body of a `designMode` document, such as a rich-text editor in an `about:blank` iframe. ([#3610](https://github.com/e2e-inc/e2e/pull/3610))

- Fix `fill()` and `clear()` failing at once on a disabled `<input>` of a type that cannot be filled, such as a loading placeholder `<input type="button">`, on Chromium. They now wait for the element to be visible and enabled before they reject its type, as Playwright does, so a placeholder the app replaces with a text field gets filled. ([#3861](https://github.com/e2e-inc/e2e/pull/3861))

- Fix `locator.fill()` on Chromium failing with `ACTION_FAILED` ("did not keep keyboard focus") on a `contenteditable` editor with `display: contents`, which cannot take focus. The text now goes into the editor, as in Playwright. ([#3893](https://github.com/e2e-inc/e2e/pull/3893))

- Fix `locator.fill()` on Chromium failing with `ACTION_FAILED` ("did not keep keyboard focus") on a `contenteditable` editor whose focus handler moves focus to an editable block inside it, as block editors do. The text now replaces the editor's contents, as in Playwright. ([#4033](https://github.com/e2e-inc/e2e/pull/4033))

- Fix `locator.fill()` on Chromium failing with `ACTION_FAILED` "Malformed value" for a value that a date, time, color, or range input cannot store, such as `2027-02-29`. The input now takes the value as Chromium sanitizes it (an empty date, a default range, black), as it does with Playwright. ([#3681](https://github.com/e2e-inc/e2e/pull/3681))

- Fix `locator.fill()` on Chromium leaving the end of the old text in a `<textarea>` whose `value` getter the page overrides, such as one from an input-mask library. The new text now replaces all of the old text, as in Playwright. ([#4112](https://github.com/e2e-inc/e2e/pull/4112))

- Fix `locator.fill()` and `locator.clear()` on Chromium failing at once on a disabled editor that is not yet `contenteditable`, such as one that loads its draft first. They now wait for the editor to be enabled within the action timeout, as Playwright does. ([#3616](https://github.com/e2e-inc/e2e/pull/3616))

- Fix `locator.fill()` and `locator.clear()` on Chromium failing at once on an editor that is read-only (`aria-readonly`) or hidden and not yet `contenteditable` while it loads. They now wait for the editor to be visible and editable within the action timeout, as Playwright does. ([#3722](https://github.com/e2e-inc/e2e/pull/3722))

- Fix the first `screen.navigate()` or `app.open()` in Chromium closing the tab when its load wait timed out after the page had loaded its document, which failed every later step with `APP_NOT_OPEN` and left the failure report without its screenshot. The tab now keeps the page, as it does on later navigations. ([#3571](https://github.com/e2e-inc/e2e/pull/3571))

- Fix `click()` and other pointer actions on Chromium failing with "the frame it is in is hidden" on an element in a fixed iframe that sticks out past the viewport edge. The action now aims at the part of the element that is on screen, as Playwright does. ([#3924](https://github.com/e2e-inc/e2e/pull/3924))

- Fix `click()` and other actions on Chromium scrolling a smooth-scrolling pane to the wrong position when the target is a `position: fixed` element that a transformed ancestor clips. The engine now centers the target in the pane, which matches Playwright. ([#4086](https://github.com/e2e-inc/e2e/pull/4086))

- Fix `locator.press()`, `locator.pressSequentially()`, `locator.fill()`, and `locator.focus()` on Chromium focusing a main-frame element without user activation, so a `focus` handler that calls `requestFullscreen()` or `window.open()` works as it does in Playwright. ([#3724](https://github.com/e2e-inc/e2e/pull/3724))

- Guard Chromium in-page DOM reads against `<form>` named-input shadowing and validate `nth=`/`visible=` selector values. ([#3332](https://github.com/e2e-inc/e2e/pull/3332))
  
  Element queries, observations, and node operations now read DOM properties through native prototypes when `<form>` inputs shadow them, and malformed `nth=` or `visible=` selector parts report value errors instead of unknown-engine errors.

- Fix `screen.tapAt()`, `screen.doubleTapAt()`, and mouse `screen.swipe({ from, to })` on Chromium rounding a fractional point to whole pixels. The page now gets the exact point you pass, such as touch `clientX` 99.5 instead of 100, as Playwright does. ([#3851](https://github.com/e2e-inc/e2e/pull/3851))

- Fix `click()` and other pointer actions on Chromium on an element larger than its iframe. They pressed the centre of the part inside the iframe's own viewport, which could edit the wrong line or fail with "another element would receive the click". They now press the centre of the part the page viewport shows, as Playwright does. ([#4099](https://github.com/e2e-inc/e2e/pull/4099))

- Fix actions on Chromium failing with "the frame it is in is hidden, or something covers the frame" on an element in a tall iframe inside a scrollable panel. The action now scrolls each panel that clips the element's point in the iframe, as Playwright does. ([#3675](https://github.com/e2e-inc/e2e/pull/3675))

- Fix `filter({ has })` on Chromium matching nothing when the `has` locator starts with a `:scope` selector and continues, as in `locator('article').filter({ has: locator(':scope > .actions').getByRole('button') })`. The `:scope` now refers to each filtered element, as in Playwright. ([#4051](https://github.com/e2e-inc/e2e/pull/4051))

- Fix `screen.back()` and `screen.forward()` in Chromium waiting out the whole timeout when the history entry now answers `204 No Content` or starts a download. They now fail at once with `ACTION_FAILED` (`net::ERR_ABORTED`) and the tab stays on its page. ([#3640](https://github.com/e2e-inc/e2e/pull/3640))

- Fix `locator.click()` and `locator.hover()` failing with "it is still moving" on Chromium for a still inline link or `role="button"` span that starts with an animated child, such as a bouncing arrow or a spinning icon. The stability check now looks at the element's own box, as Playwright does. ([#4135](https://github.com/e2e-inc/e2e/pull/4135))

- Fix `click()` and `hover()` on Chromium scrolling the page when the element is hidden only inside a scrollable list, such as a dropdown menu. They now scroll only the list when that shows the element, as Playwright does, so a menu that closes on page scroll stays open. ([#3858](https://github.com/e2e-inc/e2e/pull/3858))

- Fix `click()`, `hover()`, and the other pointer actions on Chromium succeeding on a text field or other control that its own `<label>` covers, while the pointer events went to the label. They now wait and fail with `ACTION_FAILED` as in Firefox, WebKit, and Playwright. A checkbox or radio hidden under its own label is still clicked through that label. ([#3737](https://github.com/e2e-inc/e2e/pull/3737))

- Fix `click()` on the `<label>` of a disabled control on Chromium: it now waits until the control is enabled, as Playwright does, instead of clicking at once and leaving the control unchanged. ([#3860](https://github.com/e2e-inc/e2e/pull/3860))

- Fix `fill()`, `clear()`, `check()`, `uncheck()`, and `selectOption()` on a `<label>` on Chromium when the app points the label at another control while the action waits. They now act on the control the label names when it becomes ready, as Playwright does, instead of waiting on the first control until the timeout. ([#3862](https://github.com/e2e-inc/e2e/pull/3862))

- Fix `click()` and `tap()` on Chromium failing with "another element (html) would receive the click" on an element that a CSS motion path (`offset-path`) rotates while the viewport clips part of it. The action now aims at the middle of the element's visible part, as Playwright does. ([#4059](https://github.com/e2e-inc/e2e/pull/4059))

- Fix `tap()` and `click()` on Chromium pressing with no `mousemove` first when the pointer rested on the same point before a navigation or reload. A newly loaded page now sees the pointer move to the point before the press, as in a real browser. ([#3573](https://github.com/e2e-inc/e2e/pull/3573))

- Fix Chromium navigation, download timeout, and persistent CDP disconnect error handling across `screen.reload()`, `screen.back()`, `screen.forward()`, `screen.evaluate()`, `screen.webMcp`, `screen.screenshot()`, and `context.waitForDownload()`. ([#3283](https://github.com/e2e-inc/e2e/pull/3283))
  
  Dismissed `beforeunload` dialogs, offline error-page reloads, and mid-call WebMCP tab closures now fail or resolve as documented; timed-out downloads release only their own trigger action; and persistent CDP transport drops report `ENGINE_FAILURE` and wait for existing cross-site iframes before returning from reconnect.

- Fix `click()` and the other pointer actions on Chromium scrolling the page before they act on a fully visible element inside a nested `<svg>`. The page now stays where it is, as in Playwright. ([#3735](https://github.com/e2e-inc/e2e/pull/3735))

- Fix Chromium `context.route()` and `screen.route()` CORS preflight handling and configured header forwarding across route-fulfilled redirects. ([#3281](https://github.com/e2e-inc/e2e/pull/3281))
  
  Unmatched CORS preflight requests now pass through to the server with their original `Access-Control-Request-Headers` and `Access-Control-Request-Method` headers intact, and configured request headers are kept when a route fulfills with a 3xx redirect.

- Fix `locator.click()` and `locator.hover()` failing with `ENGINE_FAILURE` on Chromium inside a custom element that defines its own `getAnimations()` method. The engine now reads animations with the browser's built-in method, as Playwright does. ([#4116](https://github.com/e2e-inc/e2e/pull/4116))

- Fix `locator.click()` and other pointer actions failing with "it is outside the viewport" on Chromium when the target element defines its own `scrollIntoView()` method. The engine now scrolls with the browser's built-in method, as Playwright does, so the page's override no longer runs. ([#3891](https://github.com/e2e-inc/e2e/pull/3891))

- Fix every locator call, `screen.swipe()`, and screenshots failing on Chromium when the page declares a top-level class named after a JavaScript or DOM built-in, such as `Set`, `Map`, `Element`, or `Symbol`. Locators failed with `EVALUATE_FAILED` ("the page deleted or replaced a JavaScript built-in") and screenshots were withheld; they now work as they do with Playwright. ([#3818](https://github.com/e2e-inc/e2e/pull/3818))

- Fix `locator.selectOption()`, `locator.fill()` on a date input, and `locator.setInputFiles()` with a file from memory or `[]` failing with `ACTION_FAILED` on Chromium when the page declares its own top-level `Event` class. The page's `input` and `change` handlers now run, as they do with Playwright. ([#3815](https://github.com/e2e-inc/e2e/pull/3815))

- Fix `locator.click()` and other pointer actions failing with "it is outside the viewport" on Chromium when the target is visible in a scrolling pane but below the edge of the window. The engine now retries with other scroll alignments, as Playwright does, so the pane scrolls the target into the window. ([#4100](https://github.com/e2e-inc/e2e/pull/4100))

- Fix `locator.setInputFiles()` on Chromium giving a file from memory with an empty `mimeType` an empty `File.type`. The type now comes from the file name's extension, or is `application/octet-stream` for an unknown extension, as it does with Playwright. ([#3708](https://github.com/e2e-inc/e2e/pull/3708))

- Fix `locator.setInputFiles()` on Chromium giving `application/octet-stream`, or another type than Playwright, to a file from memory with an empty `mimeType` and an extension such as `.geojson`, `.gltf`, `.glb`, or `.mdx`. The type now comes from the same extension lookup that Playwright uses. ([#3894](https://github.com/e2e-inc/e2e/pull/3894))

- Fix `locator.setInputFiles()` with a file from memory failing with `ACTION_FAILED` on Chromium when the page declares its own top-level `File` or `DataTransfer` class. The upload now uses the browser's own classes, as it does with Playwright. ([#3712](https://github.com/e2e-inc/e2e/pull/3712))

- Fix `locator.click()` and `locator.dblclick()` on Chromium pressing a button again and again, then failing with "it is disabled", when the page's own `pointerdown` handler disables the button for the press, such as a double-submit guard. The button is now pressed once and the action succeeds, as in Playwright. ([#4123](https://github.com/e2e-inc/e2e/pull/4123))

- Fix `click()`, `dblclick()`, and `secondaryTap()` on Chromium around overlays that a hover handler mounts. A card whose `mouseenter` handler shows a "Quick view" overlay one task later no longer fails with `ACTION_FAILED`, and a tooltip that appears as the pointer arrives no longer takes the press silently. The target is now checked when the first pointer event of the press reaches the page, and a press that would land on another element is held back and retried, as in Playwright. ([#3738](https://github.com/e2e-inc/e2e/pull/3738))

- Fix `click()`, `tap()`, `dblclick()`, and `secondaryTap()` on Chromium pressing another element when the pointer already rested on the point and the page moved a different element there after the actionability check, as a live list that re-sorts does. The element is now checked under the pointer right before the press, and the action locates it again when it moved. ([#3609](https://github.com/e2e-inc/e2e/pull/3609))

- Fix `click()` and `tap()` on Chromium failing with "another element (html) would receive the click" on a rotated or skewed element whose box centre lies outside the viewport while part of the element is visible. The action now aims at the middle of the element's visible quad, as Playwright does. ([#3593](https://github.com/e2e-inc/e2e/pull/3593))

- Fix `click()` and `hover()` on Chromium failing with "another element (html) would receive the click" on a rotated element that the edge of its iframe partly hides. They now act on the visible part of the element, as they already did in the top-level page and as Playwright does. ([#3857](https://github.com/e2e-inc/e2e/pull/3857))

- Fix `selectOption()` on Chromium scrolling a scrolled `<select multiple>` list to the new option, which changed what `toBeInViewport()` saw for the other options. The list now keeps its scroll position, as in Playwright. ([#4113](https://github.com/e2e-inc/e2e/pull/4113))

- Fix `locator.selectOption()` on Chromium checking visibility on the `<select>` a matched `<label>` names instead of on the label itself. A visible label of a hidden native `<select>` now selects the option, and a hidden label of a visible `<select>` waits, as in Playwright. ([#3917](https://github.com/e2e-inc/e2e/pull/3917))

- Fix `locator.selectOption()` on Chromium changing the `<select>` when the locator matches one of its `<option>` elements inside a wrapping `<label>`. It now fails with `ACTION_FAILED` ("Element is not a <select> element") as it does without the label, and as Playwright does. ([#3725](https://github.com/e2e-inc/e2e/pull/3725))

- Fix `locator.selectOption()` on Chromium failing at once with "Element is not a <select> element" on a disabled or hidden placeholder that stands in for the select while its options load. It now waits for the element to be visible and enabled within the action timeout, and selects from the `<select>` that replaces it, as Playwright does. ([#3727](https://github.com/e2e-inc/e2e/pull/3727))

- Fix `click()` and `hover()` on Chromium scrolling the page on a smooth-scrolling page when the element is hidden inside a scrollable list and sits in an `overflow: hidden` group, such as a grouped dropdown menu. They now scroll only the list when that shows the element, as Playwright does, so a menu that closes on page scroll stays open. ([#4065](https://github.com/e2e-inc/e2e/pull/4065))

- Fix Chromium `click()` and `hover()` on a target below the viewport also scrolling its smooth-scrolling list when the target already fits in the list. Only the page scrolls now, as in Playwright. ([#4084](https://github.com/e2e-inc/e2e/pull/4084))

- Fix `dragTo()` on Chromium dropping beside a target narrower than one pixel, such as a thin bar in a dense SVG chart, when the app moves the target's frame by less than half a pixel during the drag. The drop now lands on the target's current position, as in Playwright. ([#3734](https://github.com/e2e-inc/e2e/pull/3734))

- Fix `click()` and the other pointer actions on Chromium failing with `ACTION_FAILED` ("another element would receive the click") on SVG text whose box centre is empty space, such as a label drawn along a curve with `<textPath>`. The pointer now aims at a glyph of the text, as Playwright does. ([#3736](https://github.com/e2e-inc/e2e/pull/3736))

- Fix `tap()`, `doubleTap()`, `check()`, and `uncheck()` with `web({ touchscreen: true })` on Chromium pressing another element when the page moved it under the touch point, as a live list that re-sorts does. If another element would get the touch, the touch is held back and the action locates its element again. If the page moves another element there after the touch reached the element and before the click, the click is held back and the action fails with `ACTION_FAILED`, so on a list that re-sorts every few frames some taps fail instead of pressing the wrong element. ([#3690](https://github.com/e2e-inc/e2e/pull/3690))

- Fix `click()`, `tap()`, `hover()`, and other pointer actions on Chromium aiming at the centre of the bounding box of an element drawn under a perspective 3D transform, or of a rotated element partly outside the viewport. They now aim at the middle of the element's visible shape, as Playwright does, so they reach the same child. ([#3867](https://github.com/e2e-inc/e2e/pull/3867))

- On Chromium, `click()` on a fully visible element under a perspective 3D transform inside an iframe pressed the centre of its bounding box and hit a different child than Playwright. It now presses the middle of the drawn shape, as in the top-level page. ([#4031](https://github.com/e2e-inc/e2e/pull/4031))

- Fix `locator.pressSequentially()` and `screen.keyboard.type()` on Chromium refusing keys with "nothing that takes keystrokes has focus" when focus is on a typeahead widget whose `role` lists fallbacks (such as `role="combobox button"`), or on a `menuitemradio` or `menuitemcheckbox`. The keys now reach the widget, as in Playwright. ([#3726](https://github.com/e2e-inc/e2e/pull/3726))

- Fix `screen.waitForURL()` in Chromium missing a URL the tab shows only briefly, such as a page that calls `location.replace()` as it loads or a `pushState()` the app replaces in the same task. Every URL the tab moves to while the wait runs now counts. ([#3574](https://github.com/e2e-inc/e2e/pull/3574))

- Fix `screen.webMcp.callTool()` on Chromium running the tool without user activation, so a tool that calls `window.open()` or `requestFullscreen()` works as it does in Firefox. ([#3586](https://github.com/e2e-inc/e2e/pull/3586))

- Fix `click()` and other actions on Chromium scrolling the page before acting on a fully visible element inside an `overflow: hidden` container that has CSS `zoom`, a fractional size, a rotation, an `overflow-clip-margin`, or an inline display. Menus that close on scroll no longer close before the click, which matches Playwright. ([#3882](https://github.com/e2e-inc/e2e/pull/3882))

- Fix `check()`, `uncheck()`, and `tapAt()` failing when the action closes its own popup tab. ([#3065](https://github.com/e2e-inc/e2e/pull/3065))
  
  Native `check()` and `uncheck()` now succeed on Chromium and WebKit when the control reaches the wanted state, closing-popup checks fail with `ACTION_FAILED` on Firefox, `tapAt()` succeeds across all browsers when a click closes the tab, and Chromium fails actions whose tab closed before the first input went out.

- Fix `check()` and `uncheck()` on a native `<option>` with `aria-checked` failing with `ACTION_FAILED` ("Not a checkbox or radio button"). The option's implicit `option` role now counts, so the action clicks it and waits for `aria-checked` to change, as in Playwright. ([#3913](https://github.com/e2e-inc/e2e/pull/3913))

- Fix `check()` and `uncheck()` failing with `ACTION_FAILED` on a positional locator such as `first()` when the click removes the control. The removed control counts as done instead of the next match being judged in its place. ([#4552](https://github.com/e2e-inc/e2e/pull/4552))

- Fix `context.setNetwork('offline')` on Chromium leaving `SharedWorker` requests online. ([#4529](https://github.com/e2e-inc/e2e/pull/4529))

- Fix `context.cookies()` reporting `sameSite: 'Lax'` for cookies that have no `SameSite` attribute. It now leaves `sameSite` out for them, since Firefox and WebKit treat such cookies as `None`, not `Lax`. ([#4490](https://github.com/e2e-inc/e2e/pull/4490))

- Fix locator calls through `frameLocator()` into a crashed out-of-process iframe on Chromium waiting out their full timeout and then failing with a timeout or not-found error. Actions, reads, `count()`, and assertions in that frame now fail at once with `ENGINE_FAILURE` "the frame ... crashed" until the frame or the page loads a new document. ([#3684](https://github.com/e2e-inc/e2e/pull/3684))

- Fix calls on a Chromium tab whose renderer crashed waiting out their full timeout. Actions, reads, `screen.title()`, and `screen.evaluate()` in flight or started after the crash now fail at once with `ENGINE_FAILURE` "the page crashed", or `ACTION_FAILED` when the action's input already went out, until `screen.navigate()` or `screen.reload()` loads a new page. ([#3430](https://github.com/e2e-inc/e2e/pull/3430))

- Fix `screen.navigate()` and `screen.reload()` on Chromium failing with `ENGINE_FAILURE` "the page crashed" when they recover a tab whose renderer had crashed. The navigation now succeeds when the new page loads. ([#3429](https://github.com/e2e-inc/e2e/pull/3429))

- Fix downloads and other per-test temporary files staying in the temp directory when a worker process crashes or exits before the test ends. ([#4532](https://github.com/e2e-inc/e2e/pull/4532))

- Fix a tap, click, or key press sometimes failing with `ACTION_FAILED` when the page opens an `alert`, `confirm`, or `prompt` from a timer or a finished request just after the input, and the `context.onDialog` handler answers it after the step's timeout. The action now finishes once the dialog opens if the handler has not answered yet. ([#3369](https://github.com/e2e-inc/e2e/pull/3369))

- Fix `setInputFiles()` with a folder on Firefox, WebKit, and remote browsers failing with `ENGINE_FAILURE` when the folder holds a symlink to a missing file. The broken link is now skipped and the other files upload, as on local Chromium. ([#4609](https://github.com/e2e-inc/e2e/pull/4609))

- Fix `e2e doctor` and `e2e-web install` passing on Linux when the system glibc is too old to start Firefox. ([#4428](https://github.com/e2e-inc/e2e/pull/4428))
  
  Both now fail and name the glibc version the browser needs and the one you have. A run fails with `UNSUPPORTED_CAPABILITY` and the same message. `e2e-web install` also says when an installed browser still lacks system libraries.

- Fix `e2e doctor --headed` passing the `browser` check for local Chromium on Linux when there is no display server. It now fails and tells you to run headless or under `xvfb-run`, since `e2e run --headed` cannot start Chromium there. ([#4562](https://github.com/e2e-inc/e2e/pull/4562))

- Fix `setInputFiles` on Chromium blaming a page change when the clicked button opens a File System Access picker (`showOpenFilePicker()` or `showDirectoryPicker()`). It now fails with `ACTION_FAILED` and says the chooser belongs to no file input. ([#4573](https://github.com/e2e-inc/e2e/pull/4573))

- Fix `fill()` and `clear()` on an `<input>` or `<textarea>` inside a `contenteditable` element in Chromium and WebKit. They now change the field instead of typing into the surrounding editable text. ([#4473](https://github.com/e2e-inc/e2e/pull/4473))

- Fix `web({ browser: 'firefox' })` and `web({ browser: 'webkit' })` leaving the browser profile in `/tmp` when the test worker crashes or is interrupted during launch. ([#4511](https://github.com/e2e-inc/e2e/pull/4511))

- Fix `focus()` and `press()` on Chromium leaving focus on the page body for a focusable MathML element such as `<math tabindex="0">`, so its key handlers now get the keys as in Playwright. ([#3910](https://github.com/e2e-inc/e2e/pull/3910))

- Fix `toHaveScreenshot()` and `screen.screenshot()` capturing an iframe before its web fonts loaded. Chromium stored baselines with the iframe's text missing, and Firefox stored the iframe as solid black. ([#4515](https://github.com/e2e-inc/e2e/pull/4515))

- Fix `screen.navigate()`, `screen.reload()`, `screen.back()`, `screen.forward()`, and `screen.waitForURL()` in Chromium giving up up to 250 ms before their timeout. A page that loads, or a URL that matches, inside the timeout no longer fails the step. ([#3595](https://github.com/e2e-inc/e2e/pull/3595))

- Fix Playwright closing the browser on `SIGHUP` before tests and `launch()` callers can clean up. ([#3975](https://github.com/e2e-inc/e2e/pull/3975))

- Fix `filter({ has })` and `filter({ hasNot })` ignoring `<source>`, `<track>`, `<embed>`, `<style>`, and other elements the screen read skips when the inner selector starts from `:scope`. ([#4587](https://github.com/e2e-inc/e2e/pull/4587))

- Fix `check()`, `uncheck()`, `click()`, and other pointer actions on a node inside a hidden `<iframe>` acting at once. They now wait until the frame is shown, so a frame that sets up its controls before it shows them ends in the state the test asked for. ([#3837](https://github.com/e2e-inc/e2e/pull/3837))

- Fix saved Chromium sessions restoring a Date used twice in one IndexedDB record as two separate objects, which broke `Map` lookups keyed by that Date. ([#3497](https://github.com/e2e-inc/e2e/pull/3497))

- Fix `screen.keyboard.press`, `screen.mouse`, and agent key presses failing with `ACTION_FAILED` on Chromium when the input closes its own popup tab. They now succeed, like the same input sent through a locator. ([#4598](https://github.com/e2e-inc/e2e/pull/4598))

- Fix Chromium tests failing with `Fetch.fulfillRequest: Fetch domain is not enabled` when `context.storage.clear()` runs while a `context.route()` handler is still deciding a request. ([#4524](https://github.com/e2e-inc/e2e/pull/4524))

- Fix `screen.mouse` ignoring arguments it does not support. `down({ button: 'right' })` and `up({ button: 'right' })` pressed the primary button, and `move(x, y, { steps })` moved in one step. These calls now fail with `INVALID_ARGUMENT`, as do `move` and `wheel` calls without two finite numbers. ([#4548](https://github.com/e2e-inc/e2e/pull/4548))

- Fix `frameLocator` chains reporting a visible box for an element that an outer iframe clips. Every frame around the element now clips its box, so locators and agent observations agree on what is visible. ([#3179](https://github.com/e2e-inc/e2e/pull/3179))

- Fix Chromium taps, clicks, long presses, and `hover()` landing at the wrong point inside nested cross-site iframes during `--headed` runs on high-density displays and full-build headless runs with a non-default `deviceScaleFactor`. ([#3983](https://github.com/e2e-inc/e2e/pull/3983))
  
  Headed windows on high-density displays now look less sharp unless you set `deviceScaleFactor: 2`. You may need to update `toHaveScreenshot` baselines from headed runs or full-build headless runs where `deviceScaleFactor` is not 1, while default headless baselines stay unchanged.

- Fix `context.route()` and `context.setNetwork()` failing with `APP_NOT_OPEN` on Chromium when called right after a popup tab closes. They now apply to the tabs that are still open. ([#4503](https://github.com/e2e-inc/e2e/pull/4503))

- Fix `app.open()` failing with the timeout of an earlier `app.open()` that gave up while the first tab was still opening. The later call now opens the app on its own budget. ([#4611](https://github.com/e2e-inc/e2e/pull/4611))

- Normalize whitespace when matching string arguments in `getByPlaceholder` on `web()` targets, matching `getByLabel` and other engines. See [getByPlaceholder](https://e2e.com/docs/reference/screen#getbyplaceholder). ([#2730](https://github.com/e2e-inc/e2e/pull/2730))

- Fix `context.clock` in a tab the app opens with `window.open` on Firefox and WebKit. `performance.now()` in the tab now follows the clock, and on WebKit the tab's timers no longer stop after the first one fires, so `context.clock.runFor()` no longer times out. ([#4514](https://github.com/e2e-inc/e2e/pull/4514))

- Fix hosted browsers leaking when a `BrowserProvider` lease arrives after its request was cancelled or has an `id` but no usable `cdpEndpoint`: `release()` now gets a signal of its own with a 30 second budget, and the error names a lease it could not release. ([#3173](https://github.com/e2e-inc/e2e/pull/3173))
  
  A worker slot whose `acquire()` never answers no longer keeps the other slots' browsers leased after a failed or cancelled run: they are released at once, and `request.signal` now also aborts for the slots still waiting when another slot fails.
  
  `acquire()` failing with a `ConfigurationError` such as `INVALID_CONFIG` now keeps that code instead of `ENGINE_FAILURE`.

- Fix `web({ browser: provider })` in `worker` scope failing every remaining test of a worker slot once its browser dropped. A restarted worker that cannot connect to the browser leased at prepare now leases a replacement. ([#4520](https://github.com/e2e-inc/e2e/pull/4520))

- Fix `reconnectEndpoint` recovery carrying on with a tab that closed mid-reconnect: the original tab closing now fails the call, and a closed background tab is dropped. ([#3653](https://github.com/e2e-inc/e2e/pull/3653))

- Fix `e2e run` failing with "is not installed" when `E2E_BROWSERS_PATH` is a relative path and the run starts outside the project root. A relative `E2E_BROWSERS_PATH` now resolves against the project root in `e2e run`, `e2e doctor`, and the first-run download. ([#4502](https://github.com/e2e-inc/e2e/pull/4502))

- Fix `web({ browser: 'firefox' })` and `web({ browser: 'webkit' })` failing to open with `ENGINE_FAILURE` when `TMPDIR` is a relative path. ([#4507](https://github.com/e2e-inc/e2e/pull/4507))

- Include `colorScheme` and `reducedMotion` in the web engine's `replayProfile`, so targets with different media preferences do not share replay cache entries. ([#3997](https://github.com/e2e-inc/e2e/pull/3997))

- Fix `response.text()` dropping a UTF-8 byte order mark at the start of a response body. `text()` from `context.waitForResponse()`, `route.fetch()`, and tracked requests now keeps it as `\uFEFF`, as Playwright does, so `json()` fails on a JSON body that starts with one. ([#3812](https://github.com/e2e-inc/e2e/pull/3812))

- Fix `context.storage.clear()` and `context.storage.set()` after the local browser crashes: they now start a fresh browser like `app.open()` does, instead of failing and leaving every later `app.open()` in the test failing too. ([#4527](https://github.com/e2e-inc/e2e/pull/4527))

- Fix `context.storage.get()` dropping `localStorage` keys that share a name with a `Storage` member, such as `length` on Chromium or `key`, `clear`, and `length` on Firefox. ([#4500](https://github.com/e2e-inc/e2e/pull/4500))

- Fix `context.storage.get()` saving cookies that have no `SameSite` attribute as `SameSite=Lax`. A restored Firefox or WebKit session now sends those cookies on cross-site form posts again, as the original session did. ([#4486](https://github.com/e2e-inc/e2e/pull/4486))

- Fix `setInputFiles()` failing with `ACTION_FAILED` on Firefox and WebKit when a path is a symlink to a file. The file now uploads under the name of the link, as on Chromium. ([#4608](https://github.com/e2e-inc/e2e/pull/4608))

- Fix `web({ timezoneId })` with a miscased alias such as `'us/pacific'` failing every `app.open()` on Chromium with `Invalid timezone id`. Time zone names now match in any case, so `'europe/berlin'` and `'utc'` no longer fail with `INVALID_CONFIG`. ([#4481](https://github.com/e2e-inc/e2e/pull/4481))

- Fix the first `tap()` or `check()` after a touch `dragTo()` on `web({ browser: 'chromium', touchscreen: true })` sending no click on Linux. Chromium read the end of the drag as a fling and used the next tap to stop it. ([#4557](https://github.com/e2e-inc/e2e/pull/4557))

- Send `longPress()`, `dragTo()`, `swipe()`, `check()`, `uncheck()`, and file-chooser taps in `setInputFiles()` as touch input under `web({ touchscreen: true })`, along with `screen.swipe()` and the agent's long presses, drags, and scrolls. ([#3358](https://github.com/e2e-inc/e2e/pull/3358))
  
  A touch `swipe()` scrolls in drags of at most 0.65 of the element, as on a device, and a touch `dragTo()` starts no HTML drag and drop. See [touchscreen](https://e2e.com/docs/reference/web#touchscreen).

- Add `web({ touchscreen: true })` to emulate a touchscreen in Chromium. ([#2114](https://github.com/e2e-inc/e2e/pull/2114))
  
  It turns on touch only and doesn't emulate a phone's viewport, user agent, or scale factor. `tap()`, `doubleTap()`, `screen.tapAt()`, and `screen.doubleTapAt()` send touch taps, while `click()`, `dblclick()`, `hover()`, `secondaryTap()`, and `screen.mouse` stay mouse input. Firefox and WebKit fail at config load with `UNSUPPORTED_CAPABILITY`.
  
  ```ts
  export default defineConfig({
    targets: [{ name: 'web', engine: web({ touchscreen: true, app: { url: 'http://localhost:3000' } }) }],
  });
  ```
  
  See [touchscreen](https://e2e.com/docs/reference/web#touchscreen).

- Add `context.trackRequests()` to record matching page requests from every tab without intercepting them, and a `{ times }` option on `context.route()` to answer only the first matching requests. ([#2895](https://github.com/e2e-inc/e2e/pull/2895))
  
  ```ts
  const orders = await context.trackRequests({ method: 'POST', url: '**/api/orders' });
  await screen.getByRole('button', 'Place order').tap();
  
  const created = await orders.waitFor();
  expect(created.response?.status).toBe(201);
  expect(await created.response!.json()).toMatchObject({ status: 'created' });
  await expect.poll(() => orders.count).toBe(1);
  
  await context.route('**/api/retry', (route) => route.fulfill({ status: 503 }), { times: 2 });
  ```
  
  See [trackRequests](https://e2e.com/docs/reference/web#trackrequests) and [route](https://e2e.com/docs/reference/web#route).

- Fix `context.trackRequests()` marking a `navigator.sendBeacon()` request as failed with `net::ERR_ABORTED` when the page navigates before the server answers. The beacon now settles with the server's response. On Chromium its response body is not available. ([#4513](https://github.com/e2e-inc/e2e/pull/4513))

- Fix `boundingBox()`, `tap({ position })`, `click({ position })`, and `locator.screenshot()` coordinates inside moved or scaled iframes. ([#3064](https://github.com/e2e-inc/e2e/pull/3064))
  
  In rotated, mirrored, or otherwise unsupported iframes, `boundingBox()` now returns `null` and positioned actions and `locator.screenshot()` fail with `LOCATOR_NOT_FOUND` instead of using wrong coordinates. See [`frameLocator`](https://e2e.com/docs/reference/web#framelocator).

- Fix `locator.pressSequentially()` failing with "nothing that takes keystrokes has focus" when focus is on a button, a link, or a range, checkbox, or color input. This also happened with `delay` when a typed key moved focus to a button, such as a command menu. The keys now reach the focused control, as in Playwright. ([#3789](https://github.com/e2e-inc/e2e/pull/3789))

- Fix `navigate()`, `reload()`, `back()`, and link clicks failing with `APP_NOT_OPEN` on a page with an unsaved-changes guard when no `context.onDialog` handler is registered. ([#3677](https://github.com/e2e-inc/e2e/pull/3677))
  
  An unhandled `beforeunload` dialog is now accepted and the page leaves, as in Playwright. Register `context.onDialog('dismiss')` to stay on the page.

- Fix losing the video of a run stopped with Ctrl+C in the terminal. The interrupted test now keeps its video instead of failing cleanup with `video segment video.webm could not be finalized`. ([#4568](https://github.com/e2e-inc/e2e/pull/4568))

- Fix web videos zooming in on the first and last second when `deviceScaleFactor` is above 1 and `screencast.size` is larger than the viewport, in browsers that e2e launches. Every frame now has the same scale. ([#4496](https://github.com/e2e-inc/e2e/pull/4496))

- Fix Chromium videos coming out narrower than the viewport, with a gray bar along the bottom, when the page shows a scrollbar in a headed or connected browser. Without `screencast.size`, videos now match the full viewport size. ([#4551](https://github.com/e2e-inc/e2e/pull/4551))

- Fix `context.waitForResponse` and `context.waitForRequest` timing out earlier than their configured timeout by applying the wait margin twice. ([#3126](https://github.com/e2e-inc/e2e/pull/3126))

- Fix a pending `context.waitForResponse()` or `context.waitForRequest()` timing out with `ACTION_FAILED` when `context.storage.clear()` or `context.storage.set()` runs before the request. The wait now sees requests from the new browser context, as it does across `app.open({ restart: true })`. ([#4543](https://github.com/e2e-inc/e2e/pull/4543))

- Fix `scrollIntoView` and element screenshot timeout messages printing fractional milliseconds (`Timeout 1622.4099999999999ms exceeded`) instead of whole milliseconds. ([#2906](https://github.com/e2e-inc/e2e/pull/2906))

- Update Firefox and WebKit to `e2e-browser` v0.5.8. WebKit locators now work when a page replaces built-ins like `Map`, Linux uploads preserve `File.lastModified`, and `e2e doctor` reports blocked WebKit sandboxes. ([#4280](https://github.com/e2e-inc/e2e/pull/4280))

- Fix screen queries and `screen.tree()` on WebKit missing elements in a closed shadow root that a page attaches after `document.open()`, or that a `window.open()` popup attaches. ([#4625](https://github.com/e2e-inc/e2e/pull/4625))

- Fix `screen.screenshot()` on WebKit timing out while an image or frame on the page never finishes loading. The screenshot still waits for the web fonts that are loading. ([#4578](https://github.com/e2e-inc/e2e/pull/4578))

- Fix `fill()` and `clear()` on a `contenteditable` element inside a shadow root in WebKit. The text stayed the same, and the action still succeeded. ([#4612](https://github.com/e2e-inc/e2e/pull/4612))

- Fix `context.storage.get()` on WebKit failing with `storage read failed` when a service worker controls an open page and the context also holds storage for an origin with no open tab. ([#4501](https://github.com/e2e-inc/e2e/pull/4501))

- Fix `tap()`, `click()`, and other pointer actions on an element inside a CSS-zoomed iframe in WebKit. They failed with `ACTION_FAILED` on an element nothing covered, and pressed an overlay that covered the element. The check now looks at the point the pointer lands on. ([#4630](https://github.com/e2e-inc/e2e/pull/4630))

- Fix `screen.webMcp.listTools()` and `screen.webMcp.callTool()` on Chromium seeing tools that only a frame inside the page registered. Both now cover only the tab's main frame, as documented, and calling a frame's tool fails with `ACTION_FAILED`. ([#3830](https://github.com/e2e-inc/e2e/pull/3830))

- Retry `screen.webMcp.listTools()` when the page navigates during a listing. This also applies to the listing before `screen.webMcp.callTool()`. If the step times out, it fails with `ACTION_FAILED`. A call already in progress still fails with `ACTION_FAILED` because the tool may have run. ([#2669](https://github.com/e2e-inc/e2e/pull/2669))

- Fix `filter({ has })` and `or()` mixing a held screen and the active screen when combining `screen.locator()` with another locator. See [context](https://e2e.com/docs/reference/context). ([#2785](https://github.com/e2e-inc/e2e/pull/2785))

- Fix `getByLabel()` and `getByRole()` with a `name` missing elements on a page served as `application/xhtml+xml` when a label wraps a `<select>` or `<textarea>`, or a name contains a `<br>`. They now match as on an HTML page. ([#4586](https://github.com/e2e-inc/e2e/pull/4586))

- Fix `isVisible()`, `toBeVisible()`, and `{ visible: true }` reading a checkbox or radio with no size as visible when a visible label wraps it (as in Element Plus). It now reads hidden, as Playwright reads it. `getByRole()` still finds it, `check()` still clicks it through its label, and the agent still sees it. ([#3743](https://github.com/e2e-inc/e2e/pull/3743))

- Fix `getByRole()` and `toHaveAccessibleName()` adding `aria-hidden` text to a name when the `aria-labelledby` target or `<label>` sits in a zero-size box. A shown label such as an absolutely positioned menu anchor with `width: 0; height: 0` now gives "Permissions", not "Permissions ⚙", as in Playwright. ([#3703](https://github.com/e2e-inc/e2e/pull/3703))

- Updated dependencies:
  - @e2e-dev/dom@0.0.1

## 0.17.2

### Patch Changes

- [#2549](https://github.com/e2e-inc/e2e/pull/2549) [`614bb3d`](https://github.com/e2e-inc/e2e/commit/614bb3d73677c199fa6fd66e10f60f34eb1da377) Thanks [@Toraastrta](https://github.com/Toraastrta)! - The web engine no longer reads a `<noscript>` element's content into a name or label text. With scripts on, that content is raw markup the page never shows, so a link wrapping a lazy-loaded image read as `<img src="shoe.jpg" alt="Running shoe">Running shoe`: `getByRole('link', { name: 'Running shoe' })` found it and `toHaveAccessibleName('Running shoe')` then failed, and `getByLabel` missed a label holding a `<noscript>`. Names now match Chrome's accessibility tree and Playwright's `getByRole` and `getByLabel`.

## 0.17.1

### Patch Changes

- [#2256](https://github.com/e2e-inc/e2e/pull/2256) [`ed57c2b`](https://github.com/e2e-inc/e2e/commit/ed57c2bd98e138eefee23c41cd87997f4f68da9a) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `browser.clock` controls time in the attempt's pages, as Playwright's `page.clock` does: `install({ time })`, `pauseAt`, `resume`, `runFor`, `fastForward`, `setFixedTime`, and `setSystemTime`, with Playwright's arguments, over `Date`, `performance`, timers, and `requestAnimationFrame` in every tab and frame. The clock survives navigation, `app.restart()`, and `app.clearState()`; a CDP recovery after a test used it fails the attempt with `ENGINE_FAILURE`, since the reconnected browser cannot restore it. Only the page's time moves: the test's timeouts and `expect` polling keep real time. A scroll or swipe no longer waits on the page's own animation frame, so it does not hang while a page's clock is paused. An argument Playwright would misread or refuse is `INVALID_ARGUMENT`, and a page timer that throws while the clock runs it is `EVALUATE_FAILED`. [Clock](https://e2e.com/docs/reference/web#clock)

- [#2251](https://github.com/e2e-inc/e2e/pull/2251) [`a118c36`](https://github.com/e2e-inc/e2e/commit/a118c36ea51e8942510eb2f1927b0a77cdf0f34c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.name` and `browser.version` tell a test which browser it runs in. `name` is `'chromium'`, `'firefox'`, or `'webkit'`, and always `'chromium'` for a browser attached over CDP, and `version` is the version the running browser reports, for a hosted or attached browser too. Skip a test on one browser with `test.skip(browser.name === 'firefox', 'reason')` in its body. [name, version](https://e2e.com/docs/reference/web#name-version)

- [#2254](https://github.com/e2e-inc/e2e/pull/2254) [`a9bea74`](https://github.com/e2e-inc/e2e/commit/a9bea74b31039c0ffc0469fa4c4bdaef538798af) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `browser.waitForRequest` and predicate support for `browser.waitForResponse` and `browser.waitForRequest`. Both accept a URL glob, a `RegExp`, `{ method, url }`, or a sync or async predicate, and refuse options other than `timeout`. `waitForResponse` now returns a `PageResponse`, extending `WebResponse` with `request: WebRequest`, and `waitForRequest` returns `WebRequest`, the same type as `route.request`.

- [#2379](https://github.com/e2e-inc/e2e/pull/2379) [`d44c527`](https://github.com/e2e-inc/e2e/commit/d44c527f1cdbc118e5c06d50a60fbb7bf137641a) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Match raw URL glob apostrophes, backticks, double quotes, angle brackets, carets, and escaped braces against the browser's percent encoding in the corresponding URL component.

- [#2255](https://github.com/e2e-inc/e2e/pull/2255) [`d4086b5`](https://github.com/e2e-inc/e2e/commit/d4086b54930c4ea00d14a799556384989bd1173d) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `screen.scrollTo(edge)` and `locator.scrollTo(edge)`, which scroll the page or a list to its `'top'`, `'bottom'`, `'left'`, or `'right'` edge, as far as it goes. On the web the screen scrolls the page, or the pane under the viewport's center when the page does not scroll; a locator scrolls its node or the nearest ancestor that scrolls. A device drags until a drag moves nothing. The engine contract gains the `scrollTo` action kind, outside SPI v1, which the web and mobile engines declare, so both now need `@e2e-dev/core` and `e2e` 0.25.1 or newer; the desktop engine does not declare it, so `scrollTo` there fails with `UNSUPPORTED_CAPABILITY`.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - Read a screenshot's size with `readPngSize` from `@e2e-dev/core/engine` in place of a copy of their own; both now need `@e2e-dev/core` and `e2e` 0.25.1.

- [#2283](https://github.com/e2e-inc/e2e/pull/2283) [`5c1839c`](https://github.com/e2e-inc/e2e/commit/5c1839c70772ecfd4c917cd5080e52a2c2e1b9b7) Thanks [@JaynouOliver](https://github.com/JaynouOliver)! - `press` with a single character that is not on a US keyboard (`é`, `ß`, `€`, `中`, an emoji) presses it in Chromium instead of failing with `ENGINE_FAILURE: Unknown key`. The page gets `keydown`, `input`, and `keyup` as for any key, and modifiers work (`Control+é`). In Firefox and WebKit it fails as `UNSUPPORTED_CAPABILITY` before any key is sent, where it used to leave the modifier held.

## 0.17.0

### Minor Changes

- [#1621](https://github.com/e2e-inc/e2e/pull/1621) [`a06b931`](https://github.com/e2e-inc/e2e/commit/a06b931b8d51b693760f9db34781192eb676e603) Thanks [@Varshith-Kali](https://github.com/Varshith-Kali)! - **Release:** Chromium launches with its OS sandbox on by default on macOS and Windows, which helps contain a renderer exploit on a page the agent reaches. `web({ chromiumSandbox })` turns it on for Linux, where it stays off by default, or off elsewhere.

- [#2217](https://github.com/e2e-inc/e2e/pull/2217) [`e36bdd2`](https://github.com/e2e-inc/e2e/commit/e36bdd28a32e8e8a05c3610ae7da289b9ae12eb0) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - **Breaking:** `browser.route`, `unroute`, and `waitForResponse` now read a string pattern as a Playwright URL glob, so some existing patterns match different requests. `?` is literal instead of one character, `{a,b}` matches either instead of the literal text, `''` matches every URL (so `route('')` intercepts every request), a relative pattern such as `'/api/orders'` resolves against the app URL instead of never matching, and a pattern ending in `**` right after the host, such as `route('http://x.test**')`, matches only URLs that end in `/`. A pattern is normalized like a URL, so `'http://x.test'` matches `http://x.test/`, its scheme and host match in any case, and `/a/../b` reads as `/b`. A `**/` segment may match none, so `'**/a/**/b'` matches `/a/b`, and an unbalanced `{` or `}` is `INVALID_ARGUMENT`. Escape a literal `{`, `}`, or `*` with `\`, or pass a `RegExp`.
  
  `browser.waitForURL` takes the same URL globs, such as `'**/checkout'`, as Playwright's does. A string with no `*`, `{`, `}`, or `\` is still an exact match, but `waitForURL('')` now matches any URL instead of the app URL, and `{`, `}`, and `\` are glob syntax. `expect(browser).toHaveURL` keeps comparing a string exactly, as Playwright's does.

### Patch Changes

- [#1918](https://github.com/e2e-inc/e2e/pull/1918) [`9081e14`](https://github.com/e2e-inc/e2e/commit/9081e144de98799467010a43d13c91313d9abf75) Thanks [@imranbarbhuiya](https://github.com/imranbarbhuiya)! - Accept `app.permissions: 'all'` to grant every permission the target's engine can grant before each fresh launch: on Android every runtime permission the app declares, on an iOS simulator every privacy service its runtime can set, with location `always` (the simulator refuses notifications, so accept that prompt with `device.alert('accept')`), and on the web every permission the browser grants. `device.openApp(app, { relaunch: true, permissions: 'all' })` does the same for one launch.
  
  An engine opts in with `grantsAllPermissions: true` and receives `EngineAppInfo.allPermissions: true`, so `EngineAppInfo.permissions` stays a map of names. For an engine that does not declare it, including a `@e2e-dev/web` or `@e2e-dev/mobile` released before this change, config load refuses `'all'` with `INVALID_CONFIG`.

- [#2250](https://github.com/e2e-inc/e2e/pull/2250) [`a47a956`](https://github.com/e2e-inc/e2e/commit/a47a95604b6bb49c5c3c1e839b15d0c64295f9d8) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.cookies(urls)` takes one URL or a list and returns only the cookies a request to them would carry, matched by domain, path, and `Secure`. A relative URL resolves against the base URL. Without an argument it still returns every cookie.

- [#2245](https://github.com/e2e-inc/e2e/pull/2245) [`860f9e5`](https://github.com/e2e-inc/e2e/commit/860f9e5c18f73fd54dc44ad25ed3ee2370bb3fba) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.setNetwork('offline')` takes the browser offline for the rest of the test, and `browser.setNetwork('online')` brings it back. It covers every tab and the page's service workers on Chromium, Firefox, and WebKit, so a page its service worker cached still loads, which a route that aborts every request cannot show. A navigation that fails while the browser is offline is `ACTION_FAILED`. Every attempt starts online. [setNetwork](https://e2e.com/docs/reference/web#setnetwork)

- [#1899](https://github.com/e2e-inc/e2e/pull/1899) [`fd488ca`](https://github.com/e2e-inc/e2e/commit/fd488ca022b83088539c4dec39915c1ed507c7d5) Thanks [@forever8896](https://github.com/forever8896)! - `browser.webmcp.tools()` lists the tools a page registers through WebMCP (`document.modelContext`) and `browser.webmcp.callTool(name, input)` calls one, from test code with no model involved. `web({ webmcp: true })` launches Chromium or Firefox with WebMCP on; it is `INVALID_CONFIG` with `connect`, a browser provider, or WebKit. On a page without WebMCP, in a browser e2e launched or one it attaches to, both calls fail with `UNSUPPORTED_CAPABILITY` and say how to turn it on. A call to a tool the page does not register, one that throws, or one that navigates the page or runs out of time before it answers is `ACTION_FAILED`. [WebMCP](https://e2e.com/docs/reference/web#webmcp)

- [#2007](https://github.com/e2e-inc/e2e/pull/2007) [`f8aa313`](https://github.com/e2e-inc/e2e/commit/f8aa3131cb6cc70e7a8037489fcefa5ae6c25715) Thanks [@michal-e2e](https://github.com/michal-e2e)! - `toBeVisible()` and `isVisible()` now read an element as hidden when a closed `<details>` folds it away across a shadow boundary: an element in a shadow tree under a closed `<details>`, and an element slotted into a closed `<details>` inside an open shadow root or a closed one created with `attachShadow()`. Before, `toBeVisible()` passed on such an element although the page did not show it, and the agent's tree listed the slotted ones. A `display: contents` element whose own text is its content still reads visible there, as Playwright reads it. An element slotted into a closed shadow root created with `attachShadow()` under `content-visibility: hidden` now reads hidden as well, as it already did for an open root. A closed `<details>` body that the page's CSS shows through `::details-content` now reads visible, and so does content under `content-visibility: hidden` set on an element whose box skips nothing (`display: contents`, an inline element, a table, a table row, ruby); both read hidden before. Content under `content-visibility: hidden` on an inline `<svg>`, `<button>`, or `<fieldset>` still reads hidden, since each makes a box of its own.

- [#2145](https://github.com/e2e-inc/e2e/pull/2145) [`48aa58b`](https://github.com/e2e-inc/e2e/commit/48aa58baa7cd0b3f39a60888f3210a04c1bcc769) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `e2e doctor` now fails the `browser` check on Linux when the installed chromium or firefox cannot resolve its system libraries, instead of reporting a run can start. The message names the missing libraries and the fix, `npx @e2e-dev/web install <name> --with-deps` (pnpm: `pnpm exec e2e-web install <name> --with-deps`), and a launch that fails for the same reason says the same ahead of its own error.

- [#1976](https://github.com/e2e-inc/e2e/pull/1976) [`8eb3cc2`](https://github.com/e2e-inc/e2e/commit/8eb3cc27eabaf663a35c9930b861c851e0fbff81) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A config that infers `web()` or `mobile()` type-checks again under pnpm with `declaration: true`. It failed with TS2883 since e2e 0.24.0. The factories now return `WebEngine` and `MobileEngine`, exported from each package.

- [#2219](https://github.com/e2e-inc/e2e/pull/2219) [`c8df611`](https://github.com/e2e-inc/e2e/commit/c8df6115122c2f62ee8b3adc784f206b849edcad) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `expect(locator).toBeEmpty()`, which waits for a node the engine reports empty. The web engine follows Playwright: an `input` or `textarea` is empty when its value is `''`, and any other element when its trimmed text content is, hidden text included. The mobile engine reads a text field by its value and any other node by the text and values in its subtree; on iOS, a field Flutter or Compose Multiplatform draws reads as a plain view, so its placeholder counts. Engines report the new `empty` node state on located nodes only, so agent observations are unchanged. The desktop engine and engine releases from before this one report no such state, so `toBeEmpty` fails there either way. On a secure field it is `POLICY_DENIED`.

- [#2147](https://github.com/e2e-inc/e2e/pull/2147) [`1501cf1`](https://github.com/e2e-inc/e2e/commit/1501cf114344a97cdee8454b775eddc48672ce23) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `app.url` takes a `file:` URL: one file on this machine, which a browser the engine launches opens with no server, such as `pathToFileURL('dist/index.html').href`. A host or a directory is `INVALID_APP_URL`. On such a target, `app.open`, `browser.goto`, and the agent's `navigate` take a `file:` URL only for a file in that file's directory or below it, with symbolic links resolved; a file outside it and any directory stay `POLICY_DENIED`, and so does every `file:` URL on a target whose app is not a file. When a link or a script in the page takes the browser outside that directory, no agent step, trace, or failure report is given the screen there, and the agent is sent no screenshot of a file app at all: `agent.assert` with `vision: true` judges from the tree, `vision: 'only'` is `POLICY_DENIED`, and neither `agent.assert` nor a failure keeps a screenshot. A `video` you turn on still records wherever the browser goes. A file has no site, origin, or readiness poll: frames that load another document stay out of observations, `environment` defaults to `'test'`, an `app.command` beside it needs `app.readyUrl`, and a `web()` target with a browser provider, `connect`, `headers`, or `basicAuth` refuses it. An engine opens a file app only when it declares `fileApps: true` on `@e2e-dev/core/engine`, which `web()` does; for any other engine a file `app.url` fails at config load, and `validateApp` is told with `fileApp: true`. `mobile()` and `desktop()` do not declare it.

- [#2175](https://github.com/e2e-inc/e2e/pull/2175) [`6ad8924`](https://github.com/e2e-inc/e2e/commit/6ad89248445f03b66038b7f0d299a3a002e73f99) Thanks [@satya164](https://github.com/satya164)! - An engine fixture is now `undefined` on a target whose engine doesn't have it, so a test with `device` can be run on web. Before, the run failed with `COLLECTION_ERROR`. The fixtures of every target are typed with the config's type as the third type argument: `test.extend<{}, {}, typeof config>()`, with `as const satisfies E2EConfig` on the config object. With `platforms` on a test, its fixtures are typed for the targets that run it.

- [#1883](https://github.com/e2e-inc/e2e/pull/1883) [`c330373`](https://github.com/e2e-inc/e2e/commit/c3303731eb79384d2e071a8d41bc68fcab3d75b6) Thanks [@WellDunDun](https://github.com/WellDunDun)! - Accept in-memory file payloads in `locator.setInputFiles({ name, mimeType, buffer })`, including payload arrays.

- [#2008](https://github.com/e2e-inc/e2e/pull/2008) [`5b61f22`](https://github.com/e2e-inc/e2e/commit/5b61f221aa69d6bf0b3dad0ea270fc85e5098475) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Without a `session` option, two `mobile()` hosts from `launch()`, or a host and the test's own device, no longer drive one simulator under the same agent-device session. Each host hands its engine a random token as `hostId` in `prepare`, `init`, and `finish`, and the mobile engine names the host's session `e2e-<target>-<token>-<slot>`. `@e2e-dev/mobile` now needs `@e2e-dev/core` 0.24.1 or newer, the first release that sends `hostId`. A host that finds no free device now fails instead of sharing one. A host that ends without `close()` (`process.exit()`, a kill), or whose session fails to close, leaves its device held until you run `agent-device close --session <name>`; closing the host now fails with an error that names the session when the close fails. A host's artifact folders under `artifactsDir` are now named `core/host-<token>-<attempt id>`, so an engine platform that is a secret's value no longer reaches a path on disk.

- [#1919](https://github.com/e2e-inc/e2e/pull/1919) [`e88153b`](https://github.com/e2e-inc/e2e/commit/e88153b2f3b4f6f6b00352dca3960bfe0967975b) Thanks [@WellDunDun](https://github.com/WellDunDun)! - Add `locator.blur()` to remove focus from a web element.

- [#2014](https://github.com/e2e-inc/e2e/pull/2014) [`7a8e546`](https://github.com/e2e-inc/e2e/commit/7a8e546e26a0c08fb0f52f237798c806dd5a611f) Thanks [@samanyudas](https://github.com/samanyudas)! - On iOS and Android, when a secure field on screen has no bounds to mask, `toHaveScreenshot` now fails at once with `POLICY_DENIED` instead of after its timeout, `app.screenshot()` fails with `POLICY_DENIED` instead of `ENGINE_FAILURE`, and an agent step reports `MASKING_UNPROVEN` for its screenshot.

- [#2139](https://github.com/e2e-inc/e2e/pull/2139) [`bf81c8a`](https://github.com/e2e-inc/e2e/commit/bf81c8ab8efdc096ea958c9a29c84d56468433f6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The npm `homepage` of `e2e` is now https://e2e.com, and `@e2e-dev/core`, `@e2e-dev/web`, and `@e2e-dev/mobile` point at their docs pages on e2e.com. They pointed at the GitHub README, so `npm view e2e` showed no link to the site or the docs.

- [#1962](https://github.com/e2e-inc/e2e/pull/1962) [`07575c9`](https://github.com/e2e-inc/e2e/commit/07575c996a4faed5e9be9df0061da59c6e2d65df) Thanks [@bardrop](https://github.com/bardrop)! - Report a `readonly` node state where a node can be read-only. The web engine follows Playwright's rules for native controls and `aria-readonly`, using e2e's roles and the disabled state reported by `toBeEnabled()`; the mobile engine reports it on an Android text field or combobox, where the platform says whether the field takes text. iOS reports no such fact, so an iOS field has no state.
  
  The web and mobile engines now need `@e2e-dev/core` and `e2e` 0.25.0 or later, since they emit a contract field that is new in 0.25.0. `toBeEditable` needs the engine releases that ship with this change: an older engine reports no read-only state. Agent observations and the MCP catalog now show `[readonly]` on such nodes, so the model can see a field it can't type into.

- [#2149](https://github.com/e2e-inc/e2e/pull/2149) [`7838198`](https://github.com/e2e-inc/e2e/commit/7838198caf77703bfa34d951cde2ed70a0d092d3) Thanks [@michal-e2e](https://github.com/michal-e2e)! - **Breaking:** Tests get a built-in `request` fixture for HTTP calls. `await request.post('/api/orders', { json: { sku: 'A1' } })` sends a request to a path on the app URL or to an absolute URL, shows in the report as a step, and stops at its `timeout` or the action timeout. It returns a `WebResponse`, the type `browser.waitForResponse` and `route.fetch()` return, which `@e2e-dev/core` and `e2e` now export too. It does not send the browser's cookies. A project fixture already named `request` now extends the built-in one, and one declared with its own type through `test.extend<{ request: ... }>({ request: ... })` no longer compiles, so rename it. An engine can no longer contribute a fixture named `request`.

- [#2002](https://github.com/e2e-inc/e2e/pull/2002) [`71a2b79`](https://github.com/e2e-inc/e2e/commit/71a2b795343549867e98ac15581bf55d9e0cdf6d) Thanks [@imranbarbhuiya](https://github.com/imranbarbhuiya)! - Add `e2e run --device <name>` to run the selected mobile target on another simulator, emulator, or phone for one run, by name or id, over its `device` option: `e2e run --target ios --device 'iPad Pro 13-inch (M5)'`. With several mobile targets selected, pick one with `--target`. A `web()` target, or a target whose devices a provider leases, refuses the flag. An engine opts in with `selectsDevice: true` and reads the name from `EnginePrepareInfo.device`.

- [#2159](https://github.com/e2e-inc/e2e/pull/2159) [`4378e24`](https://github.com/e2e-inc/e2e/commit/4378e24771e9fdf30d155c8af1f4b8435c9e8404) Thanks [@kunalgoesbyken](https://github.com/kunalgoesbyken)! - `browser.setCookies` checks each cookie against the `Cookie` type before the browser sees it, and refuses one it does not allow with `INVALID_ARGUMENT` naming the field.

- [#2243](https://github.com/e2e-inc/e2e/pull/2243) [`42207c7`](https://github.com/e2e-inc/e2e/commit/42207c79ec7a927077d0995653aab1a18bf61ab5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `surfaceOf(web())` with a handle no target runs on now says so, instead of `no attempt is running`.

- [#1979](https://github.com/e2e-inc/e2e/pull/1979) [`012dd22`](https://github.com/e2e-inc/e2e/commit/012dd22ae9047b04c6f1a9e78862830887eb6953) Thanks [@przytrzask](https://github.com/przytrzask)! - Add `count` to `locator.tap()` and `click()`: `tap({ count: 3 })` taps three times in a row. In a browser the clicks arrive as one multi-click, so a triple click selects a paragraph; on a device they are `count` presses at the `doubleTap` cadence, at most 200. `count: 2` is the same action as `doubleTap()`. Three or more go through the new `multiTap` engine action, which the browser and mobile engines declare; an engine without it fails with `UNSUPPORTED_CAPABILITY`.

- [#2242](https://github.com/e2e-inc/e2e/pull/2242) [`ee915ed`](https://github.com/e2e-inc/e2e/commit/ee915eda45bdbaa052c2c5dd49eb6d639b2e650f) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `expect(locator).toHaveValue` reads a `slider`, `spinbutton`, `progressbar`, `meter`, or `scrollbar` that is not a native form control or an editor: its `aria-valuetext`, else its `aria-valuenow`, else the clamped value of a native `<progress>` or `<meter>` with a `value` attribute. A `slider` or `spinbutton` with none reads `''`, as before, and any other widget with none, such as an indeterminate `<progress>`, is refused. `locator.inputValue()` reads the same value. Form controls read as before.

- [#2011](https://github.com/e2e-inc/e2e/pull/2011) [`94fd9a6`](https://github.com/e2e-inc/e2e/commit/94fd9a6bd13e138ae3278fe189241a9979c412be) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `expect(locator).toBeInViewport({ ratio })`, which waits for part of the
  match, or that share of its box, to be inside the viewport without scrolling.
  No match counts as outside, so `.not` accepts zero matches. The web engine
  measures with the page's `IntersectionObserver`, matching Playwright, so
  scrolling and `overflow` ancestors and frames clip the box. The mobile engine
  reports only whether the node is on screen, because a device reports bounds
  already clipped, so `ratio > 0` there fails with `UNSUPPORTED_CAPABILITY`
  once the node is on screen.
  Engines implement the optional `viewportIntersection` method for the new
  `viewport-intersection` capability.

- [#2037](https://github.com/e2e-inc/e2e/pull/2037) [`8511273`](https://github.com/e2e-inc/e2e/commit/851127396c3c1b82a4599877c3c0ef8b4fdcf554) Thanks [@kunalgoesbyken](https://github.com/kunalgoesbyken)! - `web()` now throws `INVALID_CONFIG` at config load for a `browser` that is not `'chromium'`, `'firefox'`, `'webkit'`, or a provider, and for a `viewport` that is not `null` or `{ width, height }` in whole pixels, each at least 1. Before, any other browser name (`'Firefox'`, `'chrome'`) ran Chromium, and a malformed viewport failed every test with `ENGINE_FAILURE`.

- [#2135](https://github.com/e2e-inc/e2e/pull/2135) [`13b56e9`](https://github.com/e2e-inc/e2e/commit/13b56e98b0168454dac85834f7c4a78b41379c95) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web({ deviceScaleFactor })` sets the device pixels per CSS pixel on every attempt's page, as `window.devicePixelRatio` reads it. At 2, every saved screenshot (`app.screenshot()`, a failure's, an `agent.assert`'s) is twice the viewport's size on each side. The factor does not change the image the model reads or the one `toHaveScreenshot` compares. It needs a viewport size, and a persistent context (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`) refuses it.

- [#2121](https://github.com/e2e-inc/e2e/pull/2121) [`0007636`](https://github.com/e2e-inc/e2e/commit/0007636f0b83faaf1d528fe3dea6a212087d242e) Thanks [@DeryFerd](https://github.com/DeryFerd)! - A selector the engine cannot parse is now `INVALID_LOCATOR` (category `test`, exit 1) instead of `ENGINE_FAILURE` (infrastructure, exit 3), through a locate, an action, `count()`, or `expect(...)`. Playwright parses a selector lazily inside the call that first uses it, so a malformed CSS selector, a stray `>>`, a bad `xpath=`, a `text=/.../` with an unterminated group, or an unknown engine name used to read as an engine fault and tell an agent to retry an infrastructure failure. The check runs before the stale and unactionable branches, so a selector whose text happens to contain "not found" or "not editable" is still a test-code mistake, and the raw Playwright error stays attached as the cause unless the action fills a secret. The message keeps Playwright's parse line, which names the offending selector.

- [#1957](https://github.com/e2e-inc/e2e/pull/1957) [`24e73a2`](https://github.com/e2e-inc/e2e/commit/24e73a20968375757f5e70e488c286d69bc73b50) Thanks [@JaynouOliver](https://github.com/JaynouOliver)! - Implicit rows, cells, and list items under a non-conflicted `role="presentation"` or `role="none"` table or list now inherit that presentational role in the tree, matching Chrome and Playwright; explicit child roles remain unchanged.

- [#1924](https://github.com/e2e-inc/e2e/pull/1924) [`003c18a`](https://github.com/e2e-inc/e2e/commit/003c18a4ee57be2a6a280dcc3047f5f3ff3fdf64) Thanks [@ijaidev](https://github.com/ijaidev)! - `browser.route`, `browser.unroute`, and `browser.waitForResponse` accept a
  `{ method, url }` `RouteMatcher` pattern. The method is case-insensitive,
  `url` keeps the string or `RegExp` grammar, and a route narrowed to another
  method steps aside for the routes registered before it. `unroute` removes the
  routes registered with the same pattern, method included.

- [#2039](https://github.com/e2e-inc/e2e/pull/2039) [`6fdb1c2`](https://github.com/e2e-inc/e2e/commit/6fdb1c278a0f5cce1d0e7376436f3674d72b07dc) Thanks [@kunalgoesbyken](https://github.com/kunalgoesbyken)! - `locator.setInputFiles` with a path that does not exist or sits under a directory the runner cannot search now fails as `INVALID_ARGUMENT`, a test error with exit code 1, before the engine clicks anything. Before, Playwright's `ENOENT` came back as infrastructure `ENGINE_FAILURE` with exit code 3, and a button that opens a file chooser was clicked first.

## 0.16.1

### Patch Changes

- [#1785](https://github.com/e2e-inc/e2e/pull/1785) [`ceaea64`](https://github.com/e2e-inc/e2e/commit/ceaea64ceead09d0a0f8cb5b384ef0d9ffac23a1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Bump playwright-core to 1.65.1 and `@ai-sdk/provider` to 4.0.38. Smol sandboxes use the Playwright 1.65.1 image.

- [#1633](https://github.com/e2e-inc/e2e/pull/1633) [`0b44859`](https://github.com/e2e-inc/e2e/commit/0b4485989d3b6aad0188c66e5f34a465894afb51) Thanks [@leszko11](https://github.com/leszko11)! - Read a listed node's computed style from a read-only project tool with
  `getToolContext(options).read({ id }, { style: ['color', 'font-weight'] })`.
  The web engine returns allow-listed CSS values, secret-redacted, under the
  step's deadline. Engines can implement the optional `readStyle` method over the
  engine protocol for the `computed-style` capability; a read on an engine
  without it fails with `POLICY_DENIED`.

- [#1965](https://github.com/e2e-inc/e2e/pull/1965) [`60d29cf`](https://github.com/e2e-inc/e2e/commit/60d29cfe4c9d88b00659e0d0e00b8973d61e7391) Thanks [@szymonrybczak](https://github.com/szymonrybczak)! - List the maintainers' `@e2e.com` addresses in `contributors`.

- [#1737](https://github.com/e2e-inc/e2e/pull/1737) [`0a5ee16`](https://github.com/e2e-inc/e2e/commit/0a5ee16387cf213df547a8422b7d690675744986) Thanks [@kdy1](https://github.com/kdy1)! - New package `@e2e-dev/core`: the engine contract, locators, agent, replay cache, and engine sessions that `e2e` is built on. `e2e` depends on it at the same version, and `e2e/engine` and `e2e/agent` re-export it unchanged. `@e2e-dev/web` and `@e2e-dev/mobile` peer on `@e2e-dev/core` beside `e2e`, and import the contract from `@e2e-dev/core/engine`, which a third-party engine can now import too. npm, pnpm and Bun install the new peer themselves. A Yarn project lists `@e2e-dev/core` beside the engine; `e2e init` and `e2e upgrade` add it.

- [#1734](https://github.com/e2e-inc/e2e/pull/1734) [`dbe3dc5`](https://github.com/e2e-inc/e2e/commit/dbe3dc54a9123b10e535441f785de2e81a202798) Thanks [@kdy1](https://github.com/kdy1)! - New package `@e2e-dev/core`: drive a browser or a native app from plain code, with no test runner, config file, or report. `launch(web())` prepares an engine and returns a host; `host.newSession()` opens an isolated session holding `screen`, `app`, `platform`, and the engine's fixture. `session.saveState()` captures state in memory, and `SessionState.export({ key })` returns it only AES-256-GCM encrypted, as `session-state-1` bytes. Secrets go to `launch({ secrets })` and fill through `host.secret(name)`. `createAgent(session, { model, cache })` from `@e2e-dev/core/agent` adds the agent: with `cache`, every `act` names its recording with `cacheKey`.
  
  `@e2e-dev/web` and `@e2e-dev/mobile` need `e2e` only for the `test` their main entry exports, so their `e2e` peer is optional. Without `e2e`, the main entry still loads and its engine factory works; `test`, `describe`, and the hooks throw `RUNNER_NOT_INSTALLED` when called. Its types still name `e2e`, so a TypeScript program without it imports from the `/engine` entry or sets `skipLibCheck`. `@e2e-dev/core/agent` also exports what `e2e/agent` does, `defineTool` among it.
  
  Device targets take `app.linkBase`: `app.open('/orders/42')` then opens the path as a link in the pinned app, through the new optional engine hook `session.openLink` (protocol method `session/openLink`). `@e2e-dev/mobile` implements it.
  
  `@e2e-dev/web/engine` and `@e2e-dev/mobile/engine` export the engine factories and their types without `test`, so a program that only drives an engine never loads the test runner. `defineEngine<Fixtures>()` and `EngineHandle<Fixtures>` now carry the fixtures an engine contributes as a type, and `defineEngine` requires a factory for each one `Fixtures` names: `web()` is an `EngineHandle<WebFixtures>`, `mobile()` an `EngineHandle<MobileFixtures>`. `defineEngine` refuses a fixture named `close`, `saveState`, or `setDefaultTimeout`, the methods of a session. `@e2e-dev/core/engine` (and `e2e/engine`) exports `isRefusedLinkScheme`, the scheme list app links are refused by, which `@e2e-dev/mobile` now uses for `device.openLink`.

- [#1853](https://github.com/e2e-inc/e2e/pull/1853) [`705c049`](https://github.com/e2e-inc/e2e/commit/705c0492052378488511a67ade1db8303e41959b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A name from content now leaves out descendants whose own role is not named from content, as Chrome and Playwright do: a parent tree item is `treeitem "src"`, not every label under it, and a tab with a `status` badge is `tab "Inbox"`, not `tab "Inbox 3"`.

- [#1726](https://github.com/e2e-inc/e2e/pull/1726) [`9602daa`](https://github.com/e2e-inc/e2e/commit/9602daa9602444673b99ef6aaa33c67a81cb2f0b) Thanks [@andreakiro](https://github.com/andreakiro)! - A browser provider's `downloads.read` gets the site's suggested file name as `context.suggestedFilename`, for a service that stores downloads by name rather than under the path the browser saved them to. `releaseEach` releases every lease a provider's `sweep` found at once and sorts them into released and failed, so a failed release never skips the others.

- [#1789](https://github.com/e2e-inc/e2e/pull/1789) [`25bde7a`](https://github.com/e2e-inc/e2e/commit/25bde7a730a2e90cb15b9eee7f1de3a366342697) Thanks [@Asheesh7298](https://github.com/Asheesh7298)! - Everything outside a `<dialog>` opened with `showModal()` takes no input, so the agent no longer sees it or spends an action timeout tapping it. With several modal dialogs open, only the one shown last stays in the tree; when e2e can't tell which one that is, nothing is left out.

## 0.16.0

### Minor Changes

- [#1393](https://github.com/e2e-inc/e2e/pull/1393) [`046bd08`](https://github.com/e2e-inc/e2e/commit/046bd08f4a5ea4693239c825539812f6b0d05060) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - **Breaking:** `web({ headers })` and `web({ basicAuth })` go only to the app's origin, the scheme, host, and port of `app.url`. Before, `headers` went to every host on the app's site (another port on the same host, sibling subdomains, every host under a shared domain such as `vercel.app`), and `basicAuth` answered a `401` from any origin, so a third-party origin the app embeds could collect the credential.
  
  To migrate, list each other origin that needs the credentials in `credentialOrigins: ['https://api.example.com']`; it covers both. An app whose `app.url` redirects to another origin (`http:` to `https:`, the apex to `www`) needs the origin it lands on listed, or set `app.url` to it. `headers` still ride a request's own redirects to any origin, as before. WebKit can't scope basic auth to an origin on a default port or an IPv6 host, so there it still answers any origin. Update `e2e` with this release: the engine needs the app's origin from the runner.

### Patch Changes

- [#1609](https://github.com/e2e-inc/e2e/pull/1609) [`34a260c`](https://github.com/e2e-inc/e2e/commit/34a260cc59d7ebd1d414fd2716f955bd2a51795f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Bump playwright-core to 1.65.0 and commander to 15.1.0. `fill` no longer rejects malformed date, time, color, and range values, and actions wait for an element to leave an `inert` subtree. Smol sandboxes use the Playwright 1.65.0 image.

- [#1595](https://github.com/e2e-inc/e2e/pull/1595) [`12c6c01`](https://github.com/e2e-inc/e2e/commit/12c6c01929883782062fd9e308cd4be71977bf7c) Thanks [@samanyudas](https://github.com/samanyudas)! - `check`, `uncheck`, and `tap` click a checkbox or radio hidden under its own label (as in Element Plus) through that label. `uncheck` still refuses a native radio without clicking it. Anything else on top of the point the click lands on still fails `ACTION_FAILED`.

- [#1672](https://github.com/e2e-inc/e2e/pull/1672) [`3735887`](https://github.com/e2e-inc/e2e/commit/373588756937562aa89c7dd7f7995ac6b16db972) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Move GitHub repository metadata and CLI links to e2e-inc/e2e after the organization rename. Register the MCP server as io.github.e2e-inc/e2e.

- [#1595](https://github.com/e2e-inc/e2e/pull/1595) [`12c6c01`](https://github.com/e2e-inc/e2e/commit/12c6c01929883782062fd9e308cd4be71977bf7c) Thanks [@samanyudas](https://github.com/samanyudas)! - The agent now sees a checkbox or radio that a component library shrinks to no size under its own label (as in Element Plus), with its checked state. Before, it saw only the label text, and a tap that ticked the box reported no change.

- [#1665](https://github.com/e2e-inc/e2e/pull/1665) [`3c9de80`](https://github.com/e2e-inc/e2e/commit/3c9de80d9e6017c8ce66e310742b92580a029cba) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Open an MCP session in a directory with no config: `open_session {engine: "@e2e-dev/web", app: {url}}` names the engine to drive and `app` the app under test. `engine` is a package name, or the factory call a config would write as `{package, export, options}`, where an option can be another such call: `{package: "@e2e-dev/mobile", options: {platform: "ios", device: {package: "@e2e-dev/limrun", export: "limrun"}}}`. Each package is found in the project, beside e2e, or in `~/.e2e/engines`; when it is in none, `ENGINE_NOT_INSTALLED` names the install command. `@e2e-dev/web` and `@e2e-dev/mobile` export their factory as the default export for this, and `mobile()` called without a platform now says which platforms it takes.

- [#1614](https://github.com/e2e-inc/e2e/pull/1614) [`f6aba97`](https://github.com/e2e-inc/e2e/commit/f6aba97257700339b60fb67722178d23ee2c5f93) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A screenshot taken while the page navigates still captures the document showing when Playwright reports the destroyed context before the navigation event.

- [#1592](https://github.com/e2e-inc/e2e/pull/1592) [`b43e846`](https://github.com/e2e-inc/e2e/commit/b43e8469ce55c96e54d979d08ccf0034ad93e546) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `expect(browser).toHaveURL` failures print a relative expected URL resolved against the app URL, the same way it is compared, so it reads beside the absolute observed URL.

- [#1747](https://github.com/e2e-inc/e2e/pull/1747) [`a94c765`](https://github.com/e2e-inc/e2e/commit/a94c76534498c867f4dc74d061b5a4ac0804b1b4) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Send CDP handshake headers for hosted browser leases.

- [#1710](https://github.com/e2e-inc/e2e/pull/1710) [`0920ef5`](https://github.com/e2e-inc/e2e/commit/0920ef5f941a428545c9e16a36d5ba361ac1ba54) Thanks [@kdy1](https://github.com/kdy1)! - The `browser` fixture drives tabs. A tab the app opens (a `target="_blank"` link, `window.open`, an OAuth popup) joins `browser.tabs()` in the background, and the active tab stays where it was. `browser.waitForPopup(trigger)` runs the trigger and makes the tab it opens active, `browser.newTab()` opens a tab in the same context, and each `BrowserTab` has `url`, `title`, `isActive`, `isClosed`, `activate`, and `close`. When the active tab closes, the tab that opened it is active again, or the tab active most recently when that one is closed too. The agent's `switch_tab` and `close_tab` verbs move between tabs and close them. The web engine needs `e2e` 0.23.1 or newer. [Tabs](https://e2e.com/docs/reference/web#tabs)

## 0.15.5

### Patch Changes

- [#1479](https://github.com/tester-army/e2e/pull/1479) [`d15a98e`](https://github.com/tester-army/e2e/commit/d15a98e0711a185873a7a57a108dd254673e327c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `app.baseUrl` no longer ends in a slash, so `${app.baseUrl}/api/users` requests `/api/users` instead of `//api/users`. With `test` from `@e2e-dev/web`, `app.baseUrl` is typed `string`, since a `web()` target always declares `app.url`. A test that relied on the trailing slash, such as `${app.baseUrl}api/users` or `new URL('users', app.baseUrl)` on a URL with a path, adds the slash itself.

- [#1553](https://github.com/tester-army/e2e/pull/1553) [`9267248`](https://github.com/tester-army/e2e/commit/9267248c4c45716f87bda581563023c9c6b4a067) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.evaluate` returns its result when the evaluated code deletes or replaces page globals such as `Map` or `Object`, and on pages that delete `Array` or `JSON`. When a page replaces a built-in the engine's in-page code needs, such as `Map`, later evaluates and locators fail with `EVALUATE_FAILED` instead of `ENGINE_FAILURE`.
  
  `browser.evaluate` now returns plain JSON only, or `undefined` when the code returns nothing. A class instance such as a `DOMRect` or an element fails with `INVALID_ARGUMENT` instead of arriving as a partial object; return `rect.toJSON()` or the fields you need.

- [#1549](https://github.com/tester-army/e2e/pull/1549) [`08b102a`](https://github.com/tester-army/e2e/commit/08b102a08ea9635e7f3482e15664e26a6e1b2408) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An element inside a hidden `<iframe>` now reads as hidden, cross-origin frames included: `isVisible()` returns false, `toBeHidden()` passes, `getByRole` and `{ visible: true }` skip it, and actions wait until the frame shows.

- [#1576](https://github.com/tester-army/e2e/pull/1576) [`33a1541`](https://github.com/tester-army/e2e/commit/33a154157975bb38a421a912052e4d0e436067c8) Thanks [@kdy1](https://github.com/kdy1)! - Start faster by loading heavy dependencies when a command or session needs them. The CLI no longer loads the MCP server, the prompt library, or the schema library until `mcp`, `init`, `login`, `logout`, `models`, `explore`, `upgrade`, `doctor`, or `--watch` runs, so `e2e --version` and `--help` take about 25% less time. `@e2e-dev/web` imports Playwright when a browser is first launched or looked up, so a process that only reads the config skips it: `e2e list` on a web project takes about 44% less time, and importing the package half as long. A worker loads Playwright for its first browser instead of before its first test, so that test's reported duration grows by about 0.14 s while the run takes no longer. `e2e/runner` no longer loads the explorer when imported. `@e2e-dev/acp` loads the ACP and MCP SDKs when its first session starts, and `@e2e-dev/limrun` loads `@limrun/api` when its first device is leased.

- [#1571](https://github.com/tester-army/e2e/pull/1571) [`4c44e44`](https://github.com/tester-army/e2e/commit/4c44e44957076350798c54bdcca7442fbf935327) Thanks [@kdy1](https://github.com/kdy1)! - An observation no longer creates and releases an element handle for every node it lists. The reader keeps its elements in one in-page array per document, and an action makes the handle for its node the first time it reaches for it. Reading a 3000-node page takes about 80 ms instead of about 360 ms, and the engine stops blocking its event loop for around 100 ms releasing the previous observation's handles. References still name the element the walk read.

- [#1552](https://github.com/tester-army/e2e/pull/1552) [`d2556bc`](https://github.com/tester-army/e2e/commit/d2556bc23fd01afe8f72a2e94e5fc18b4787b433) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `inputValue()` on a node with no value, such as a heading or a button, and `isChecked()` on a node with no checked state throw `ACTION_FAILED`, as in Playwright, instead of returning `""` and `false`. A field with no value still reads `""`, and a checkable role with no state reported still reads `false`. `uncheck()` on an ARIA `role="radio"` now clicks it, as in Playwright; a native radio still refuses.

- [#1544](https://github.com/tester-army/e2e/pull/1544) [`8f17ad3`](https://github.com/tester-army/e2e/commit/8f17ad3ab75637ed24c9752611bc9f7083af4eb1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Two `toHaveScreenshot` calls (or other screen reads) running at once on one page no longer fail with `LOCATOR_NOT_FOUND: node became stale`. The engine now takes concurrent observations in turn.

- [#1548](https://github.com/tester-army/e2e/pull/1548) [`40826e4`](https://github.com/tester-army/e2e/commit/40826e47050730c53469427317312bf17911e2b6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `route.fulfill` takes a `Buffer` or `Uint8Array` body and sends the bytes unchanged, and sets every cookie of a `set-cookie` header that joins them with `\n`. A `route.continue` header set to `undefined` is dropped, also on redirects. `WebResponse` adds `body()`, which returns the bytes, so `route.fetch()` and `waitForResponse` can hand binary bodies on.

- [#1551](https://github.com/tester-army/e2e/pull/1551) [`e99a6fa`](https://github.com/tester-army/e2e/commit/e99a6fa83dd35af4b13cde7c2b31475cadb8787f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - In Chromium, screenshots, `toHaveScreenshot`, and observations no longer wait on an iframe whose first navigation has not committed, such as one whose request a route handler holds. Before, they timed out with no screenshot.

- [#1547](https://github.com/tester-army/e2e/pull/1547) [`4dce5a7`](https://github.com/tester-army/e2e/commit/4dce5a7685a8867d0e584a27e7dfa325688ca183) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `tap({ position })` measures the offset from inside the node's border, as Playwright's `click({ position })` does. Before, a bordered element shifted the tap by its border width. Engines can report that point as the new optional `SemanticNode.origin`.

- [#1505](https://github.com/tester-army/e2e/pull/1505) [`bdf769b`](https://github.com/tester-army/e2e/commit/bdf769bc270061b93f11847c204a9d40de737bc4) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A fixture call that times out names what it waited for: `browser.waitForResponse('foo.css')` fails with `operation timed out in browser.waitForResponse "foo.css"`. Steps for `waitForURL`, `waitForResponse`, `route`, and `unroute` show a string pattern in quotes and a RegExp as its literal.

- [#1554](https://github.com/tester-army/e2e/pull/1554) [`d2953bb`](https://github.com/tester-army/e2e/commit/d2953bb9bb3bddbfdfb4c854aa993f2cf21ddc64) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A call's `timeout: 0` now means no deadline of its own, as in Playwright: locator actions, `waitFor`, matchers, `toHaveScreenshot`, `expect.poll`, contributed fixture calls, and `browser.goto`, `waitForResponse`, and `waitForDownload` wait until the test timeout (`cleanupTimeout` in `afterEach`) instead of failing at once or being refused. A negative, `NaN`, or infinite `timeout` is `INVALID_ARGUMENT` on every call, locator actions included (`INVALID_CONFIG` on `expect.poll`, as before). `expect.poll` with `timeout: 0` outside a test is `INVALID_CONFIG`. Engine authors get `stepTimeout` from `e2e/engine` to give a contributed call's `timeout` option the same rules.

- [#1493](https://github.com/tester-army/e2e/pull/1493) [`91bd614`](https://github.com/tester-army/e2e/commit/91bd61490d20c7536a77ed5ed74e556a856da738) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `e2e doctor` reports whether the browser a run launches is installed, or that the first run will download it. Requires e2e 0.22.1 or newer.

- [#1550](https://github.com/tester-army/e2e/pull/1550) [`4e7e8b8`](https://github.com/tester-army/e2e/commit/4e7e8b8412ca532894311e155deed953987e02f2) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Two failures caused by the test or the page no longer report as `ENGINE_FAILURE`:
  
  - A `browser.goto` whose request a route aborted fails with `ACTION_FAILED`. When the route aborted it because the handler threw, such as a `route.fulfill` with an invalid header, the `goto` fails with the handler's error.
  - `app.screenshot()` taken while the page navigates captures the document showing, masked.
  
  A closed page or browser is still `ENGINE_FAILURE`.

- [#1524](https://github.com/tester-army/e2e/pull/1524) [`cba5e0e`](https://github.com/tester-army/e2e/commit/cba5e0ecfbb7a1b0c61d0328dad9485cc87c2ab6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The web engine implements `session.resize`, so the agent's `resize_viewport` tool is available on web targets. Requires e2e 0.22.1 or newer.

## 0.15.4

### Patch Changes

- [#1334](https://github.com/tester-army/e2e/pull/1334) [`6c8e71f`](https://github.com/tester-army/e2e/commit/6c8e71f1ddab036d5cd82ca671163de6e9e82ca0) Thanks [@21prnv](https://github.com/21prnv)! - `locator.filter()` takes `hasNot`, which drops matches whose subtree resolves a locator, as in Playwright. Third-party engines must handle the new `hasNot` field of a `filter` expression.

- [#1048](https://github.com/tester-army/e2e/pull/1048) [`7f4475c`](https://github.com/tester-army/e2e/commit/7f4475cef9a6eed5b187e0ba898769d7aab15fe3) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Add `browser.waitForDownloads(trigger, { count })` to collect several files from one trigger. `waitForDownload` now also bounds completion and saving by its timeout.

- [#1037](https://github.com/tester-army/e2e/pull/1037) [`a481fd3`](https://github.com/tester-army/e2e/commit/a481fd39c69e3e0f88a94c1fe3f4acada164cbf6) Thanks [@rudycelekli](https://github.com/rudycelekli)! - `locator.filter()` takes `hasNotText`, which drops matches whose text contains a string or matches a RegExp, as in Playwright. Third-party engines must handle the new `hasNotText` field of a `filter` expression.

- [#1044](https://github.com/tester-army/e2e/pull/1044) [`555e226`](https://github.com/tester-army/e2e/commit/555e226dc5e44132a9e34ab3043c777f828d45f6) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Add `route.fetch()` to read the upstream response inside a route handler before deciding it.

- [#1288](https://github.com/tester-army/e2e/pull/1288) [`8ce2c65`](https://github.com/tester-army/e2e/commit/8ce2c6533caf0596b16d31d3588cb6720c863176) Thanks [@DeryFerd](https://github.com/DeryFerd)! - Screenshots no longer change the inline style of editable elements to hide the text caret, so a server-rendered app hydrating while a capture runs no longer reports a React attribute mismatch on its inputs and textareas. A capture runs with the caret hidden in the frames it can reach, and the stylesheet is taken back from every frame afterwards.

- [#1046](https://github.com/tester-army/e2e/pull/1046) [`5879bfc`](https://github.com/tester-army/e2e/commit/5879bfc6ba9a76c6d5fc77f1454ff3fde9b2e5a3) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Add selective cookie clearing with validated name, domain and path filters, preserving other browser storage.

- [#958](https://github.com/tester-army/e2e/pull/958) [`85e92f9`](https://github.com/tester-army/e2e/commit/85e92f91f1c5415850ca4456ee5f4e2a81a6b648) Thanks [@kuishou68](https://github.com/kuishou68)! - `upload` and `setInputFiles` accept a button that opens a file chooser, such as one over a hidden file input. The agent's `upload` tool says so, so the model can pick the button it sees.

- [#1429](https://github.com/tester-army/e2e/pull/1429) [`3a841bb`](https://github.com/tester-army/e2e/commit/3a841bb99e5ecc050154c9e6d7f696a6226c3980) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - A `web()` target takes `app.permissions` with `'grant'` states, granted to every page of the attempt: `permissions: { 'clipboard-read': 'grant', 'clipboard-write': 'grant' }` lets the app use the clipboard in headless Chromium. Names are checked against the browser's at config load; `'deny'` and `'reset'` are refused on web.

- [#1448](https://github.com/tester-army/e2e/pull/1448) [`cdf910a`](https://github.com/tester-army/e2e/commit/cdf910a9ae34569d8fddd4e720e0cabd1e95c0f3) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Screenshots no longer fail with `ENGINE_FAILURE` ("closed-shadow root tracking is unavailable") on a page that replaces the global `WeakMap`, as some polyfills do. On such pages, locators find elements inside closed shadow roots again, and CDP reconnects no longer fail.

## 0.15.3

### Patch Changes

- [#1041](https://github.com/tester-army/e2e/pull/1041) [`491199e`](https://github.com/tester-army/e2e/commit/491199e589c5b9c0a9ed72cbeab6a1e83784fe03) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Add browser.unrouteAll to clear every route registered through the browser fixture while preserving configured site headers.

- [#1275](https://github.com/tester-army/e2e/pull/1275) [`6a59d1a`](https://github.com/tester-army/e2e/commit/6a59d1acfba13745ce126817e3226cee71d033e5) Thanks [@kacperkapusciak](https://github.com/kacperkapusciak)! - Update dependencies: the web engine drives Playwright 1.64.1 (and the Chromium it installs), and smol machines boot the matching `mcr.microsoft.com/playwright:v1.64.1-noble` image. The runner moves to `oxc-parser`, `oxc-transform`, and `@oxc-project/runtime` 0.154.0, `@vitest/expect` 5.0.5, and `@ai-sdk/provider` 4.0.28.

- [#1050](https://github.com/tester-army/e2e/pull/1050) [`f7c7672`](https://github.com/tester-army/e2e/commit/f7c76720bfdf5f830daef5557edae51f38c8dccb) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Expose the native dialog kind to browser.onDialog handlers.

- [#900](https://github.com/tester-army/e2e/pull/900) [`d7a6518`](https://github.com/tester-army/e2e/commit/d7a6518a28775545a430b1e79ad8814052707df8) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Exclude explicitly hidden select options before applying the observation choice limit, retaining normal closed-select choices and disabled states.

- [#1049](https://github.com/tester-army/e2e/pull/1049) [`137b50f`](https://github.com/tester-army/e2e/commit/137b50f0c8505a01ca53e4eb4c38df95e12bd395) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Add `locator.or(other)`, which matches either locator in document order and stays strict when both match. Third-party engines must handle the new `union` kind of `LocatorExpression`.

- [#1320](https://github.com/tester-army/e2e/pull/1320) [`c23944c`](https://github.com/tester-army/e2e/commit/c23944cbcfaf0b150180d4f4fb09d2aaf73f8233) Thanks [@kblok](https://github.com/kblok)! - Keep a Playwright timeout an `OPERATION_TIMEOUT` when its call log mentions a detached element or a navigation, instead of reporting a retryable `NODE_STALE`.

- [#1022](https://github.com/tester-army/e2e/pull/1022) [`ff3bf39`](https://github.com/tester-army/e2e/commit/ff3bf3917f2b5bb0f81e5bc5f4fdaa24d023afd0) Thanks [@Bortlesboat](https://github.com/Bortlesboat)! - Allow `browser.waitForResponse` before the first `browser.goto` or `app.open`.

- [#871](https://github.com/tester-army/e2e/pull/871) [`f56be22`](https://github.com/tester-army/e2e/commit/f56be22f0eeab818be31b4484bb3d31f319a2929) Thanks [@nvtoan0201-swe](https://github.com/nvtoan0201-swe)! - The tree ignores `role="presentation"` and `role="none"` on a focusable element or one with a global ARIA attribute, and keeps an `<img alt="">` with a `title`, `tabindex`, or global ARIA attribute an `image`, matching `getByRole`.

- [#1209](https://github.com/tester-army/e2e/pull/1209) [`ef977f4`](https://github.com/tester-army/e2e/commit/ef977f4856da009cac26d78d2e9bb14e5991ee41) Thanks [@knowbody](https://github.com/knowbody)! - Engine disposal receives optional revocable permission to preserve run-owned resources for a replacement worker. Final shutdown, forced termination, and parent disconnect revoke that permission while disposal is pending. Each worker still invokes an engine's disposal hook one time. Missing permission requests final cleanup, including direct and standalone calls.

## 0.15.2

### Patch Changes

- [#1164](https://github.com/tester-army/e2e/pull/1164) [`de7afd6`](https://github.com/tester-army/e2e/commit/de7afd6cf3f0a242924e4770033a3a489c7d3153) Thanks [@TheTuso](https://github.com/TheTuso)! - `web({ connect })` is `INVALID_CONFIG` at config load when `cdpEndpoint` is missing or not a function, instead of failing every attempt with `ENGINE_FAILURE: connection failed: resolve is not a function` (with `reconnectEndpoint`) or worker init with `browser connect failed: source.resolve is not a function` (without it).

- [#1189](https://github.com/tester-army/e2e/pull/1189) [`e626053`](https://github.com/tester-army/e2e/commit/e6260535a7098f63142d78d1d0bad4795b318e99) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `scrollUntilVisible` no longer pauses 100 ms between swipes. On web, a swipe resolves once the scroll it caused is on screen, so the next read sees the scrolled page.

- [#1188](https://github.com/tester-army/e2e/pull/1188) [`52a0c7d`](https://github.com/tester-army/e2e/commit/52a0c7d6a27219cf2b5f6313d2e957ec70af6b64) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A swipe on a node the pointer already hovers, or one hit at its centre, wheels it without hovering first, so each `scrollUntilVisible` stride is faster.

## 0.15.1

### Patch Changes

- [#1042](https://github.com/tester-army/e2e/pull/1042) [`d863b52`](https://github.com/tester-army/e2e/commit/d863b52517655d0d7b3820bd24cdb3c5e629876a) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Add browser.keyboard.down and up for held keys, repeat events, and modifier sequences.

- [#883](https://github.com/tester-army/e2e/pull/883) [`5fce7b2`](https://github.com/tester-army/e2e/commit/5fce7b2bfecc2d912223198ce6bcf4c13d0e707c) Thanks [@pvedula7](https://github.com/pvedula7)! - Executor observations carry `keyboardVisible`, the engine's measured on-screen keyboard state, absent when it can't tell. The mobile engine sets it, and the decision executor uses it to offer `dismiss_keyboard`.

- [#895](https://github.com/tester-army/e2e/pull/895) [`6b691c9`](https://github.com/tester-army/e2e/commit/6b691c91e48ab1b2e23791b2b6890a66d15fef39) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Read the first recognized ARIA role token and retain native semantics when a role attribute contains no recognized role.

## 0.15.0

### Minor Changes

- [#1043](https://github.com/tester-army/e2e/pull/1043) [`edf3423`](https://github.com/tester-army/e2e/commit/edf34236412c52a665270e6e9b819a22cd799c0f) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Expose the saved runner-side absolutePath from browser.waitForDownload so tests can inspect downloaded contents on local and hosted browsers.

- [#1030](https://github.com/tester-army/e2e/pull/1030) [`ea0737f`](https://github.com/tester-army/e2e/commit/ea0737f6547b5e1fe7c6480dda255070c8ad20c3) Thanks [@reiidoda](https://github.com/reiidoda)! - The web engine emulates `prefers-color-scheme` and `prefers-reduced-motion`. `web({ colorScheme, reducedMotion })` sets them for every page, and `browser.emulateMedia({ colorScheme, reducedMotion })` changes them for the rest of one test, before the first navigation too. The page's own `@media` rules see them from the first paint, not only `matchMedia`.

### Patch Changes

- [#1130](https://github.com/tester-army/e2e/pull/1130) [`2536ed3`](https://github.com/tester-army/e2e/commit/2536ed34545920941d8a401796715e6c7b48e3af) Thanks [@kacperkapusciak](https://github.com/kacperkapusciak)! - Update dependencies: the web engine drives Playwright 1.64.0 (and the Chromium it installs), and smol machines boot the matching `mcr.microsoft.com/playwright:v1.64.0-noble` image. The runner moves to `oxc-parser`, `oxc-transform`, and `@oxc-project/runtime` 0.153.0, `@modelcontextprotocol/server` 2.3.1, and `@ai-sdk/provider` 4.0.26.

- [#1061](https://github.com/tester-army/e2e/pull/1061) [`88143fe`](https://github.com/tester-army/e2e/commit/88143fe68538561f287022adbf00d85a5b395198) Thanks [@Ethereal49](https://github.com/Ethereal49)! - The web engine no longer observes Next.js App Router's route announcer, so its hydration-timed title echo cannot stop a replay. Older entries that recorded it re-record on the next read-write run.

- [#1097](https://github.com/tester-army/e2e/pull/1097) [`a869c06`](https://github.com/tester-army/e2e/commit/a869c06304941a8e883dde267f9ca10ead856088) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(browser).toHaveClass` on a node that never arrives still fails as `ASSERTION_FAILED` observing `no node`, now that a locator read waits for its match until the action timeout.

## 0.14.0

### Minor Changes

- [#869](https://github.com/tester-army/e2e/pull/869) [`1b92a6d`](https://github.com/tester-army/e2e/commit/1b92a6ddfa8768c303953548e1b1e6cc5afbac8d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `trace` keeps its modes but now writes e2e's own trace instead of a Playwright zip: a markdown page per test, on every engine, and the terminal names it under each failed test (`❯ trace .e2e/results/<test>/trace.md`). The default is `retain-on-failure`, locally and in CI. Each step on the page shows what it did: the node an action landed on, the values an assertion or `waitFor` read while it waited, the replay cache's decision (where a replay stopped and why, what became of the recording, the entry file), what the app logged meanwhile (console output, uncaught exceptions, failed requests, and 4xx and 5xx responses, also gathered in one App log section with each line's step), where the page went (a navigation, a new tab, a frame), and how the screen changed since the step before. The page also names the browser and user agent, or the device, the test ran on. The `markdown` reporter's `summary.md` names each failure's trace page when one was kept. `report.json` is still written for scripts, but the `list` summary no longer prints its path (`--debug` does), and prints `Report (not written)` only when it is missing. Everything a test left now sits in one directory, `<output>/results/<test>/` (`.e2e` by default): its `trace.md` (which shows the failure screenshot inline and links each file) and an `attempt-<n>/` per attempt, numbered from 1, with the screen at failure as `screen-at-failure.txt`. It replaces `.e2e/artifacts/<target>/<test id>/<agent>/attempt-<n>/`; a `--last-failed` rerun writes under each test's `rerun-<n>/`. Point CI uploads at `.e2e/results`, and add `.e2e/results/` to `.gitignore` (or rerun `e2e init`). A stale recording made from this version on names what changed in its key under `--strict-cache`, such as the agent's context. For engine authors: `startTrace` and `stopTrace` are no longer called, `trace` leaves `artifactCapabilities`, `EngineAttemptContext.appLog` takes what the app logs, `navigation` where it went on its own, `screen` takes a screen for the trace (one a `locate` matched against, or one read right after an action, bounded), and `environment` takes what the attempt runs on. report-1 drops the `trace` artifact kind and the `not-required` redaction (`StoredArtifact.kind` and `redaction` narrow the same way), drops `TRACE_WITHHELD`, and adds `attempt.appLog` (each line with its step), `navigation` events, `failure.viewport` and `failure.nodes`, `step.phase`, `step.screen`, `attempt.environment`, and `step.cache.entry`, `detail`, and `write` (report only; `result.cache` from `agent.act()` gains `entry` and `detail`). `FinishedRun.traces` maps results to their pages.

### Patch Changes

- [#898](https://github.com/tester-army/e2e/pull/898) [`b36ea5c`](https://github.com/tester-army/e2e/commit/b36ea5c4410d99df96d12ccc4d1a60d044846c1a) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Read ARIA selected states and hidden-content flags without letter-case sensitivity. Native option selection still takes precedence.

- [#903](https://github.com/tester-army/e2e/pull/903) [`7949c25`](https://github.com/tester-army/e2e/commit/7949c25c8b47d1cadd3c2f6f91a6907f64dd0a6f) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Check the focused element inside shadow roots and frames, so focus on a button there is refused.

- [#926](https://github.com/tester-army/e2e/pull/926) [`5fb69de`](https://github.com/tester-army/e2e/commit/5fb69de2ce829a7b3a84dbd965d3d2a99c313138) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The agent now reads a sentence with an inline link, emphasis, or code as one line of text, so `<p>Read our <a>privacy policy</a> for details.</p>` no longer reads "Read our for details." The link is still listed as its own control.

- [#977](https://github.com/tester-army/e2e/pull/977) [`5137778`](https://github.com/tester-army/e2e/commit/5137778251928c42a736510fda002a984e924d17) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A node inside a frame reports its box in the page's viewport, past the frame's border and padding, whether it was located or observed, so `tap({ position })`, a point the agent taps, and `toHaveScreenshot` on it land on the node.

- [#941](https://github.com/tester-army/e2e/pull/941) [`56c25bd`](https://github.com/tester-army/e2e/commit/56c25bd37a2210a94f01fdd2ec6b6e4e16aedfe3) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Serialize method shorthand passed to browser.evaluate and function init scripts as runnable function expressions.

- [#889](https://github.com/tester-army/e2e/pull/889) [`0dffb3b`](https://github.com/tester-army/e2e/commit/0dffb3baad1378f6bd95f75cc5f972f66ade45af) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Dismiss an unanswered native dialog when its handler throws, so the page operation completes and the handler error reaches the next step.

- [#943](https://github.com/tester-army/e2e/pull/943) [`9e33593`](https://github.com/tester-army/e2e/commit/9e33593d211ec704b1ccdea99a046e70e6cb3b90) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Keep shadow-root headers and footers scoped to their surrounding article or section instead of reporting them as page landmarks.

- [#920](https://github.com/tester-army/e2e/pull/920) [`745b353`](https://github.com/tester-army/e2e/commit/745b353b7a9e4686e7e996369725bd0f48a1b5d6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `check()`, `uncheck()`, and the agent's `check` verb wait until the action timeout for the control's checked state to change after the click, so a controlled checkbox or switch that updates asynchronously passes instead of failing with `ACTION_FAILED`.

## 0.13.0

### Minor Changes

- [#790](https://github.com/tester-army/e2e/pull/790) [`0d1ed15`](https://github.com/tester-army/e2e/commit/0d1ed15871674aafd0ee3eff92c17eb39f6012bd) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking: e2e and every `@e2e-dev` package now need Node.js 22.22.3 or newer on Node.js 22, or 24.8.0 or newer** (`engines.node` is `^22.22.3 || >=24.8.0`). Node.js 22.12 through 22.22.2, 23, and 24.0 through 24.7 are no longer supported, and the CLI refuses to start on them, naming the versions to upgrade to. Those releases fail when a CommonJS file a test imports requires TypeScript through the new loader's `module.registerHooks` (nodejs/node#59679 fixed it in 22.22.3 and 24.8.0).
  
  e2e now loads TypeScript with its own loader, built on oxc, instead of tsx. tsx brought in esbuild, whose postinstall script made every `pnpm install` on pnpm 11 and later fail with `ERR_PNPM_IGNORED_BUILDS` until the project approved the build; nothing e2e installs runs an install script now. Config and tests load as before: ESM whatever `package.json` says, `./x.js` and `./x` resolve to `x.ts` and `./x.jsx` to `x.tsx`, directory index imports, tsconfig `paths` and `baseUrl`, workspace packages exporting `.ts` source, JSX in `.tsx` and `.jsx`, enums, namespaces, `experimentalDecorators`, and source-mapped stack traces. JSON imported without `with { type: 'json' }` still loads. A test file whose name holds `%`, `#`, or a space now collects with its source location instead of failing with "URI malformed" or losing the location. Each file reads its nearest `tsconfig.json` rather than the one in the working directory. What changes: `import` statements in a `.cts` file are no longer compiled into `require` calls (write `import x = require()`); standard decorators without `experimentalDecorators`, auto-accessors, and ES module `import` and value `export` declarations in `.cts` are refused with their line (`import type`, `export type`, `import x = require()`, and `export =` work); the CLI refuses the Bun (`bun --bun`) and Deno runtimes (install with any package manager, run on Node.js); a type imported without `import type` that stays in the output (a decorated member's type under `emitDecoratorMetadata`) fails to load, with an error naming the import; a `.ts` file a CommonJS file requires runs as an ES module like every other `.ts`, so one written with `module.exports` needs the `.cts` extension; and an import written in a JavaScript file resolves as Node.js resolves it, without TypeScript's extension rules or tsconfig `paths`. TypeScript inside an installed package compiles without the project's `tsconfig.json`.

- [#840](https://github.com/tester-army/e2e/pull/840) [`b33398f`](https://github.com/tester-army/e2e/commit/b33398fc380a1ecd8a0784d1c5c2fcbdeefaf841) Thanks [@Mohit20057](https://github.com/Mohit20057)! - `screen.swipe({ from, to, duration })` adds an optional `duration` for path swipes, controlling how long the gesture takes in milliseconds.

### Patch Changes

- [#803](https://github.com/tester-army/e2e/pull/803) [`f2f9a53`](https://github.com/tester-army/e2e/commit/f2f9a5373d520c35514da713c3f0c18a343b96ff) Thanks [@fecolinhares](https://github.com/fecolinhares)! - A headless run no longer downloads the full Chromium when the headless shell is installed, and the install no longer removes other browsers in the cache. Set `PLAYWRIGHT_SKIP_BROWSER_GC=0` to restore cleanup.

- [#860](https://github.com/tester-army/e2e/pull/860) [`60bf04d`](https://github.com/tester-army/e2e/commit/60bf04d576df1619854a91fd424f22f52e5d8441) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.evaluate` evaluates a string as an expression: `browser.evaluate('document.title')` and `browser.evaluate('(() => document.title)()')` return the title instead of failing with `EVALUATE_FAILED: ... is not a function`. A string that evaluates to a function, such as `'() => document.title'`, is still called with the argument.

- [#859](https://github.com/tester-army/e2e/pull/859) [`432e9bf`](https://github.com/tester-army/e2e/commit/432e9bff7c7d6f97b37412e1f4d1f3053057fb15) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An action whose locator gains a second match just before it runs, such as a screen transition that briefly shows the old and new page together, no longer fails with `ENGINE_FAILURE` and a Playwright strict mode violation. The locator resolves again: two matches still fail with `LOCATOR_AMBIGUOUS`, and a duplicate that went away lets the action run. A drag whose drop target gains a second match after the press fails with `ACTION_FAILED` and is not repeated.

- [#891](https://github.com/tester-army/e2e/pull/891) [`a0e5142`](https://github.com/tester-army/e2e/commit/a0e5142f619916a3d9648653f295600ab2f8b5dc) Thanks [@rudycelekli](https://github.com/rudycelekli)! - Infer scope-less table headers from neighboring data cells, matching native row headers in semantic observations.

- [#828](https://github.com/tester-army/e2e/pull/828) [`c83b86f`](https://github.com/tester-army/e2e/commit/c83b86f4917d41cf5cf5941d909fb5f087916b88) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A page whose script never yields no longer holds a web test until its test timeout: a tap, a locate, or a navigation on it now fails with `ACTION_FAILED` at its action or navigation timeout, also while a trace records. A tap or keystroke cut off that way may have reached the page and is never repeated by a replay. `expect(browser)` matchers on such a page end at their own timeout instead of the action timeout.

- [#913](https://github.com/tester-army/e2e/pull/913) [`7c158ee`](https://github.com/tester-army/e2e/commit/7c158ee63761248180e2a97a00d2e6d5583ba374) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Requires `e2e` 0.18.0 or later. With an older runner the engine failed to load, or a headed run failed to launch the browser.

## 0.12.0

### Minor Changes

- [#798](https://github.com/tester-army/e2e/pull/798) [`02ad48a`](https://github.com/tester-army/e2e/commit/02ad48a94ef9f68befc89139694c519868d82853) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Breaking: `@e2e-dev/web` depends on `playwright-core` pinned to an exact version instead of peering on `playwright`. Projects no longer install Playwright themselves, and the engine always runs the Playwright it was tested against. Remove `playwright` from your dependencies unless your app uses it for its own tests:
  
  ```bash
  npm uninstall playwright
  ```
  
  Install browsers in CI with the package's new command, which runs the engine's Playwright: `npx @e2e-dev/web install chromium --with-deps` (`pnpm exec e2e-web install chromium --with-deps` under pnpm) replaces `npx playwright install chromium --with-deps`. Open traces with `npx playwright-core@1.63.0 show-trace <file>` (`pnpm dlx` in a pnpm project). An app that also depends on `@playwright/test` keeps its own copy; the two share a browser cache only when their versions match. `e2e init` no longer adds `playwright` to a new project.

- [#795](https://github.com/tester-army/e2e/pull/795) [`3b026fa`](https://github.com/tester-army/e2e/commit/3b026fa81bc0b6eb896d2e44a98c17f6e54063b4) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Init scripts, like Playwright's `addInitScript`: `web({ initScripts })` for every test, `browser.addInitScript(script, arg?)` for one. A script is source, a `{ path }`, or a function.

- [#786](https://github.com/tester-army/e2e/pull/786) [`f88233f`](https://github.com/tester-army/e2e/commit/f88233fdce99ba57420e5f8d5c80e9254332f4d5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - web({ locale, timezoneId }) sets the language and time zone every attempt's context runs in, as Playwright's `use.locale` and `use.timezoneId` do: `navigator.language`, `Intl`, the `Accept-Language` header, and local `Date` time. A tag `Intl` rejects is `INVALID_CONFIG` at config load, and so is an `accept-language` entry in `headers` beside `locale`, and either option on a persistent remote context (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`).

### Patch Changes

- [#788](https://github.com/tester-army/e2e/pull/788) [`baa32c6`](https://github.com/tester-army/e2e/commit/baa32c68013215a62c31c25238926d4ee4300ada) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `check()` and `uncheck()`, and the agent's `check` tool, pass when the click removes the control or navigates away from it, such as a radio the app replaces with its selected view. The click landed, so the action is recorded and replays. What replaced the control is not read, so a test that needs it asserts on it. They used to fail: an agent step reported `LOCATOR_NOT_FOUND` and left the action out of its recording, so the next run handed off with `end-mismatch`, and a locator `check()` timed out. Unchecking a checked radio and a click that leaves the state unchanged now fail with `NOT_ACTIONABLE` instead of `ENGINE_FAILURE`.

- [#726](https://github.com/tester-army/e2e/pull/726) [`f7c0756`](https://github.com/tester-army/e2e/commit/f7c075666672d128f79ef2ec347fda67ea9e42ce) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `locator.waitFor` adds Playwright's `attached` and `detached` states and refuses any other state, or an option key besides `state` and `timeout`, with `INVALID_ARGUMENT`. Before, every state but `visible` ran as `hidden`, so `waitFor({ state: 'attached' })` and a misspelled state passed at once on an absent node. `toBeHidden`, `toBeVisible({ visible: false })`, `toBeAttached({ attached: false })`, and `waitFor` `detached` and `hidden` read a locator under a frame missing from the document as zero matches instead of timing out waiting for the frame. `toHaveProperty` reads a primitive on the path through its wrapper, as Jest does, so `toHaveProperty('label.length', 3)` passes. `expect(browser).toHaveURL` takes `ignoreCase`, and `urlMatches` in `e2e/engine` takes it as an optional fourth argument.

- [#722](https://github.com/tester-army/e2e/pull/722) [`f0f9c8d`](https://github.com/tester-army/e2e/commit/f0f9c8daaefd8751045e540007a09ba830147d48) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Explicit navigation now uses an allowlist instead of a denylist: `app.open`, `browser.goto`, and the agent's `navigate` verb admit `http:`, `https:`, and the exact `about:blank`, and every other scheme (`chrome:`, `blob:`, `about:srcdoc`, ...) is `POLICY_DENIED`. A wrapped scheme such as `view-source:file:///...` no longer loads a local file; it is `POLICY_DENIED` like `file:` itself. `device.openLink` and `device.openApp` also refuse `view-source:`, `blob:`, and `filesystem:` links. `browser.setCookies` refuses an `about:blank` cookie URL with `POLICY_DENIED`.

- [#785](https://github.com/tester-army/e2e/pull/785) [`9844c30`](https://github.com/tester-army/e2e/commit/9844c30d1d320eecf51446f0100853d7310c564d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A string role name with a quote (`getByRole('button', { name: "Yes, I'm sure" })`) no longer fails with `InvalidSelectorError` once the locator is chained (`.first()`, `nth`, a filter, or the read itself). The same goes for a `u` or `v` flag RegExp with a quote or `>>` in `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`, and `getByTestId`.

- [#723](https://github.com/tester-army/e2e/pull/723) [`cdc3a53`](https://github.com/tester-army/e2e/commit/cdc3a53e816bcb8a5d8a4beb934b06b293d8c358) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Route decisions behave like Playwright's. `route.continue()` now sends the request to the network instead of handing it to an earlier route, and still carries the configured `headers` to the app's site; the new `route.fallback()` keeps the old chaining. `continue` takes `url`, `method`, `headers`, and `postData`, with `url` checked by the same rule as `goto`, and `fulfill` takes `path` (relative to the project root) and `contentType`. An option a decision does not take, such as `abort(errorCode)` or a misspelled key, is `INVALID_ARGUMENT` instead of being ignored. `browser.waitForResponse` resolves once a matching response's headers arrive, so a slow body no longer fails the match with a timeout; `text()` and `json()` wait for the body up to the action timeout. `browser.setCookies` with a relative `url` sets the cookie on the base URL instead of failing with `ENGINE_FAILURE`.

- [#728](https://github.com/tester-army/e2e/pull/728) [`7f9ee10`](https://github.com/tester-army/e2e/commit/7f9ee108dbdcbfab43cff2cdd9435b043a7035d1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Web visibility and reads follow what renders, as Playwright reads them: an `aria-hidden` node that paints is visible, so `toBeHidden()` on a decorative spinner waits until it leaves; content under `content-visibility: hidden` is hidden; a child that sets `visibility: visible` under a hidden parent is visible and in the agent's observation; text under a `display: contents` element with `visibility: hidden` is hidden, where Playwright calls it visible, since it paints nothing. `boundingBox()` is `null` for a node with no layout box. `inputValue()` and `toHaveValue` read a checkbox's or radio's value (`on` by default) whatever its checked state. An accessible name reads an embedded control's value: `<button>Flash the screen <input value="3"> times</button>` is "Flash the screen 3 times".

## 0.11.2

### Patch Changes

- [#748](https://github.com/tester-army/e2e/pull/748) [`8415579`](https://github.com/tester-army/e2e/commit/84155791f7bc970ac3eb74d1d6f59e9c54a6e5c4) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A locator whose match the page replaces on every animation frame (a field re-rendered each frame) no longer fails with `LOCATOR_NOT_FOUND` "node became stale" on a loaded machine. Locate read each match in a protocol call after the one that found it, so when a frame passed between the two, which a busy runner makes likely every time, the read found the match detached and the locate retried until the action timeout. Each match is now read in the same in-page task that finds it, so the read never sees a replaced element. A `getByLabel` or `getByDisplayValue` match is still pinned to the element that was read.
  
  A `browser.locator` selector with a `*` capture before its last part (`*css=article >> text=Hello`) now fails with `INVALID_LOCATOR` instead of resolving; use `filter({ has })`. A capture rewrites the chain so the elements it returns are never the ones the rest of the locate reads, and composing anything onto such a selector already matched the captured element instead of its descendants.

- [#763](https://github.com/tester-army/e2e/pull/763) [`b573756`](https://github.com/tester-army/e2e/commit/b573756818d7d04088142d29e0e730cfbaf21b45) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Installing `e2e` pulls in 29 packages instead of 117 and takes about 31MB instead of 36MB. `e2e mcp` now runs on the split MCP SDK (`@modelcontextprotocol/server` 2.2.0) in place of `@modelcontextprotocol/sdk`, which brought in express, hono, and the rest of an HTTP server stack that stdio never used. The server keeps the same protocol version, so existing clients connect as before. Packages are built and published without sourcemaps, which pointed at a `src/` that was never shipped. Stack traces show `dist/` positions.

- [#770](https://github.com/tester-army/e2e/pull/770) [`7fd610b`](https://github.com/tester-army/e2e/commit/7fd610b0c22b58ddbb0c08557685e3a677dd3ba7) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The web semantic tree lists an inline `<svg>` as an `image`, named by its `<title>` child, as Playwright's `getByRole('img')` and aria snapshot read it. An icon-only control built from an unnamed wrapper and an svg no longer disappears from what the agent sees.

- [#579](https://github.com/tester-army/e2e/pull/579) [`c6c39ad`](https://github.com/tester-army/e2e/commit/c6c39ad3f631cc0a29d788af7d8e6b798ef5307c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(browser).toHaveURL`, `toHaveTitle`, `toHaveClass`, and `browser.waitForURL` refuse an option other than `timeout` with `INVALID_ARGUMENT` instead of ignoring it, so Playwright's `ignoreCase` on `toHaveURL` or `waitUntil` on `waitForURL` no longer runs as if absent.

## 0.11.1

### Patch Changes

- [#706](https://github.com/tester-army/e2e/pull/706) [`1a80c23`](https://github.com/tester-army/e2e/commit/1a80c23d8789382847aa78fb5325ecc1281c3b6a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - npm package pages: `e2e` ships the repository README, and every package has keywords people search for.

## 0.11.0

### Minor Changes

- [#704](https://github.com/tester-army/e2e/pull/704) [`3dc4ec9`](https://github.com/tester-army/e2e/commit/3dc4ec96146357ab164b1bcf7add275002d805ef) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Breaking: the web engine's fixture is `browser`, not `web`: `test('...', async ({ screen, browser }) => { await browser.goto('/') })`, `expect(browser).toHaveURL('/')`, and `requires: ['browser']`. The `Web` type is now `Browser` and `WebExpectation` is `BrowserExpectation`; the `web()` engine factory and the network and option types (`WebRoute`, `WebResponse`, `WebOptions`) keep their names. Recorded steps read `browser.goto` and the rest. A leftover `requires: ['web']` skips the test on every web target: rename it to `requires: ['browser']`.

- [#704](https://github.com/tester-army/e2e/pull/704) [`3dc4ec9`](https://github.com/tester-army/e2e/commit/3dc4ec96146357ab164b1bcf7add275002d805ef) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `describe`, `beforeEach`, `afterEach`, `beforeAll`, and `afterAll` are top-level exports of `e2e`, the same functions as `test.describe` and the `test.*` hooks: `import { describe, beforeEach, test } from 'e2e'`. `@e2e-dev/web` and `@e2e-dev/mobile` export `describe` and all four hooks beside `test`, typed with their `browser` or `device` fixture, so a test file registers from one import. `test.describe` and the `test.*` hooks stay, and are how a `test.extend()` chain registers hooks that see its fixtures.

- [#698](https://github.com/tester-army/e2e/pull/698) [`4d488f8`](https://github.com/tester-army/e2e/commit/4d488f828695998275590e5da9aa5be77b8cf726) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Breaking: `web()` only drives the browser. The app it opens is the target's: `web({ url, environment, identity, command, readyUrl })` becomes `targets: [{ engine: web(), app: { url, ... } }]`, and `web({ services })` is gone with them; every old option is an unknown key, `INVALID_CONFIG`. A `web()` target needs `app.url` and refuses the device fields (`bundleId`, `appPath`, `launchArguments`, `permissions`). A target with `app.url` is a `browser` target, so a test can require one with `requires: ['browser']`.

### Patch Changes

- [#662](https://github.com/tester-army/e2e/pull/662) [`10d392e`](https://github.com/tester-army/e2e/commit/10d392ea3ceb34c96ca1735812d60701c7830557) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A secret an engine option holds (`web({ basicAuth: { password: secrets.get(name) } })`) now has its text downloads rewritten through the redactor too, as its trace already was, and the web engine registers the base64 `user:password` credential of the `Authorization` header for redaction, so a page that echoes its request headers shows `Basic <secret:name>` in the report, `screen.txt`, the failure pages, the trace, what the model reads, and `e2e mcp` observations. The protection is text only: screenshots, the trace's screencast frames, and the model's pixels are kept as with no secret, so a page that renders the basic-auth password on screen is not masked in pixels. Engines pass such derived forms through the new `resolveSecret(secret, { derived })` option.

- [#669](https://github.com/tester-army/e2e/pull/669) [`f5bc45a`](https://github.com/tester-army/e2e/commit/f5bc45ac145718ec82396f28339d479c48d66612) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Names read CSS generated content, as the browser and `getByRole` do, and drop icon-font glyphs. A Font Awesome button, `<button><i class="fa fa-sign-in"> Login</i></button>`, is `button "Login"` on screen and `getByRole('button', { name: 'Login' })` finds it, where it used to find nothing; a `.next::before { content: "→" }` icon reads `button "→ Next"` in both. A glyph between two words reads as a space, and a control whose only content is a glyph reads as its `title`, though the browser names it by the glyph, so a role query by that title still finds nothing.

- [#669](https://github.com/tester-army/e2e/pull/669) [`f5bc45a`](https://github.com/tester-army/e2e/commit/f5bc45ac145718ec82396f28339d479c48d66612) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The limits of a persistent browser context fail early and name their cause. `app.clearState()` with `kernel({ scope: 'attempt' })`, any provider with `scope: 'attempt'`, or `connect.reconnectEndpoint` fails with `UNSUPPORTED_CAPABILITY` naming that mode, instead of `engine web does not implement it`. A run whose tests consume a session on a target whose engine has no state capability fails with `COLLECTION_ERROR` before any test, instead of failing at `session.save()` after the setup test logged in.

- [#669](https://github.com/tester-army/e2e/pull/669) [`f5bc45a`](https://github.com/tester-army/e2e/commit/f5bc45ac145718ec82396f28339d479c48d66612) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.waitForDownload` works on a Kernel browser. It failed with `download failed: download.saveAs: canceled` on every hosted browser, which saves a download to its own disk. A `BrowserProvider` can now implement `downloads: { dir, read }`: the engine has the browser save under `dir` on its machine and reads the finished file back through `read`. `kernel()` implements it with Kernel's browser filesystem API. On a provider without it, a failed download names the provider and the missing `downloads`.

- [#669](https://github.com/tester-army/e2e/pull/669) [`f5bc45a`](https://github.com/tester-army/e2e/commit/f5bc45ac145718ec82396f28339d479c48d66612) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A worker that dies no longer leaks its Kernel browser. With `kernel({ scope: 'attempt' })`, a crashed or killed worker left its attempt's browser running until Kernel's `timeout_seconds`, ten minutes by default; a replacement a worker leased in `worker` scope leaked the same way. A `BrowserProvider` can now implement `sweep(context)`, which the engine calls once per target when the run ends to release the run's leases a worker left open, and `kernel()` deletes every browser still active with the run's `e2e_run` and `e2e_target` tags. The reporter names each browser it released.

- [#670](https://github.com/tester-army/e2e/pull/670) [`0073644`](https://github.com/tester-army/e2e/commit/0073644863ef95fa264ee5e0d1ca63d3c86d5da9) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Unknown keys are rejected below the top level of the config too, naming the nearest known key when one is a plausible typo and the known keys otherwise. `app: { url, comand }` on a target is `INVALID_CONFIG` (the run used to go on and fail with `APP_UNREACHABLE`), and so are an unknown `web()` or `mobile()` option, an unknown key inside `connect` or `basicAuth`, and an unknown key in `app.command` (`command: { executable, arg }` dropped the arguments). An unknown test or `describe` option (`{ timout }`) is `COLLECTION_ERROR`, and an unknown query option (`getByRole('link', { nam })`) is `INVALID_LOCATOR` listing the keys the query takes. `e2e/engine` exports `rejectUnknownKeys(label, value, keys)`, the same check for an engine's own options.

- [#664](https://github.com/tester-army/e2e/pull/664) [`f67c49a`](https://github.com/tester-army/e2e/commit/f67c49a3556616fd55250a017de6673af8d8c0c1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A terminal Ctrl-C no longer kills a web worker mid-test. Playwright's own SIGINT and SIGTERM handlers are off, so the runner's interrupt ends the running test as `interrupted` with its attempt, runs its `afterEach` hooks, and disposes the browser, instead of the worker exiting 130 with `WORKER_EXIT` and the test reported `skipped`.

- [#669](https://github.com/tester-army/e2e/pull/669) [`f5bc45a`](https://github.com/tester-army/e2e/commit/f5bc45ac145718ec82396f28339d479c48d66612) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A browser provider's progress lines reach the reporter from a worker too. Kernel's `browser <id>, watch at <live view URL>` line was dropped for every browser in `scope: 'attempt'` and for a replacement after a browser dropped; it now shows, prefixed with the target and worker slot.

## 0.11.0-canary-20260929180659

### Minor Changes

- [#645](https://github.com/tester-army/e2e/pull/645) [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web({ basicAuth: { username, password } })` takes `password: secrets.get(name)` for a `secrets` entry. The engine resolves it when each attempt starts, so a provider can rotate it, and the runner redacts the value from reports, logs, what the agent reads, and the Playwright trace, which records the context's credentials, like any configured secret.

- [#645](https://github.com/tester-army/e2e/pull/645) [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Breaking: `web({ video: { size, quality } })` is now `web({ screencast: { size, quality } })`, and the `WebVideoOptions` type is `WebScreencastOptions`. The options shape the page screencast; which attempts record is still the `video` mode on the config or a target. A config that still passes `web({ video })` fails with `INVALID_CONFIG` naming `screencast`.

- [#626](https://github.com/tester-army/e2e/pull/626) [`636acd9`](https://github.com/tester-army/e2e/commit/636acd901f03dbff9e657dcce10d98634f88a1ab) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The browser engine declares `tapModifiers` and holds the modifiers of `tap`, `doubleTap`, and `secondaryTap` for the click.

- [#613](https://github.com/tester-army/e2e/pull/613) [`c5363ed`](https://github.com/tester-army/e2e/commit/c5363ed5f9ca521312803e0b919db09113fb9bf3) Thanks [@okwasniewski](https://github.com/okwasniewski)! - web({ userAgent }) sets the `User-Agent` every attempt's context sends and `navigator.userAgent` reports, as Playwright's `use.userAgent` does, for an app that switches into a test mode on a marker in the agent string. A persistent remote context (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`) rejects it with `INVALID_CONFIG`, like `headers` and `basicAuth`, and so does a `user-agent` entry in `headers` beside it.

- [#610](https://github.com/tester-army/e2e/pull/610) [`aadcb5d`](https://github.com/tester-army/e2e/commit/aadcb5dddb79217608a88c75af6cc4e5a582c592) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A browser provider can record the attempts it serves: `BrowserProvider.record(lease, context)` starts the service's own recording of the leased browser (the whole window, tabs and address bar) once the attempt's page is open, and its file or link becomes the attempt's video in place of the page screencast. A provider that cannot record leaves `record` out. `web({ screencast: { size, quality } })` sets the screencast's frame size and JPEG quality.

### Patch Changes

- [#618](https://github.com/tester-army/e2e/pull/618) [`fd10bf5`](https://github.com/tester-army/e2e/commit/fd10bf57d73bb54fc6189437394ba347cc813086) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An action that times out waiting to become actionable reports Playwright's headline and the last blocker its call log names, such as `<div data-popover>… intercepts pointer events`, instead of the whole log repeated once per retry. The agent read that log as model input, several thousand characters per blocked tap.

- [#622](https://github.com/tester-army/e2e/pull/622) [`5ba259d`](https://github.com/tester-army/e2e/commit/5ba259d7a634bf5dedfb51342e9a95fc4088b9b5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A `web.waitForDownload` whose trigger resolved but started no download fails with `no download started within <n>ms; the trigger resolved after <m>ms` instead of `operation timed out in web.waitForDownload`.

- [#640](https://github.com/tester-army/e2e/pull/640) [`97a7e7f`](https://github.com/tester-army/e2e/commit/97a7e7f12129b029d53f28458c2a7ea72c083ea4) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Agent and MCP observations show a link's whole target. The web engine cut `href` at 80 characters with no marker, so a link to `/projects/<uuid>` read as one to a truncated id. A target on the app URL's origin now renders as its path, complete and shorter than the URL, and any other keeps its origin; a dropped query or fragment shows as `?…` or `#…`, a `data:` or `javascript:` payload as `data:…` or `javascript:…`, and a target past 256 characters ends with `…`, in the line the model reads and the tree a custom executor gets. `mailto:`, `tel:`, and `blob:` links keep their scheme.

- [#614](https://github.com/tester-army/e2e/pull/614) [`62a691d`](https://github.com/tester-army/e2e/commit/62a691d17850c39cfad99cb8ba05ea4ede3ced3d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A control named only by a descendant's `title`, or by an `aria-labelledby` target holding only whitespace, is named the way `getByRole` matches it. The tree fell back to the title whenever the content trimmed to nothing, while Playwright keeps the untrimmed content, so `<button><div title="Next month" style="display:flex"><svg/></div></button>` read as button "Next month" in the tree and in failure hints but `getByRole('button', { name: 'Next month' })` matched nothing.

- [#611](https://github.com/tester-army/e2e/pull/611) [`fa9ca38`](https://github.com/tester-army/e2e/commit/fa9ca383dab8b46f13e4cc9d2db27a845d7c5e2f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A video started while a trace is already running fills the viewport. The trace sized the page's screencast for itself first, so the video came out at the trace's size, padded with grey. The running trace is now split around the start: its segment so far is saved and it resumes on the video's screencast, also when the video fails to start.

- [#625](https://github.com/tester-army/e2e/pull/625) [`43769a2`](https://github.com/tester-army/e2e/commit/43769a2dc4eedcd675e5a8abaf4697c17903cd7a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web.setViewport` works before the first navigation, as Playwright's `setViewportSize` does, instead of failing with `APP_NOT_OPEN`. The next `app.open` loads at that size, so a phone-sized test never renders the desktop layout first. The size also holds through `app.restart()` and `app.clearState()`.

- [#596](https://github.com/tester-army/e2e/pull/596) [`d27ade8`](https://github.com/tester-army/e2e/commit/d27ade84ef1ff82d64d63cacce3f7437b9214bf9) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A provider with `scope: 'attempt'` no longer fails an attempt at random with `cdpEndpoint reused a browser from a previous attempt`. A service that restores browsers from one snapshot (Kernel does) hands out new browsers whose default context has an earlier one's id; a lease is fresh by the provider's contract, so the engine checks earlier contexts only for `connect.reconnectEndpoint`. The attempt's first page is now the browser's own first tab, navigated to `about:blank`, instead of a second tab beside it, so a hosted browser's live view shows one tab.
- Updated dependencies [[`d228e22`](https://github.com/tester-army/e2e/commit/d228e22ea309107cd42283bcfcb5f614ca3ea8c6), [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3), [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3), [`12fe125`](https://github.com/tester-army/e2e/commit/12fe12550d37cfefe36b65a30d53ae4eb024d641), [`8a65a90`](https://github.com/tester-army/e2e/commit/8a65a9093d75a9e819bfc610cd7ebaf8055497a6), [`0cb74d6`](https://github.com/tester-army/e2e/commit/0cb74d6d916e62c38aeb05ce97658d3c67468843), [`425fd67`](https://github.com/tester-army/e2e/commit/425fd6765738da199a8dfbafa2d072294dd81822), [`ec1ea1e`](https://github.com/tester-army/e2e/commit/ec1ea1e4c3142661897e0c23654e0aba2c43dbaa), [`04a1261`](https://github.com/tester-army/e2e/commit/04a126191eb9fefc730b93cd249f7c152e0166d1), [`968b055`](https://github.com/tester-army/e2e/commit/968b05545db8c961bf864bcb2aa3fdfd59c626f8), [`97a7e7f`](https://github.com/tester-army/e2e/commit/97a7e7f12129b029d53f28458c2a7ea72c083ea4), [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3), [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3), [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3), [`636acd9`](https://github.com/tester-army/e2e/commit/636acd901f03dbff9e657dcce10d98634f88a1ab), [`a411ac6`](https://github.com/tester-army/e2e/commit/a411ac65245fd3602acc731a051e9726f75756aa), [`d7a218a`](https://github.com/tester-army/e2e/commit/d7a218af0788a5957c789203b811a690d0e9ccb3), [`aadcb5d`](https://github.com/tester-army/e2e/commit/aadcb5dddb79217608a88c75af6cc4e5a582c592), [`85a3afd`](https://github.com/tester-army/e2e/commit/85a3afd7c41b6b28af84bd3182671fabaeec871e), [`ba0d280`](https://github.com/tester-army/e2e/commit/ba0d2804194d8985beb0760ab1fa1e9e945b6aaa)]:
  - e2e@0.15.0-canary-20260929180659

## 0.11.0-canary-20260928184528

### Minor Changes

- [#602](https://github.com/tester-army/e2e/pull/602) [`67c29fc`](https://github.com/tester-army/e2e/commit/67c29fc6b207822c9525360e6bf9c3130411a947) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The engines and the reporter publish under the `@e2e-dev` scope: `@e2edev/web` is `@e2e-dev/web`, `@e2edev/mobile` is `@e2e-dev/mobile`, and `@e2edev/github` is `@e2e-dev/github`. The `@e2edev` packages get no new releases. To move, swap the dependencies (`npm uninstall @e2edev/web && npm install --save-dev @e2e-dev/web`) and rewrite the imports: `from '@e2edev/web'` becomes `from '@e2e-dev/web'`, and the same for `@e2edev/mobile`, `@e2edev/mobile/tools`, and `@e2edev/github`. `e2e init` installs and imports the new names.

- [#542](https://github.com/tester-army/e2e/pull/542) [`166f279`](https://github.com/tester-army/e2e/commit/166f279b9778b0a01bd4cefb70c22e38787ea0a7) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web({ viewport: null })` emulates no page size: the page fills the browser window, and observations, screenshots, swipes, and the video recording use the window's size, measured in the page. For a headed run or a hosted browser whose live view shows the whole window, where the fixed 1280 by 720 default renders in one corner of it. `web.setViewport` still fixes a size for the rest of the attempt.

### Patch Changes

- [#545](https://github.com/tester-army/e2e/pull/545) [`f9f49f4`](https://github.com/tester-army/e2e/commit/f9f49f41ef521fd712db340ab291afa58e259ec6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `getAttribute` and `toHaveAttribute` only answer attributes the element carries. The attribute map reached both as a plain object and was read by name alone, so an attribute named like an `Object.prototype` member leaked the member: `expect(button).toHaveAttribute('constructor')` passed on a button with no such attribute, `.not.toHaveAttribute('constructor')` failed with `attribute "constructor" undefined`, and `getAttribute('constructor')` handed back a function instead of `null`. Every read now goes through one own-property lookup, an absent attribute is `null` whatever its name, and a real `constructor="x"` attribute still reads as its string. The web engine builds the map without a prototype for the same reason.

- [#584](https://github.com/tester-army/e2e/pull/584) [`14fde0b`](https://github.com/tester-army/e2e/commit/14fde0b833c4fbee53a37f5d8131e107525dd126) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A file input reads as `button`, the role Chrome and Playwright give it, instead of `textbox`. `getByRole('button', { name })` finds it, and the agent no longer treats it as a field it could type into or fill with a secret. A committed trace-cache recording that uploads through `textbox "<name>"` stops replaying and hands the step to the agent; re-record it.

- [#585](https://github.com/tester-army/e2e/pull/585) [`dac7b82`](https://github.com/tester-army/e2e/commit/dac7b82e87971472816cd00b25a5fe3972f53a1c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An `inert` subtree leaves the tree the agent sees, as Chrome's accessibility tree drops it. Its controls take no input, so listing them let the agent aim at a button that ignores every action. Locators and `toBeVisible` read inert content as before.

- [#592](https://github.com/tester-army/e2e/pull/592) [`8e105fc`](https://github.com/tester-army/e2e/commit/8e105fcb44e02d48d587610e845829e28935928a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A `<header>` or `<footer>` inside an element with a sectioning role (`role="article"`, `complementary`, `main`, `navigation`, or `region`) is no longer a page `banner` or `contentinfo` landmark, as inside an `<article>` or `<section>`, which is how HTML-AAM and Playwright's `getByRole` read it.

- [#571](https://github.com/tester-army/e2e/pull/571) [`93b45b7`](https://github.com/tester-army/e2e/commit/93b45b79c77ae78a9069e6442df51413771fc3bd) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A URL or text pattern that is neither a string nor a `RegExp` is `INVALID_ARGUMENT`. Before, a Playwright-style predicate read as a regexp with no source, which matches everything: `expect(web).toHaveURL(url => ...)` passed on any page, `web.waitForURL(fn)` resolved at once, `web.waitForResponse(fn)` returned the first response of any kind, `web.route(fn, handler)` intercepted every request, the document included, and `expect(value).toMatch(fn)` passed on any string. A text matcher or query given one, such as `toHaveTitle(fn)` or `getByText(fn)`, threw a raw `TypeError`. `toTextPattern` and `urlMatches` in `e2e/engine` throw the same error, so an engine that uses them refuses such a pattern too. A `RegExp` from another realm is still a `RegExp`.

- [#553](https://github.com/tester-army/e2e/pull/553) [`e72752f`](https://github.com/tester-army/e2e/commit/e72752fb6199a8b56370ea3c66f5ce02b746193d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The reader names every role accname names from content: a `<div role="checkbox">`, `role="radio"`, or `role="switch"` reads its text, a table cell, gridcell, row, or header reads its content, and a custom element with `role="button"` reads the text behind its shadow root, slots resolved the way the page composes them. An `<input type="reset">` reads its value, and one with no `value` reads `Reset`, as an `<input type="submit">` with none now reads `Submit`. Before, `getByRole('checkbox', { name })` resolved such a control while `toHaveAccessibleName('')` passed on the same locator and the agent saw an unnamed control; both now report the name Playwright's role selector matched.

- [#556](https://github.com/tester-army/e2e/pull/556) [`d87465b`](https://github.com/tester-army/e2e/commit/d87465b77fe1e04e981e9bddeaddd732c33c9861) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A `web.route` or `web.onDialog` handler that failed after the test's last step no longer passes the test. The web engine kept such a failure for the next operation to throw, and a test that ended right after the request or the dialog had no next operation, so a failed `expect` inside the handler reported a pass; the same handler followed by a `web.url()` failed as expected. The runner now asks the engine to settle the attempt after the body and again after teardown, before the verdict: a handler still running gets the cleanup budget to finish, and the error it kept fails the attempt with its own code. A dialog handler's classified error (`ASSERTION_FAILED`, `POLICY_DENIED`) also keeps that code now instead of becoming an `ENGINE_FAILURE` infrastructure error, matching route handlers. Engines get an optional `settleAttempt` hook for this.

- [#546](https://github.com/tester-army/e2e/pull/546) [`d4ebb3a`](https://github.com/tester-army/e2e/commit/d4ebb3ad8f58fbabe4bbb0cc395c881ece524a60) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(web).toHaveClass` waits for its node. Loaded from a project's config file, the engine and the runner's core are two copies of `e2e`, and the `LOCATOR_NOT_FOUND` a not-yet-rendered target raised was a `TestError` from the other copy: `instanceof` missed it, the read error escaped the poll, and the assertion failed within milliseconds while `toHaveAttribute('class', ...)` on the same locator waited and passed. The engine now recognizes a runner error by its name and code, so the matcher keeps polling until the deadline. An ambiguous target still fails at once with `LOCATOR_AMBIGUOUS`, and every other runner error crosses the engine boundary untouched whichever copy raised it.

- [#578](https://github.com/tester-army/e2e/pull/578) [`482ec57`](https://github.com/tester-army/e2e/commit/482ec573dc5a66e8c37a76c42b6ac3248768e534) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A locator read that lands on an element the app has just replaced re-resolves instead of reading the detached node. A field re-rendered as an identical clone on every animation frame reported `hidden` whenever a read caught the old element, so `toBeHidden()` could pass and `isHidden()` answer `true` while the field was on screen, by test id, label, or display value alike. The read now reports the match stale and the runner looks it up again within the same deadline; a field that is really removed still reads as hidden. Only a replaced element that could have been a match re-resolves, so a stable field found by exact label or display value resolves at once while unrelated fields re-render every frame.

- [#550](https://github.com/tester-army/e2e/pull/550) [`b1c36d9`](https://github.com/tester-army/e2e/commit/b1c36d94da162d578507f1516f7199a5e326e94b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A control's `disabled` state is the one the browser applies, not its own attribute alone. A button or field inside a `<fieldset disabled>` reads as disabled unless it sits in that fieldset's first `<legend>`, an `<option>` under a disabled `<optgroup>` too, and `aria-disabled="true"` on an ancestor disables the widgets below it, across a shadow root, until an `aria-disabled="false"` cuts the chain. Before, the engine read `el.disabled` and the element's own `aria-disabled` only, so a fenced button passed `toBeEnabled`, failed `toBeDisabled`, answered `false` to `isDisabled()`, and reached the agent's tree as enabled while Playwright reported it disabled. `toBeDisabled`, `toBeEnabled`, `isDisabled()`, `getByRole(..., { disabled })`, and the agent's observation now agree with Playwright's `toBeDisabled` on the same page.

- [#552](https://github.com/tester-army/e2e/pull/552) [`911d6ef`](https://github.com/tester-army/e2e/commit/911d6efb3f2a0b925f58099cfca80d486022fd64) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A `contenteditable` editor's value keeps the whitespace it renders. The reader trimmed an editor's text before reporting it as the textbox value, so a `white-space: pre-wrap` editor holding `"  keep spaces  "` failed `toHaveValue('  keep spaces  ')` and passed `toHaveValue('keep spaces')`, while a native input with the same value did what the docs promise: `toHaveValue` compares a value as it is, spaces and newlines included. The value is now the rendered text as is, with two normalizations left: an editor whose document is only the `<p><br></p>` an empty editor renders, which the browser reads as a newline, still reads as `''`, and the zero-width no-break space Slate and Quill pad an empty line with is left out, so an empty Slate editor reads as `''` too. Code editors and rich text with leading or trailing whitespace assert on it correctly, and `inputValue()` returns the same text.

- [#549](https://github.com/tester-army/e2e/pull/549) [`ff148ce`](https://github.com/tester-army/e2e/commit/ff148cedd7a455c9beaf8eb310e3d1ba9167237e) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An exact label query stays exact when it composes. `rows.filter({ has: screen.getByLabel('Name', { exact: true }) })` used to match a row whose input is labelled `Last Name` too, because the composed form went through Playwright's substring label match while the standalone query kept its own exact predicate; `.first().getByRole('button', { name: 'Remove' }).tap()` then removed the wrong row. The web engine now registers an `e2e-label` selector engine that runs the same reader in the page, so a `has` filter or a scope built on an exact label matches exactly what the standalone query matches, an aria-hidden required-field marker in the label included.

- [#551](https://github.com/tester-army/e2e/pull/551) [`9cd6b84`](https://github.com/tester-army/e2e/commit/9cd6b84650e5527f4cf6a97a3a25898e55093900) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A native checkbox, radio, or option reports the state the browser holds, not a stale `aria-checked` or `aria-selected` on the same element. Before, `<input type="checkbox" checked aria-checked="false">` read as unchecked, so `isChecked()` answered false, `toBeChecked` failed on a checked box, and the inverse markup made `toBeChecked` pass on an unchecked one; the agent's observation carried the same wrong state. The reader now does what Playwright's `toBeChecked` does: the control's own `checked` or `selected` wins, and ARIA fills in only for elements with no native state, such as a `div` with `role="checkbox"`.

- [#562](https://github.com/tester-army/e2e/pull/562) [`5051c34`](https://github.com/tester-army/e2e/commit/5051c34730db642b5d8fc42c4db1e280cbad2b2f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Reduce web observation overhead by transferring semantic metadata as JSON text through Playwright. Element handles, node references, and capture deadlines stay unchanged.

- [#554](https://github.com/tester-army/e2e/pull/554) [`8f31dba`](https://github.com/tester-army/e2e/commit/8f31dba68278dc5eb9f4b08aef81288ba4500f42) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web.waitForResponse` no longer reads a body the browser could not fetch as an empty string. A server that answers 200 and resets the connection before sending the declared `Content-Length` used to give `text()` an `''` and `json()` a parse error, so a test asserting an empty body passed and a test looking for the transport failure could not see one. The response still resolves with `url`, `status`, and `headers`; `text()` and `json()` now reject with `ACTION_FAILED` naming the cause, as they do for a request the page aborted and for a redirect, whose body the browser never keeps. A genuinely empty body still reads as `''`.

- [#591](https://github.com/tester-army/e2e/pull/591) [`eaac502`](https://github.com/tester-army/e2e/commit/eaac50292d4f71a0ca267263568be7152170c596) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The tree reads three controls the way Playwright's `getByRole` does: a `<select>` showing several rows (`size` above 1) is a `listbox`, an `<input>` whose `list` names a `<datalist>` is a `combobox`, and a `<td>` of a `role="grid"` or `role="treegrid"` table is a `gridcell`. A name read off the tree now finds the control with `getByRole`. A `listbox` counts as a control the agent can act on, as a `combobox` does.

- [#560](https://github.com/tester-army/e2e/pull/560) [`716d1db`](https://github.com/tester-army/e2e/commit/716d1dbbc4bfe2eedf56180a71e13583c07e03a5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `isVisible()`, `toBeVisible()`, and `toBeHidden()` on the web engine read visibility the way Playwright does. The reader used to count an element's client rects, so an SVG with `visibility: hidden`, a box with no width and no height, a button in the folded part of a closed `<details>`, and a `display: contents` element with nothing visible under it were all reported visible while Playwright called them hidden, and `toBeHidden()` failed on a page that showed nothing. Computed style is now read for any element, SVG included, a box is visible only with both a width and a height, closed `details` content outside its `summary` is hidden, and a `display: contents` element is visible when some child element or text is. The same state decides which nodes the agent's screen lists.
- Updated dependencies [[`89e2a19`](https://github.com/tester-army/e2e/commit/89e2a19a3932adf0bdbb3c2b2b8df7527f3a3750), [`f9f49f4`](https://github.com/tester-army/e2e/commit/f9f49f41ef521fd712db340ab291afa58e259ec6), [`676a015`](https://github.com/tester-army/e2e/commit/676a0153d88c9fb20d74e06c847e9303e18c4b59), [`8ff15d7`](https://github.com/tester-army/e2e/commit/8ff15d7cb2541490d29d0bb2dc64c2e9bcd1f126), [`786f65d`](https://github.com/tester-army/e2e/commit/786f65d8e4ede28c833717374cea6a23cd1b7164), [`c089fa6`](https://github.com/tester-army/e2e/commit/c089fa6cc21a3de7b925123b3e9fd8cf4165e29a), [`61603e6`](https://github.com/tester-army/e2e/commit/61603e6c2c103013eee2fe98c72066d59ac9363b), [`90356f1`](https://github.com/tester-army/e2e/commit/90356f17fcf515a0f05e4745235f645243acb51d), [`301e71d`](https://github.com/tester-army/e2e/commit/301e71d09be40c9f26c3bc4853d8f70d19b24d66), [`ac3eb57`](https://github.com/tester-army/e2e/commit/ac3eb57477137c5106d84d997745558f86be22ca), [`67c29fc`](https://github.com/tester-army/e2e/commit/67c29fc6b207822c9525360e6bf9c3130411a947), [`c1e9029`](https://github.com/tester-army/e2e/commit/c1e9029fed3ff5d58b147877228132e6a016ae86), [`dceae62`](https://github.com/tester-army/e2e/commit/dceae627300c2746b0a902cb90df75a0e1bb45a9), [`cf59269`](https://github.com/tester-army/e2e/commit/cf592694fea667dc25faaa514f3d65c7e13f63df), [`3e1a568`](https://github.com/tester-army/e2e/commit/3e1a5685b7336915da67ff4ef4cdfdf580f5e2d5), [`75e4145`](https://github.com/tester-army/e2e/commit/75e414536da73a23f37e213aab0a0880cd5869df), [`cb84c13`](https://github.com/tester-army/e2e/commit/cb84c13d8664c9637c19b9b9491cd727a0dfbb80), [`21b43b6`](https://github.com/tester-army/e2e/commit/21b43b6eb819b87d3c31fb5cdea36d10eac575ee), [`299c546`](https://github.com/tester-army/e2e/commit/299c546468a7e4cacc4084cfe0892c161530e333), [`2e96878`](https://github.com/tester-army/e2e/commit/2e968783bf6283d9fd507f06af1b559b323699db), [`a399bac`](https://github.com/tester-army/e2e/commit/a399bac83b927f8c5a58f4906bc25f1b992754ad), [`d0359eb`](https://github.com/tester-army/e2e/commit/d0359ebeef65835771667379c4fa51171fe670bb), [`d6947bc`](https://github.com/tester-army/e2e/commit/d6947bc66dca1d1d51dff20a67198f7929e1dfb5), [`11a286d`](https://github.com/tester-army/e2e/commit/11a286d54fc58ce1fc19d3317aa41122b271a1fd), [`bad98ea`](https://github.com/tester-army/e2e/commit/bad98ea2ebd4ab30fb7408b9b40467ea6a18caa9), [`93b45b7`](https://github.com/tester-army/e2e/commit/93b45b79c77ae78a9069e6442df51413771fc3bd), [`d87465b`](https://github.com/tester-army/e2e/commit/d87465b77fe1e04e981e9bddeaddd732c33c9861), [`eaac502`](https://github.com/tester-army/e2e/commit/eaac50292d4f71a0ca267263568be7152170c596), [`cef69d2`](https://github.com/tester-army/e2e/commit/cef69d26095a045d2282c9d43ad1f115e48b11dd)]:
  - e2e@0.15.0-canary-20260928184528

## 0.11.0-canary-20260925150007

### Minor Changes

- [#516](https://github.com/tester-army/e2e/pull/516) [`ec503c2`](https://github.com/tester-army/e2e/commit/ec503c2ea3e031c457509b93195f608cb8fd0a73) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An observed node carries `selection`, the text selected inside the focused field or editing host, and the screen the agent reads renders it as `selection="..."` beside the value. A `press` of `Shift+ArrowLeft` now shows what it selected, and `press` takes `times` (1 to 20, each press one recorded action, as a scroll repeat is), so the agent extends a selection to exactly one word in one more call, where before it pressed blind, one key per turn, and bolded the wrong span. A secure field reports no selection, as it reports no value. The web engine reads it from an input's or textarea's selection range and from the document selection inside a `contenteditable` host; a collapsed caret reports none.

### Patch Changes

- Updated dependencies [[`43d76ce`](https://github.com/tester-army/e2e/commit/43d76ce760b4d62148d4e129c77cbedd8a6aec7c), [`d6a1a30`](https://github.com/tester-army/e2e/commit/d6a1a30519951a3e588d7fe6d73d4ff0ef433b89), [`c1547c9`](https://github.com/tester-army/e2e/commit/c1547c9deb9619b6f90e4a98712ea080551e61cc), [`ec503c2`](https://github.com/tester-army/e2e/commit/ec503c2ea3e031c457509b93195f608cb8fd0a73), [`38e152a`](https://github.com/tester-army/e2e/commit/38e152a4aab06b4a1ce2ef46967b8f1931b3e35a)]:
  - e2e@0.15.0-canary-20260925150007

## 0.11.0-canary-20260924194828

### Patch Changes

- [#432](https://github.com/tester-army/e2e/pull/432) [`9614834`](https://github.com/tester-army/e2e/commit/9614834797dfac35ed89515bfa7b9cba82d5686a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The peer range on `e2e` is `>=0.15.0 <1` again instead of the exact version of one runner build, so updating `e2e` alone no longer leaves an unmet peer that npm refuses with ERESOLVE, and a runner release no longer republishes the engines and the reporter.

- [#433](https://github.com/tester-army/e2e/pull/433) [`a722039`](https://github.com/tester-army/e2e/commit/a7220398c9bf8c1bb0ba2aa7d5c334a9f455dc69) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A `contenteditable` editing host, the root a TipTap, ProseMirror, Lexical, or Slate editor renders into, is a `textbox`: named by its `aria-label`, `aria-placeholder`, or the `data-placeholder` its editor paints, with its text as the value, so the agent types into it directly instead of falling back to the keyboard, a generic secret may fill it (a password still needs a password field), and `toHaveValue` reads it. The blocks inside it are content, not textboxes.
  
  Accessible names come from descendants the way Playwright's role selector computes them: `<button><img alt="Search"></button>` and an icon button whose only child is `<svg aria-label="Close">` are named, a descendant's own `aria-labelledby` and `title` count, `aria-labelledby` wins over `aria-label` as accname orders them, and a hidden element a control references still names it, so `toHaveAccessibleName` reads the name `getByRole` matched and the agent no longer sees anonymous icon buttons.

- [#424](https://github.com/tester-army/e2e/pull/424) [`c0f92d8`](https://github.com/tester-army/e2e/commit/c0f92d81102e39db4e3eabbce99770902008c432) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web.evaluate(fn)` runs a function that declares a named helper inside its body. The runner loads test files through tsx, whose esbuild `keepNames` output wraps `const pick = () => ...` in a module-scoped `__name` helper; the serialized source carried that call into the page, where it failed with `EVALUATE_FAILED: __name is not defined`. Only string sources and flat arrows worked. The page-side wrapper now declares the same helper beside the inlined source.

- [#478](https://github.com/tester-army/e2e/pull/478) [`d68762c`](https://github.com/tester-army/e2e/commit/d68762c16508beda13c051ceddc5c49f3740ad3c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `getByRole`, `getByLabel`, `getByPlaceholder`, `getByText`, `getByDisplayValue`, and `getByTestId` resolve nodes inside closed shadow roots, the ones the observed tree already lists, so `fill`, `tap`, `press`, `toBeVisible`, `toHaveText`, `toHaveValue`, and `inputValue` work on a control a third-party widget renders that way. Playwright's own selectors stop at a closed root, so a failure used to print a node no query could reach. Every query part now searches its scope and each closed root the page attached under it, with Playwright's own role, name, text, label, and attribute rules and each node found once; strictness, `visible`, scopes, `filter({ has })`, and positions behave as before outside closed roots, and a position counts the matches outside a closed root first. Two compositions keep Playwright's reach and stop at a closed root: `web.locator(css)` and `filter({ hasText })`, whose text is read as Playwright reads it, so text inside a closed root does not count toward an element outside it. A page that attached no closed root pays nothing for the reach: the engine counts the closed roots a document attaches and skips the walk while there are none. A CDP context whose Playwright cannot register the selector engines fails the connection with a message naming what needs them: locators and secure-field masks.

- [#425](https://github.com/tester-army/e2e/pull/425) [`e119605`](https://github.com/tester-army/e2e/commit/e11960544e0dd0680dfffa56b4a2f22f50c79567) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A nested `frameLocator` chain resolves: `web.frameLocator('#outer').frameLocator('#inner').getByText('Saved')` looked the inner selector up in the page instead of the outer frame's document, reported `FRAME_NOT_FOUND` for `#inner` until the deadline, and the test failed `LOCATOR_NOT_FOUND` while Playwright's own `frameLocator` chain found the element. Each frame selector is now counted inside the frame before it, so a chain of any depth resolves, and a missing inner frame still fails `FRAME_NOT_FOUND` naming that selector even when the page happens to hold a matching element.

- [#478](https://github.com/tester-army/e2e/pull/478) [`d68762c`](https://github.com/tester-army/e2e/commit/d68762c16508beda13c051ceddc5c49f3740ad3c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `getByLabel` finds a control that `aria-labelledby` names inside a shadow root, open or closed. The reader resolved the referenced id against the document, which never sees a shadow tree's ids, so the control had no label to match: `getByLabel('PIN', { exact: true })` failed `LOCATOR_NOT_FOUND` while `getByLabel('PIN')`, which Playwright matches on its own, resolved, and the observed tree listed the control unnamed. The id now resolves in the control's own tree, where the browser resolves it, so the exact query, `toHaveAccessibleName`, and the tree the agent sees name it alike. `toBeFocused` passes for a control inside a shadow root: `document.activeElement` is retargeted to the outermost host, so no node inside was ever reported focused; the reader now follows each root's `activeElement`, through open roots and the closed roots it records, to the element that holds focus.
- Updated dependencies [[`7d93c08`](https://github.com/tester-army/e2e/commit/7d93c085eb7d7c56c4007b870ff7f8b5c644d3d2), [`ed151e0`](https://github.com/tester-army/e2e/commit/ed151e042080371ab47dbbec49aa296011b34370), [`cc691d4`](https://github.com/tester-army/e2e/commit/cc691d472151d423637b3d22d477347644303068), [`66fb1e3`](https://github.com/tester-army/e2e/commit/66fb1e3d369cc5789fc768e4258f63e0b7120e2f), [`2ee94cc`](https://github.com/tester-army/e2e/commit/2ee94cc379779d62ab8e1b64a61852d25929bc93), [`3c52f93`](https://github.com/tester-army/e2e/commit/3c52f93272832892d6b36456df89d638b0bca084), [`8802b0f`](https://github.com/tester-army/e2e/commit/8802b0f0dc85fdd0bcdccc5b4ba6b351000d1769), [`edbb84f`](https://github.com/tester-army/e2e/commit/edbb84f6a1fcc57f6f8f5e7f88155691a96df369), [`ee4929d`](https://github.com/tester-army/e2e/commit/ee4929ddb6aa4de9004efd2e9107157103fd3c2f), [`91cacc9`](https://github.com/tester-army/e2e/commit/91cacc9e9ab6413308e3926885ec452d2e1a8371), [`4314f5f`](https://github.com/tester-army/e2e/commit/4314f5f8869b7d7369f1878b9ff23fd07790eb35), [`1de46ce`](https://github.com/tester-army/e2e/commit/1de46ce08c4943c17e4fdd16b0b18ee7a420307a), [`7ef3553`](https://github.com/tester-army/e2e/commit/7ef3553b67c90d18cafe63e9a496a16344603608), [`881afee`](https://github.com/tester-army/e2e/commit/881afee5c4973988b4811680b642e6ab6b1ec7bb), [`7aa0ffe`](https://github.com/tester-army/e2e/commit/7aa0ffe0b2425a5721bf5cf7a07335b03bd3c5b6), [`943de73`](https://github.com/tester-army/e2e/commit/943de73404259517ea8bdc7c36e6c830cb969142), [`920ac4e`](https://github.com/tester-army/e2e/commit/920ac4ebf03f10ff2848b0f6fb20914c640bad02), [`e95135d`](https://github.com/tester-army/e2e/commit/e95135d5124c5008c79bc25b9f3cff8b89688d06), [`18cb9fc`](https://github.com/tester-army/e2e/commit/18cb9fcc3de47c4b49004f834a8d71fcc1f42f11), [`7753859`](https://github.com/tester-army/e2e/commit/77538594af6df0ca03aadd58b25cd090645f2a92), [`cdc4109`](https://github.com/tester-army/e2e/commit/cdc41098c7d3f5ba92705a87f758e470e859a559), [`e2b5570`](https://github.com/tester-army/e2e/commit/e2b557074ff4f18aa437fae351ac0ced6f02f53a), [`0dcf6a4`](https://github.com/tester-army/e2e/commit/0dcf6a492722b2e275c2f6b943ba728e5abd8dac), [`c975fb2`](https://github.com/tester-army/e2e/commit/c975fb26cc92bae4f42e4f26bc7f92d8a2df562e), [`1cb0c73`](https://github.com/tester-army/e2e/commit/1cb0c73c9ff846b5fef115a6bd3b805c0a540410), [`fa41517`](https://github.com/tester-army/e2e/commit/fa415178000d435fb97b6f07b9e1f0feb7743019), [`9c847ba`](https://github.com/tester-army/e2e/commit/9c847ba3e6f69ddbf84d39add17b7d993aadeb59), [`3bbcc96`](https://github.com/tester-army/e2e/commit/3bbcc968dddd1499db30b9a99ab949920cf98f74), [`6efc77d`](https://github.com/tester-army/e2e/commit/6efc77da5e4ca69468b5ce1b4eb6ac625d5c7c63), [`920ac4e`](https://github.com/tester-army/e2e/commit/920ac4ebf03f10ff2848b0f6fb20914c640bad02), [`a0df697`](https://github.com/tester-army/e2e/commit/a0df69790679e02d7011dbaa3932028bac90b226), [`a9f8256`](https://github.com/tester-army/e2e/commit/a9f8256b800160eb88e6bb6efb69f767f9e2b000), [`cc23e51`](https://github.com/tester-army/e2e/commit/cc23e5142ec02dbecfbf555aa0d76e16c430c49a), [`5aaac75`](https://github.com/tester-army/e2e/commit/5aaac751f64141eb9fc80114ba945703ebc8709c), [`778fccc`](https://github.com/tester-army/e2e/commit/778fcccdfee595505b7905488aab9e3ff7067470), [`4305718`](https://github.com/tester-army/e2e/commit/4305718f1b43d362349698aaa28bac47d3e41271), [`33044a7`](https://github.com/tester-army/e2e/commit/33044a70e785ab94c77f01fff525648891a3e8b9)]:
  - e2e@0.15.0-canary-20260924194828

## 0.11.0-canary-20260922161512

### Patch Changes

- Updated dependencies [[`707c894`](https://github.com/tester-army/e2e/commit/707c8942fd13a9f67d0212c340c662ad152971d0), [`b71ecc0`](https://github.com/tester-army/e2e/commit/b71ecc0f09bd49801c2f4ff27a8822de846e7c3e)]:
  - e2e@0.15.0-canary-20260922161512

## 0.11.0-canary-20260922135036

### Minor Changes

- [#418](https://github.com/tester-army/e2e/pull/418) [`bda000c`](https://github.com/tester-army/e2e/commit/bda000cedf05b8ebdf3069763db943d0a26412e9) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web({ browser })` accepts a `BrowserProvider`: an object that leases hosted browsers and hands back the CDP endpoint to attach to, released when their scope ends on every exit path. In `worker` scope (the default) the engine leases one browser per worker slot when the run starts and releases them all when it ends; a worker whose browser drops leases a replacement itself. In `attempt` scope it leases a fresh browser in every `startAttempt` and releases it in `endAttempt`, reattaching through the lease's `reconnectEndpoint` after a transport drop, with the same limits as `connect.reconnectEndpoint`. Slots lease in parallel; a slot that fails releases the others and ends the run before any test. A provider implies chromium and excludes `connect`, which stays as the low-level option. No vendor ships in the package; the browser guide shows an example provider against a generic session API. `BrowserProvider`, `BrowserProviderScope`, `BrowserRequest`, `BrowserLease`, and `BrowserReleaseContext` are exported.

### Patch Changes

- [#383](https://github.com/tester-army/e2e/pull/383) [`856e088`](https://github.com/tester-army/e2e/commit/856e08863442191381ef51fc251981cec01c2844) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `Role` grows by the composite widgets and structure ported Playwright tests name: `tablist`, `tabpanel`, `menu`, `menubar`, `menuitemcheckbox`, `menuitemradio`, `progressbar`, `spinbutton`, `meter`, `toolbar`, `tooltip`, `group`, `separator`, `radiogroup`, `grid`, `gridcell`, `rowgroup`, `rowheader`, `tree`, `treeitem`, `article`, `figure`, and `form`. The list stays closed. `getByRole('img')` is accepted as an alias of `image` and builds the `image` query, so engines, the trace cache, and reports never see `img`.
  
  The web engine reads `role="img"` back as `image`, and its reader derives the new roles from HTML semantics (`<progress>`, `<meter>`, `<hr>`, `<fieldset>`, `<details>`, `<input type="number">`, `<thead>`/`<tbody>`, `<th scope="row">`, `<figure>`, `<article>`, a named `<form>` or `<section>`, `<header>`/`<footer>`/`<aside>` landmarks) instead of dropping them, and names a fieldset, figure, or table by its legend, figcaption, or caption.
  
  The mobile engine maps a tab bar, a segmented control, and a `TabLayout` to `tablist`, their items to `tab` (on iOS, the buttons inside a tab bar or segmented control), a progress indicator or `ProgressBar` to `progressbar` (an activity indicator stays `status`), a stepper or `NumberPicker` to `spinbutton`, and `Toolbar`, `Menu`, `MenuItem`, and `RadioGroup` to their roles on both platforms.
- Updated dependencies [[`eb739e9`](https://github.com/tester-army/e2e/commit/eb739e930d533db36206d622c960d18a1ba965e7), [`4c93414`](https://github.com/tester-army/e2e/commit/4c934142bc4ef4002811eff2be20d463343dd381), [`a577da3`](https://github.com/tester-army/e2e/commit/a577da3199c42402dfb9a04cd8452c5d89ab40dc), [`a583a88`](https://github.com/tester-army/e2e/commit/a583a88254cd80450f986174b022cf961442e7f0), [`0f864ad`](https://github.com/tester-army/e2e/commit/0f864ad3f3e7f5242ed957941e58e55e1a818aee), [`2b9361f`](https://github.com/tester-army/e2e/commit/2b9361ffea8e39d2c32a5b1e2a6a98c2da759380), [`2e4d40e`](https://github.com/tester-army/e2e/commit/2e4d40eb0754f2558e5e89fe80b4b4933183d023), [`0e525a0`](https://github.com/tester-army/e2e/commit/0e525a09dd2b8287280b1ede81a06d32dcb7f1d3), [`f01c01f`](https://github.com/tester-army/e2e/commit/f01c01fbe3a73f2e9380a7db2e62718517ab2e6b), [`d043035`](https://github.com/tester-army/e2e/commit/d04303523652b264b02af82d200f7cc726c044b3), [`dcfe53a`](https://github.com/tester-army/e2e/commit/dcfe53a4b0e4c70b5f9a01f980c6dffea021f8c9), [`ae930bb`](https://github.com/tester-army/e2e/commit/ae930bbf9a6d3793ad9f96e0efb2e8c36cb7665a), [`856e088`](https://github.com/tester-army/e2e/commit/856e08863442191381ef51fc251981cec01c2844)]:
  - e2e@0.15.0-canary-20260922135036

## 0.11.0-canary-20260921180210

### Minor Changes

- [#380](https://github.com/tester-army/e2e/pull/380) [`54c0dba`](https://github.com/tester-army/e2e/commit/54c0dba62fc47403564ece41ce503bb9b9ce9a08) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The engine declares the `swipeTo` pointer action and performs it as a pointer drag from the point to `target`, which is what `screen.swipe({ from, to })` sends. Pointer actions at a point now land on the nearest whole CSS pixel: the browser truncates a fractional coordinate, so a tap composed from a fractional box used to land one pixel early.

- [#392](https://github.com/tester-army/e2e/pull/392) [`f5e96d0`](https://github.com/tester-army/e2e/commit/f5e96d0cbea6bc26da1084ea3bbc49b7a7a16dd8) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The engine packages are named after what they drive, not what they are built on. `@e2edev/playwright` is now `@e2edev/web` with a `web()` factory, and `@e2edev/agent-device` is now `@e2edev/mobile` with a `mobile()` factory; the engine names in reports and telemetry follow (`web`, `mobile`). Option types rename with them (`WebOptions`, `WebConnectOptions`, `WebBasicAuth`, `MobileOptions`, `MobilePlatform`), the agent tool pack is `mobileTools` from `@e2edev/mobile/tools`, and the `device` fixture keeps its name. `PlaywrightLiveSurface` keeps its name because it hands out Playwright objects. `e2e init` writes the new packages. Replace the dependency and the import in an existing project; the old packages are deprecated on npm and receive no further releases.

### Patch Changes

- [#365](https://github.com/tester-army/e2e/pull/365) [`f7f86d9`](https://github.com/tester-army/e2e/commit/f7f86d91e87b317dea9ae076f143e20f6ba8ed98) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Rebuilt against the engine contract with the optional `finish` hook and `EnginePrepareInfo.projectRoot`; the browser engine declares neither and behaves as before.

- [#380](https://github.com/tester-army/e2e/pull/380) [`54c0dba`](https://github.com/tester-army/e2e/commit/54c0dba62fc47403564ece41ce503bb9b9ce9a08) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `screen.getByRole('image')` matches: the engine reads an `img` as the contract's `image` role but passed the query's spelling straight to the role selector, which only knows `img`, so an `image` query never found anything.
- Updated dependencies [[`54c0dba`](https://github.com/tester-army/e2e/commit/54c0dba62fc47403564ece41ce503bb9b9ce9a08), [`f7f86d9`](https://github.com/tester-army/e2e/commit/f7f86d91e87b317dea9ae076f143e20f6ba8ed98), [`2e18196`](https://github.com/tester-army/e2e/commit/2e18196b79ac724c2a274a27562ea06d7a316d02), [`9f2b73f`](https://github.com/tester-army/e2e/commit/9f2b73f9293d4cdee449bb04e4f8272477d22402), [`f5e96d0`](https://github.com/tester-army/e2e/commit/f5e96d0cbea6bc26da1084ea3bbc49b7a7a16dd8)]:
  - e2e@0.15.0-canary-20260921180210

## 0.11.0-canary-20260921154506

### Patch Changes

- [#373](https://github.com/tester-army/e2e/pull/373) [`ca5e619`](https://github.com/tester-army/e2e/commit/ca5e6196b620165dcabc383c1aaf35c44cf22690) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Relicense from MIT to Apache-2.0. The package ships the license text and a `NOTICE` file.
- Updated dependencies [[`45c08b1`](https://github.com/tester-army/e2e/commit/45c08b123e52369257433da2e133a84f2d6bdfa7), [`ca5e619`](https://github.com/tester-army/e2e/commit/ca5e6196b620165dcabc383c1aaf35c44cf22690), [`d438348`](https://github.com/tester-army/e2e/commit/d438348fda96a512cc03b51c41f1140353030003), [`b9abd60`](https://github.com/tester-army/e2e/commit/b9abd60c435935fc96816249f48315885d8ac85f), [`c1d23b2`](https://github.com/tester-army/e2e/commit/c1d23b230b8c8502f551e869710ed26f606a7469), [`ea27708`](https://github.com/tester-army/e2e/commit/ea2770804fe55857d105224355eef7b45453d665), [`195bd0d`](https://github.com/tester-army/e2e/commit/195bd0d14cc3f32440bfa140ed468dfa705d851d), [`da6b939`](https://github.com/tester-army/e2e/commit/da6b939e4c306b5dba64088599961a666f680c9a), [`fb6e336`](https://github.com/tester-army/e2e/commit/fb6e3363275991bf2baa3698f03a69574d93cb83), [`f09b69e`](https://github.com/tester-army/e2e/commit/f09b69e90a8f76172ba5e5e006e7ec10dd99c172), [`f3d61e8`](https://github.com/tester-army/e2e/commit/f3d61e8ce7a8ab9a40090ecd72c9f43557a12492), [`d746ce4`](https://github.com/tester-army/e2e/commit/d746ce4b3f568c00ac736c116a561ef4e4dc67df), [`d7d843a`](https://github.com/tester-army/e2e/commit/d7d843af9d241246d225795b7d2439cb98a27a8a), [`bd2a9a6`](https://github.com/tester-army/e2e/commit/bd2a9a6db7c23193be6a914f961c3fb178074d59), [`fb6e336`](https://github.com/tester-army/e2e/commit/fb6e3363275991bf2baa3698f03a69574d93cb83), [`e9c2914`](https://github.com/tester-army/e2e/commit/e9c2914c6d8f8d664d820b13a1fa454e9247e94b), [`91dcd30`](https://github.com/tester-army/e2e/commit/91dcd30b535331d89d197f6c5f3e8ae984e92960), [`ddf9747`](https://github.com/tester-army/e2e/commit/ddf97479d734b294f826b01b206e3b49cb7822bf), [`9fbba0b`](https://github.com/tester-army/e2e/commit/9fbba0b34c4f6a387d62914d35fc756b84ba7f8e)]:
  - e2e@0.15.0-canary-20260921154506

## 0.11.0-canary-20260917213813

### Patch Changes

- Updated dependencies [[`ba8d9ba`](https://github.com/tester-army/e2e/commit/ba8d9ba81de2879cbf216afaba0a0fe2a638cf11), [`15081f3`](https://github.com/tester-army/e2e/commit/15081f306837ebe1040fbcb2e63bd2efe283faaa), [`b558e78`](https://github.com/tester-army/e2e/commit/b558e78ba3b21cb86b20cc26bdd18aea08aa8a17), [`d3afa6b`](https://github.com/tester-army/e2e/commit/d3afa6bacb9a407d0bd85c9f8abb2135b1d8a2ac), [`ed3999e`](https://github.com/tester-army/e2e/commit/ed3999e8931693f02a1a6e1737315fcea60f341b), [`95b3d7f`](https://github.com/tester-army/e2e/commit/95b3d7f41946bdf35d5865d9619e92f16e625866), [`99f9ea8`](https://github.com/tester-army/e2e/commit/99f9ea81cf3d40d4eb7966b9a98cdea9c2df1745)]:
  - e2e@0.15.0-canary-20260917213813

## 0.11.0-canary-20260917081546

### Minor Changes

- [#309](https://github.com/tester-army/e2e/pull/309) [`edaa1f2`](https://github.com/tester-army/e2e/commit/edaa1f2bf71a72fc63a59e3af1cb04ee9adfd849) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web.frameLocator` returns a `FrameScreen`: a `Screen` scoped to the frame
  that keeps the two web-only escape hatches. `locator(selector)` reaches a
  control inside the frame that has no accessible name, label, placeholder, or
  test id, and `frameLocator(selector)` steps into a frame nested in it. Both
  compile through the same frame chain as every query in that scope, so
  actionability, settle, and `expect` retries apply unchanged. An empty
  selector at any level throws `INVALID_LOCATOR`. The portable `Screen` is
  untouched; role and label queries remain the first choice wherever the
  control has a name.

- [#317](https://github.com/tester-army/e2e/pull/317) [`2e593df`](https://github.com/tester-army/e2e/commit/2e593dfb46dc71bc1785cb0ce80c35e34c0f1a90) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Recover semantic-capture timeouts with fresh, independently masked screenshots.
  The engine contract distinguishes unavailable semantics from a valid empty
  tree. Judgments obey their vision options, and every capture respects secret
  taint. The runner retires stale references and disables trace reuse for
  affected steps. Playwright supports
  the fallback; device captures still fail closed when accessibility data
  cannot establish screenshot masks.
  
  Playwright bounds the complete semantic capture and reserves node IDs before
  the reader starts. An abandoned capture cannot reuse IDs or publish late
  references. Pixel-only evidence resets the agent's semantic screen comparison
  and stops cache probes without discarding the recovered screenshot.
  
  Reports accept judgment steps that fail before a model call without inventing
  an observation revision or verdict explanation.

- [#306](https://github.com/tester-army/e2e/pull/306) [`17283c8`](https://github.com/tester-army/e2e/commit/17283c86dabad63631064d817196ae728c3a6136) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An unlabeled text control is now named by its placeholder, in the order
  HTML-AAM gives: `aria-label`, `aria-labelledby`, the associated label,
  `title`, then `placeholder` and `aria-placeholder`, for text-like inputs and
  textareas. A bare search box observes as `textbox "Search"` instead of an
  anonymous `textbox`, and `placeholder` joins the attributes an observation
  carries, so a cached action recorded against such a field relocates by its
  placeholder on replay. An observation that hit the node cap, or could not
  enter a child frame within it, now reports `truncated` on the snapshot instead
  of ending quietly.

- [#314](https://github.com/tester-army/e2e/pull/314) [`0b513d9`](https://github.com/tester-army/e2e/commit/0b513d989e7086bd3998fd0d105dbea0fdd5d004) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Declares the `keyboard` capability: `keyboard.type` types into whatever has focus through Playwright's keyboard, clearing first with select-all and delete when asked to replace, and refuses with `NOT_ACTIONABLE` when nothing that takes keystrokes has focus in any frame (the body, a button, a link, a select, a non-text input), so keystrokes never vanish into the page; a text field, a contenteditable host, a canvas, or any other element the app made focusable takes them. `keyboard.press` sends one key to the focused element.

- [#324](https://github.com/tester-army/e2e/pull/324) [`7fcb925`](https://github.com/tester-army/e2e/commit/7fcb925d76f41f1a8558abaa57a60de4ff365868) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Declares every pointer action at a bare point (`performAt` with the full `POINTER_ACTION_KINDS`): a click, double click, right click, held click, hover, drag between two points, and a wheel gesture from a point. `secondaryTap` on a node is a right click. Nodes report `pressed` from `aria-pressed` and `level` for headings (`aria-level`, else the `h1` through `h6` digit), and a role query passes `pressed` and `level` through to the browser.

- [#318](https://github.com/tester-army/e2e/pull/318) [`4bd7e64`](https://github.com/tester-army/e2e/commit/4bd7e644e0846d69d1525f4eebc3c100dce7138e) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Add opt-in CDP transport recovery through `connect.reconnectEndpoint`. A dedicated persistent browser preserves the original page and context across disconnects, verifies their CDP identities, and invalidates stale references. Every attempt provisions a fresh browser, and dispatched operations are never repeated.
  
  Recovery and dispatch share one operation budget, with timeout exhaustion distinguished from caller cancellation. Reads from an earlier connection cannot publish stale observations, and each attempt owns its connection and recordings through cleanup.
  
  Observation-backed pointer and keyboard input requires fresh evidence after reconnect. Cancelled typing cannot continue its remaining keystrokes after a delayed focus read or key delivery.
  
  CDP attachment installs secure-field masks before exposing the context. Recovery refuses documents that lost closed shadow DOM tracking while disconnected, preventing unmasked pixels from those documents.

### Patch Changes

- Updated dependencies [[`0a4b7f4`](https://github.com/tester-army/e2e/commit/0a4b7f4fe9f3b316907ce896d21153a918f853e8), [`0b513d9`](https://github.com/tester-army/e2e/commit/0b513d989e7086bd3998fd0d105dbea0fdd5d004), [`1c9cc16`](https://github.com/tester-army/e2e/commit/1c9cc16697cb82c0a6db924f6c0f389886b2a468), [`9c835ba`](https://github.com/tester-army/e2e/commit/9c835ba64e866a8e87c1bcddc04376939edca74c), [`7fcb925`](https://github.com/tester-army/e2e/commit/7fcb925d76f41f1a8558abaa57a60de4ff365868), [`9249de2`](https://github.com/tester-army/e2e/commit/9249de20eea96fccc5b24e3747f36708eaf8edb8), [`2e593df`](https://github.com/tester-army/e2e/commit/2e593dfb46dc71bc1785cb0ce80c35e34c0f1a90), [`3524a59`](https://github.com/tester-army/e2e/commit/3524a59290da01a1adf28d83272eb5ecf0219c40), [`6016083`](https://github.com/tester-army/e2e/commit/60160830154972d31e81b10ddc90f6c63776a470), [`4c76360`](https://github.com/tester-army/e2e/commit/4c76360cb65b20c5193240b0e5a0489bd7e0c558), [`17283c8`](https://github.com/tester-army/e2e/commit/17283c86dabad63631064d817196ae728c3a6136), [`d3afa6b`](https://github.com/tester-army/e2e/commit/d3afa6bacb9a407d0bd85c9f8abb2135b1d8a2ac)]:
  - e2e@0.15.0-canary-20260917081546

## 0.11.0-canary-20260914134810

### Patch Changes

- Updated dependencies [[`5908a10`](https://github.com/tester-army/e2e/commit/5908a107f97d6f3845ed75c5676cc514b6f03dcd)]:
  - e2e@0.15.0-canary-20260914134810

## 0.11.0-canary-20260914095510

### Patch Changes

- Updated dependencies [[`f2f2e6f`](https://github.com/tester-army/e2e/commit/f2f2e6fb1024ffb4cd481f7ea571c2d29be6d6d8), [`ec3b6a1`](https://github.com/tester-army/e2e/commit/ec3b6a145a9e1a58bc70227ba4e868d7c9e3c3e5)]:
  - e2e@0.15.0-canary-20260914095510

## 0.11.0-canary-20260914081513

### Minor Changes

- [#290](https://github.com/tester-army/e2e/pull/290) [`799b29f`](https://github.com/tester-army/e2e/commit/799b29fbfa0444589b66bc0e59ab0b83ededf50c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Origin allowlists are gone, everywhere. `web({ allowedOrigins })` gated typed navigation only; a click, a redirect, or a popup reached any origin regardless, so the list guarded nothing and had to be spelled out for every subdomain a sign-in flow touched. `allowedOrigins` on a credential or a secret gated where a password could be typed; a secret is only ever typed into a field the step was handed, a password only into a password field, so that gate guarded against a model mistake at the cost of configuring every flow that leaves the app's domain, a third-party sign-in included. `app.open()`, the agent's `navigate`, and `web.goto` open any http(s) URL, `file:`, `data:`, and `javascript:` stay `POLICY_DENIED`, and a secret fills wherever the test or the step directs it. `credentials` entries are `{ username, password }`; `secrets` entries are a string or a provider, the `{ value }` object form is gone. `type_secret` now works on a device target too. What still keys on the site of `url` (its registrable domain) is invisible to config: the browser engine's `headers` reach the site and no other host, and child frames off the site stay out of observations. `basicAuth` answers a challenge from any origin, as Playwright's own `httpCredentials` does. Engine contract: `EngineAppInfo.allowedOrigins` became `site?: string`, `EngineAppDeclaration` lost `allowedOrigins`, and `sameSite`/`siteOf` are exported from `e2e/engine`. `web({ allowedOrigins })` fails at config load. If a threat model ever calls for an allowlist again, it comes back as an opt-in.

- [#291](https://github.com/tester-army/e2e/pull/291) [`abf1958`](https://github.com/tester-army/e2e/commit/abf19588677070fb86234f735614c40b7677e755) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Breaking: follows the reshaped engine contract. `web({ testIdAttribute })` names the attribute `getByTestId` and observed `testId` values read (default `data-testid`); the root config key `screen.testIdAttribute` no longer exists. `app.restart()` and `app.clearState()` land on a blank page and the runner reopens the app. Observations carry one `root` node (the document, id `root`) and `location` (the page URL).
  
  Fixed: `screen.getByTestId` now honors the configured attribute; it used Playwright's process-wide default before.

- [#294](https://github.com/tester-army/e2e/pull/294) [`c2c5df7`](https://github.com/tester-army/e2e/commit/c2c5df7df94b25a8284b69dd6bc00a459b770a59) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The runner is published as `e2e`. `@e2edev/e2e` is retired and deprecated on npm; every import, config, and peer range now names `e2e` (`e2e`, `e2e/agent`, `e2e/engine`). The engines and the GitHub reporter declare their peer dependency on `e2e`, so a project on `@e2edev/e2e` must switch the runner to `e2e` when it takes these versions. The CLI keeps its `e2e` bin name.

### Patch Changes

- Updated dependencies [[`abf1958`](https://github.com/tester-army/e2e/commit/abf19588677070fb86234f735614c40b7677e755), [`aa3b05b`](https://github.com/tester-army/e2e/commit/aa3b05bbbdd4534ef111e51b950002513998076f), [`e301105`](https://github.com/tester-army/e2e/commit/e3011054080237f6141419f738a680574308765b), [`d486e40`](https://github.com/tester-army/e2e/commit/d486e40e73bfe23ac70a99f7938f05db0ba4e30c), [`799b29f`](https://github.com/tester-army/e2e/commit/799b29fbfa0444589b66bc0e59ab0b83ededf50c), [`c2c5df7`](https://github.com/tester-army/e2e/commit/c2c5df7df94b25a8284b69dd6bc00a459b770a59)]:
  - e2e@0.15.0-canary-20260914081513

## 0.10.0

### Minor Changes

- [#272](https://github.com/tester-army/e2e/pull/272) [`dfc4feb`](https://github.com/tester-army/e2e/commit/dfc4febe46da37420643b51bb969f423800d22fe) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Breaking: `playwright` is no longer installed by this package. It is a peer dependency, `>=1.63.0 <2`, replacing the pinned `playwright` dependency the engine carried. Add it to your project:
  
  ```bash
  npm install --save-dev playwright
  ```
  
  An app that already depends on Playwright for its own product keeps its version, one copy in `node_modules`, and one browser cache; before, the engine pulled in a second copy pinned to another revision, and `playwright install` provisioned two browser sets. A version outside the range may be rejected by the package manager as an unmet peer (npm's `ERESOLVE`), so upgrade `playwright` within `>=1.63.0 <2`. The floor is 1.63 because `basicAuth` maps to the per-origin `httpCredentials` list that release added. Projects scaffolded with `e2e init` need no change: init now adds `playwright` alongside the engine.

- [#258](https://github.com/tester-army/e2e/pull/258) [`c553b61`](https://github.com/tester-army/e2e/commit/c553b614def4da798be5bfa3f7f04591dc253b69) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The engine declares `tapAt`: a click at one viewport point in CSS pixels with no
  element resolved behind it, which the agent's `tap_at` uses when the point the
  model named in a screenshot lands on nothing the tree lists. Nodes inside same-origin
  iframes now carry boxes in the top-level viewport's coordinates rather than
  their own document's, so a hit test over the screenshot resolves them.

## 0.9.0

### Minor Changes

- [#260](https://github.com/tester-army/e2e/pull/260) [`da6323e`](https://github.com/tester-army/e2e/commit/da6323e555292c921ffc9771960cb164119f6f7e) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Observations now reach two kinds of content a person sees and the tree did not.
  
  Closed shadow roots: a context init script wraps `Element.prototype.attachShadow`
  before any page script runs and records each closed root by its host; the
  in-page reader walks those roots exactly like open ones. Third-party storefront
  widgets (returns, upsell, consent) render checkout buttons and links this way,
  and until now every model scrolled for a control that could not appear until
  the step budget ran out. Node ids and refs work inside these roots as
  everywhere else, so `tap`, `fill`, and the other actions reach them. Playwright
  locators (`screen.getByRole`) still cannot, as before. Screenshot masking
  follows: a registered selector engine, `e2e-closed=<css>`, matches inside the
  recorded roots, so a password field there is covered in observation pixels and
  artifact screenshots like any other. Declarative `<template shadowrootmode="closed">` roots are
  not attached by script and stay out of reach.
  
  `display: contents` elements: such an element generates no box, so its empty
  client rect list read as hidden and its whole subtree was dropped. Shopify's
  one-page checkout form is styled this way, which left every Shopify checkout
  without a single field in the tree. The element itself stays out of the tree
  unless it carries semantics; its children now decide their own visibility.

## 0.8.0

### Minor Changes

- [#247](https://github.com/tester-army/e2e/pull/247) [`f11f881`](https://github.com/tester-army/e2e/commit/f11f8813e5cb6c77eaab339f2ac2074e8491478a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web()` takes `headers` and `basicAuth`, so an app behind a gate - a
  Vercel preview under deployment protection, an ngrok tunnel with its
  interstitial, a staging host behind HTTP basic authentication - is reachable
  on every path onto the page, `agent.act` included, where before
  only a `web.route` handler in a deterministic test could add a header.
  `headers` ride every request bound for an allowed origin and no other, so a
  bypass secret never leaves the app it unlocks; `basicAuth` answers a `401`
  challenge from an allowed origin only. Both are validated at config load.

### Patch Changes

- [#245](https://github.com/tester-army/e2e/pull/245) [`38d4424`](https://github.com/tester-army/e2e/commit/38d4424eb1fd2e16ab5fd2fb1fc6b64862ced3a7) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `stopTrace` returns every trace archive the attempt wrote, in order, when a restart or a state reset cut the trace (`trace/trace-part<n>.zip` before `trace/trace.zip`), so the runner registers and redacts each segment instead of only the final one.

## 0.7.1

### Patch Changes

- [#239](https://github.com/tester-army/e2e/pull/239) [`5b6f594`](https://github.com/tester-army/e2e/commit/5b6f5947a5e64a1cbb3575d3a9424afdcbb0b2e2) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A node an exact label query or a display-value query found is pinned to its
  element. Such a match is one candidate among many (every labelable control,
  every input with a value), and its ref used to re-resolve by position when the
  action ran, so a page that inserted or removed an element in between made the
  action land on a neighbor: a `fill` on a "Project Name" field hit a button
  and failed as "not an input". The handles are taken first and the semantics
  are read from those very handles, so what was read and what is acted on are
  one set of elements. Handles that did not match are released at once, and a
  located element ref is released when the registry prunes or clears it, so a
  long attempt no longer accumulates browser objects.

## 0.7.0

### Minor Changes

- [#226](https://github.com/tester-army/e2e/pull/226) [`adbc92c`](https://github.com/tester-army/e2e/commit/adbc92c928c6d1d28e65773ccbe58876f4de14a4) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Both engines declare their platform on the handle: `web` for playwright, the
  `platform` option for agent-device. A target that names them no longer has to
  repeat it. Both engines now require `@e2edev/e2e` 0.8 or newer (peer range
  `>=0.8.0 <1`): an older runner rejects `platform` as an unknown engine key,
  and could still send `states.hidden` in a role query, which these engines no
  longer read.

- [#233](https://github.com/tester-army/e2e/pull/233) [`a659f5f`](https://github.com/tester-army/e2e/commit/a659f5f5fcfc0fa97b5b460fa595d8bbf558cd0a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Video recording. With `artifacts: ['video']` or `--video`, the engine screencasts the attempt's page to `video/video.webm` at the attempt's viewport size, one segment per page: a restart or a state reset opens a new page and continues in `video/video-part<n>.webm`.

- [#225](https://github.com/tester-army/e2e/pull/225) [`47be7f8`](https://github.com/tester-army/e2e/commit/47be7f867da427cfa05f999c9af32ed5fd6eb6ba) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `SelectOption` on the engine contract gains a `{ value }` variant. Playwright
  selects by the option's `value` attribute; the device engine's `selectOption`
  stays `UNSUPPORTED_CAPABILITY` for every variant.

### Patch Changes

- [#234](https://github.com/tester-army/e2e/pull/234) [`7d4ca98`](https://github.com/tester-army/e2e/commit/7d4ca981917114ad5f5955805fea7b235d6e932b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A control's name and its labels no longer include text marked `aria-hidden`.
  A required field whose label ends in a hidden asterisk was named
  `"Display name*"`, so `getByLabel('Display name')` and `getByRole('textbox',
{ name: 'Display name' })` found nothing while every screen reader said
  "Display name". Names follow the accessible name computation: aria-hidden
  subtrees are dropped, CSS-hidden ones stay out as before, and hidden text
  between visible fragments is skipped too. Screen text is untouched:
  `getByText('Display name*')` still finds the label, and a node's `text` still
  reads as a person sees it. An exact label query is now decided by the engine
  over every labelable element in scope (button, input, meter, output, progress,
  select, textarea, and anything with `aria-label` or `aria-labelledby`),
  matching any of the element's labels (an `aria-label`, an `aria-labelledby`
  target, or an associated `<label>`) the way Playwright's `getByLabel` does; as
  a scope or `has` filter it composes through Playwright's substring label match.

- [#223](https://github.com/tester-army/e2e/pull/223) [`68620ef`](https://github.com/tester-army/e2e/commit/68620ef7459739f89f7846decd54af1c8e5105e9) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Role queries no longer read a `hidden` state from the query: the engine
  contract dropped it. Playwright's role locator keeps its default of matching
  only nodes exposed to assistive technology; the device engine skips hidden
  nodes in role queries as it did by default.

## 0.6.1

### Patch Changes

- [#194](https://github.com/tester-army/e2e/pull/194) [`d9ecd33`](https://github.com/tester-army/e2e/commit/d9ecd338d8f7c34f79395c874c2f975fe55094eb) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Both engines now require `@e2edev/e2e` 0.5.0 or newer. They import
  `@e2edev/e2e/engine`, which 0.5.0 introduced (0.4.x shipped `/backend`), so
  the old `>=0.4.0` range allowed an install whose every import failed.

- [#205](https://github.com/tester-army/e2e/pull/205) [`76aaeb1`](https://github.com/tester-army/e2e/commit/76aaeb16b642c12d8a6f4dfb3d899a579b814e44) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Release observation metadata after each capture so repeated agent observations do not retain earlier node arrays in the browser.

## 0.6.0

### Minor Changes

- [#175](https://github.com/tester-army/e2e/pull/175) [`766cf52`](https://github.com/tester-army/e2e/commit/766cf52c0db44be69d05079fa4f97726c3e5fa15) Thanks [@devin-ai-integration](https://github.com/apps/devin-ai-integration)! - Node.js 22.12 is the floor. Node 20 reached end of life in April 2026; the
  `engines` field, the CLI's startup check, and the docs now all say 22.12.

- [#167](https://github.com/tester-army/e2e/pull/167) [`bbe8420`](https://github.com/tester-army/e2e/commit/bbe842042737f5df92766628429e5eb1cf67239f) Thanks [@devin-ai-integration](https://github.com/apps/devin-ai-integration)! - Add `toBeFocused` and `toHaveAttribute` locator matchers, and make `getAttribute` read any attribute present on the element.
  Add `expect(web).toHaveClass(target, expected)` to the web fixture.

### Patch Changes

- [#161](https://github.com/tester-army/e2e/pull/161) [`41612dc`](https://github.com/tester-army/e2e/commit/41612dcf44e6e395d578a23c09cf1dd451231095) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Package and CLI descriptions no longer call e2e a "standard".

- [#168](https://github.com/tester-army/e2e/pull/168) [`1ef5b00`](https://github.com/tester-army/e2e/commit/1ef5b003b62a588f554ad567f9d1f4540ffd8b35) Thanks [@devin-ai-integration](https://github.com/apps/devin-ai-integration)! - READMEs and CLI help use the scoped package names (`@e2edev/e2e`,
  `@e2edev/web`, `@e2edev/mobile`) on every install line, point at
  the Fern docs instead of e2e.dev, and describe e2e as an open framework for
  agentic end-to-end testing.

## 0.5.0

### Minor Changes

- [#154](https://github.com/tester-army/e2e/pull/154) [`1d352b3`](https://github.com/tester-army/e2e/commit/1d352b3ee98a02d239c95e4055b4bb5219d7edfc) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The app under test is declared by the engine that drives it, not by the
  config. The top-level `app` key (`url`, `command`, `readyUrl`, `services`,
  `allowedOrigins`, `environment`, `identity`) is gone, and so is the runner's
  `APP_URL` fallback: the browser engine takes the same fields as options,
  `web({ url, command, services, ... })`, and the device engine derives
  the identity from the app it pins (`mobile({ platform, app })`, or an
  explicit `identity`). Two web targets on one app each name it; services and
  commands declared identically by several targets start once.

  For engine authors, the `app` manifest of `defineEngine` carries the
  declaration (`EngineAppDeclaration`) beside its hooks, and the runner
  resolves it per target: navigation policy, cache and session identity, the
  report's target record (`baseOrigin` is now absent for a surface without a
  URL), and the app process all read from there. A device target can finally
  declare a stable identity without inventing a URL. `@e2edev/e2e/engine` also
  exports `obj`, the one-call replacement for the conditional-spread
  idiom when a declaration is built from optional inputs.

  Migrate by moving the `app` block into the engine factory:

  ```ts
  // before
  app: { url: 'http://localhost:3000' },
  targets: [{ name: 'web', platform: 'web', engine: web() }],
  // after
  targets: [{ name: 'web', platform: 'web', engine: web({ url: 'http://localhost:3000' }) }],
  ```

- [#154](https://github.com/tester-army/e2e/pull/154) [`1d352b3`](https://github.com/tester-army/e2e/commit/1d352b3ee98a02d239c95e4055b4bb5219d7edfc) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Rename the "backend" concept to "engine" everywhere. The authoring import is now `@e2edev/e2e/engine` (`defineEngine`, `EngineHandle`, `EngineError`, `EngineFixtureContext`, ...), a target names its engine as `engine: web()` in `e2e.config.ts`, the error code `BACKEND_FAILURE` is now `ENGINE_FAILURE`, and the `backend` provenance field in the report and session schemas is now `engine`. `@e2edev/e2e/backend`, `defineBackend`, `backend:` and `BACKEND_FAILURE` are gone; update the import path, the config key, and any code matching on the error code or reading provenance.

### Patch Changes

- [#145](https://github.com/tester-army/e2e/pull/145) [`24a5763`](https://github.com/tester-army/e2e/commit/24a5763e8bf234d481778d19f420f83335cc6e48) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `getByDisplayValue(...)` now supports `first()`, `last()`, `nth()`, and `filter({ hasText, has })` in the playwright engine, so a display-value locator can be narrowed, acted on, and asserted like every other query. Positions apply to the value-filtered matches, not to every form control on the page. Previously any refinement failed with `UNSUPPORTED_CAPABILITY: displayValue queries cannot be used as scopes or filters in this engine`. The two compositions Playwright's locator chain cannot express remain unsupported and now say so precisely: a display-value query as the scope of a child query, and as a `has` filter.

- [#149](https://github.com/tester-army/e2e/pull/149) [`f810e23`](https://github.com/tester-army/e2e/commit/f810e2324b02b189cbbb6242a55da5d587285932) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Every `screen` query accepts `visible: true`, which drops nodes the platform reports as hidden before the exactly-one rule runs: `getByText('No memories yet', { visible: true })` resolves the copy a person sees even while a framework keeps a `display:none` twin in the document after a reload. Omitted or `false` keeps every match, so existing `LOCATOR_AMBIGUOUS` failures still fire. The predicate is the node's own `hidden` state, the one `toBeVisible()` reads, and it composes with scopes, `filter`, `first`, `last`, and `nth`. `getByTestId` gains the same optional `{ visible }` argument.

  The engine contract's `SemanticQuery` carries the flag as `visible`; the Playwright and agent-device engines evaluate it from the hidden state they already report, and the harness holds a top-level query to the same predicate as a backstop.

## 0.4.0

### Minor Changes

- [#133](https://github.com/tester-army/e2e/pull/133) [`d14a79c`](https://github.com/tester-army/e2e/commit/d14a79c0420e25a2db9244bff4e107af42395a04) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `surfaceOf(handle)` exposes the live `Page` and `BrowserContext` behind a
  `web()` handle to agent-side code, the way `@e2edev/mobile`
  exposes its device surface. A step executor that replaces the toolset
  wholesale can now drive the page e2e itself opened, instead of attaching a
  second browser it cannot reach. Both accessors read the current attempt and
  throw `INVALID_STATE` before it exists; the harness remains the notary for
  what it witnesses, and a caller here acts out of band.

### Patch Changes

- [#131](https://github.com/tester-army/e2e/pull/131) [`04f4a43`](https://github.com/tester-army/e2e/commit/04f4a43574c65dbb6b1cdb406da569727f56368c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An exception thrown by the page inside `web.evaluate` is now a test failure,
  `EVALUATE_FAILED`, carrying the page's own message, as the spec's evaluation
  rules describe. It was reported as infrastructure (`BACKEND_FAILURE`, exit
  code 3) with Playwright's call prefix in front of the message, so a script
  that failed a check read like a broken browser. A page-side result envelope
  distinguishes these exceptions from transport failures. Timeouts, page and
  browser closure, crashes, protocol failures, and a document lost to navigation
  keep their infrastructure classification.

- [#129](https://github.com/tester-army/e2e/pull/129) [`c4b74ee`](https://github.com/tester-army/e2e/commit/c4b74ee4fdbbd00bc919a4b287250c5f0e2234f3) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Replace the keyed browser pool with a single shared connection per worker, preserving reconnect and in-flight launch cleanup.

- [#132](https://github.com/tester-army/e2e/pull/132) [`bc87f15`](https://github.com/tester-army/e2e/commit/bc87f15b3b62258f8e9c059873e1f89a67ba27de) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Keep secret redaction and pixel taint with the live session across serial members. Route device model screenshots through guarded observations and reserve project-tool action budgets before dispatch, serializing mutations with grammar actions.

  Add explicit fixture operation declarations, preserve legacy factories, mark contributed assertions as verification steps, and isolate asynchronous step attribution. Share cancellation helpers; deprecate optional tool annotations whose replay and secret semantics are not implemented.

  Preserve fixture object identity and mutable state when recording declared operations, and retain artifacts and viewport metadata attached before a legacy synchronous failure.

  Bound device located references and reuse snapshot location metadata. Both reference backends require e2e >=0.4.0 for the new fixture and lifecycle helpers.

## 0.3.0

### Minor Changes

- [#115](https://github.com/tester-army/e2e/pull/115) [`b08a668`](https://github.com/tester-army/e2e/commit/b08a668eed39e3d68b5f5d15335eef9895bdb15f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Backends get a `prepare` hook: once per run and target, in the runner process,
  before any worker starts and outside every launch budget. The Playwright
  backend installs a missing browser there instead of inside `init`, so a
  first-run download is no longer charged against `launchTimeout`, no longer runs
  once per worker, and its progress streams as new `notice` run events. The list
  reporter prints those above its live status block, where before the block's
  repaint erased the download output written to a worker's stderr and a first run
  looked hung on a spinner.

- [#113](https://github.com/tester-army/e2e/pull/113) [`6a2918c`](https://github.com/tester-army/e2e/commit/6a2918cf98117d5c06a815422498923ee2c1c043) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Observation node ids are stable per element: the reader stamps an id on each
  element the first time it is observed and reads it back afterwards, so an
  element keeps its id across observations for as long as it lives in the
  document, and an executor can diff two observations instead of re-reading
  the screen. Closed `<select>` controls list their options (up to 60) as child
  nodes. Table rows and cells are observed as `row`, `cell`, and
  `columnheader` nodes instead of being flattened into their text and buttons,
  so a control inside a row can be told apart from the same control in the
  next row.

## 0.2.0

### Minor Changes

- [#114](https://github.com/tester-army/e2e/pull/114) [`e19b826`](https://github.com/tester-army/e2e/commit/e19b826a7f2a944122099851803f6961f107cf86) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Publish under the `@e2edev` npm scope as restricted (private) packages: the core package `e2e` is now `@e2edev/e2e`, beside `@e2edev/web` and `@e2edev/mobile`. Entry points move with the name (`@e2edev/e2e/agent`, `@e2edev/e2e/backend`, `@e2edev/e2e/run`); the `e2e` CLI binary keeps its name. Provenance is off while the packages are private, since npm only attests public packages.

- [#101](https://github.com/tester-army/e2e/pull/101) [`8c97039`](https://github.com/tester-army/e2e/commit/8c9703906c476af6dea063c44ddc179399b102e5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking.** Playwright is a backend, and core knows no platform (RFC0002
  step 2'). The bumps stay `minor` under the 0.x policy, but the shapes below
  are removed or changed and a project upgrading must migrate its config and any
  backend it wrote.

  Removed:

  - `@e2edev/e2e/driver`, `defineDriver`, and every driver-SPI type; the `driver:` and
    `browser:` target keys; the top-level `browser` config key; the implicit
    zero-config web target. `targets` is required and a target is
    `{ name, platform, backend? }`.
  - The `actions` verb object on a backend (`actions: { tap, type, press,
select, scroll, navigate, back }`). Every node action is now
    `perform(ref, action, context)` taking one `LocatorAction`; viewport scroll
    is `swipe(direction, momentum, context)`; `navigate` and `back` live under
    `app: { navigate?, back?, restart?, clearState? }`. The `actions` capability
    means `perform` is declared, and the agent offers the model only the verbs
    the backend declares.
  - `artifacts: ['video']` is no longer accepted in config, and `video` is gone
    from the report's `artifactCapabilities` (a fixture may still attach a
    `video` artifact).
  - `DRIVER_FAILURE` is now `BACKEND_FAILURE`.

  Changed:

  - `Backend.version` is required (a non-empty string): it is provenance and
    keys the trace cache.
  - `endAttempt(context)` and `dispose(context)` receive a
    `BackendCleanupContext` (`{ signal, timeoutMs }`) whose `signal` aborts when
    the cleanup budget is spent. `dispose` runs whether or not `init` ran, and
    `init` may run again after `dispose` on the same handle.
  - `defineBackend` validates the nested `state`, `artifacts`, and `app`
    manifests (closed keys, function members), binds every method so a class
    instance is a valid body, and rejects unknown nested keys with
    `INVALID_CONFIG`.
  - `BackendInitInfo.app.baseUrl` and `BackendFixtureContext.app.baseUrl` are
    optional; absent when no app URL is configured.
  - `Web`, `WebRoute`, `WebResponse`, `RouteFulfillResponse`, `Cookie`,
    `Dialog`, and `WebExpectation` moved out of `e2e` into `@e2edev/web`.
    `expect(fixture)` routes to whatever expectation surface a backend attaches
    through `BackendFixtureContext.expectable`. Every `web` method call,
    including `url()`, `title()`, and `cookies()`, is now a recorded step.
  - Reports and session envelopes record `backend: { name, version, spiVersion }`
    instead of `driver`, drop `browser`/`browserVersion`/`viewport` from target
    provenance, and step events use kind `backend` (spec `suiteVersion` 0.6.0).

  Added:

  - `@e2edev/web` exports `web(options)`: a `defineBackend` handle
    with observation, actions, location, state, artifacts, and the contributed
    `web` fixture. `browser` and `viewport` are its options. It also exports
    `test` typed with `web`; `expect` and `credentials` still come from `e2e`.
  - `@e2edev/e2e/backend` exports `BACKEND_ERROR_CODES` and
    `RETRYABLE_BACKEND_ERROR_CODES` (`NODE_STALE`, `FRAME_NOT_FOUND`).
  - `@e2edev/e2e/backend` exports the semantics the spec requires every backend to
    reproduce exactly: `TestError`, `ConfigurationError`, `InfrastructureError`,
    `matchesText`, `toTextPattern`, `describePattern`, `urlMatches`,
    `pollCondition`, `Deadline`, and `validateJsonValue`. The `@e2edev/e2e/internal`
    subpath is removed; a backend package depends on `@e2edev/e2e/backend` only.
  - `defineTool` accepts `platforms` to scope a tool pack to targets by
    platform, and `StepExecutorContext.target` names the target a step runs on.

  Migration:

  ```ts
  // before
  export default defineConfig({
    browser: "chromium",
    targets: [{ name: "web", platform: "web", driver: "playwright" }],
  });

  // after
  import { web } from "@e2edev/web";

  export default defineConfig({
    targets: [
      {
        name: "web",
        platform: "web",
        backend: web({ browser: "chromium" }),
      },
    ],
  });
  ```

  A backend written against the earlier `@e2edev/e2e/backend` draft moves its `actions`
  verbs onto `perform` (switch on `action.kind`), its viewport `scroll` onto
  `swipe`, its `navigate`/`back` under `app`, declares `version`, and accepts
  the cleanup context on `endAttempt`/`dispose`.

- [#105](https://github.com/tester-army/e2e/pull/105) [`f64b191`](https://github.com/tester-army/e2e/commit/f64b1917d3f87b84e83e7475ec9368068fc7b3ec) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web({ connect })` attaches to a remote browser over the Chrome DevTools
  Protocol instead of launching a local one. `connect.cdpEndpoint` is an async
  resolver called at worker init, and again on any reconnect, so a hosted browser
  whose endpoint is provisioned per run — a cloud session URL not known at config
  load — resolves each time the pool needs it. CDP attach is chromium-only (the
  factory rejects another engine as `INVALID_CONFIG`), a local launch skips the
  browser-install step it no longer needs, and disposing the backend detaches the
  CDP session without killing the remote process the host owns.

- [#20](https://github.com/tester-army/e2e/pull/20) [`1e21658`](https://github.com/tester-army/e2e/commit/1e21658c949900be0191221a468647e43b6ddf2a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Move the Playwright driver into its own `@e2edev/web` package.

  `e2e` no longer depends on `playwright`, so installs that drive another backend
  no longer download a browser. `driver: 'playwright'` still works and is still
  the default for web targets; the runner now loads the driver from
  `@e2edev/web`, which it declares as an optional peer dependency.

  **Upgrading:** install the driver alongside the runner.

  ```bash
  npm install --save-dev @e2edev/e2e @e2edev/web
  ```

  A target that names the driver without the package installed now fails config
  resolution with `DRIVER_NOT_INSTALLED` and exit code 2, naming the package to
  install.

  Also in this release:

  - Drivers can implement an optional `prepare` hook, run once before any session
    launches, for slow one-time provisioning. Browser downloads now happen there,
    so they are never charged against a launch timeout for any driver, not just
    the built-in one. A failing `prepare` aborts the run as an infrastructure
    error instead of a test failure.
  - The list reporter now prints run-level errors. Previously a run that failed
    during config, collection, or provisioning exited non-zero with the reason
    only in `report.json`.
  - The `e2e/playwright` subpath export is removed; import from
    `@e2edev/web` instead.

- [#78](https://github.com/tester-army/e2e/pull/78) [`61b31dd`](https://github.com/tester-army/e2e/commit/61b31dd95e431804e5bdb17a37da325d4dca10ef) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Locate nodes that no query can name, and observe shadow roots and `data:` frames.

  An agent step whose target has no accessible name, test id, placeholder, or text
  used to fail with `LOCATOR_NOT_FOUND` before it looked at the page. The model had
  already selected the right node; the runner discarded it because no portable
  query could be derived from it — so the agent tier failed hardest on exactly the
  controls that have no deterministic address either, such as an input whose label
  is the table cell beside it.

  The locate sweep now falls through to the two paths that need no query:

  - the node's **observed reference**, which the driver backs with the element
    itself, and
  - the driver's **platform selector** for the node when it has an anchored one, in
    which case the located node carries a real locator instead of a reference and
    so survives into the cache and into `dragTo`. Recorded as the
    `locate.selector` policy decision.

  Both paths re-read the live node and require its recorded identity before acting,
  exactly as replay does, so a stale selection is still a miss rather than a blind
  dispatch. `poll: false` callers keep their early exit for escalation.

  One observation gap closes alongside it in `@e2edev/web`: **open shadow
  roots are walked**, so a control that exists only in a shadow tree is now
  selectable. Slotted content is not double-counted — slotted elements are
  light-DOM children, and the shadow tree holds `<slot>` placeholders rather than
  copies. A closed root stays invisible, as it is to a person reading the page.

  Empty painted rectangles are observed, and a drag can end on one.

  A drop zone, a colour swatch, a chart placeholder: an element defined by being
  empty carries no role, name, text, or test id, so the observation walk skipped it
  and no instruction could name it. An empty element that paints something — a
  border, an outline, a background of its own — and is at least 12 CSS pixels on
  each side is now reported with the role `box`. Nothing else changes: an unpainted
  spacer of the same size is still omitted, because a person cannot see it either.

  `dragTo` also no longer requires a locator on both sides. `Locator.dragTo` takes
  two locators, so a destination the agent reached through its observed reference
  made the whole verb unavailable — exactly for the elements that have no locator.
  When either endpoint is reference-backed the driver drives the pointer instead,
  which is also what makes HTML5 drag-and-drop commit, since it needs a real
  `dragover`. A drag whose _source_ is reference-only still fails: `dragTo` locates
  twice and every observation disposes the generation before it, so the source
  handle does not survive to the dispatch. That is an observation lifecycle
  question, not a drag one.

### Patch Changes

- [#86](https://github.com/tester-army/e2e/pull/86) [`347aa7d`](https://github.com/tester-army/e2e/commit/347aa7ded66fd774ffe859399a3c030cd405df3b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `agent.act()` ships on a harness-owned step-executor socket (RFC0001 v0).

  The harness owns each planned step — observation redaction, the action
  grammar (`tap`, `type`, `typeSecret`, `press`, `select`, `scroll`,
  `navigate`), budgets, deadlines, origin policy, and recording — and delegates
  only the thinking to a pluggable `StepExecutor`, configured as the `agent`
  value itself: `agent: createAgent({...})` or any hand-rolled executor (there
  is no `executor` key). The `@e2edev/e2e/agent` entrypoint exports `createAgent` (the
  built-in AI SDK tool-loop executor), `createToolLoopExecutor` (the chassis:
  verdict tool, hard stops, loop guards, wind-down, `--debug` transcripts), and
  `defineTool` for annotated project tools. Verdicts are ternary: `blocked` is first-class
  in the report (step and run status) with a closed category taxonomy
  (credentials, environment, seed_data, test_setup, automation). `Secret`
  values flow into `act` params as placeholders and fill only through the
  authorized `typeSecret` action. With a custom executor, `agent.assert` also
  dispatches through the socket.

  Breaking changes:

  - The AI SDK (`ai`) is now an optional peer dependency (`^7.0.0`) instead of
    a hard dependency. Model-backed calls require it installed; deterministic
    suites and custom executors run without it.
  - `reporters` accepts only `'list' | 'json'` (the unimplemented `'html'`
    value is removed) and defaults to `['list']`.
  - The `limits` block accepts only enforced keys; the ten
    validated-but-unenforced keys (`maxDiscoveredResults`, `maxArtifactBytes`,
    `maxArtifactTotalBytes`, `maxDownloadBytes`, `maxDownloads`,
    `maxReportBytes`, `maxTerminalFieldBytes`, `maxModelCallsPerStep`,
    `maxActionStepsPerStep`, `maxEstimatedCostUsd`) are rejected.
  - `report-1` documents changed (limits/usage blocks, `blocked` statuses, new
    error codes); the conformance `suiteVersion` is now 0.2.0.
  - `verifyDriver` and its conformance types are removed from `@e2edev/e2e/driver`
    until the harness can actually run vectors.

- [#107](https://github.com/tester-army/e2e/pull/107) [`e0ac8af`](https://github.com/tester-army/e2e/commit/e0ac8af5ca2247eef0962945b7500efede1bbb8d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Observation and lifecycle hardening in the browser backend:

  - One deadline bounds a whole observation: settling, the main document, every
    same-origin iframe, and the pixels each spend from what remains, so nested
    frames can no longer stretch one `observe` past the operation budget.
  - An observation cancelled by the harness no longer publishes its handle
    generation over the one the caller still holds refs into.
  - `locate` no longer derives a CSS selector for every matched element on every
    assertion poll; nothing consumed it. The tree walk memoizes role, name, and
    direct text per element and reuses the computed style it already holds, and
    each document is read with one fewer protocol round trip.
  - A function dialog handler that returns without calling `accept` or `dismiss`
    now has the dialog dismissed and fails the next step with `INVALID_STATE`
    instead of leaving the page blocked behind it.
  - A first-run browser download and the browser launch honour the init signal.
  - A trace segment that cannot be written during `clearState` or session
    restore is best-effort and can no longer leave the surface on the old context.

- [#79](https://github.com/tester-army/e2e/pull/79) [`bc0f377`](https://github.com/tester-army/e2e/commit/bc0f377a0a2b5c9e9cea5cfffbcf94a1e8dcd7ae) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Harden the boundary between the runner and an out-of-tree driver.

  A driver's `DriverError` is now recognized structurally rather than with
  `instanceof`. A driver imported by a config file resolves through a different
  module registry than the runner, so the two hold different copies of the class
  and `instanceof` misses. Every typed driver failure then lost its taxonomy: a
  retryable `NODE_STALE` stopped being retried and surfaced as a generic failure
  instead of a recoverable race. This affects any driver package, including
  `@e2edev/web` whenever a project ends up with more than one copy of
  `e2e` resolved.

  Builds now clear `dist` before compiling. `tsc` only writes files, so output
  whose source has since moved or been deleted survived every later build and was
  published: after the Playwright driver moved out of `e2e`, the `e2e` tarball
  still carried a full copy of the old `dist/playwright` tree.

- [#107](https://github.com/tester-army/e2e/pull/107) [`e0ac8af`](https://github.com/tester-army/e2e/commit/e0ac8af5ca2247eef0962945b7500efede1bbb8d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Correctness and speed fixes across the runner's support layers:

  - `agent.act` params and `web.evaluate` values that reach the same object by
    two paths are no longer rejected as cycles.
  - A setup test filtered out by its own `platforms` list can no longer be
    promoted to run on a target it excluded; a consumer that needs it is a
    collection error, as for a missing capability.
  - Trace start and end paths pass the secret redactor before they are written;
    a redacted path marks the trace non-replayable. The start-path precondition
    now compares by pathname like the end postcondition, so a differing query
    string no longer cold-misses the cache.
  - Negated assertions with a budget shorter than the one-second grace window
    can pass again; `toHaveCount` polls within its assertion deadline.
  - Replay relocation projects each observed node once per observation instead
    of once per recorded action per tier; wire regexps are compiled once; text
    sanitizing and UTF-8 truncation are single-pass; value matchers format
    failure messages only on failure; test discovery skips dot-directories.
  - Dead code removed: the unused `internal/backend-text` module, the unused
    `selectorExpression`, and several exports that had no consumer.

- [#74](https://github.com/tester-army/e2e/pull/74) [`9334e8f`](https://github.com/tester-army/e2e/commit/9334e8f35cbaacbe61b10b3489ea87a920aeb99a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Ship package metadata for the registry: repository, homepage, bug tracker,
  keywords, and the MIT `LICENSE` file. Releases publish under the `beta`
  dist-tag while the surface stabilizes, so `latest` is not moved.

- [#107](https://github.com/tester-army/e2e/pull/107) [`e0ac8af`](https://github.com/tester-army/e2e/commit/e0ac8af5ca2247eef0962945b7500efede1bbb8d) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `web.route` registers on the browser context, not the current page: a route
  now applies before the first page opens, to popups, and across `app.restart()`,
  `app.clearState()`, and session restore, as the attempt-scoped contract in the
  spec requires. Previously a stub silently stopped firing after any of those.
