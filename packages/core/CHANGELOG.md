# @e2e-dev/core

## 0.27.0

### Minor Changes

- **Breaking:** Bind `unique()` inputs to field fills so a matching label or row ID cannot redirect a replayed action. ([#3654](https://github.com/e2e-inc/e2e/pull/3654))
  
  #### Migration
  
  Re-record existing `unique()` steps. Use one submit per step and name the button and fixed choices in the instruction or plain params. Unsupported steps call the model on every run and fail under `--strict-cache`.
  
  Custom executors should pass the JSON Pointer from `step.inputParams` to `actions.typeParam`. Implement this method in action adapters. Custom cache stores must accept `{ param: string }` alongside literal strings for recorded fills.
  
  ```diff
  - await actions.type(target, name)
  + await actions.typeParam(target, '/name')
  ```

- **Breaking:** Replace engine-defined fixtures with members on the automation context. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))
  
  #### Migration
  
  Declare the context once. Tests receive the same `context`, `context.app` and `context.screen` as the `context`, `app` and `screen` fixtures.
  
  ```ts
  import type { ContextBase, EngineExtensionOf, EngineRuntime } from '@e2e-dev/core/engine';
  
  interface PrinterContext extends ContextBase<'printer'> {
    print(): Promise<void>;
  }
  
  type PrinterRuntime = EngineRuntime<EngineExtensionOf<PrinterContext>>;
  ```
  
  Return the runtime from `start()`. Implement `print` in the handle's `extend()` hook. The `screen` and `keyboard` hooks receive a bound step factory. Read `call.screenId` in each step. Return `{ screens, primaryId, activeId }` from `screens.list()`.
  
  Implement `navigate` and `back` on the session handle. Extensions cannot replace core screen methods. If your context declares metadata fields, supply the `metadata` object even when every field is optional.
  
  When you need a concurrency limit, return `{ limit }` from `provision()`. Engines reserving devices or browsers receive `demand` and return `resources`. Each runtime receives one JSON-safe `resource` in `start`. Use the opaque `id` from `launch` to name external recordings.
  
  For a context that declares `newScreen()`, implement `screens.open` on every handle. Implement `screens.url` to provide `screen.url()`. Implement `screens.title` for a direct title read, or core uses the title from `screens.list`.
  
  Replace `expectable` and `assertScreenLocator` with ordinary context or screen reads and `expect.poll()` in tests. The runner handles polling, negation and assertion messages. The internal DOM package drops `describeExpectedUrl`.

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

