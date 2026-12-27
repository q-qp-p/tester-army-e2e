---
'e2e': minor
'@e2e-dev/core': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Move the app under test from the target's `app` into the engine factory, and start the app as a `server()` service instead of a target `command`.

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
