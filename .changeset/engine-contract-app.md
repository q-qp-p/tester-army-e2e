---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Remove the target app from the engine contract: engine factories check their own `app`, and handles declare `baseUrl`.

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