- **Breaking:** `launch()` returns an isolated context. Use `await using context = await launch(web({ app }))` for a single client. For explicit cleanup, call `context.dispose()`. Use `app.close()` when you plan to reopen the app. To share an engine, create a lazy owner with `prepare()` and pass it to each launch. ([#2969](https://github.com/e2e-inc/e2e/pull/2969))
  
  ```ts
  import { launch, prepare } from '@e2e-dev/core';
  import { web } from '@e2e-dev/web/engine';
  
  const app = { url: 'https://shop.example.com' };
  await using runtime = prepare(web({ app }));
  await using alice = await launch(runtime, { name: 'alice' });
  await using bob = await launch(runtime, { name: 'bob', overrides: { locale: 'pl-PL' } });
  ```
  
  The first launch starts the runtime. Each client closes independently. Closing the runtime closes any remaining clients.
  
  #### Migration
  
  ```diff
  - import { launch } from '@e2e-dev/core';
  - await using host = await launch(web(), { app: { url }, secrets: { PASSWORD } });
  - await using session = await host.newSession();
  - await session.app.open('/login');
  - await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));
  + import { launch, secrets } from '@e2e-dev/core';
  + await using context = await launch(web({ app: { url } }), { secrets: { PASSWORD } });
  + await context.screen.navigate('/login');
  + await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
  ```
  
  Configure named agents and replay on `launch()`. Each context records verified steps under its name.
  
  ```diff
  - const agent = createAgent(session, { model, cache });
  - await agent.act('Apply the coupon', { cacheKey: 'checkout' });
  + await using checkout = await launch(web({ app: { url } }), { agents: { default: { model } }, cache, name: 'checkout' });
  + await checkout.screen.navigate('/cart');
  + await checkout.agent.act('Apply the coupon');
  + await checkout.screen.getByText('Discount applied').waitFor();
  ```
  
  | Removed | Use |
  | --- | --- |
  | `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `Context` |
  | `NewSessionOptions`, `host.newSession()` | `ContextOptions`, `launch(runtime, options)` |
  | `session.saveState()`, `SessionState`, `SessionStateKeyOptions` | `context.storage.get()`, then `launch(engine, { storage })` |
  | `newSession({ state })` | `launch(engine, { storage })` |
  | `SessionState.export({ key })`, `SessionState.import(data, { key })` | the plaintext `Blob`: encrypt it yourself before you write it anywhere. Bytes read back restore with no secrets to redact. |
  | `session.context.name`, `session.context.target` | none: a `launch()` context has neither. `context.platform` names the platform. |
  | `host.secret()` | `secrets.get(name)` |
  | `createAgent()`, `CreateAgentOptions` | `context.agent`, `AgentConfig` |
  | `act({ cacheKey })` | `launch(engine, { name })` |
  | `LaunchApp` | the engine factory's `app` option, such as `web({ app: { url } })` |
  | `Expectable` | Removed. Use `expect.poll()` with an engine read. |
  | `WebResponse` | Import from `@e2e-dev/core/engine` or `e2e`. |
  | `CoreAgent`, `UncheckedAgent`, `CachingAgent`, `CachingActOptions` | `Agent`, `ActOptions` |
  | `session.setDefaultTimeout()` | `launch(engine, { timeout })` |
  | `launch({ env })`, `launch({ handleSignals })` | `process.env`, and your own `SIGINT` handler that aborts `launch(engine, { signal })` |
  | deprecated aliases on a session, such as `session.browser` | the engine's members on `context` |

- **Breaking:** Make `launch()` from `@e2e-dev/core` independent of the `e2e` test runner, even inside a test. ([#2989](https://github.com/e2e-inc/e2e/pull/2989))
  
  The runner no longer closes contexts opened by that import or includes their steps, screenshots, or videos in the test report. Close them with `await using` or `await context.dispose()`.
  
  #### Migration
  
  For automatic cleanup and reporting, use the test's `launch` fixture. Names can now start with `launch-`.
  
  ```diff
  - import { launch } from '@e2e-dev/core';
  - import { web } from '@e2e-dev/web/engine';
  - test('chat', async ({ app }) => {
  -   await using second = await launch(web({ app: { url: app.baseUrl } }));
  + test('chat', async ({ launch }) => {
  +   await using second = await launch({ name: 'second' });
    });
  ```

- **Breaking:** Remove the target app from the engine contract: engine factories check their own `app`, and handles declare `baseUrl`. ([#3168](https://github.com/e2e-inc/e2e/pull/3168))
  
  #### Migration
  
  ```diff
    export function kiosk(options: { app: { url: string } }) {
  +   const base = normalizeBaseUrl(options.app.url);
      return defineEngine({
        name: 'kiosk',
        version: '1.0.0',
        platform: 'kiosk',
  +     appIdentity: () => base.origin + base.basePath,
  -     validate(app) { if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', 'kiosk needs app.url'); },
  -     async start({ app }) {
  +     async start() {
          return {
  -         launch: async ({ basicAuth }) => openHandle(app.base.href, basicAuth),
  +         launch: async () => openHandle(base.href), // the handle sets baseUrl
            dispose: async () => {},
          };
        },
      });
    }
  ```
  
  - `validate`, `EngineApp`, `EngineAppDeclaration`, `EngineBasicAuth`, `EngineValidateOptions`, and `EngineValidateResult` are removed. `provision`, `start`, `doctor`, and `launch` no longer receive `app` or `basicAuth`.
  - Every engine must implement `appIdentity({ projectRoot })` and return a stable, non-empty name for the app, or config loading fails with `INVALID_CONFIG`. Use `portableAppPath(appPath, projectRoot)` for an app named by a path, or a constant when the engine drives no app.
  - Leave `openApp` out when there's nothing to open. `e2e explore` and MCP sessions call it on start, and now report any error it throws.
  - Read service values in `start({ services })`. The runner calls `provision` while services start.
  - Add `validateOverrides(overrides)` to check per-client `overrides` before a launch starts anything.
  - Use `validateRedactionValue(value, label)` to check credentials in the factory and return them from `redactions()` for the harness to redact.
  - To block a screen, throw `new ConfigurationError('POLICY_DENIED', reason)` from `observe` and `artifacts.screenshot`. Also throw from `locate` when `call.origin` is `'agent'`. For tests, you may throw from `locate` or let a test's own locators read the screen. Do not emit a `snapshot` event for that screen.
  
  See [App](https://e2e.com/docs/reference/engine#app).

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

- **Breaking:** Remove the `EngineHandle` type and make `defineEngine` return the engine you pass it unchanged. ([#3088](https://github.com/e2e-inc/e2e/pull/3088))
  
  Config loading, `launch()`, and the MCP server now check an engine's `name`, `version`, `platform`, and functions, so a target can take any `Engine` object. `defineEngine` still infers its types and rejects worker data that does not survive JSON at compile time, but no longer checks, copies, or freezes the engine at run time, and no longer rejects unknown keys.
  
  #### Migration
  
  ```diff
  - import { defineEngine, type EngineHandle } from 'e2e/engine';
  - export interface KioskEngine extends EngineHandle<undefined, 'kiosk'> {}
  + import { defineEngine, type Engine } from 'e2e/engine';
  + export interface KioskEngine extends Engine<undefined, 'kiosk'> {}
  ```

- **Breaking:** Fail with `INVALID_CONFIG` when a process loads two different versions of `@e2e-dev/core`. ([#2845](https://github.com/e2e-inc/e2e/pull/2845))
  
  #### Migration
  
  Align `e2e` and `@e2e-dev/core` to one version and run the project-local `e2e` binary (`npx e2e` / `pnpm exec e2e`).

- **Breaking:** Add `kind: 'network'` step events and structured `network` payloads to `report-1` (`report-v1.schema.json`), recording per-step network requests, timing, and redacted 4xx/5xx response bodies in `report.json` and `trace.md`. An attempt that keeps no trace, such as a passing one under the default `trace: 'retain-on-failure'`, keeps the requests without their bodies. ([#2881](https://github.com/e2e-inc/e2e/pull/2881))
  
  - Extended `EngineEvent` (`type: 'network'`) with optional `resourceType`, `durationMs`, `startedAt`, `contentType`, `responseBytes`, and `responseBody`.
  - Consecutive identical requests fold together (`count`), registered secrets are redacted before clipping, and per-step and per-attempt quotas reserve headroom for errors.
  - Trace pages (`trace.md`) render per-step network logs without duplicating error lines under the step.
  
  #### Migration
  
  Update pinned copies of `report-v1.schema.json` and handle `kind: 'network'` in exhaustive `StepEvent['kind']` checks:
  
  ```diff
    switch (event.kind) {
      case 'navigation':
        return renderNavigation(event);
  +   case 'network':
  +     return renderNetwork(event);
    }
  ```
  
  See [Debugging](https://e2e.com/docs/debugging) and [Security](https://e2e.com/docs/reference/security).

- **Breaking:** Remove unused, platform-specific, and provider-recording helpers from `@e2e-dev/core/engine` and `e2e/engine`: `ProviderRecording*`, `isProviderRecording`, `stopProviderRecording`, `appleUserDefaults`, `checkLaunchArguments`, `obj`, `WithoutUndefined`, `ReadWindow`, `isRefusedLinkScheme`, `shownText`, `stepTimeout`, `isEngineHandle`, `COMPUTED_STYLE_PROPERTIES`, `ENGINE_ERROR_CODES`, `KEY_MODIFIERS`, `KNOWN_LOCATOR_ACTION_KINDS`, `RETRYABLE_ENGINE_ERROR_CODES`, `JsonWorkerCheck`, `DeprecatedContextAlias`, `AgentTool`, `LaunchArguments`, `LaunchArgumentValue`, `LaunchArgumentValues`, and `ResolvedLaunchArguments`. `LaunchArgumentValues` and `ResolvedLaunchArguments` are also removed from the root `e2e` entry point. ([#2990](https://github.com/e2e-inc/e2e/pull/2990))
  
  #### Migration
  
  Import `ProviderRecording` types from the engine package your provider targets, `LaunchArguments` from `@e2e-dev/core`, and `AgentTool` from `@e2e-dev/core/agent`. Upgrade `@e2e-dev/web`, `@e2e-dev/mobile`, `@e2e-dev/desktop`, `@e2e-dev/electron`, and `@e2e-dev/testmu` alongside `@e2e-dev/core` and `e2e`.
  
  ```diff
  - import type { ProviderRecordContext, ProviderRecording } from 'e2e/engine';
  + import type { ProviderRecordContext, ProviderRecording } from '@e2e-dev/web';
  ```

- **Breaking:** Remove `maskedRegionCount` from `EngineSnapshot` and from the pixels an executor reads, and drop `MASKING_UNPROVEN` from `pixelsWithheld`. ([#4450](https://github.com/e2e-inc/e2e/pull/4450))
  
  The harness no longer checks a screenshot against the secure fields in the tree, so a custom engine returns the screen as it is drawn.
  
  #### Migration
  
  ```diff
    return {
      root,
      viewport,
      pixels: { data, mediaType: 'image/png' },
  -   maskedRegionCount,
    };
  ```

- **Breaking:** Remove `openHost` and its types (`E2EHost`, `E2ESession`, `OpenHostOptions`, `OpenSessionOptions`, `StepRecord`) from `e2e/runner`. ([#2823](https://github.com/e2e-inc/e2e/pull/2823))
  
  #### Migration
  
  Replace `openHost` with `launch()` from `@e2e-dev/core` and `createAgent()` from `@e2e-dev/core/agent`. Contexts from `launch()` no longer expire after 24.9 days.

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

- **Breaking:** Replace JSON recordings for `agent.act()` with editable YAML files that verify the outcome using checks returned by the agent. Each file shows the redacted instruction in `prompt` for review. A passing test can save a verified step without a separate assertion. ([#3477](https://github.com/e2e-inc/e2e/pull/3477))
  
  Replay finds controls by stable test IDs and checks the control label, input placeholder, row and page before acting.
  
  Changing an earlier `agent.act()` prompt or parameter invalidates later recordings in the attempt. Replay waits for the result using the project's `assertionTimeout`.
  
  The built-in `agent.assert()` judge can save exact text and checked state checks. On an unchanged screen, e2e reruns those checks without a model call. A miss still calls the judge, including under `--strict-cache`.
  
  #### Migration
  
  Run the tests once with a model and commit the new recordings before enabling strict replay again. Then delete the old `.json` files from `.e2e/cache/`, which no longer replay. Custom executors can return `verify` on a passing verdict to record a step. Upgrade `@e2e-dev/acp` and `@e2e-dev/decision` together with `e2e`: their earlier versions return no checks, so their steps pass but are never recorded.
  
  ```diff
  - pnpm exec e2e run --strict-cache
  + pnpm exec e2e run
  ```
  
  If you commit recordings, update `.gitignore` so only active ones are tracked:
  
  ```diff
  - .e2e/cache/
  + .e2e/cache/*
  + !.e2e/cache/*.replay.yaml
  ```
  
  A custom `CacheStore` must return `trace-2` entries from `read()`. Discard stored `trace-1` entries and record them again:
  
  ```diff
  - return { status: 'hit', bytes, entry: { schemaVersion: 'trace-1', createdAt, payload } };
  + return { status: 'hit', bytes, entry: { schemaVersion: 'trace-2', createdAt, payload } };
  ```
  
  See [replay recordings](https://e2e.com/docs/cache).

- **Breaking:** Replay a date or time the agent works out itself, such as "tomorrow", like any other value it composes. `agent.act()` used to stop recording at such a value and report `cache.derived: 'date'`, which `DerivedReason` no longer includes. ([#4427](https://github.com/e2e-inc/e2e/pull/4427))
  
  #### Migration
  
  Compute dates that depend on today in the test and pass them in `params`, so a new date is recorded again instead of replaying the old one:
  
  ```diff
  - await agent.act('Schedule the delivery for tomorrow');
  + await agent.act('Schedule the delivery for {date}', { params: { date: tomorrow } });
  ```
  
  See [limits and gaps](https://e2e.com/docs/cache#limits-and-gaps).

- **Breaking:** Change `request` to return a Fetch `Response` as soon as headers arrive. The call timeout ends there. Read the body once, or call `clone()` before reading. ([#3404](https://github.com/e2e-inc/e2e/pull/3404))
  
  #### Migration
  
  ```diff
    const response = await request.get('/api/orders');
  - const type = response.headers['content-type'];
  - const cookies = response.headers['set-cookie']?.split('\n');
  - const bytes = await response.body();
  - const orders = await response.json();
  + const type = response.headers.get('content-type');
  + const cookies = response.headers.getSetCookie();
  + const copy = response.clone();
  + const bytes = Buffer.from(await response.bytes());
  + const orders = await copy.json();
  ```
  
  Fetch's `json()` does not accept a type argument. Replace `response.json<T>()` with `response.json()`, then validate the result with `toMatchSchema`.
  
  Upgrade `@e2e-dev/web` with `e2e`. Browser responses still use `WebResponse`. Engines that return `WebResponse` must now supply `ok` and `statusText`.
  
  ```diff
    return {
      status,
  +   ok: status >= 200 && status <= 299,
  +   statusText: message ?? '',
  ```
  
  See [response readers](https://e2e.com/docs/reference/request#response).

- **Breaking:** Engines now handle `app.open()` and `app.close()` directly. Replace `EngineSessionHandle.restart` with `openApp` and `closeApp`. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  Use `OperationQueue` to serialize operations, `guardKeyboard` to reject secrets, `timeoutOption` to validate timeouts, and `navigationLabel` to omit URL credentials, queries, and fragments from step labels. Import them from `@e2e-dev/core/engine` or `e2e/engine`.
  
  #### Migration
  
  - Accept `ScreenScope` in `EngineSessionHandle.extend`, `customLocator`, and `scopeScreen`. A scope provides queries without whole-screen actions.
  - `EngineExtension` accepts `app` and `keyboard` hooks. Remove `aliases`. Plain objects reject unknown hooks. Class instances may keep their own state.
  - Leave the app closed after `EngineStorage.set` and `EngineSessionHandle.reset`.
  - The engine entries also export `keyLabel` and `ScreenScope`. Use the new `'lifecycle'` step budget for app operations and `'navigation'` for page transitions. The latter honors the navigation timeout in MCP `run_code`.
  
  ```diff
  - restart: (call) => session.relaunch(call),
  + openApp: (options, call) => session.open(options, call),
  + closeApp: (call) => session.quit(call),
  ```
  
  Launch or foreground the app in `openApp`. With `{ restart: true }`, relaunch it and keep storage. Validate custom options here and declare them on your context's `app.open()` method.
  
  Check the live tab or process on screen reads and actions. If the app is closed, throw a non-retryable `EngineError` with code `INVALID_STATE` so core reports `APP_NOT_OPEN`.

- **Breaking:** Open the app explicitly with `app.open()` or `screen.navigate()`: a screen read or action before it, or after `app.close()`, fails with `APP_NOT_OPEN`. ([#2903](https://github.com/e2e-inc/e2e/pull/2903))
  
  The `app` fixture and `context.app` now share one `App` type. Passing a string to `app.open()` throws `INVALID_ARGUMENT`.
  
  Screenshots, downloads and manual recordings from the `launch` fixture now live under `contexts/<name>/` in the attempt directory. Read the path from the report. Closing the context keeps these files available.
  
  Import `Context` and `WindowContext` from `e2e` for test contexts. Use `LaunchFixture` and `TestLaunchOptions` for the test fixture. Standalone `ContextOptions` comes from `@e2e-dev/core`.
  
  #### Migration
  
  | Removed from `App` | Use instead |
  | --- | --- |
  | `app.open(path)` | `screen.navigate(path)` on web or mobile |
  | `app.restart()` | `app.open({ restart: true })` |
  | `app.clearState()` | `await context.storage.clear()`, then `await app.open()` |
  | `app.back()` | `screen.back()` on web, Electron, or mobile |
  | `app.screenshot()` | `screen.screenshot()` |
  | `app.startRecording()`, `app.stopRecording()` | `screen.startRecording()`, `screen.stopRecording()` |
  | `app.baseUrl` | `app.baseUrl` on `WebApp` only |
  
  Reports use the new method names. Electron and desktop reject `screen.navigate()` with `UNSUPPORTED_CAPABILITY`. Desktop also rejects `screen.back()`.
  
  ```diff
  - test('saves a draft', async ({ screen }) => {
  -   await screen.getByRole('button', 'Save').tap();
  + test('saves a draft', async ({ app, screen }) => {
  +   await app.open();
  +   await screen.getByRole('button', 'Save').tap();
    });
  ```
  
  - **Storage**: a test's `context` has `storage` too. `context.storage.set()` and `clear()` close the app and leave it closed: call `app.open()` after them.
  - **Keyboard**: `screen.keyboard.type()` and `press()` refuse a `Secret` with `POLICY_DENIED` on every engine.
  - **Downloads**: a download from `context.waitForDownload()` has no `absolutePath`; `path` is absolute.
  
  #### `@e2e-dev/core`
  
  After `launch()`, open the app with `context.app.open()` or navigate on its screen.
  
  ```diff
    await using context = await launch(web({ app: { url } }));
  - await context.app.open('/login');
  + await context.screen.navigate('/login');
  ```
  
  Use `screen.tapAt(point)` for absolute coordinates. For a tap inside a container, use `locator.tap({ position: point })`. Locators no longer have `tapAt` or `doubleTapAt`. Use the parent screen for viewport operations outside a frame.
  
  `context.screens()` returns a stable object for each physical window. After an app restart the old window stays closed and `context.screen` follows the new one. Compare two listed windows by identity and use `context.screen` for calls that should follow restarts. Build combined locators from the same screen object.
  
  Use `ScreenScreenshotOptions` for `screen.screenshot()` and `ScreenshotAssertionOptions` for `expect(screen).toHaveScreenshot()`.

- **Breaking:** Read screenshot dimensions from the PNG header in core, removing `readPngSize` from `@e2e-dev/core/engine` and `e2e/engine` and dropping `width` and `height` from `ObservationPixels`. ([#2955](https://github.com/e2e-inc/e2e/pull/2955))
  
  Engines pass optional `scale` or `logicalWidth` (defaulting to `viewport.width`), and kept captures without a readable PNG header fail with `ENGINE_FAILURE`.
  
  #### Migration
  
  ```diff
  - import { readPngSize } from '@e2e-dev/core/engine';
  - const size = readPngSize(data);
  - return { pixels: { data, mediaType: 'image/png', width: size.width, height: size.height, scale: size.width / viewport.width } };
  + return { pixels: { data, mediaType: 'image/png' } };
  ```

- **Breaking:** Redact only whole secret values, as written, JSON-escaped, or URL-encoded. ([#4448](https://github.com/e2e-inc/e2e/pull/4448))
  
  Redaction no longer matches parts of a value, base64, other letter cases, HTML escapes, or `console.log` escapes, so it leaves unrelated text alone: a secret `customer-83910` no longer masks the word `customer`. The engine redactions `app.basicAuth` registers still cover its `Authorization` header.
  
  - Text is redacted once, as it's captured. A value a secret provider returns later isn't masked in steps already recorded.
  - Provider keys are read from the environment when the run starts and after the config loads.
  - Output a config prints while it loads shows right away, and also when the load fails.
  - A `server()` startup error quotes the last 20 lines of its `log` and masks only registered secrets, not every `env` and `inheritEnv` value.
  - Text downloads over 16 MiB are kept as served and labeled `redaction: 'incomplete'`.
  
  #### Migration
  
  Name a sensitive `server()` `env` value, or a part of a value your app prints alone, under `secrets`:
  
  ```diff
    export default {
  +   secrets: { dbPassword: process.env.DB_PASSWORD },
      targets: [{ engine: web({ app: { service: api } }) }],
    };
  ```
  
  For a provider key a test loads itself, call `registerProviderKey(name, value)` from `e2e/agent`. See [Redaction](https://e2e.com/docs/reference/security#redaction).

- **Breaking:** Fail `agent.act` with `REPLAY_MISSING` (exit 2) instead of calling a model when a recording is missing or unusable under `cache.strict` / `--strict-cache`. ([#2648](https://github.com/e2e-inc/e2e/pull/2648))
  
  #### Migration
  
  Record all `agent.act` steps before running with `--strict-cache`, or run uncached tests without `--strict-cache`. `agent.assert`, `agent.waitFor`, `agent.extract`, `e2e explore`, and `e2e mcp` still call models.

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

- **Breaking:** Require `engine` on every config target and remove the target-level `platform` key. ([#2589](https://github.com/e2e-inc/e2e/pull/2589))
  
  #### Migration
  
  ```diff
    targets: [{
      name: 'web',
  -   platform: 'web',
      engine: web({ app: { url: 'http://localhost:3000' } }),
    }]
  ```
  
  - **API-only projects**: use a minimal `defineEngine()` target ([API testing](https://e2e.com/docs/api-testing#without-a-browser)); `e2e init --engine none` is removed.
  - **Custom engines**: `Engine.platform` and `EngineHandle.platform` are now required.
  - **MCP attach**: run the same `e2e` version for `e2e run` and `e2e mcp`.

### Patch Changes

- Fix `agent.act` and exploratory `agent.assert` exceeding `maxInputTokens` when given large `params`. ([#2723](https://github.com/e2e-inc/e2e/pull/2723))

- Point `agent.act(..., { schema })` errors to `agent.extract`, and ignore extra positional arguments on `agent.act`. ([#2843](https://github.com/e2e-inc/e2e/pull/2843))

- Add a `tools` option on `agent.act` to scope `defineTool` tools to a single step. ([#2663](https://github.com/e2e-inc/e2e/pull/2663))
  
  ```ts
  await agent.act('enter the verification code', {
    tools: { readInbox: defineTool(/* ... */) },
  });
  ```
  
  Custom executors declaring `tools: true` receive them on `step.tools`. See [Project tools](https://e2e.com/docs/tools#pass-a-tool-to-one-call).

- Improve first-run error diagnostics and `e2e doctor` failure output for `CONFIG_NOT_FOUND`, `CONFIG_LOAD_FAILED`, `INVALID_CONFIG`, `NO_TESTS`, `COLLECTION_ERROR`, and `BROWSER_INSTALL_FAILED`. ([#4283](https://github.com/e2e-inc/e2e/pull/4283))
  
  Errors now point to concrete fixes, including nested monorepo configs, TypeScript path aliases, ESM syntax and Windows native-binding recovery, misplaced `*.e2e.ts` test directories, proxy/TLS/disk browser install fixes, and macOS/Windows `e2e doctor` recovery steps.

- Fix agent steps reporting `POLICY_DENIED` instead of `INVALID_CONFIG` for a setting that isn't valid, such as an `effort` or `model` the coding agent doesn't offer. ([#3974](https://github.com/e2e-inc/e2e/pull/3974))
  
  `AgentErrorCode` now includes `INVALID_CONFIG`. The exit code stays 2.

- Fix edge cases in agent `params`, `scroll_to`, `attachScreenshot`, and large tool results. ([#2632](https://github.com/e2e-inc/e2e/pull/2632))
  
  - Allow shared non-cyclic objects in agent `params` (e.g. `{ billing: address, shipping: address }`).
  - Scope `scroll_to` on a container id (`#n42`) to that list instead of matching text elsewhere on screen.
  - Number duplicate `attachScreenshot` labels (`evidence-2.png`) instead of overwriting earlier images.
  - Truncate object tool results over 16 KiB instead of failing unless `toModelOutput` is set.

- Re-run read-only project tools during cached `agent.act` replay instead of skipping them, handing off to the agent (or failing with `REPLAY_MISSING` under `--strict-cache`) when outputs change. ([#2659](https://github.com/e2e-inc/e2e/pull/2659))
  
  Also redacts numeric tool outputs matching configured secrets and replays per-call read-only tools in custom/ACP executors. Clear and re-record existing entries (`npx e2e cache clear`) to enable tool replay on them. See [Cached runs](https://e2e.com/docs/tools#cached-runs).

- Allow configured agent tools in `agents.<name>.tools` to access running project `services`. ([#2638](https://github.com/e2e-inc/e2e/pull/2638))
  
  ```ts
  agents: {
    default: {
      tools: {
        readCode: ({ services }) => defineTool(/* call services.inbox */),
      },
    },
  }
  ```
  
  `createAgent` now takes `CreateAgentOptions` instead of `AgentConfig`. See [Project tools](https://e2e.com/docs/tools#use-a-service-from-a-tool).

- Include individual errors in `AggregateError` failures so refused connections have a reason in terminal output, JSON and JUnit reports, and hook failure messages. ([#4008](https://github.com/e2e-inc/e2e/pull/4008))

- Fix `agent.act` failing with `MODEL_PROVIDER_FAILED` instead of shrinking history on Anthropic's `input length and max_tokens exceed context limit` error. ([#2675](https://github.com/e2e-inc/e2e/pull/2675))

- Speed up screenshot comparison (2.3-4.8x) and shrink native bindings (14-28 MB to 0.8-1.6 MB) by switching to `@swc/anyfiles-image`. ([#2653](https://github.com/e2e-inc/e2e/pull/2653))

- Add a redacted file per context of what `app.logs` and `app.errors` captured, one JSON object per line, as `logs/default.jsonl` and `logs/<name>.jsonl` in the attempt's results directory. An attempt writes them when it keeps its trace, so under the default `trace: 'retain-on-failure'` a passing attempt writes none. The report lists each file as a `log` artifact. See [App log files](https://e2e.com/docs/reference/config#app-log-files). ([#2901](https://github.com/e2e-inc/e2e/pull/2901))
  
  Fail the run when a serial group member's cleanup fails, as an ordinary test's failed cleanup does.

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

- Pass `artifact.file` (disk path) and an `AbortSignal` (5-minute timeout) to `artifacts.store`, and deprecate `artifact.bytes`. ([#2685](https://github.com/e2e-inc/e2e/pull/2685))

- Fix the cache info of `agent.assert` steps that called the judge without saying why. ([#4325](https://github.com/e2e-inc/e2e/pull/4325))
  
  A retry now reports `retry` in both cache modes instead of `end-mismatch`, `no-entry`, or nothing. An assertion recording that cannot be read, such as an invalid edit or two files for the same step, reports `invalid-entry` and what is wrong with it. A passing assertion whose judge named no valid replay check reports `no-change`, so the run summary counts it as not saved, or `kept` when the step already has a recording.

- Honor an explicit `agent.assert(..., { vision: false })` over the decision executor's configured `vision: true`. The decision opt-out requires the matching `e2e` release with core's `step.vision` pass-through. ([#4249](https://github.com/e2e-inc/e2e/pull/4249))

- Fix failed multiline assertions sometimes pointing to the wrong line of the call. ([#3512](https://github.com/e2e-inc/e2e/pull/3512))

- Speed up screenshot resize (~30%) and stop full-page screenshot encoding from blocking the worker event loop (~3 ms vs ~240 ms). ([#2653](https://github.com/e2e-inc/e2e/pull/2653))

- Fix `locator.getAttribute()` and `toHaveAttribute` to find an HTML attribute whatever the letter case of its name, as the page does. `getAttribute('tabIndex')` returned `null`, and `not.toHaveAttribute('readOnly')` passed on a read-only field. ([#3034](https://github.com/e2e-inc/e2e/pull/3034))

- Fix HTTP 429 provider throttles (such as Amazon Bedrock) being reported as `CONTEXT_OVERFLOW` instead of `MODEL_PROVIDER_FAILED`. ([#2596](https://github.com/e2e-inc/e2e/pull/2596))

- Add `{ within }` to `screen.locator(selector, { within })` to scope CSS or XPath queries inside another locator. ([#2334](https://github.com/e2e-inc/e2e/pull/2334))
  
  ```ts
  const price = screen.locator('td.price', { within: row });
  ```
  
  For engine authors: custom locator expressions accept optional `scope` and `customLocator(screen, expression, { within })` scopes engine locators; `@e2e-dev/web` now requires `@e2e-dev/core` and `e2e` 0.27.0+. See [locator](https://e2e.com/docs/reference/web#locator).

- Fix the missing sentence break in the `REPLAY_MISSING` hint about a read-write run that saved nothing, and the doubled period in a step's cache detail after a failed write. ([#4233](https://github.com/e2e-inc/e2e/pull/4233))

- Fix cached point taps, hovers, and drags acting before the target control renders or when a same-named sibling overlaps the recorded pixel. ([#2395](https://github.com/e2e-inc/e2e/pull/2395))

- Fix cached taps, hovers, and drags falling back to a same-named control without the recorded test ID when controls transiently change. ([#2642](https://github.com/e2e-inc/e2e/pull/2642))

- Clarify which call rejects when a `WebResponse` body can't be read, and that `json()` rejects with `SyntaxError` for invalid JSON. ([#2517](https://github.com/e2e-inc/e2e/pull/2517))

- Two `close_tab` calls at once on one session no longer close the last open tab. Calls within one agent step already ran in order; this happened across overlapping steps or direct `app.closeTab()` callers sharing a session. Tab closes now take turns, so the second sees the first and fails with `ACTION_FAILED`. ([#2886](https://github.com/e2e-inc/e2e/pull/2886))

- Fix the replay cache confirming an `agent.act()` recording before the action finishes. ([#3189](https://github.com/e2e-inc/e2e/pull/3189))
  In standalone `launch()` contexts, a caught action failure now drops only completed, unconfirmed actions, even after a provider outage. Later checks can still confirm actions that were running when the failure occurred.

- Speed up cached `dismiss_keyboard()` steps when the keyboard was already hidden and stays hidden. ([#4230](https://github.com/e2e-inc/e2e/pull/4230))

- Fix `context.screen` and `context.agent` bypassing `test.extend()` overrides. ([#2790](https://github.com/e2e-inc/e2e/pull/2790))

- Fix `test.extend<{}, {}, typeof config>()` typing `context` as available in `beforeAll`, `afterAll`, and worker fixtures on stateful engines like `mobile()`. ([#2790](https://github.com/e2e-inc/e2e/pull/2790))

- Fix engine handle lifecycle, retry, timeout, and scoped custom locator bugs in `@e2e-dev/core`: ([#2987](https://github.com/e2e-inc/e2e/pull/2987))
  
  - Honor `retryable: false` on stale-node failures during agent actions and viewport assertions.
  - Prevent concurrent session closes from resolving early or dispatching calls after close starts, and handle synchronous throws or reentrant disposal in `revocableHandle`.
  - Keep scoped custom locator resolution inside each scope match in `resolveExpression`.
  - Preserve `OPERATION_TIMEOUT` abort reasons in `raceAbort` and validate engine handle capabilities at open.

- Improve engine isolation across navigation and startup: ([#3080](https://github.com/e2e-inc/e2e/pull/3080))
  
  - Add `APP_UNREACHABLE` to `ENGINE_ERROR_CODES` so engines classify unreachable targets directly and core attaches its recovery hint (the app's service, or how to start one) without parsing browser-specific error text.
  - Forward engine-specific `screen.navigate(url, options)` options through `EngineNavigateOptions.options` and share one `navigationLabel` rule across HTTP(S) URLs and custom-scheme deep links, so `@e2e-dev/mobile` uses core's `screen.navigate` directly.
  - Align MCP `open_session` and `e2e explore` startup to call `app.open()` whenever the engine implements `openApp`, treating an unconfigured target as nothing to open yet.

- Fix secret leaks in errors from `launch()` and its contexts, including window reads. Errors now omit raw causes and extra properties, redact screenshot paths, and replace custom codes that contain secrets. ([#3177](https://github.com/e2e-inc/e2e/pull/3177))

- Add `devin()` and `antigravity()` ACP presets for running agent steps on Devin CLI and Antigravity CLI. ([#2737](https://github.com/e2e-inc/e2e/pull/2737))
  
  ```ts
  import { antigravity, devin } from '@e2e-dev/acp';
  
  agents: {
    devin: { executor: devin({ model: 'swe' }) },
    agy: { executor: antigravity() },
  }
  ```
  
  Also redacts `WINDSURF_API_KEY` and `GEMINI_API_KEY`.

- Fix secret redaction skipping downloaded text files with uppercase extensions such as `DUMP.TXT` or `Report.CSV`. ([#2759](https://github.com/e2e-inc/e2e/pull/2759))

- Fix secret redaction skipping kept text downloads such as `.md`, `.yaml`, `.xml`, `.svg`, `.js`, `.log`, and `.jsonl` files. ([#3978](https://github.com/e2e-inc/e2e/pull/3978))

- Fix a step's cache detail reading `Edited recording preserved. at action 2 of 2, ...` for a hand-edited recording. The reason replay stopped now comes first and ends with a period, and the notices about an edited recording or an incomplete accessibility tree follow it. ([#4310](https://github.com/e2e-inc/e2e/pull/4310))

- Align `@e2e-dev/electron` roles, names, and locator behavior with `web()` (re-record any cached Electron agent steps that fail with `REPLAY_STALE`). ([#2719](https://github.com/e2e-inc/e2e/pull/2719))
  
  - Align heading/listitem/row/treeitem `level` with Playwright across all browser engines and exclude slotted controls under hidden/`aria-hidden` shadow elements.
  - `@e2e-dev/electron` now requires `@e2e-dev/core` 0.27.0+ (`resolveExpression` accepts `offTree`).

- Fix `click({ modifiers: [] })` and `tap({ modifiers: [] })` still sending a key held with `screen.keyboard.down()`. An empty list now releases the held modifiers for that click and restores them afterward, as in Playwright. `modifiers: []` beside `position` now fails with `INVALID_ARGUMENT`, like any other `modifiers` list there, because that path cannot release held keys yet. ([#3666](https://github.com/e2e-inc/e2e/pull/3666))

- Fail the step with an engine's `error` event (a failing route or dialog handler, an unhandled native dialog), for every engine, instead of only when the attempt settles. Steps an engine builds with `step` count too: an assertion or wait running when the event arrives fails with it at once, and `screen.stopRecording()` fails with it once the recording stops. ([#2991](https://github.com/e2e-inc/e2e/pull/2991))
  
  For engine authors, `raceAbort` in `e2e/engine` now throws `OPERATION_TIMEOUT` when the call's budget ran out instead of `CANCELLED`, and `CallBudget` keeps one call's deadline and reports a failure after input went out as `ACTION_MAY_HAVE_COMMITTED`:
  
  ```ts
  const budget = new CallBudget(call, 'kiosk tap');
  await budget.run(() => budget.send(() => session.tap(ref.id)));
  ```
  
  See [CallBudget](https://e2e.com/docs/reference/engine#callbudget).

- Infer the context type and `overrides` of the `launch` fixture from the chosen target in tests and setup functions. ([#2842](https://github.com/e2e-inc/e2e/pull/2842))
  
  A single-context engine can declare `EngineExtensionOf<MyContext, false>` so `createTest(config)` and `test.extend<{}, {}, typeof config>()` require an explicit target for `launch()`.
  
  See [engine extensions](https://e2e.com/docs/reference/engine#extensions).

- Fix `app.open()` and other actions reporting success without running when an engine exposes an operation through a getter that changes between reads. ([#3010](https://github.com/e2e-inc/e2e/pull/3010))

- Add `pointer?: 'mouse'` to `LocatorAction` (`tap`, `doubleTap`, `multiTap`) and `PointerAction` (`tap`) in `@e2e-dev/core/engine` and `e2e/engine`. ([#3356](https://github.com/e2e-inc/e2e/pull/3356))
  
  `click()` and `dblclick()` now send `pointer: 'mouse'` to every engine (including `click({ count })` and `click({ position })`), while `tap()` and `doubleTap()` leave it off. An engine that emulates a touchscreen can branch on `action.pointer === 'mouse'` to send a mouse click; any other engine can ignore it. Fake-engine tests that assert exact action objects for `click()` or `dblclick()` will see the new field.
  
  ```ts
  if (action.kind === 'tap' && action.pointer === 'mouse') {
    // dispatch a mouse click instead of a touch tap
  }
  ```
  
  See [Actions](https://e2e.com/docs/reference/engine#actions).

- Fail with `ENGINE_FAILURE` when an engine returns a `stopVideo` or `attachArtifact` path outside the attempt artifact directory. ([#2741](https://github.com/e2e-inc/e2e/pull/2741))

- Add an `expect` config group in `e2e.config.ts` for `timeout` and `toPass` defaults. ([#2676](https://github.com/e2e-inc/e2e/pull/2676))
  
  ```ts
  export default defineConfig({
    expect: { timeout: 10_000, toPass: { timeout: 10_000 } },
  });
  ```
  
  Top-level `assertionTimeout` and `toPass` still work. See [expect](https://e2e.com/docs/reference/config#expect).

- Deprecate top-level `assertionTimeout` and `toPass` config keys in favor of `expect.timeout` and `expect.toPass` (both old keys still work). ([#2820](https://github.com/e2e-inc/e2e/pull/2820))

- Add `toThrow`, `toStrictEqual`, `toContainEqual`, `toBeInstanceOf`, `expect.closeTo`, `.resolves`, and `.rejects` to `expect()`. ([#2252](https://github.com/e2e-inc/e2e/pull/2252))
  
  ```ts
  await expect(loadOrder(-1)).rejects.toThrow('no such order');
  expect(result).toStrictEqual({ total: expect.closeTo(19.99, 2) });
  ```
  
  See [Value matchers](https://e2e.com/docs/reference/expect#value-matchers).

- Add `read_app_log` to `e2e explore` so the explorer catches console errors and warnings, uncaught exceptions, failed requests, and HTTP error responses hidden behind the UI, and reserve `read_app_log` as a built-in tool name. ([#2718](https://github.com/e2e-inc/e2e/pull/2718))
  
  ```bash
  npx e2e explore 'Check the profile settings and report any broken saves'
  ```
  
  See [Errors the screen hides](https://e2e.com/docs/explore#errors-the-screen-hides).

- Fix failed tests sometimes reporting the line of the `test()` declaration instead of the failing assertion. ([#3182](https://github.com/e2e-inc/e2e/pull/3182))
  
  `error.source` in `report.json` and the `Failed` summary now name the failing call when the error's stack does not reach the test file, such as an assertion that times out inside `test.step` or `toPass`.

- Speed up `e2e run` startup, especially for short tests that use only locators. ([#3166](https://github.com/e2e-inc/e2e/pull/3166))

- Allow agent screenshots, `vision`, and failure screenshots on `file:` apps. ([#4448](https://github.com/e2e-inc/e2e/pull/4448))
  
  Agent steps now also read a local page the app itself opens outside its directory. The agent's `navigate` still opens only files inside it.

- Fix `locator.fill()` failing with `ACTION_FAILED` and an internal protocol error when the value is not a string or a `Secret`, for example `process.env.PASSWORD!` with the variable unset. It now fails with `INVALID_ARGUMENT` before any action, as `pressSequentially()` does. ([#4553](https://github.com/e2e-inc/e2e/pull/4553))

- Fix `agent.act()` failing with `LOCATOR_NOT_FOUND` when a repeated control inside a list row shifts or remounts before an action lands. ([#3286](https://github.com/e2e-inc/e2e/pull/3286))

- Fix `agent.act` making one model call past `maxModelCalls` when the model replies with text instead of a tool call on its last turn. The step now fails with `STEP_NO_CONCLUSION`. ([#3268](https://github.com/e2e-inc/e2e/pull/3268))

- Fix Anthropic invalid `signature` errors on forced `agent.act` verdict turns by not replaying thinking blocks generated under the full tool list. ([#2709](https://github.com/e2e-inc/e2e/pull/2709))

- Add `{ fullPage, clip }` options to `screen.screenshot()` and `expect(screen).toHaveScreenshot()`. ([#2405](https://github.com/e2e-inc/e2e/pull/2405))
  
  ```ts
  await screen.screenshot('checkout', { fullPage: true });
  await expect(screen).toHaveScreenshot('header.png', { clip: { x: 0, y: 0, width: 800, height: 120 } });
  ```
  
  `clip` works on all PNG screenshot engines; `fullPage` works on `@e2e-dev/web` and `@e2e-dev/electron` (throws `UNSUPPORTED_CAPABILITY` elsewhere). For engine authors: `artifacts.screenshot` receives `{ fullPage, clip }`, `observe` receives `fullPage`, and `ObservationPixels.scroll` reports viewport offset.

- Add `ignoreSnapshots` in `e2e.config.ts` and `e2e run --ignore-snapshots` to skip `toHaveScreenshot` comparisons. ([#2666](https://github.com/e2e-inc/e2e/pull/2666))
  
  ```ts
  export default defineConfig({
    ignoreSnapshots: process.platform !== 'linux',
  });
  ```
  
  See [ignoreSnapshots](https://e2e.com/docs/reference/config#ignoresnapshots).

- Change `e2e init` so the provider list it reads from GitHub can put a newly added provider first and add an observability question, without a CLI upgrade. Providers this release ships keep their order. ([#4607](https://github.com/e2e-inc/e2e/pull/4607))
  
  When the list names an observability reporter, the wizard asks about it after the model and adds the one you pick to `reporters` in `e2e.config.ts`. The wizard now reads the list with `--gateway` too; `--yes` still reads nothing. `E2E_API_KEY` joins the provider keys redacted from output.

- Fix `agent.extract` and executor `answer()` failing with `MODEL_OUTPUT_INVALID` on code fences tagged `JSON`, `Json`, or `jsonc`. ([#2721](https://github.com/e2e-inc/e2e/pull/2721))

- Validate `agent.assert`, `agent.waitFor`, and `agent.extract` instructions up front, failing with `INVALID_ARGUMENT` for non-string or blank instructions before calling a model. ([#2152](https://github.com/e2e-inc/e2e/pull/2152))

- Fix `agent.assert`, `agent.waitFor`, and `agent.extract` dropping billed tokens, cost, and `provider` token accounting when a model answer is rejected before a repair round or fails with `MODEL_OUTPUT_INVALID`. ([#4284](https://github.com/e2e-inc/e2e/pull/4284))

- Skip saving a step when a failed iOS keyboard dismissal may have moved the screen. If the device refused the gesture before sending input, verified recovery actions remain replayable. Editing the dismissal summary in a recording no longer bypasses the retry safeguard. ([#3350](https://github.com/e2e-inc/e2e/pull/3350))

- Guide the built-in agent and Decision to tap the visible part of a control when the keyboard blocks a tap by id and dismissal or scrolling cannot uncover it. Decision locates points on the current screenshot while the keyboard is visible and looks up a target again after a failed point action. ([#3350](https://github.com/e2e-inc/e2e/pull/3350))
  
  If a keyboard dismissal fails after it may have sent input, Decision waits for the keyboard to close and reopen before offering another dismissal in that step.

- Omit `target` from the agent `type` and `press` tool schemas on engines that support only focused keyboard input. ([#3075](https://github.com/e2e-inc/e2e/pull/3075))

- Add `environment` to `launch()` and `prepare()` so you can share replay recordings between localhost and preview deployments of the same app. ([#3235](https://github.com/e2e-inc/e2e/pull/3235))
  
  ```ts
  await using context = await launch(web({ app: { url: 'https://preview.example.com' } }), {
    appIdentity: 'shop',
    environment: 'test',
    cache: 'read-only',
  });
  ```
  
  See [`appIdentity` and `environment`](https://e2e.com/docs/reference/core#appidentity).

- Fix high memory use when locators such as `screen.getByRole()` match containers with many descendants. ([#3009](https://github.com/e2e-inc/e2e/pull/3009))

- Include locator options (`level`, `checked`, `exact`, etc.) in failure messages, step labels, and reports. ([#2494](https://github.com/e2e-inc/e2e/pull/2494))

- Add up to three similar accessible names to `LOCATOR_NOT_FOUND` when a role name or `hasText` filter matches nothing. ([#3397](https://github.com/e2e-inc/e2e/pull/3397))

- Fix locator waits sleeping past their deadline and resolving one more time after the timeout. Locator reads and assertions now stop at the deadline. ([#3124](https://github.com/e2e-inc/e2e/pull/3124))

- Add `subscribe(listener, { signal })` to `app.logs`, `app.errors`, `screen.logs`, and `screen.errors` to receive existing entries oldest first and new ones as they arrive. In `e2e mcp`, `run_code` on a held test shares its `app.logs` and `app.errors`, and `test_lines` skips `snapshot()` calls on log streams. ([#2900](https://github.com/e2e-inc/e2e/pull/2900))
  
  ```ts
  const warnings: string[] = [];
  const stop = app.logs.subscribe((entry) => {
    if (entry.level === 'warning') warnings.push(entry.text);
  });
  
  await screen.getByRole('button', 'Sync').tap();
  stop();
  ```
  
  See [app.logs](https://e2e.com/docs/reference/app#logs) and [e2e mcp](https://e2e.com/docs/reference/mcp#run_code).

- Fix the agent loop guard stopping a step that repeats one action on purpose. A step like "Increment the counter seven times" no longer gets a "going in circles" notice after three taps and a forced verdict after five: while each call gets a new result, the agent gets one notice at five calls and a verdict is asked for after twelve. A call that keeps getting results it already got is still stopped after five, and a clock or countdown that changes on its own does not count as a new result. ([#4295](https://github.com/e2e-inc/e2e/pull/4295))

- Fix missing hosted video links in test reports and step artifacts when you record with `screen.startRecording()` in a context opened by the `launch` fixture. ([#2789](https://github.com/e2e-inc/e2e/pull/2789))

- Fix `toHaveScreenshot({ mask })` on the web and Electron skipping a match that is hidden but keeps its box, such as one under `visibility: hidden`. The mask now covers its box, as Playwright does. A hidden match inside a frame is still skipped, so a hidden frame does not mask the page behind it. A custom engine gets this by setting `domClasses: true`, which now states that its located nodes are DOM elements. ([#3711](https://github.com/e2e-inc/e2e/pull/3711))

- Mask registered secrets as `<secret:name>` in tool descriptions before sending them to models or ACP agents. Input schemas are sent as written. ([#2699](https://github.com/e2e-inc/e2e/pull/2699))
  
  See [Where redaction stops](https://e2e.com/docs/reference/security#where-redaction-stops).

- Fold hidden nodes and long sibling runs in large `e2e mcp` screen observations to keep output concise (folded nodes remain usable by id and in `run_code`; `agent.act` is unaffected). ([#2621](https://github.com/e2e-inc/e2e/pull/2621))

- Fix `e2e mcp` not restarting a shared target `command` for the next session after the command exits. ([#2630](https://github.com/e2e-inc/e2e/pull/2630))

- Fix `type` (and `type_at`) with a target and `replace: false` silently overwriting existing field text instead of focusing the target and inserting at the caret. ([#3249](https://github.com/e2e-inc/e2e/pull/3249))
  
  When `replace: false` is passed with a target, `e2e mcp` test lines now emit `tap()` followed by `screen.keyboard.type()` instead of `fill()`.

- Fix folded `e2e mcp` observations hiding the visible selected row when hidden rows are also selected. ([#2706](https://github.com/e2e-inc/e2e/pull/2706))

- Show the count and duration of mobile launches, snapshots, transition and stability waits, relocations, swipes and other inputs in `e2e run --debug`. ([#2997](https://github.com/e2e-inc/e2e/pull/2997))

- Speed up `screen.scrollUntilVisible()` on mobile when `transition` exceeds 500 ms. Repeat swipes in one search cap the wait at 500 ms. The first swipe and subsequent taps keep the configured wait. ([#2996](https://github.com/e2e-inc/e2e/pull/2996))

- Fix `screen.navigate()` failing with only `navigation to /path failed` when the URL has a query, hash, or credentials. The message now ends with the browser's reason, such as `net::ERR_ABORTED`, or `operation timed out`, and still leaves out the query, hash, and credentials. ([#4460](https://github.com/e2e-inc/e2e/pull/4460))

- Speed up runs on Node 22, where every test made the later tests in its worker slower. Node 24 and later were not affected. ([#3003](https://github.com/e2e-inc/e2e/pull/3003))

- Fix error-code and `e2e mcp` tool lookups treating inherited `Object.prototype` names (`constructor`, `toString`, `__proto__`) as built-in names. ([#2628](https://github.com/e2e-inc/e2e/pull/2628))

- Allow `getAttribute` and `toHaveAttribute` on password fields, such as `toHaveAttribute('type', 'password')`. Only the `value` attribute still fails with `POLICY_DENIED`. ([#4448](https://github.com/e2e-inc/e2e/pull/4448))

- Fix slow `agent.act()` cache recording when a step replaces a long list of controls. ([#3011](https://github.com/e2e-inc/e2e/pull/3011))

- Fix high memory use in `agent.act()` when an agent captures several screenshots in one step. ([#3012](https://github.com/e2e-inc/e2e/pull/3012))

- Fix slow imports of `@e2e-dev/core/engine` in programs that only use the engine API. ([#3015](https://github.com/e2e-inc/e2e/pull/3015))

- Fix slow `getByText()` and `getByRole()` queries on large semantic trees. ([#3016](https://github.com/e2e-inc/e2e/pull/3016))

- Fix slow `agent.act()` screen preparation on pages with many visible controls. ([#3014](https://github.com/e2e-inc/e2e/pull/3014))

- Fix slow `agent.act()` cache replay after caret and selection keys in a focused text field, and after content that renders late, like a debounced search. ([#3070](https://github.com/e2e-inc/e2e/pull/3070))

- Reduce runner startup time, worker memory, and worker IPC overhead by deferring browser driver, cache YAML, model adapter, and unused reporter imports until needed, fast-pathing plain `expect().toEqual()` checks, and trimming redundant worker IPC messages. ([#4363](https://github.com/e2e-inc/e2e/pull/4363))

- Fix slow `agent.act()` cache replay when finding a control inside a long list. ([#3013](https://github.com/e2e-inc/e2e/pull/3013))

- Fix a `provision` result's `dispose` failing with `CLEANUP_TIMEOUT` before it could report its own error. Its `signal` now aborts when `cleanupTimeout` is spent, as documented, so a `dispose` that stops on it reports what it could not release. ([#2980](https://github.com/e2e-inc/e2e/pull/2980))

- Update agent `press` messages with no target to report `Pressed <key>.` / `press <key> failed: ...` instead of assuming "on the focused field". ([#2871](https://github.com/e2e-inc/e2e/pull/2871))

- Fix Chromium and Electron actions sometimes failing with only `operation timed out` when an element stays disabled, keeps moving, or never becomes ready. The `ACTION_FAILED` error now includes the last reason the element was not ready. ([#4174](https://github.com/e2e-inc/e2e/pull/4174))

- Name the broken rule when a hand-edited `.replay.yaml` recording has an invalid check. `e2e cache ls`, the step's cache detail, and the `REPLAY_STALE` error now read like `invalid verify[0].expected: must be a quoted string` instead of `invalid verify[0]`. ([#4228](https://github.com/e2e-inc/e2e/pull/4228))

- Fix `screen.startRecording()` starting a second recording on the engine while the previous `screen.stopRecording()` was still finishing. It now fails with `INVALID_ARGUMENT` until the stop resolves. ([#3498](https://github.com/e2e-inc/e2e/pull/3498))

- Fix a comment below the checksum line of a `.replay.yaml` recording marking the file as edited by hand, which stopped e2e from refreshing or evicting it. ([#4231](https://github.com/e2e-inc/e2e/pull/4231))

- Fix a `.replay.yaml` recording being marked as edited by hand after an editor or pre-commit hook trims trailing whitespace. Recorded text with a line that ends in a space or tab is now written as one quoted line. ([#4236](https://github.com/e2e-inc/e2e/pull/4236))

- Redact recorded text again after stripping terminal controls. A value the app shows with an ANSI escape through its middle used to have the escape removed after redaction had already run, which joined the halves back into the whole value: it reached `report.json`, the markdown, JUnit, the trace, and the CLI's error line as text. The order now lives in one helper, `recordedText`, used by an error's message, stack, and details, a runtime skip reason, a static skip reason, an expected-failure reason, and the error line the CLI prints. ([#2465](https://github.com/e2e-inc/e2e/pull/2465))

- Fix secret values that span lines showing in an app command's startup failure output, in a failed test's `expect.soft` summary, and in what `run_code` logs or reports for a failed line. ([#2743](https://github.com/e2e-inc/e2e/pull/2743))

- Scrub URL credentials, query strings, and fragments from navigation and MCP `open_session` failure messages, including redirects, `file:` URLs, and relative paths. ([#3075](https://github.com/e2e-inc/e2e/pull/3075))

- Say where the page went when its own navigation replaces a `screen.navigate()`, or a `screen.reload()` on Firefox and WebKit. ([#4463](https://github.com/e2e-inc/e2e/pull/4463))
  
  The `ACTION_FAILED` message used to say only `net::ERR_ABORTED`. When the browser reports the page's navigation in time, it now ends with `the page replaced it with its own navigation to <url>`, without the query string. When the URL you navigate to has a query, hash, or credentials, it leaves out `to <url>`.

- Fix an agent step failing with `MODEL_PROVIDER_FAILED` when a project tool with `toModelOutput` throws, or when the agent calls a tool with `toModelOutput` after `complete_step` in the same turn. The agent now reads the failure as a tool error, and `toModelOutput` only receives results the tool returned. ([#4308](https://github.com/e2e-inc/e2e/pull/4308))

- Speed up cached `agent.act()` steps that scroll through long lists on mobile when `transition` exceeds 500 ms. Once replay sees a new page of content, it caps the wait before the next screen swipe at 500 ms. ([#4240](https://github.com/e2e-inc/e2e/pull/4240))

- Fix `agent.act` steps that stayed uncached because the agent could not tell which replay check was rejected. ([#4318](https://github.com/e2e-inc/e2e/pull/4318))
  
  The rejection now names the check and the reason, such as a node in a row without a test ID, so the agent can correct that check and keep the rest.

- Fix `agent.act` and `agent.assert` never caching a step verified on a field with an autofill hint, such as an input with `autocomplete="username"`. Only secure fields, such as password inputs, are still refused. ([#4292](https://github.com/e2e-inc/e2e/pull/4292))

- Fix the replay of a step whose last action answers an alert, such as a permission prompt, while the alert is still fading out. The replay now waits for the alert to go, and still fails if it stays. ([#4360](https://github.com/e2e-inc/e2e/pull/4360))

- Speed up cached `agent.act()` replay when switching between two open tabs with identical page content. ([#3294](https://github.com/e2e-inc/e2e/pull/3294))

- Fix a replayed `unique()` step reporting the value of the run that recorded it, which could send a later `agent.act` to the old record. ([#4317](https://github.com/e2e-inc/e2e/pull/4317))
  
  The replayed step's `summary` no longer repeats the agent's sentence from the recording run, and new recordings of such steps do not store it.

- Fix `agent.act` refusing a `visible` replay check on a dialog or a control whose accessible name is not its text, such as a dialog with `aria-label="Settings"` or an icon button with `aria-label="Remove item"`. Such a step now caches instead of running the model on every run. ([#4293](https://github.com/e2e-inc/e2e/pull/4293))

- Allow `agent.act` to replay recordings without a model. With caching enabled, `MODEL_UNAVAILABLE` now names the first call that needs a model. ([#3394](https://github.com/e2e-inc/e2e/pull/3394))

- **Breaking:** Remove the `swipe` tool from `mobileTools()` in favor of the built-in replayable `swipe_at` action. ([#2658](https://github.com/e2e-inc/e2e/pull/2658))
  
  Agent swipes now replay without model calls (reporting `swipeAt` in `onAction` and emitting `screen.swipe({ from, to })` in `e2e mcp`).
  
  #### Migration
  
  Re-record any cached step containing a `tool swipe` gap in `read-write` mode. `@e2e-dev/mobile` now requires `@e2e-dev/core` and `e2e` 0.27.0+.

- Add a warning when `dispose()` cannot remove the temporary artifacts directory for a standalone `launch()`. The warning reports the path and filesystem error through `onEvent` or, without a listener, `process.emitWarning()`. ([#3083](https://github.com/e2e-inc/e2e/pull/3083))

- Add `APIRequestError.kind` to distinguish network failures, refused redirects, timeouts, and caller aborts in `request` calls that reject with `ACTION_FAILED`. ([#3418](https://github.com/e2e-inc/e2e/pull/3418))
  
  On abort, `error.cause` preserves the original `signal.reason`. e2e keeps it out of failure messages and reports.
  
  ```ts
  import type { APIRequestError } from 'e2e';
  
  const signal = AbortSignal.timeout(1_000);
  try {
    await request.get('/api/export', { signal });
  } catch (error) {
    if ((error as APIRequestError).kind !== 'aborted') throw error;
  }
  ```
  
  See [request failures](https://e2e.com/docs/reference/request#telling-failures-apart).

- `request` takes more of what `fetch` and Playwright take. `body` accepts a `URLSearchParams`, a `FormData`, a `Blob`, an `ArrayBuffer`, a `DataView`, or a typed array such as a `Buffer`, beside a string. `params` adds query parameters, which a step label never shows. `signal` ends a call when it aborts, with `ACTION_FAILED`. `headers` accepts a `Headers` or an iterable of `[name, value]` pairs such as a `Map`. Non-string values become strings at runtime; TypeScript rejects `null` and `undefined`. `route.fetch()` and `context.waitForResponse()` now return `ok` and `statusText` in every browser. ([#2695](https://github.com/e2e-inc/e2e/pull/2695))
  
  In `e2e mcp`, `run_code` has `request` in scope and its calls join the `test_lines` draft. A drafted line now writes an argument it cannot spell, such as a `FormData` or a `Buffer` passed to any fixture, as an expression that throws when the test runs. Before, it wrote `undefined`, and the line ran without the argument. A cancelled `run_code` call now also ends a call its code made before the first `await`. A failed `run_code` call now says a line that failed may have acted before it failed, as a `request` that timed out may have. Before, it said the app was where the passing lines left it. A header entry keeps its name when only the value should follow a configured username.
  
  A `Secret` handle passed as the whole `headers` now fails with `POLICY_DENIED`. Before, its name and purpose were sent as headers.

- Add streamed uploads with `duplex: 'half'` to `request`, and support Fetch's `referrer`, `referrerPolicy`, `cache`, `integrity`, `keepalive`, and `priority` options. ([#3415](https://github.com/e2e-inc/e2e/pull/3415))
  
  ```ts
  import { createReadStream } from 'node:fs';
  
  await request.put('/api/files/report.csv', { body: createReadStream('report.csv'), duplex: 'half' });
  ```
  
  If an upload stream throws before the call returns, `error.cause` preserves the original error for your test. Reports omit it.
  
  On Bun 1.4.3, `request` rejects integrity checks, explicit referrer URLs, and non-empty referrer policies because Bun ignores them.
  
  See [request options](https://e2e.com/docs/reference/request#options).

- Web records the dimensions passed to a successful `context.setViewport()` call even if the caller changes the size object while the resize is pending. It also records the configured device scale factor. Step reports omit invalid viewport metadata and discard extra fields supplied by an engine. ([#2891](https://github.com/e2e-inc/e2e/pull/2891))

- Add an optional `labels` option to `resolveExpression` in `@e2e-dev/core/engine` and `e2e/engine` so engines can supply a node's associated labels. ([#2960](https://github.com/e2e-inc/e2e/pull/2960))
  
  When `labels` is set, `label` queries match the strings it returns instead of `node.name`. Engines that omit it keep the current behavior.
  
  ```ts
  resolveExpression(expression, nodes, {
    labels: (node) => labelsByNode.get(node.ref.id),
  });
  ```
  
  See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix agent replay across browser profiles. The effective browser and viewport now distinguish recordings, as do locale and timezone on web. Previously cached steps for custom profiles may need recording again. ([#3098](https://github.com/e2e-inc/e2e/pull/3098))

- Retry infrastructure failures (engine, device, app, and model provider errors) under `retries`, and report missing model keys as `MODEL_UNAVAILABLE` (exit 2, not retried). ([#2649](https://github.com/e2e-inc/e2e/pull/2649))

- Fix `getByRole(role, { expanded: false })` matching non-expandable controls (such as plain buttons) on Electron, desktop, and mobile targets. ([#2585](https://github.com/e2e-inc/e2e/pull/2585))

- Fix `getByRole` with `checked` or `pressed` matching a mixed control, such as an indeterminate checkbox or `aria-pressed="mixed"`, inside a closed shadow root or in an Electron app. A mixed control now matches neither `true` nor `false`, as in Playwright. ([#3184](https://github.com/e2e-inc/e2e/pull/3184))
  
  In Chromium and Electron, `getByRole` now finds options in a closed `<select>` and zero-size elements that remain in the accessibility tree. Text reads on hidden elements now use `textContent`.
  
  Engine authors can use `resolveExpression` with `mixed` to identify mixed controls and `roleHidden` to supply a full accessibility-tree hidden predicate for role queries while keeping `offTree` additive. See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).

- Fix `e2e mcp` `run_code` failing with `INVALID_LOCATOR` when combining `screen` queries and `screen.locator(selector)` in `or`, `filter({ has })`, `dragTo`, or `within`. ([#2334](https://github.com/e2e-inc/e2e/pull/2334))

- Set `continuation: true` on repeat swipes of `locator.scrollUntilVisible()`, as `screen.scrollUntilVisible()` already does, so engines can shorten the wait between them. ([#4438](https://github.com/e2e-inc/e2e/pull/4438))

- Add `screen.logs` and `screen.errors` to read console entries and uncaught errors for a single tab or window. ([#2897](https://github.com/e2e-inc/e2e/pull/2897))
  
  ```ts
  const popup = await context.waitForScreen(() => screen.getByRole('link', 'Receipt').tap());
  await expect(popup.getByText('Paid')).toBeVisible();
  expect(await popup.errors.snapshot()).toEqual([]);
  ```
  
  See [screen.logs and screen.errors](https://e2e.com/docs/reference/context#screen-logs-and-screen-errors).

- Add `expect.toHaveScreenshot` in `e2e.config.ts` to configure default screenshot tolerances (`threshold`, `maxDiffPixels`, `maxDiffPixelRatio`). ([#2664](https://github.com/e2e-inc/e2e/pull/2664))
  
  ```ts
  export default defineConfig({
    expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } },
  });
  ```
  
  See [expect](https://e2e.com/docs/reference/config#expect).

- Add `maskRegions` to `toHaveScreenshot` to paint over rectangles no locator reaches, such as part of a canvas. Regions are measured like `clip`, from the viewport, or from the page with `fullPage`. ([#2925](https://github.com/e2e-inc/e2e/pull/2925))
  
  ```ts
  await expect(screen).toHaveScreenshot('dashboard.png', {
    maskRegions: [{ x: 420, y: 120, width: 300, height: 180 }],
  });
  ```
  
  See [toHaveScreenshot](https://e2e.com/docs/reference/expect#tohavescreenshot).

- Fix `toHaveScreenshot()` counting different pixels differently from Playwright, so a `threshold`, `maxDiffPixels`, or `maxDiffPixelRatio` tuned for Playwright now gives the same result in e2e. For example, a small color change that Playwright passes at the default `threshold: 0.2` no longer fails. ([#3885](https://github.com/e2e-inc/e2e/pull/3885))

- Add `scale: 'css' | 'device'` to `toHaveScreenshot` and `expect.toHaveScreenshot` in `e2e.config.ts` to capture native device pixels without downscaling. ([#3202](https://github.com/e2e-inc/e2e/pull/3202))
  
  ```ts
  await expect(screen.getByRole('button', 'Pay')).toHaveScreenshot('pay-button.png', {
    scale: 'device',
  });
  ```
  
  See [Screenshot options](https://e2e.com/docs/reference/expect#screenshot-options).

- Fix `screen.scrollTo()` on web failing with `LOCATOR_NOT_FOUND: node became stale` when it runs right after a navigation or reload. ([#3307](https://github.com/e2e-inc/e2e/pull/3307))

- Fix importing `e2e.config.ts` during test collection crashing with `SECRET_UNAVAILABLE` when the config uses `secrets.get(name)`. ([#2812](https://github.com/e2e-inc/e2e/pull/2812))

- Fix the `inputValue()` and `toHaveValue` failure messages on a node with no value, which said only that it is not a form control. They now also say the node may be the label of a secure field, such as a password input, whose value is withheld. ([#4666](https://github.com/e2e-inc/e2e/pull/4666))

- Add `SemanticNode.childrenOutOfView` to `@e2e-dev/core/engine` so engines can report omitted off-screen children (shown inline to agents as `(N more out of view)`). ([#2829](https://github.com/e2e-inc/e2e/pull/2829))

- Speed up single locators such as `screen.getByRole('button')` on engines that search a semantic tree. Scoped and chained locators keep the same lookup path. ([#3008](https://github.com/e2e-inc/e2e/pull/3008))

- Speed up recording `agent.act()` on large forms where many fields have the same value. ([#3076](https://github.com/e2e-inc/e2e/pull/3076))

- Skip redundant PNG decoding, re-encoding, and RGBA buffer copies in `toHaveScreenshot`, `screen.screenshot({ clip })`, and `locator.screenshot()`: pass unmodified PNG bytes through for byte-equal matches and direct disk writes, crop clipped screenshots on the native thread pool, encode diff PNGs directly in Rust, paint masks in place, and run `readImageInfo` off the event loop. ([#2956](https://github.com/e2e-inc/e2e/pull/2956))

- Fix a locator wait whose slow reads keep failing with a retryable error, such as Electron's on a window with more than 50,000 elements, ending in an `ACTION_FAILED` timeout (`locate timed out`) instead of the reason it kept retrying. ([#3405](https://github.com/e2e-inc/e2e/pull/3405))

- Add `snapshotPathTemplate` in `e2e.config.ts` to customize where `toHaveScreenshot` stores baseline screenshots. ([#2665](https://github.com/e2e-inc/e2e/pull/2665))
  
  ```ts
  export default defineConfig({
    snapshotPathTemplate: '__screenshots__/{testFilePath}/{arg}-{target}{ext}',
  });
  ```
  
  See [snapshotPathTemplate](https://e2e.com/docs/reference/config#snapshotpathtemplate).

- Add the engine's reason to `LOCATOR_NOT_FOUND: node became stale` when a locator times out while the engine keeps asking to read again, such as `node became stale (the window has no document yet)`. ([#3557](https://github.com/e2e-inc/e2e/pull/3557))

- Fix cached `agent.act()` retries so a replacement can't take the place of a ([#3246](https://github.com/e2e-inc/e2e/pull/3246))
  control replay matched by test ID or whose observed placeholder changed, and a
  drag can't drop on a same-named target with a different test ID.

- Fix `screen.waitForURL()` hanging for weeks when called without a `timeout` in a `launch()` context. It now fails after `launch()`'s `timeout` (30 seconds by default). ([#3226](https://github.com/e2e-inc/e2e/pull/3226))
  
  Cap Web and Electron's `screen.keyboard.type()` with a `delay` at that same timeout in a `launch()` context. Pass the call's own `timeout` to allow more time.
  
  Fix `run_code` in `e2e mcp` reporting success when the code catches a step that timed out at the 5-minute limit. It now reports the timeout.

- Fix streamed output redaction leaking secrets that start with `>` right after an existing `<secret:name>` marker or use special characters in secret names. ([#2557](https://github.com/e2e-inc/e2e/pull/2557))

- Add a `targets` option on `test()` and `describe()` to restrict tests to specific config targets by name. ([#2650](https://github.com/e2e-inc/e2e/pull/2650))
  
  ```ts
  test('two users', { targets: ['chromium'] }, async ({ screen }) => { /* ... */ });
  ```

- Fix `agent.act()` giving up on a plain-text password in `params`. ([#4412](https://github.com/e2e-inc/e2e/pull/4412))
  
  An agent that tried to fill it as a secret was refused without being told to type it. The refusal now says so, and names the secrets the step declares.

- An agent `upload` checks each path as the filesystem spells it, with symlinks resolved and each name in its on-disk form. ([#2752](https://github.com/e2e-inc/e2e/pull/2752))

- Fix `filter({ has })` and `or()` mixing a held screen and the active screen when combining `screen.locator()` with another locator. See [context](https://e2e.com/docs/reference/context). ([#2785](https://github.com/e2e-inc/e2e/pull/2785))

## 0.26.1

### Patch Changes

- [#2471](https://github.com/e2e-inc/e2e/pull/2471) [`e914d16`](https://github.com/e2e-inc/e2e/commit/e914d164b5af003848d5db232711f2fa002291ba) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Replay now fills a `unique()` parameter from the correct path even when the path contains pipes, closing braces, or line breaks. Steps whose marked paths contain `|` or `}}`, or end in `}`, get a new cache key. Run once in `read-write` mode to record them again. Until then, `--strict-cache` runs those steps live.

- [#2560](https://github.com/e2e-inc/e2e/pull/2560) [`a071cfe`](https://github.com/e2e-inc/e2e/commit/a071cfe91816486021083d34a173f517a007c558) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/core/engine` exports `isE2EError`, which recognises a runner error from any copy of `@e2e-dev/core`, so an engine carries no copy of the check.

- [#2587](https://github.com/e2e-inc/e2e/pull/2587) [`1a484a7`](https://github.com/e2e-inc/e2e/commit/1a484a706dfd1485ba5c66d8cb70ce98184fc17b) Thanks [@madhusudanpatnaik](https://github.com/madhusudanpatnaik)! - A folder whose name starts with two dots, such as `..cache` or `..reports`, counts as inside its parent when the run checks `output` and `cache.dir`. A `cache.dir` under `<output>/results/..cache` is refused instead of accepted and then deleted with the results, and an `output` of `..reports` is accepted.

- [#2563](https://github.com/e2e-inc/e2e/pull/2563) [`d1860bf`](https://github.com/e2e-inc/e2e/commit/d1860bf6098e38fbdd5c6416593d03fabef30497) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A test whose timeout arrives while a step waits on the app, a `waitFor` for example, is reported as `timed-out` with the step cancelled. The engine call under the step ends at the test deadline too, and when it ended a moment ahead of the timeout the test was reported as `failed` with `operation timed out` instead. A `beforeAll` or `afterEach` hook and a fixture teardown report their own timeout the same way.

## 0.26.0

### Minor Changes

- [#2253](https://github.com/e2e-inc/e2e/pull/2253) [`f127149`](https://github.com/e2e-inc/e2e/commit/f127149147c9a86b6fb2f79a41659aff4e8b0954) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** A negated matcher now passes on the first read that satisfies the negation, as in Playwright. It used to pass only after the negation had held for 1 second. This covers `.not` on every locator matcher (`expect(locator).not.toBeVisible()` and the rest), on `expect(browser)` (`not.toHaveURL`, `not.toHaveTitle`, `not.toHaveClass`), and on `toHaveScreenshot`, and `pollCondition` with `negated: true` in a custom engine.
  
  A passing negated assertion is about 1 second faster. An assertion that relied on the hold, such as `.not.toBeHidden()` to check that a spinner stays up, or `.not.toBeVisible()` right after an action whose effect has not started yet, now passes at once: assert the state that follows instead, for example the content that replaces the spinner. A negated matcher still fails when no read satisfies the negation before the timeout.
  
  A read whose node another lookup superseded no longer counts as an absent node: `toBeHidden()`, `.not.toBeVisible()`, `.not.toBeAttached()`, and `waitFor({ state: 'hidden' | 'detached' })` read again instead of passing on it.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.

### Patch Changes

- [#2350](https://github.com/e2e-inc/e2e/pull/2350) [`7e73337`](https://github.com/e2e-inc/e2e/commit/7e733376ecdbe1f7aee7f17c2aef05bb9a1bdf49) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Add `maxContextBytes` to an agent: the bytes its `context` may take, 1024 through 65536, default 16384. The limit was fixed at 16384 since the top-level `limits` key was removed. A `context` that leaves the screen no room under the agent's `maxInputTokens` now fails the config load with `INVALID_CONFIG` instead of failing each model call.

- [#2510](https://github.com/e2e-inc/e2e/pull/2510) [`114a497`](https://github.com/e2e-inc/e2e/commit/114a497c914997b84021db90f7a2dba5116301d5) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Retry agent turns with automatic tool choice when Anthropic rejects forced tool use with manual extended thinking, keeping that fallback scoped to the model's provider options.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `app.open(path)` on a target with no app URL whose engine opens no links, such as a desktop or Electron app, says the call launches the pinned app and takes no path; it no longer tells the test to use `app.linkBase` or `device.openLink`, which such a target cannot.

- [#2274](https://github.com/e2e-inc/e2e/pull/2274) [`6b24fe7`](https://github.com/e2e-inc/e2e/commit/6b24fe7174eb1c0e8c04ea9fe10ab451e37d9b55) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A screenshot that an engine server returns as bytes after its attempt ended is no longer written into the next attempt's artifact directory, and bytes that arrive while the attempt is ending are no longer written into its own. The call fails with `INVALID_STATE` instead.

- [#2369](https://github.com/e2e-inc/e2e/pull/2369) [`187a39c`](https://github.com/e2e-inc/e2e/commit/187a39c42c01acdd21ef3174cec8a8b39d573d93) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The default reporter says when an `agent.act` step ran live because its recording is `truncated`: the step's line ends with `not replayed: truncated`. Such a step ran live on every run with nothing in the terminal saying why. A step's `end` progress carries `cache` (`mode` and `reason`) for custom reporters.

- [#2258](https://github.com/e2e-inc/e2e/pull/2258) [`3c499a8`](https://github.com/e2e-inc/e2e/commit/3c499a888d71633add9229c1ae0f3cfd4dbfa7d0) Thanks [@satya164](https://github.com/satya164)! - Allow `app.command.env` to be a function that receives the config's services. It's called after services start and before app commands start. With `defineConfig`, its `services` argument is typed from the config's `services`. The `CommandConfig['env']` type now includes the function, so code that reads it as an object of variables needs to handle a function too.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `@e2e-dev/core/engine` exports `readPngSize`, which reads a PNG capture's size from its header, and `sleep`, an abortable wait, so an engine carries no copy of either.

- [#2467](https://github.com/e2e-inc/e2e/pull/2467) [`3e95b05`](https://github.com/e2e-inc/e2e/commit/3e95b0503520115911fd7306246b43efe2e85054) Thanks [@Varshith-Kali](https://github.com/Varshith-Kali)! - `@e2e-dev/core/engine` exports `ReadWindow`, the read timing a wait uses to give its last read the longest finished read's time and to tell a read the deadline cut off from one that hung, so an engine carries no copy of either rule.

- [#2431](https://github.com/e2e-inc/e2e/pull/2431) [`18d6f5f`](https://github.com/e2e-inc/e2e/commit/18d6f5f902297930e9c9d4d3a67aeb69b940ff83) Thanks [@leninworld](https://github.com/leninworld)! - Document every `Engine.session` steering hook.

- [#2335](https://github.com/e2e-inc/e2e/pull/2335) [`2b6ef91`](https://github.com/e2e-inc/e2e/commit/2b6ef91d7a707ed39b9b5569bf471815b8bdfb18) Thanks [@leninworld](https://github.com/leninworld)! - Correct the documented defaults for `expect.poll()` and `toPass()` options.

- [#2330](https://github.com/e2e-inc/e2e/pull/2330) [`026d857`](https://github.com/e2e-inc/e2e/commit/026d8570d7c64784760c29253ce727f0ce72eba6) Thanks [@satya164](https://github.com/satya164)! - An entry of `secrets`, `credentials`, `services`, `agents`, an agent's `tools` or `providerOptions`, or a target's `app.permissions` may be `undefined`. So `defineConfig` keeps the config's inferred type when one of them is written as `ci ? { … } : {}` in a project without `exactOptionalPropertyTypes`. Before, the config fell back to `E2EConfig`, and `test.extend` rejected `typeof config` with an error that blamed a type annotation, or `app.permissions` failed to type-check. An `undefined` service, agent, tool, provider, or permission is left out. For an agent this is new: `agents: { buyer: undefined }` used to create `buyer` with the default options. A secret set to `undefined` takes its value from `E2E_SECRET_<NAME>`, as before. A credential set to `undefined` now takes its username and password from `E2E_USER_<NAME>_USERNAME` and `E2E_USER_<NAME>_PASSWORD`, where before it was `INVALID_CONFIG`.

- [#2411](https://github.com/e2e-inc/e2e/pull/2411) [`e6a2fca`](https://github.com/e2e-inc/e2e/commit/e6a2fcacead2a8565032d9a95794ba49f073672a) Thanks [@leninworld](https://github.com/leninworld)! - The `test.step()` docs now explain that in a `beforeAll` or `afterAll` hook, a worker fixture, or an `openHost()` session, the body runs but no report includes the step, and that a call from work its phase left running is `CANCELLED`.

- [#2441](https://github.com/e2e-inc/e2e/pull/2441) [`3834ab7`](https://github.com/e2e-inc/e2e/commit/3834ab7ca6975f95330e257b327a113993c626df) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `agent.waitFor`, `agent.extract`, and `e2e explore` run on Claude Code or Codex through `@e2e-dev/acp` with no model configured, so an agents entry that is only `{ executor: claudeCode() }` covers every agent step. A `StepExecutor` gets two optional members for this: `answer(question)` answers a judgment when the entry has no `judge` or `model`, and `extend({ system, tools })` returns a copy with guidance and `defineTool` tools added, which explore uses for its rules and `report_finding`. An executor without `extend` is still replaced by the built-in agent in explore. `createProjectTools` from `e2e/agent` runs `defineTool` tools under a step's accounting. `redactProviderKeys` from `e2e/agent` redacts only provider keys from text the run already redacted. [Use your coding agent](https://e2e.com/docs/subscriptions#use-your-coding-agent)

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `expressionSelectors(expression)` from `@e2e-dev/core/engine` lists the platform selectors a locator expression names. `resolveExpression` answers a selector synchronously, so an engine whose selector language sits across a protocol queries these first and answers from what it read, without walking the expression itself.

- [#2426](https://github.com/e2e-inc/e2e/pull/2426) [`47d5063`](https://github.com/e2e-inc/e2e/commit/47d5063551534a857d5ce585a736d05854298607) Thanks [@madhusudanpatnaik](https://github.com/madhusudanpatnaik)! - Stop printing the AI SDK's `toolChoice` warning for models that do not support forced tool calls, such as Claude Sonnet 5.5: e2e already switches those to `auto`. Every other AI SDK warning still prints.

- [#2363](https://github.com/e2e-inc/e2e/pull/2363) [`8300436`](https://github.com/e2e-inc/e2e/commit/83004369c0ca20e9983a00af447b4e5a27ca62a6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Accept spaces inside a name in the object form of `app.launchArguments`, so a user-defaults key such as `'NSSplitView Subview Frames Main'` no longer fails with `INVALID_CONFIG`. A name with a control character, a space at either end, or any other whitespace is still refused.

- [#2355](https://github.com/e2e-inc/e2e/pull/2355) [`bb31ad1`](https://github.com/e2e-inc/e2e/commit/bb31ad12e4aa6a1860c6f51bd56849544843aba8) Thanks [@kdy1](https://github.com/kdy1)! - `e2e mcp`: an action on a node id that only an earlier observation listed now prints its test line. The action already found the node again on the newest screen by what it read as, when exactly one node there reads the same, as an agent step does, but the line looked for the id on the newest screen only and printed `No test line: not on the newest screen`. The line now finds that node by the rule the action uses, which goes by role, name, test id, placeholder, and input purpose, so two controls told apart by test id are told apart in the line too. An `ExecutorNode` from `e2e/agent` now carries the node's `testId`, as the listing shows it.

- [#2378](https://github.com/e2e-inc/e2e/pull/2378) [`95b13a2`](https://github.com/e2e-inc/e2e/commit/95b13a21ae1489c49e4615d55828337ed72784a4) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Closing an MCP session frees its slot even while another session's app is still stopping.

- [#2177](https://github.com/e2e-inc/e2e/pull/2177) [`a5e551a`](https://github.com/e2e-inc/e2e/commit/a5e551afa19c76f234b02ee7535320f64ee747e2) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Add `e2e merge-reports` to combine all finished shards, their local artifacts, and rerun history into one report for CI and whole-run failure reruns.

- [#2311](https://github.com/e2e-inc/e2e/pull/2311) [`d32dc7c`](https://github.com/e2e-inc/e2e/commit/d32dc7cfbbdfbdee13e306b48ffd73a024d9b164) Thanks [@michal-e2e](https://github.com/michal-e2e)! - An artifact whose file could not be read now carries `redaction: 'incomplete'` instead of `complete`, matching the `report-1` schema for records without `path`, `size`, and `sha256`.

- [#2387](https://github.com/e2e-inc/e2e/pull/2387) [`72b4f07`](https://github.com/e2e-inc/e2e/commit/72b4f071d57969a7996e7ce81750b3b2c62a1e2b) Thanks [@gskarman](https://github.com/gskarman)! - Model requests send `https://e2e.com` as the `HTTP-Referer` app attribution for the Vercel AI Gateway and OpenRouter, in place of the old `https://tester.army/e2e`.

- [#2277](https://github.com/e2e-inc/e2e/pull/2277) [`1372f28`](https://github.com/e2e-inc/e2e/commit/1372f28fe5be91979ff9efca895e4406b13ffb04) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix an agent step that misses a read-only cache (the CI default) starting on a screen that had not held still. The step's first look now waits for the screen to settle, as it does with the cache off or read-write.

- [#2316](https://github.com/e2e-inc/e2e/pull/2316) [`1ed0f18`](https://github.com/e2e-inc/e2e/commit/1ed0f183ae821a71c06473c7013824a1b2f3c540) Thanks [@satya164](https://github.com/satya164)! - Passing `typeof config` from an annotated config such as `const config: E2EConfig` to `test.extend` now fails with a type error. Write the config with `as const satisfies E2EConfig` or `defineConfig` instead so the target types are inferred. Before, that call compiled with plain `E2EConfig`. The config's engine fixtures weren't added, `platform` was typed as `string`, and fixtures already on `test` stayed typed on targets where they were `undefined`. A target spread from a value typed as `Target` fails the same way. Passing an explicit `unknown` or a generic type parameter as the config type (such as `function withAccount<C extends E2EConfig>()` calling `base.extend<{}, {}, C>()`) doesn't compile anymore.

- [#2265](https://github.com/e2e-inc/e2e/pull/2265) [`a27c6af`](https://github.com/e2e-inc/e2e/commit/a27c6af089915bbc1791acb0f038fe6a9d02e622) Thanks [@okwasniewski](https://github.com/okwasniewski)! - With `cache.strict`, a failed read of the cache directory (for example `EMFILE`) no longer turns off the check for steps recorded under another cache key for the rest of the worker. The next cache miss reads the directory again, so a stale recording fails with `REPLAY_STALE` instead of running the step live.

- [#2279](https://github.com/e2e-inc/e2e/pull/2279) [`21a7ef5`](https://github.com/e2e-inc/e2e/commit/21a7ef50c584552f0d463d55031928fa0015e252) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix a cached agent step re-recording its flow when the replay ended in a scroll, the recorded end state did not show, and the model fixed it by scrolling further the same way. The entry is now evicted, as for any other repair after the replay ran in full.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `resolveExpression` from `@e2e-dev/core/engine` takes `textQuery: 'text'`: a `text` query then matches a node's text alone, not its name too, as a browser's text query does, and a text query scoped to an element whose own text matches answers with that element. The default, `'nameOrText'`, is unchanged.

- [#2268](https://github.com/e2e-inc/e2e/pull/2268) [`935e3f8`](https://github.com/e2e-inc/e2e/commit/935e3f8bb23554a210dab2d177c5a2e13a9eae5a) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A host whose session launch failed, and whose engine then could not end the attempt it opened, now closes for good, as one whose session close failed already does. Its next session is refused with `WORKER_PROTOCOL` instead of opening beside the leftover attempt. The cleanup failure comes back from `openHost`'s `host.close()`, and `launch()`'s `close()` throws it.

- [#2191](https://github.com/e2e-inc/e2e/pull/2191) [`f5a3498`](https://github.com/e2e-inc/e2e/commit/f5a349842ff4916ae1c3c6d4cd9ff53266e38ae5) Thanks [@satya164](https://github.com/satya164)! - Add `services` to the config for dependencies of the app under test, like an email API or an OAuth provider. Services are started before app commands and stopped afterward during `e2e run` and `e2e explore`. Tests access them through the `services` fixture. `startupTimeout` and `shutdownTimeout` can be set on each service. `services` is now a built-in fixture name. An engine that contributes a `services` fixture fails to load, and a project fixture named `services` replaces the built-in one.

- [#2255](https://github.com/e2e-inc/e2e/pull/2255) [`d4086b5`](https://github.com/e2e-inc/e2e/commit/d4086b54930c4ea00d14a799556384989bd1173d) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `screen.scrollTo(edge)` and `locator.scrollTo(edge)`, which scroll the page or a list to its `'top'`, `'bottom'`, `'left'`, or `'right'` edge, as far as it goes. On the web the screen scrolls the page, or the pane under the viewport's center when the page does not scroll; a locator scrolls its node or the nearest ancestor that scrolls. A device drags until a drag moves nothing. The engine contract gains the `scrollTo` action kind, outside SPI v1, which the web and mobile engines declare, so both now need `@e2e-dev/core` and `e2e` 0.25.1 or newer; the desktop engine does not declare it, so `scrollTo` there fails with `UNSUPPORTED_CAPABILITY`.

- [#2259](https://github.com/e2e-inc/e2e/pull/2259) [`ea008c2`](https://github.com/e2e-inc/e2e/commit/ea008c2069fb298d505352b1088650b53debb1b0) Thanks [@satya164](https://github.com/satya164)! - `e2e mcp` and `openHost` start the config's services. Sessions on the same config file share them. They're available in `run_code` and the `services` fixture.

- [#2391](https://github.com/e2e-inc/e2e/pull/2391) [`b9c5c70`](https://github.com/e2e-inc/e2e/commit/b9c5c701156fc640a166d540bb3be9ad11b41355) Thanks [@leninworld](https://github.com/leninworld)! - State the bound of a path swipe's `duration` in its doc comment: an integer from 16 through 10000 ms.

- [#2312](https://github.com/e2e-inc/e2e/pull/2312) [`c97f5cf`](https://github.com/e2e-inc/e2e/commit/c97f5cf35be1977d0c60a34eac3a874cb1e17e63) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `test.step(title, fn)` runs a function as one named step and returns what it returns. The trace page, the HTML report, and an MCP test outcome show the title with the calls made inside it nested under it, and steps nest. The list reporter shows the steps of a running test, and keeps a `test.step` in its output when it failed or an agent step ran inside it. A failure summary names the `test.step` the failed call was in. In `report.json` it is a step of kind `step` with the api `test.step`, each step inside it carries its index as `parent`, and step progress carries `identity.parentStepId`; the CTRF report has `parent` in a step's `extra`. [test.step](https://e2e.com/docs/reference/test#test-step)

- [#2280](https://github.com/e2e-inc/e2e/pull/2280) [`a487e40`](https://github.com/e2e-inc/e2e/commit/a487e400ea222ba41467fc4e844cdbd2145bf6fe) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Fix the "only 5 turns remain" notice reaching the model twice when the provider refused the turn's request (a forced tool choice it does not take, or a request too large) and the step sent it again.

## 0.25.0

### Minor Changes

- [#2223](https://github.com/e2e-inc/e2e/pull/2223) [`5711573`](https://github.com/e2e-inc/e2e/commit/57115739ff9858564a6ff2c85cdd4f0240cdb4de) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** The `requires` test option is removed; scope a test to targets with `platforms` instead. `{ requires: ['browser'] }` becomes `{ platforms: ['web'] }`, and `{ requires: ['device'] }` becomes `{ platforms: ['ios', 'android'] }`. A test, group, or setup that still sets `requires` fails at collection with a message naming `platforms`. The `Capability` type and the `capability-unavailable` skip cause in the report are gone with it, and `e2e init` with both engines now writes `platforms` into its example tests.

- [#1936](https://github.com/e2e-inc/e2e/pull/1936) [`eddf577`](https://github.com/e2e-inc/e2e/commit/eddf5775264134b61ce5ac986370dce2bf75844b) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - **Breaking:** without `list`, `dot`, or another interactive reporter, what your code prints goes to stderr where it went to stdout before. So does what the config prints while it loads. Stdout now holds only what a reporter prints there, and beside `json` only the JSON report.
  
  **Deprecated:** the `plan` run event. Read `collected`, which follows it with the same `total` and `files`. `plan` is removed no earlier than April 1, 2027.
  
  The built-in reporters are built on the public `Reporter` contract, so a reporter of your own can do everything they do. Ids such as `'list'` and `'junit'` work as before; to pass options, call the factory from `e2e/reporters`: `list()`, `dot()`, `json()`, `junit({ outputFile })`, and `markdown({ outputFile })`. `--reporter` keeps the options of a built-in the config configured, and `--reporter list,json` works like `dot,json`: `list` prints to stderr beside `json`.
  
  A reporter has one live hook, `onEvent`, and three for the finished run: `reportFiles` returns files the runner writes atomically, `onRunFinished` uploads or notifies, and `onSummary(rows, run)` prints, redacted, such as every reporter's summary rows or a document on stdout. `interactive: true` marks the one reporter that shows the run in the terminal, as `list` and `dot` do; the runner then prints nothing itself.
  
  New in the event stream:
  
  - `collected` lists every test of the run in `tests` before the first one starts, with `repeatEach`.
  - A step's `start` progress has `source`, the test file line that called it.
  - `paused` and `resumed` say when a test waits at a `--step` prompt or `screen.pause()`.
  - `output` events include what the runner process prints, with no `target`.
  
  Every reporter gets the same event object, with its own fields frozen.
  
  `--step` works with the json reporter in a terminal. After a second Ctrl-C, `reportFiles` has 5 seconds left.
  
  `@e2e-dev/html-reporter` writes `report.html` through `reportFiles` and needs `e2e` 0.24.1 or later.

- [#2149](https://github.com/e2e-inc/e2e/pull/2149) [`7838198`](https://github.com/e2e-inc/e2e/commit/7838198caf77703bfa34d951cde2ed70a0d092d3) Thanks [@michal-e2e](https://github.com/michal-e2e)! - **Breaking:** Tests get a built-in `request` fixture for HTTP calls. `await request.post('/api/orders', { json: { sku: 'A1' } })` sends a request to a path on the app URL or to an absolute URL, shows in the report as a step, and stops at its `timeout` or the action timeout. It returns a `WebResponse`, the type `browser.waitForResponse` and `route.fetch()` return, which `@e2e-dev/core` and `e2e` now export too. It does not send the browser's cookies. A project fixture already named `request` now extends the built-in one, and one declared with its own type through `test.extend<{ request: ... }>({ request: ... })` no longer compiles, so rename it. An engine can no longer contribute a fixture named `request`.

- [#1887](https://github.com/e2e-inc/e2e/pull/1887) [`198d25f`](https://github.com/e2e-inc/e2e/commit/198d25f038c5f69c697224ce22e2d73b38c97766) Thanks [@samanyudas](https://github.com/samanyudas)! - **Breaking:** `report-1` reports can now contain the `skip.cause` value `fixme`.
  Update pinned copies of `schema/report-v1.schema.json` from this release and
  handle `fixme` in exhaustive skip-cause checks. The report's `schemaVersion`
  stays `report-1`.
  
  The new `test.fixme` API skips tests at registration or from inside their
  bodies. The report gives the reason as `fixme`, or `fixme: <reason>` when you
  give a non-blank reason.

- [#2218](https://github.com/e2e-inc/e2e/pull/2218) [`d6a7bbc`](https://github.com/e2e-inc/e2e/commit/d6a7bbcf1aab80527728b2f1f48c064a025f0889) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - **Breaking:** `report-1` reports can now contain the `skip.cause` value `todo`.
  Update pinned copies of `schema/report-v1.schema.json` from this release and
  handle `todo` in exhaustive skip-cause checks. The report's `schemaVersion`
  stays `report-1`.
  
  The new `test.todo(title)` registers an unfinished test with no body. It never
  runs and is reported as skipped with the cause and reason `todo`.

### Patch Changes

- [#2243](https://github.com/e2e-inc/e2e/pull/2243) [`42207c7`](https://github.com/e2e-inc/e2e/commit/42207c79ec7a927077d0995653aab1a18bf61ab5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A test body or hook that kept running past its timeout can no longer act on the app during its own teardown or the next test. Its engine calls fail with `CANCELLED`, also when it makes them through a worker fixture.

- [#1993](https://github.com/e2e-inc/e2e/pull/1993) [`e939a65`](https://github.com/e2e-inc/e2e/commit/e939a65668b07679b1b2271a66e34a8459eb0fe1) Thanks [@kdy1](https://github.com/kdy1)! - The built-in agent's rules (`BASE_RULES`) now tell the model not to press a save or submit control again when the first press shows no change or is still in progress. The model must first check the screen for a confirmation, an error, a new location, or the changed record. It presses again only when that check shows the first press did not commit, or when the tap only closed the on-screen keyboard, and does not press again when it cannot tell. A step that asks for several commits still presses once for each. It also stays on the step's screen instead of navigating away to confirm a save, so a save that shows no confirmation on that screen can end the step `failed`; name the check in the step ("save the product, then confirm it appears in the product list"). A first press that reached nothing and left no trace, such as a click before the page was ready, is not pressed again either, since it looks the same as a save with no feedback; wait for the page before the save. The loop guard gives the built-in looks more room while a save is still in progress: `observe` and plain `screenshot`, in any order, now warn at six looks with no change and force a verdict at ten, where every other tool keeps three and five; a look whose listing, location, or tabs changed starts the count again, a change in pixels alone does not, and a wait that keeps changing is warned at twelve looks and ended at twenty. Before, the same look repeated stopped at five; such a wait, in a step or in an exploring `agent.assert` with a raised budget, can now spend up to five more model calls on an unchanged screen and up to fifteen more on one that keeps changing. A wait that mixes `observe` and `screenshot` fell under the cycle limits before and now has the same limits of ten and twenty looks. The step budget and deadline still bound the whole step.

- [#1983](https://github.com/e2e-inc/e2e/pull/1983) [`225ea85`](https://github.com/e2e-inc/e2e/commit/225ea85e1a6a36589ca87c432d0293c8ed9ede6b) Thanks [@kdy1](https://github.com/kdy1)! - An action the agent sends in the same turn as `complete_step` now runs. Before, `agent.act` skipped it and the step still passed. The verdict now waits for the calls sent before it in the turn, and is refused when one of them failed or the last one changed nothing. Calls sent after it do not run. The agent is also told that a step which only asks for actions may end in the turn of its last action, without another model call.

- [#2050](https://github.com/e2e-inc/e2e/pull/2050) [`f4fb7c7`](https://github.com/e2e-inc/e2e/commit/f4fb7c7581993a545cb9e0cb0b8fb49783df6957) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A model provider failure on `ai` 7.0.0 to 7.0.87 now fails as `MODEL_PROVIDER_FAILED` instead of throwing `TypeError: Cannot read properties of undefined (reading 'isInstance')`. Those releases do not export `ToolChoiceViolationError`, which the refusal check read.

- [#1918](https://github.com/e2e-inc/e2e/pull/1918) [`9081e14`](https://github.com/e2e-inc/e2e/commit/9081e144de98799467010a43d13c91313d9abf75) Thanks [@imranbarbhuiya](https://github.com/imranbarbhuiya)! - Accept `app.permissions: 'all'` to grant every permission the target's engine can grant before each fresh launch: on Android every runtime permission the app declares, on an iOS simulator every privacy service its runtime can set, with location `always` (the simulator refuses notifications, so accept that prompt with `device.alert('accept')`), and on the web every permission the browser grants. `device.openApp(app, { relaunch: true, permissions: 'all' })` does the same for one launch.
  
  An engine opts in with `grantsAllPermissions: true` and receives `EngineAppInfo.allPermissions: true`, so `EngineAppInfo.permissions` stays a map of names. For an engine that does not declare it, including a `@e2e-dev/web` or `@e2e-dev/mobile` released before this change, config load refuses `'all'` with `INVALID_CONFIG`.

- [#2005](https://github.com/e2e-inc/e2e/pull/2005) [`3e7d19d`](https://github.com/e2e-inc/e2e/commit/3e7d19de16ea916ddfd761be3909cc873dd08a73) Thanks [@Toraastrta](https://github.com/Toraastrta)! - The replay cache now also reads a CJK count followed by a copula, such as `42件です`, `42건입니다` or `42건이에요`, as a count, so a growing tally no longer makes the next replay stale.

- [#2096](https://github.com/e2e-inc/e2e/pull/2096) [`634d060`](https://github.com/e2e-inc/e2e/commit/634d06047c7ad2493a9a54541e9e9ede007f37c6) Thanks [@Wali05](https://github.com/Wali05)! - `--debug` timings just under ten seconds now read `10.0s` instead of `10000ms`.

- [#2219](https://github.com/e2e-inc/e2e/pull/2219) [`c8df611`](https://github.com/e2e-inc/e2e/commit/c8df6115122c2f62ee8b3adc784f206b849edcad) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Add `expect(locator).toBeEmpty()`, which waits for a node the engine reports empty. The web engine follows Playwright: an `input` or `textarea` is empty when its value is `''`, and any other element when its trimmed text content is, hidden text included. The mobile engine reads a text field by its value and any other node by the text and values in its subtree; on iOS, a field Flutter or Compose Multiplatform draws reads as a plain view, so its placeholder counts. Engines report the new `empty` node state on located nodes only, so agent observations are unchanged. The desktop engine and engine releases from before this one report no such state, so `toBeEmpty` fails there either way. On a secure field it is `POLICY_DENIED`.

- [#2195](https://github.com/e2e-inc/e2e/pull/2195) [`782a7ce`](https://github.com/e2e-inc/e2e/commit/782a7cec7410396da449d9366bebfae77a138691) Thanks [@michal-e2e](https://github.com/michal-e2e)! - `expect(response).toBeOK()` passes when a response's status is from 200 to 299. It takes what `request`, `browser.waitForResponse`, and `route.fetch()` return, and works with `.not`, `expect.soft`, and `expect.poll`. A failure names the status and the origin and path of the response's URL, never its credentials, query, or fragment.

- [#2095](https://github.com/e2e-inc/e2e/pull/2095) [`58f3d45`](https://github.com/e2e-inc/e2e/commit/58f3d45a6d5b280ae4d169a471accb424e7c20e3) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `toHaveScreenshot` does less work per capture. A large `mask` box paints about 20 times faster, a capture identical to the stored screenshot compares about 5 times faster, and the diff image is drawn only for the failure that attaches it, not for every capture while it waits for a match. An engine protocol connection that has read everything it received no longer keeps the last message in memory until the next one arrives.

- [#2147](https://github.com/e2e-inc/e2e/pull/2147) [`1501cf1`](https://github.com/e2e-inc/e2e/commit/1501cf114344a97cdee8454b775eddc48672ce23) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `app.url` takes a `file:` URL: one file on this machine, which a browser the engine launches opens with no server, such as `pathToFileURL('dist/index.html').href`. A host or a directory is `INVALID_APP_URL`. On such a target, `app.open`, `browser.goto`, and the agent's `navigate` take a `file:` URL only for a file in that file's directory or below it, with symbolic links resolved; a file outside it and any directory stay `POLICY_DENIED`, and so does every `file:` URL on a target whose app is not a file. When a link or a script in the page takes the browser outside that directory, no agent step, trace, or failure report is given the screen there, and the agent is sent no screenshot of a file app at all: `agent.assert` with `vision: true` judges from the tree, `vision: 'only'` is `POLICY_DENIED`, and neither `agent.assert` nor a failure keeps a screenshot. A `video` you turn on still records wherever the browser goes. A file has no site, origin, or readiness poll: frames that load another document stay out of observations, `environment` defaults to `'test'`, an `app.command` beside it needs `app.readyUrl`, and a `web()` target with a browser provider, `connect`, `headers`, or `basicAuth` refuses it. An engine opens a file app only when it declares `fileApps: true` on `@e2e-dev/core/engine`, which `web()` does; for any other engine a file `app.url` fails at config load, and `validateApp` is told with `fileApp: true`. `mobile()` and `desktop()` do not declare it.

- [#2175](https://github.com/e2e-inc/e2e/pull/2175) [`6ad8924`](https://github.com/e2e-inc/e2e/commit/6ad89248445f03b66038b7f0d299a3a002e73f99) Thanks [@satya164](https://github.com/satya164)! - An engine fixture is now `undefined` on a target whose engine doesn't have it, so a test with `device` can be run on web. Before, the run failed with `COLLECTION_ERROR`. The fixtures of every target are typed with the config's type as the third type argument: `test.extend<{}, {}, typeof config>()`, with `as const satisfies E2EConfig` on the config object. With `platforms` on a test, its fixtures are typed for the targets that run it.

- [#1883](https://github.com/e2e-inc/e2e/pull/1883) [`c330373`](https://github.com/e2e-inc/e2e/commit/c3303731eb79384d2e071a8d41bc68fcab3d75b6) Thanks [@WellDunDun](https://github.com/WellDunDun)! - Accept in-memory file payloads in `locator.setInputFiles({ name, mimeType, buffer })`, including payload arrays.

- [#2059](https://github.com/e2e-inc/e2e/pull/2059) [`4153820`](https://github.com/e2e-inc/e2e/commit/415382016ceffc4d5ebea370fefa4a8e1030cd07) Thanks [@Asheesh7298](https://github.com/Asheesh7298)! - Values the agent types in a row into several fields, with only taps or `Tab` presses between them, are judged joined: when they join into a code the screen showed, the recording becomes a gap from the first piece, so recordings made after this fix do not replay the last run's code into boxes that declare no `autocomplete="one-time-code"`. This reaches boxes the web engine reports without that purpose, and every field on iOS and Android, where the mobile engine reports no one-time-code purpose at all. Recordings made before this fix still replay once until their step is re-recorded. The accepted cost: unrelated short values typed in a row whose join happens to match text on screen are also left out of the recording and run live.

- [#1903](https://github.com/e2e-inc/e2e/pull/1903) [`11de64b`](https://github.com/e2e-inc/e2e/commit/11de64b8bf4921436fe65c0c8dbe07b593a48187) Thanks [@luke-h1](https://github.com/luke-h1)! - `app.launchArguments` and `device.openApp({ launchArguments })` also take an object of argument name to string, number, boolean, or list of strings, such as `{ AppleLanguages: ['fr'], AppleLocale: 'fr_FR' }`. Write a name without its leading dash: `{ AppleLocale: 'fr_FR' }`, not `{ '-AppleLocale': 'fr_FR' }`. A dashed name in `app.launchArguments` fails at config load with `INVALID_CONFIG`, and one passed to `device.openApp` fails that call with `INVALID_ARGUMENT`. On iOS, `mobile()` sends each entry as `-name value`, and so does `desktop()` on macOS. On Android, each entry is an `am start` extra of the value's type: `--es`, `--ez`, `--ei` (`--el` beyond Java's `int`), `--ef`, or `--esa` for a list. An Android object fails when it holds one of Apple's arguments, such as `AppleLocale`, or a list that `am start` would change: an empty list, or an item that is empty, holds a comma, or ends in a backslash. A list of strings still goes to the launch command as given. `EngineAppInfo.launchArguments` stays a list of strings. An engine that declares `launchArgumentValues: true` receives an object in `EngineAppInfo.launchArgumentValues`; for any other engine an object fails at config load. `@e2e-dev/core/engine` exports the types, the shape check `checkLaunchArguments`, and `appleUserDefaults`, which spells an object as `-name value` arguments for an iOS or macOS app.

- [#2008](https://github.com/e2e-inc/e2e/pull/2008) [`5b61f22`](https://github.com/e2e-inc/e2e/commit/5b61f221aa69d6bf0b3dad0ea270fc85e5098475) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Without a `session` option, two `mobile()` hosts from `launch()`, or a host and the test's own device, no longer drive one simulator under the same agent-device session. Each host hands its engine a random token as `hostId` in `prepare`, `init`, and `finish`, and the mobile engine names the host's session `e2e-<target>-<token>-<slot>`. `@e2e-dev/mobile` now needs `@e2e-dev/core` 0.24.1 or newer, the first release that sends `hostId`. A host that finds no free device now fails instead of sharing one. A host that ends without `close()` (`process.exit()`, a kill), or whose session fails to close, leaves its device held until you run `agent-device close --session <name>`; closing the host now fails with an error that names the session when the close fails. A host's artifact folders under `artifactsDir` are now named `core/host-<token>-<attempt id>`, so an engine platform that is a secret's value no longer reaches a path on disk.

- [#2236](https://github.com/e2e-inc/e2e/pull/2236) [`511a01a`](https://github.com/e2e-inc/e2e/commit/511a01acc474c27521dc9f892ee0020e26aa153d) Thanks [@kdy1](https://github.com/kdy1)! - A test that awaits `launch()` or `host.newSession()` and catches its error now passes. Before, the failed call still failed the test with `STEP_NOT_AWAITED` ("put `await` in front of it"), for example when the test opened a fresh session after `newSession({ state })` failed with `SESSION_EXPIRED`. `launch()` now checks its options before it opens, and a failed `launch()` or `newSession()` no longer counts as a call still running when the test ends. A call still running when the test ends still fails the test with `STEP_NOT_AWAITED`. One effect: a call that fails and is caught without `await`, such as `launch(web(), { bogus: true }).catch(() => {})`, failed the test before and now passes.

- [#2088](https://github.com/e2e-inc/e2e/pull/2088) [`3fec41f`](https://github.com/e2e-inc/e2e/commit/3fec41f4bfec0400228ac7ab4e7b97666efde779) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `resolveExpression`, the locator semantics the desktop engine and custom engines run over a semantic tree, no longer resolves `filter({ has })`, `filter({ hasText })`, scoped queries, and `getByText` in time quadratic in the number of candidates when those candidates do not nest, such as sibling list rows: a `filter({ has })` over 1,000 list rows (8,000 nodes) drops from about 350 ms to under 1 ms. A positioned `tap({ position })` no longer sleeps past its timeout while it waits for the node's box, and a locator waiting on a missing frame ends at its timeout rather than the next poll.

- [#2076](https://github.com/e2e-inc/e2e/pull/2076) [`087d8fe`](https://github.com/e2e-inc/e2e/commit/087d8fe50127c0836b2ec8b34de392bb49000114) Thanks [@DivyamTalwar](https://github.com/DivyamTalwar)! - Recognize a fully qualified localhost hostname ending in a DNS root dot as loopback for local app URLs.

- [#1919](https://github.com/e2e-inc/e2e/pull/1919) [`e88153b`](https://github.com/e2e-inc/e2e/commit/e88153b2f3b4f6f6b00352dca3960bfe0967975b) Thanks [@WellDunDun](https://github.com/WellDunDun)! - Add `locator.blur()` to remove focus from a web element.

- [#2234](https://github.com/e2e-inc/e2e/pull/2234) [`956f741`](https://github.com/e2e-inc/e2e/commit/956f74174148c74acd6380fd8af1e4ab755d9476) Thanks [@kdy1](https://github.com/kdy1)! - A locator with more than 2048 matches can now be read as a set. Before, `allTextContents()`, the list matchers such as `toHaveText([...])`, and screenshot masks retried until their timeout and then failed, because the session's located-ref bound evicted the first refs of the same locate and every read of them was stale. The bound is now the larger of 2048 and the newest locate's match count, so a locate keeps all of its own refs and older ones are still pruned.

- [#2138](https://github.com/e2e-inc/e2e/pull/2138) [`a1853f5`](https://github.com/e2e-inc/e2e/commit/a1853f51d281aefc410e2c6399f02a4ddbe4e5ab) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `locator.screenshot(label?)` captures the one match and returns the file's path, as `app.screenshot()` does for the screen. It scrolls the match into view, waits until its box and the viewport hold still across the capture, and cuts the screenshot to that box, with the same masking and pixel density. A match larger than the viewport keeps the part inside it. It works on every engine whose screenshot is a PNG of the viewport, which the web, mobile, and desktop engines' are; a custom engine that writes another format gets `UNSUPPORTED_CAPABILITY`.

- [#2001](https://github.com/e2e-inc/e2e/pull/2001) [`991b522`](https://github.com/e2e-inc/e2e/commit/991b522830e2c5ede57d4d2f92b2fbb87a9a20ba) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The `waitedMs` of a `LOCATOR_NOT_FOUND` is now counted from the moment the step's timeout started. It was counted from a later clock read, so a wait that ran its whole timeout could report 1 ms less, such as `Waited: 399ms` on a 400 ms timeout.

- [#1972](https://github.com/e2e-inc/e2e/pull/1972) [`25eb2f8`](https://github.com/e2e-inc/e2e/commit/25eb2f8c5a265c083f0e8f41d3109bb7cbf24b2e) Thanks [@satya164](https://github.com/satya164)! - Attach to a test held at `screen.pause()` or `e2e run --step` with
  `open_session {attach: "k3f9"}` in `e2e mcp`. Use the ID from the pause
  header. The attached session has the same tools as a normal session on
  that target. If the run already records the attempt, `start_recording`
  returns an error with the run's video directory. `close_session` detaches
  and leaves the test held. Resume continues the test right away while any
  attached recording saves in the background.

- [#2146](https://github.com/e2e-inc/e2e/pull/2146) [`8ae3ab4`](https://github.com/e2e-inc/e2e/commit/8ae3ab48086cae5cbe89e5355b43e56fc8da3879) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A step that calls the model with no key configured now says so: `MODEL_PROVIDER_FAILED: the model has no credential: AI_GATEWAY_API_KEY is not set`, instead of the provider's `Unauthenticated request` text and a hint that the provider rejected a credential. It applies when a provider package finds no API key in its variable, or the Vercel AI Gateway finds neither a key nor an OIDC token. The step still fails as before (exit 3), and recorded `agent.act` steps and tests with no agent call still run. `e2e doctor` warns when a Vercel AI Gateway or OpenRouter model has no key variable set, and its last line counts the warnings.

- [#2014](https://github.com/e2e-inc/e2e/pull/2014) [`7a8e546`](https://github.com/e2e-inc/e2e/commit/7a8e546e26a0c08fb0f52f237798c806dd5a611f) Thanks [@samanyudas](https://github.com/samanyudas)! - On iOS and Android, when a secure field on screen has no bounds to mask, `toHaveScreenshot` now fails at once with `POLICY_DENIED` instead of after its timeout, `app.screenshot()` fails with `POLICY_DENIED` instead of `ENGINE_FAILURE`, and an agent step reports `MASKING_UNPROVEN` for its screenshot.

- [#2139](https://github.com/e2e-inc/e2e/pull/2139) [`bf81c8a`](https://github.com/e2e-inc/e2e/commit/bf81c8ab8efdc096ea958c9a29c84d56468433f6) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The npm `homepage` of `e2e` is now https://e2e.com, and `@e2e-dev/core`, `@e2e-dev/web`, and `@e2e-dev/mobile` point at their docs pages on e2e.com. They pointed at the GitHub README, so `npm view e2e` showed no link to the site or the docs.

- [#1934](https://github.com/e2e-inc/e2e/pull/1934) [`160cbfe`](https://github.com/e2e-inc/e2e/commit/160cbfe7a06df443d531060fc0e7467cb9db8368) Thanks [@yehomak](https://github.com/yehomak)! - The replay cache now records a value typed into an `autocomplete="one-time-code"` field as a run-time gap, so a code typed one digit per box no longer replays the previous run's code.

- [#1997](https://github.com/e2e-inc/e2e/pull/1997) [`77c5e53`](https://github.com/e2e-inc/e2e/commit/77c5e537db338eeff3c8e819045c23acdeed698e) Thanks [@Asheesh7298](https://github.com/Asheesh7298)! - A value the agent types into the focused field in a step whose screens listed an `autocomplete="one-time-code"` field is recorded as a `minted-token` gap, as a value typed into such a field already is, so the replay hands it to the agent instead of typing the last run's value.

- [#2148](https://github.com/e2e-inc/e2e/pull/2148) [`9928641`](https://github.com/e2e-inc/e2e/commit/9928641c695f5f77a1bdbccd2e9606193b4da7ce) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Tests of one file can run at the same time on separate workers. `describe(title, { parallel: true }, fn)` does it for a group, `describe.configure({ parallel: true })` at the top of a file for the file, and `fullyParallel: true` in the config, on a target, or `--fully-parallel` for every file. A serial group still runs as one unit, and `{ parallel: false }` keeps a group or a file in order. A worker imports the file one time for the tests it runs apart, so they share the file's state on that worker and not across workers. Tests with `beforeAll` or `afterAll` hooks around them run in batches, at most as many as the target has workers for each agent, and each batch runs the hooks one time. The repeats of a test run one after another on one worker. With one worker, the default in CI, they still run one at a time. Without any of these, a file's tests run in order on one worker, as before.

- [#2091](https://github.com/e2e-inc/e2e/pull/2091) [`202f121`](https://github.com/e2e-inc/e2e/commit/202f1216673f16a194f42b10e1d6ff85671d1288) Thanks [@kdy1](https://github.com/kdy1)! - An engine that withholds a screenshot and sends only the regions it masked is read as unproven masking (`MASKING_UNPROVEN`) even when the tree it read shows no secure field, since a tree read only in part can leave one out. Before, the withholding was lost: `toHaveScreenshot` waited out its timeout, and the agent was told the engine takes no screenshots.

- [#2062](https://github.com/e2e-inc/e2e/pull/2062) [`1ece4df`](https://github.com/e2e-inc/e2e/commit/1ece4df43b2fb48ccb04240fc64eeb6189ba72ca) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Provider keys loaded by a test hook are redacted in subsequent steps, and `codex()` registers the API key in a custom sign-in request it forwards. The report also redacts model names from older cache recordings. A code frame omits its caret when the location falls inside a redacted value.
  
  A model provider or coding agent that quotes your API key back, such as a proxy that puts the rejected key in its error, can no longer put it in the terminal, `report.json`, `summary.md`, or a trace page, and the run no longer sends it to the model in the screen, a tool result, the model's own prose, or a `system` text a config or an executor writes. The run redacts the keys of 20 to 8,192 characters (a value no pattern can be built for is left alone) in `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, and the other model provider variables as `<secret:NAME>`, the tokens of a subscription login it sends, and the login `codex()` finds in `CODEX_HOME/auth.json`. `e2e/agent` exports `registerProviderKey`, `registerProviderKeys`, `redactSecrets`, and `redactStepText` for an executor, or a config that passes a key in code. A config that loads a key and then fails quoting it prints its marker too, in `e2e run`, `e2e list`, `e2e doctor`, `e2e cache`, `e2e report`, `e2e init`, and `e2e mcp`, and `list()` and `explore()` from `e2e/runner` now reject as `openHost` does, redacted and without the original `cause`. A key given as a model id is redacted from `e2e doctor`, the run header, `ai-trace.json`, and the model a step records. Errors with code `MODEL_PROVIDER_FAILED`, `CONTEXT_OVERFLOW`, or `MODEL_OUTPUT_INVALID` have their text redacted and omit the raw cause when caught from a step. A provider-key-only scan rewrites whole keys in UTF-8 text downloads up to 16 MiB and leaves their redaction label `incomplete`. A provider key is never added to a session's saved secrets. `e2e run`, `e2e mcp`, and `openHost` now warn when `NODE_DEBUG` names `child_process` or `net`, which make Node print environments and request headers, where only e2e's own output is redacted, for its secrets and these keys, and `acp()` no longer passes `NODE_DEBUG` to the agents it starts. `@e2e-dev/acp` now needs `e2e` 0.25.0 or newer.

- [#1962](https://github.com/e2e-inc/e2e/pull/1962) [`07575c9`](https://github.com/e2e-inc/e2e/commit/07575c996a4faed5e9be9df0061da59c6e2d65df) Thanks [@bardrop](https://github.com/bardrop)! - Report a `readonly` node state where a node can be read-only. The web engine follows Playwright's rules for native controls and `aria-readonly`, using e2e's roles and the disabled state reported by `toBeEnabled()`; the mobile engine reports it on an Android text field or combobox, where the platform says whether the field takes text. iOS reports no such fact, so an iOS field has no state.
  
  The web and mobile engines now need `@e2e-dev/core` and `e2e` 0.25.0 or later, since they emit a contract field that is new in 0.25.0. `toBeEditable` needs the engine releases that ship with this change: an older engine reports no read-only state. Agent observations and the MCP catalog now show `[readonly]` on such nodes, so the model can see a field it can't type into.

- [#2089](https://github.com/e2e-inc/e2e/pull/2089) [`b6e65ae`](https://github.com/e2e-inc/e2e/commit/b6e65ae3700414ce716efa57fa5b90cedbea9164) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - Building the pattern that redacts a run's secrets is about 30 times faster, since each character's spellings are now worked out once per process instead of at every registration, and redacting process output that arrives in whole lines takes about 40% less time. What is redacted does not change.

- [#2093](https://github.com/e2e-inc/e2e/pull/2093) [`bccc638`](https://github.com/e2e-inc/e2e/commit/bccc6386f94ea8c44d264a65ecaf211acf7e3f0a) Thanks [@michal-e2e](https://github.com/michal-e2e)! - A replay no longer acts on a same-named twin when the control the step recorded is gone: one of two "Set up" buttons left, or a button whose unique test id disappeared while another with its role and name is on screen. This covers taps and drags on the control, a recorded screen point inside it, and a scroll on a list (not `scrollUntil`, which records no count for its list). The step hands off to the agent, or fails with `REPLAY_STALE` under `--strict-cache`, where it used to complete on the wrong control, and the report now says the target "cannot be told from its look-alikes". A step whose twin really did go away, such as a second "Close" or one of two controls sharing a test id, now hands off too, after up to about 15 seconds of looking for the missing control, since a form may still be rendering it, and is recorded again the next time it passes with a cache it may write. A step recorded by a unique test id before this change keeps replaying as before until it is recorded again. An action an executor took from the same look as an earlier action of the step also replays as before once it is recorded by this version; one recorded earlier hands off once, or fails with `REPLAY_STALE` under `--strict-cache`, until it is recorded again.

- [#2013](https://github.com/e2e-inc/e2e/pull/2013) [`7e32054`](https://github.com/e2e-inc/e2e/commit/7e3205461b5efbd11dc81db6cd0a6c1fd90db7e6) Thanks [@satya164](https://github.com/satya164)! - Added `expect(fn).toPass()` for retrying a block of assertions, with `.not` and `expect.soft` forms. `expect.poll` accepts a list of `intervals`, and its default pauses are now `[100, 250, 500, 1000]` ms. Defaults for `toPass` can be set with `toPass` in the config.
  
  Deprecated: the `interval` option of `expect.poll`. Pass `intervals: [<ms>]`. It will be removed no earlier than April 1, 2027.

- [#2002](https://github.com/e2e-inc/e2e/pull/2002) [`71a2b79`](https://github.com/e2e-inc/e2e/commit/71a2b795343549867e98ac15581bf55d9e0cdf6d) Thanks [@imranbarbhuiya](https://github.com/imranbarbhuiya)! - Add `e2e run --device <name>` to run the selected mobile target on another simulator, emulator, or phone for one run, by name or id, over its `device` option: `e2e run --target ios --device 'iPad Pro 13-inch (M5)'`. With several mobile targets selected, pick one with `--target`. A `web()` target, or a target whose devices a provider leases, refuses the flag. An engine opts in with `selectsDevice: true` and reads the name from `EnginePrepareInfo.device`.

- [#1963](https://github.com/e2e-inc/e2e/pull/1963) [`ed48b0b`](https://github.com/e2e-inc/e2e/commit/ed48b0b455a3a2b1bfd5779b2c4b2d45bfe57bee) Thanks [@rentezzy](https://github.com/rentezzy)! - `screen.tapAt`, `screen.doubleTapAt`, and `screen.swipe({ from, to })` take percentages of the viewport as well as pixels: `screen.tapAt({ x: '50%', y: '50%' })`. Each coordinate is a number of CSS pixels or a string from `'0%'` through `'100%'`, and the two may mix. A percentage reads the screen once for the viewport size. The new `ScreenPoint` and `ScreenCoordinate` types are exported from `e2e` and `@e2e-dev/core`.

- [#2094](https://github.com/e2e-inc/e2e/pull/2094) [`4d9e12d`](https://github.com/e2e-inc/e2e/commit/4d9e12d51ef327c9e6793f809f241dd5d5b55fc0) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - A saved setup session (`session-1`) now loads only with its full 16-byte authentication tag. Before, a file whose tag was cut short, or written as a byte array, still loaded. Such a file, or one with a missing IV, now fails with `SESSION_INVALID` instead of loading or throwing a raw `TypeError`. `SessionState.import` already refused these documents.

- [#2151](https://github.com/e2e-inc/e2e/pull/2151) [`29a7559`](https://github.com/e2e-inc/e2e/commit/29a755976be017d589665baf52c76f2dcdbbed5e) Thanks [@michal-e2e](https://github.com/michal-e2e)! - A sharded run's report now records its shard as `run.shard { index, total }`, and marks each test this invocation's cut gave to another shard with `skip.otherShard: true`. A `--last-failed` rerun writes `report-with-reruns.json` beside its report: the first run and every rerun since as one report. It also hands its reporters every earlier run folded together as `lastRun`, through `foldLastRun`, now exported from `e2e`. The `@e2e-dev/github` comment after a second rerun no longer shows the first pass's passing tests as not run, and a second rerun keeps the first run's evidence on disk. The fold drops deleted tests and explains failures of out-of-shard consumers without counting them in the shard's totals. `@e2e-dev/github` now needs `e2e` 0.25.0 or later.

- [#2149](https://github.com/e2e-inc/e2e/pull/2149) [`7838198`](https://github.com/e2e-inc/e2e/commit/7838198caf77703bfa34d951cde2ed70a0d092d3) Thanks [@michal-e2e](https://github.com/michal-e2e)! - A step whose label is longer than `report.json` allows, such as `app.open()` with a very long path, now has its label cut to 8,192 characters in `report.json`, so the report stays valid.

- [#2015](https://github.com/e2e-inc/e2e/pull/2015) [`23aa697`](https://github.com/e2e-inc/e2e/commit/23aa697e2627b9c0ee436ea40128b3ee8f682c1c) Thanks [@satya164](https://github.com/satya164)! - `--step` and `screen.pause()` keys now appear below the live summary, with `s` for the screen and `l` for the app log.
  Time when every running worker is paused is excluded from the terminal's `Duration` row and the report's new `run.durationMs` field.

- [#1979](https://github.com/e2e-inc/e2e/pull/1979) [`012dd22`](https://github.com/e2e-inc/e2e/commit/012dd22ae9047b04c6f1a9e78862830887eb6953) Thanks [@przytrzask](https://github.com/przytrzask)! - Add `count` to `locator.tap()` and `click()`: `tap({ count: 3 })` taps three times in a row. In a browser the clicks arrive as one multi-click, so a triple click selects a paragraph; on a device they are `count` presses at the `doubleTap` cadence, at most 200. `count: 2` is the same action as `doubleTap()`. Three or more go through the new `multiTap` engine action, which the browser and mobile engines declare; an engine without it fails with `UNSUPPORTED_CAPABILITY`.

- [#1921](https://github.com/e2e-inc/e2e/pull/1921) [`a5d1788`](https://github.com/e2e-inc/e2e/commit/a5d178897a42e3736a5458a27ad3d17dfadbf8c6) Thanks [@imranbarbhuiya](https://github.com/imranbarbhuiya)! - Add `test.setTimeout(timeout)` to change the running test's timeout from its body or a `beforeEach` hook, or a `beforeAll` hook's own timeout.

- [#1982](https://github.com/e2e-inc/e2e/pull/1982) [`b8809f9`](https://github.com/e2e-inc/e2e/commit/b8809f987983f43b036f421331bcf004922dd26d) Thanks [@przytrzask](https://github.com/przytrzask)! - Add `test.slow()` and `test.slow(condition, reason)` to triple the running test's timeout from its body or a `beforeEach` hook, or a `beforeAll` hook's own timeout, as Playwright's `test.slow()` does.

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

## 0.24.0

### Minor Changes

- [#1891](https://github.com/e2e-inc/e2e/pull/1891) [`847a09e`](https://github.com/e2e-inc/e2e/commit/847a09e6dbd39e09c8941ddcc903003c61412d81) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - **Breaking:** `test.extend()` fixtures are set up on demand, as in Playwright and Vitest. A test sets up the fixtures its body and its `beforeEach` and `afterEach` hooks name in their first parameter, and the fixtures those fixtures name; a suite hook sets up the worker fixtures it names. A fixture nothing names no longer runs.
  
  To migrate:
  
  - A fixture that exists for its side effect (it seeds data, installs a build, starts a watcher) and that no test names needs `auto: true`: `[fn, { auto: true }]` runs for every test, `[fn, { scope: 'worker', auto: true }]` once per worker.
  - A fixture that relies on another one running first names it: `task: async ({ project, agent }, use) => {}`.
  - A test body, a hook, and a fixture function destructure their first parameter. `async (fixtures) => {}`, `async (_, use) => {}`, a rest property (`{ app, ...rest }`), and a bound function (`fn.bind()`) are now a `COLLECTION_ERROR`; a fixture that needs nothing writes `async ({}, use) => {}`.
  
  A fixture can now name the fixtures declared beside it in the same `test.extend()` call, in any order; a cycle is a `COLLECTION_ERROR` naming it.
  
  These mistakes fail at collection, before any engine starts, with the file and line of the code: a fixture name the target does not have (it was `UNSUPPORTED_CAPABILITY` in the test), and a `beforeAll`, `afterAll`, or worker fixture that names a test fixture (it was `HOOK_FAILED`). A test that does not run on a target (`platforms`, `requires`, `test.skipIf`) is not checked there.
  
  An `afterEach` hook that names a fixture whose setup failed is skipped. On an engine with `isolation: 'worker'`, a suite hook or a worker fixture teardown that names no engine fixture, `app`, or `screen` opens no engine attempt.

### Patch Changes

- [#1917](https://github.com/e2e-inc/e2e/pull/1917) [`6a1cb9a`](https://github.com/e2e-inc/e2e/commit/6a1cb9af45e1b12f6b28070aab7f094dfc8a3c9f) Thanks [@Toraastrta](https://github.com/Toraastrta)! - The replay cache now also reads a CJK count followed by a particle, such as `42件を表示`, `42건이 검색되었습니다` or `42개는 품절`, as a count, so a growing tally no longer makes the next replay stale.

- [#1837](https://github.com/e2e-inc/e2e/pull/1837) [`336c428`](https://github.com/e2e-inc/e2e/commit/336c42819c07e63f4928483b907224c763ce414f) Thanks [@Toraastrta](https://github.com/Toraastrta)! - The replay cache now reads counts written with a CJK counter (`42件`, `42个`, `42개`) the way it reads `42 items`, so a growing tally no longer makes the next replay stale.

- [#1955](https://github.com/e2e-inc/e2e/pull/1955) [`f3cd032`](https://github.com/e2e-inc/e2e/commit/f3cd0321048ee73aae6464599473cb62b130341a) Thanks [@JaynouOliver](https://github.com/JaynouOliver)! - A recorded step that showed a clock time with am or pm written against it (`Last saved 5:42pm`) now replays a minute later. The time was read as fixed text and kept as an end anchor, while `5:42 PM` and `17:42` were already skipped.

- [#1965](https://github.com/e2e-inc/e2e/pull/1965) [`60d29cf`](https://github.com/e2e-inc/e2e/commit/60d29cfe4c9d88b00659e0d0e00b8973d61e7391) Thanks [@szymonrybczak](https://github.com/szymonrybczak)! - List the maintainers' `@e2e.com` addresses in `contributors`.

- [#1880](https://github.com/e2e-inc/e2e/pull/1880) [`51d304e`](https://github.com/e2e-inc/e2e/commit/51d304e736098913ab3c7f94da7be0264ee6cfa2) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Closing an `@e2e-dev/core` session or host cancels the calls still running on it. An action, a wait, or an `app` or agent call fails with `CANCELLED` and a message that names it, such as `the session closed while app.open "/" was running`, with the stack of the call. `close()` does not fail for them, and Ctrl-C during a running call reports no failed close.

- [#1737](https://github.com/e2e-inc/e2e/pull/1737) [`0a5ee16`](https://github.com/e2e-inc/e2e/commit/0a5ee16387cf213df547a8422b7d690675744986) Thanks [@kdy1](https://github.com/kdy1)! - New package `@e2e-dev/core`: the engine contract, locators, agent, replay cache, and engine sessions that `e2e` is built on. `e2e` depends on it at the same version, and `e2e/engine` and `e2e/agent` re-export it unchanged. `@e2e-dev/web` and `@e2e-dev/mobile` peer on `@e2e-dev/core` beside `e2e`, and import the contract from `@e2e-dev/core/engine`, which a third-party engine can now import too. npm, pnpm and Bun install the new peer themselves. A Yarn project lists `@e2e-dev/core` beside the engine; `e2e init` and `e2e upgrade` add it.

- [#1734](https://github.com/e2e-inc/e2e/pull/1734) [`dbe3dc5`](https://github.com/e2e-inc/e2e/commit/dbe3dc54a9123b10e535441f785de2e81a202798) Thanks [@kdy1](https://github.com/kdy1)! - New package `@e2e-dev/core`: drive a browser or a native app from plain code, with no test runner, config file, or report. `launch(web())` prepares an engine and returns a host; `host.newSession()` opens an isolated session holding `screen`, `app`, `platform`, and the engine's fixture. `session.saveState()` captures state in memory, and `SessionState.export({ key })` returns it only AES-256-GCM encrypted, as `session-state-1` bytes. Secrets go to `launch({ secrets })` and fill through `host.secret(name)`. `createAgent(session, { model, cache })` from `@e2e-dev/core/agent` adds the agent: with `cache`, every `act` names its recording with `cacheKey`.
  
  `@e2e-dev/web` and `@e2e-dev/mobile` need `e2e` only for the `test` their main entry exports, so their `e2e` peer is optional. Without `e2e`, the main entry still loads and its engine factory works; `test`, `describe`, and the hooks throw `RUNNER_NOT_INSTALLED` when called. Its types still name `e2e`, so a TypeScript program without it imports from the `/engine` entry or sets `skipLibCheck`. `@e2e-dev/core/agent` also exports what `e2e/agent` does, `defineTool` among it.
  
  Device targets take `app.linkBase`: `app.open('/orders/42')` then opens the path as a link in the pinned app, through the new optional engine hook `session.openLink` (protocol method `session/openLink`). `@e2e-dev/mobile` implements it.
  
  `@e2e-dev/web/engine` and `@e2e-dev/mobile/engine` export the engine factories and their types without `test`, so a program that only drives an engine never loads the test runner. `defineEngine<Fixtures>()` and `EngineHandle<Fixtures>` now carry the fixtures an engine contributes as a type, and `defineEngine` requires a factory for each one `Fixtures` names: `web()` is an `EngineHandle<WebFixtures>`, `mobile()` an `EngineHandle<MobileFixtures>`. `defineEngine` refuses a fixture named `close`, `saveState`, or `setDefaultTimeout`, the methods of a session. `@e2e-dev/core/engine` (and `e2e/engine`) exports `isRefusedLinkScheme`, the scheme list app links are refused by, which `@e2e-dev/mobile` now uses for `device.openLink`.

- [#1891](https://github.com/e2e-inc/e2e/pull/1891) [`847a09e`](https://github.com/e2e-inc/e2e/commit/847a09e6dbd39e09c8941ddcc903003c61412d81) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `test.extend()` can extend a fixture the `test` already has, a built-in one included: `base.extend({ device: async ({ device }, use) => { await device.setPermission('camera', 'deny'); await use(device); } })`. Inside the function the fixture's own name is the fixture it extends (the built-in, or an earlier fixture of that name), and tests, hooks, and other fixtures that name it get the value passed to `use`. It keeps the type, the scope, and the `auto` of the fixture it extends on the target, so a `device` override on a mobile target runs once per worker and reaches `beforeAll`, and an override of an `auto` fixture is set up for every test; a `scope` or an `auto` that differs is a `COLLECTION_ERROR` naming both. On a target without that built-in, nothing fails until code that runs there names it.
  
  A fixture named like a core fixture (`agent`, `app`, `screen`, `platform`, `session`), like one the target's engine contributes, or like one an earlier `extend` defined was refused before (`COLLECTION_ERROR`, or `TEST_SETUP_FAILED` in the test).

- [#1823](https://github.com/e2e-inc/e2e/pull/1823) [`1b7c3a9`](https://github.com/e2e-inc/e2e/commit/1b7c3a99d6e7dad74456da1476d522159ccf9b6d) Thanks [@kdy1](https://github.com/kdy1)! - Every `agent.act` step on an engine that can fill secrets now gets the same tool set, so a step with a `Secret` param reads the provider prompt cache like the other steps. `type_secret` is always offered there, and the step's opening message lists the secrets it declares. A judgment prompt now puts the test's title after its fixed request text, which lengthens the prefix a provider can cache.

- [#1860](https://github.com/e2e-inc/e2e/pull/1860) [`aadf955`](https://github.com/e2e-inc/e2e/commit/aadf95506d05d2888db75792182b634912acbcef) Thanks [@kdy1](https://github.com/kdy1)! - The JUnit report keeps the `\r\n` line breaks of failure messages and skip reasons instead of writing U+FFFD: `junit.xml` reads `&[#13](https://github.com/e2e-inc/e2e/issues/13);&[#10](https://github.com/e2e-inc/e2e/issues/10);`, and `report.json` and reporter events keep the `\r`. A `\r` with no `\n` after it still becomes U+FFFD, and the terminal output is unchanged.

- [#1935](https://github.com/e2e-inc/e2e/pull/1935) [`9d240ac`](https://github.com/e2e-inc/e2e/commit/9d240ac954f65804fece214bfbf112966364d644) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A secret passed only to `launch()` inside an `e2e run` test is now redacted from the test's report, trace, downloads, and model input until the test ends, and the host's sessions redact the config's secrets. Every session in a process redacts the secrets of the hosts and sessions open beside it, on a browser and on a device alike, without carrying them into a saved state. An error a session throws no longer carries a secret in its `details`.

- [#1935](https://github.com/e2e-inc/e2e/pull/1935) [`9d240ac`](https://github.com/e2e-inc/e2e/commit/9d240ac954f65804fece214bfbf112966364d644) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A session a test opens with `launch()` is now in the test's report: its steps under `launch-1`, `launch-2`, in the order they ran, its model usage counted with the test's, and its video kept beside the test's when the test records one. Steps and video artifacts carry an `actor`, and so does `progress.identity` for reporters. The test owns what it opened: a host or session it leaves open is closed when the test ends, a step it leaves running fails the test with `STEP_NOT_AWAITED`, and a timeout cuts a session's step as it cuts the test's own. The trace page, the HTML report, and the Markdown and JUnit failure text name the session, and the HTML report plays each step in its own session's video. While such a session records for the test, `app.startRecording()` on it fails with `UNSUPPORTED_CAPABILITY`, as it does on the test's own session.

- [#1865](https://github.com/e2e-inc/e2e/pull/1865) [`fabb0c0`](https://github.com/e2e-inc/e2e/commit/fabb0c07fb9891853576ad8975fa488858898c16) Thanks [@imranbarbhuiya](https://github.com/imranbarbhuiya)! - `expect(locator, message)`, `expect(screen, message)`, and their `expect.soft` forms take an optional message, as value expectations already do. It opens every assertion failure, `.not` and `toHaveScreenshot` included, and a locator's `LOCATOR_AMBIGUOUS` error: `the cart is empty: expect.toBeVisible failed`.

- [#1835](https://github.com/e2e-inc/e2e/pull/1835) [`95c574a`](https://github.com/e2e-inc/e2e/commit/95c574adec0d6844bda5fa503d1fe1cd64041ac5) Thanks [@mvanhorn](https://github.com/mvanhorn)! - A built-in agent tool that takes no input drops keys the model sends and runs. `observe`, `back`, `dismiss_keyboard`, and `screenshot` (when it has no `path`) used to reject a padded call such as `screenshot({"description": "check the home screen"})`, and some models resent that refusal until the step budget ended. A tool that declares fields still rejects a key it does not declare.

- [#1834](https://github.com/e2e-inc/e2e/pull/1834) [`0cd14a0`](https://github.com/e2e-inc/e2e/commit/0cd14a0dfa9b87e52cce54348ab32f7dc0c44fc6) Thanks [@kdy1](https://github.com/kdy1)! - Actions, `waitFor`, and assertions that miss on their first read now read again at 20 ms and 50 ms, then every 100 ms from the start of the wait, as before. A node or state that arrives in the first 100 ms is seen up to 80 ms sooner, and one that arrives later is seen no later than before.

- [#1904](https://github.com/e2e-inc/e2e/pull/1904) [`4893d1d`](https://github.com/e2e-inc/e2e/commit/4893d1dd7574a6661363bc43e33b335f40be667c) Thanks [@satya164](https://github.com/satya164)! - Add `screen.pause()` to pause a test at a line, with the app open, until you
  resume it: press Enter in the terminal, or run `e2e run --step next` from
  another shell in the same directory. With `CI` set, the test fails with
  `PAUSE_UNAVAILABLE`.

- [#1863](https://github.com/e2e-inc/e2e/pull/1863) [`d960d2c`](https://github.com/e2e-inc/e2e/commit/d960d2c4484d74aaec106811578d83021cf5b723) Thanks [@samanyudas](https://github.com/samanyudas)! - When an engine server started with `spawnTransport` exits during a request, the error now includes its exit code or signal and its last stderr lines.

- [#1891](https://github.com/e2e-inc/e2e/pull/1891) [`847a09e`](https://github.com/e2e-inc/e2e/commit/847a09e6dbd39e09c8941ddcc903003c61412d81) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `STEP_NOT_AWAITED` names the code that left the step running. A step call without `await` in a `beforeEach` hook, a fixture's setup, or a `beforeAll` or `afterAll` hook used to read `the test body returned before ...`. It now reads `the beforeEach hook returned before app.open "/" finished`, `the fixture "account" setup returned before ...`, or `the beforeAll hook returned before ...`. A session opened with `@e2e-dev/core` says `the hosted session`.

- [#1810](https://github.com/e2e-inc/e2e/pull/1810) [`3761bb9`](https://github.com/e2e-inc/e2e/commit/3761bb9b9497a1416512abd598707289a1b2817e) Thanks [@samanyudas](https://github.com/samanyudas)! - `--strict-cache` no longer fails with `REPLAY_STALE` a never-recorded step whose test id, target, or agent name is over 300 characters and starts like a recorded one.

- [#1882](https://github.com/e2e-inc/e2e/pull/1882) [`a213247`](https://github.com/e2e-inc/e2e/commit/a213247170b3d149b6297c5f3eddfd7b5cb782f6) Thanks [@bardrop](https://github.com/bardrop)! - Add `test.each(rows)` and `test.for(rows)`, which register one test per row with a title formatted from the row (`$user`, `%s`, `%i`, `%#`). `test.each` spreads an array row into the body's arguments and `test.for` passes it whole. The fixtures come last, and the body names the ones it uses by destructuring that parameter: `async ({ user }, { app }) => {}`.

- [#1870](https://github.com/e2e-inc/e2e/pull/1870) [`1d0271b`](https://github.com/e2e-inc/e2e/commit/1d0271b3066681a0aeca283060d33562616ece8a) Thanks [@samanyudas](https://github.com/samanyudas)! - Add `test.skipIf(condition)` and `test.runIf(condition)`, which skip or run a test based on a condition, without wrapping `test()` in an `if`.

- [#1819](https://github.com/e2e-inc/e2e/pull/1819) [`3422abf`](https://github.com/e2e-inc/e2e/commit/3422abfb6a58a9f1f58e8532429e987e83053860) Thanks [@kdy1](https://github.com/kdy1)! - `agent.waitFor` judges a screen change as soon as it sees it instead of first waiting out `interval` after the previous judgment, so a condition that comes true mid-wait resolves within about 500 ms plus one model call rather than up to 3 s later. While the screen keeps changing (a progress counter, a clock), it still judges at most once per `interval`.

- [#1891](https://github.com/e2e-inc/e2e/pull/1891) [`847a09e`](https://github.com/e2e-inc/e2e/commit/847a09e6dbd39e09c8941ddcc903003c61412d81) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `test.extend()` takes worker fixtures: `[fn, { scope: 'worker' }]`, typed with the second type argument (`base.extend<{}, { database: Database }>(...)`). A worker fixture is set up once per worker and target, the first time a test or suite hook registered through its `test` runs, and torn down when the worker ends. It sees worker fixtures only.
  
  `beforeAll` and `afterAll` now receive worker fixtures: `platform` and the worker fixtures of the `test` they were registered through. Reading a test fixture there fails the hook with `HOOK_FAILED` naming the fixture. `SuiteFixtures` and `SuiteHookFn` are deprecated aliases of `WorkerFixtures` and `TestHookFn<WorkerFixtures>`.
  
  `defineEngine` takes `isolation: 'worker'`, which the engine protocol's manifest carries too. It makes the engine's fixtures, `app`, and `screen` worker fixtures. `@e2e-dev/mobile` declares it, so a mobile `beforeAll` can set a permission or open the app.
