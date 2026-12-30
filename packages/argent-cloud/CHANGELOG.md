# @e2e-dev/argent-cloud

## 0.0.2

### Patch Changes

- Add Android emulators to `argent()`: use it as the `device` of an Android target, with an APK as `app.appPath`. ([#3765](https://github.com/e2e-inc/e2e/pull/3765))
  
  ```ts
  mobile({
    platform: 'android',
    device: argent({ device: 'pixel_tablet', apiLevel: 36 }),
    app: { appPath: './build/app-debug.apk' },
  })
  ```
  
  Android targets need `adb` from Android SDK Platform-Tools. `device` takes an Argent Cloud preset id, and the new `apiLevel` option picks the Android version. See the [Argent Cloud guide](https://e2e.com/docs/integrations/argent).

- Accept `agent-device` 0.22.19 and bump `argent-cloud` to 1.10.2. ([#4254](https://github.com/e2e-inc/e2e/pull/4254))

- Skip launching the iOS runner when its log stream has already exited after printing its startup banner. ([#3535](https://github.com/e2e-inc/e2e/pull/3535))

## 0.0.1

### Patch Changes

- Add `@e2e-dev/argent-cloud`: `argent()` runs iOS targets on Argent Cloud hosted simulators, one cloud machine and simulator per worker slot, and installs the target's build. Set `ARGENT_CLOUD_API_KEY` in the run environment. The Argent Cloud client comes from the `argent-cloud` 1.9.2 npm package, with its binary an optional dependency for each platform; `ARGENT_CLOUD_BIN` names another build, and `PATH` is not searched. The client runs on Apple silicon Macs or Linux (x86_64 or arm64, glibc 2.35 or later) and needs no Xcode. Needs `@e2e-dev/mobile` 0.13.1 or later, and uses the agent-device it installs: 0.21.45 or 0.22.4. ([#2672](https://github.com/e2e-inc/e2e/pull/2672))
