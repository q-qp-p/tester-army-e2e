---
'@e2e-dev/electron': minor
---

**Breaking:** Remove the `electron` fixture, `expect(context)` window matchers, and the `Electron`, `ElectronWindow`, `ElectronExpectation`, `WindowMatcher`, and `ElectronLaunchOptions` types.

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
