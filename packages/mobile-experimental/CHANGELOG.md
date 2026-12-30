# @e2e-dev/mobile-experimental

## 0.1.0

### Minor Changes

- **Release:** Add `@e2e-dev/mobile-experimental`, an experimental iOS and Android engine that drives devices through a native driver in the test process, with no daemon. ([#4274](https://github.com/e2e-inc/e2e/pull/4274))
  
  ```ts
  import { mobile } from '@e2e-dev/mobile-experimental';
  
  targets: [{ name: 'iphone', engine: mobile({ platform: 'ios', app: { bundleId: 'com.apple.Preferences' } }) }];
  ```
  
  It takes the same options as `@e2e-dev/mobile` for local devices, on macOS, Linux x64 (glibc), and Windows x64. To run an Android app on macOS or Linux without an emulator, set `device: 'apksim:<instance>'`, which uses the Android CLI's `apksim`; the app then runs as you with no sandbox. Its API can change in any release, so pin an exact version. See [the package README](https://github.com/e2e-inc/e2e/tree/main/packages/mobile-experimental#readme).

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

### Patch Changes

- Speed up `scrollUntilVisible()` and the action that follows it on iOS simulators and Android emulators. Repeat swipes of the default duration go out as soon as the target is confirmed missing, and the next tap goes out once the screen stops moving instead of waiting out most of `transition`. ([#4438](https://github.com/e2e-inc/e2e/pull/4438))

- Fix taps that follow a scroll waiting longer than needed on iOS simulators. ([#4439](https://github.com/e2e-inc/e2e/pull/4439))
  
  A tap no longer waits again for a screen that already came to rest, and a slow swipe no longer ends with an extra pause.
