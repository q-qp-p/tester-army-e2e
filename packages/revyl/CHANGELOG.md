# @e2e-dev/revyl

## 0.1.0

### Minor Changes

- **Breaking:** Require `@e2e-dev/mobile` 0.14.0 or newer. ([#2907](https://github.com/e2e-inc/e2e/pull/2907))
  
  BrowserStack and Limrun now load their providers from `@agent-device/browserstack` and `@agent-device/limrun`.
  
  #### Migration
  
  Update the mobile engine alongside your provider.
  
  ```diff
  - "@e2e-dev/mobile": "^0.13.1"
  + "@e2e-dev/mobile": "^0.14.0"
  ```

### Patch Changes

- Bump `agent-device` and its provider packages to 0.22.19. ([#4254](https://github.com/e2e-inc/e2e/pull/4254))

- Update the `app.appPath` error message to point to the engine instead of the target. ([#3168](https://github.com/e2e-inc/e2e/pull/3168))

- Export `ProviderRecordContext`, `ProviderRecording`, `ProviderRecordingResult`, and `ProviderRecordingStopContext` from `@e2e-dev/web` and `@e2e-dev/mobile`, and move platform-specific recording and launch-argument helpers out of `@e2e-dev/core/engine`. ([#2990](https://github.com/e2e-inc/e2e/pull/2990))

- Fix the Revyl client stalling when stripping trailing slashes from an `apiUrl` with a long run of slashes. ([#2716](https://github.com/e2e-inc/e2e/pull/2716))

## 0.0.4

### Patch Changes

- [#2576](https://github.com/e2e-inc/e2e/pull/2576) [`990e0dc`](https://github.com/e2e-inc/e2e/commit/990e0dc38eadd20d3015d58b57b48c87eab7ede9) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Bump agent-device, `@agent-device/revyl`, and `@agent-device/testmu` to 0.21.45. `@e2e-dev/e2b`, `@e2e-dev/limrun`, `@e2e-dev/revyl`, and `@e2e-dev/testmu` match their agent-device to the engine's, so they now need `@e2e-dev/mobile` 0.13.1 or newer, the first release that runs 0.21.45.

## 0.0.3

### Patch Changes

- [#2304](https://github.com/e2e-inc/e2e/pull/2304) [`342e95a`](https://github.com/e2e-inc/e2e/commit/342e95abebc188d7ee553b16643c9dac5cdcae50) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Bump `agent-device`, `@agent-device/revyl`, and `@agent-device/testmu` to 0.21.43, `@vitest/expect` to 5.1.2, and `@agentclientprotocol/sdk` to 2.12.0.

- [#2299](https://github.com/e2e-inc/e2e/pull/2299) [`62f97e0`](https://github.com/e2e-inc/e2e/commit/62f97e04bc2c3aaf1d3992bd7dc166a0420e062d) Thanks [@kdy1](https://github.com/kdy1)! - `@e2e-dev/revyl`, `@e2e-dev/testmu`, and `@e2e-dev/limrun` check that their agent-device matches the engine's, and they now pin agent-device 0.21.44, so they need `@e2e-dev/mobile` 0.12.10 or newer, the first release that runs it.

- [#2417](https://github.com/e2e-inc/e2e/pull/2417) [`8562ea1`](https://github.com/e2e-inc/e2e/commit/8562ea1ea283c0d1389f40a5885f4832c3704352) Thanks [@KayaanT](https://github.com/KayaanT)! - `revylBrowsers()` now stops, when the run ends, the Revyl session of any worker that died before it could stop it, instead of leaving it open until `idleTimeoutSeconds` runs out. The default session size is documented as 1280 by 800.

- [#1948](https://github.com/e2e-inc/e2e/pull/1948) [`dd5e8d0`](https://github.com/e2e-inc/e2e/commit/dd5e8d0d3b2d577e6c2c7ae7d7c1e1860cf18c50) Thanks [@KayaanT](https://github.com/KayaanT)! - Adds `revylBrowsers()` from `@e2e-dev/revyl/web`, a browser provider for `@e2e-dev/web` that runs each test attempt in a Revyl web session's Chrome over CDP, and saves Revyl's recording of the session as the attempt's video. `@e2e-dev/mobile` and `@e2e-dev/web` are now optional peers, so a project installs only the engine it uses.

- [#2319](https://github.com/e2e-inc/e2e/pull/2319) [`5cb53be`](https://github.com/e2e-inc/e2e/commit/5cb53be2dfae7fb1d068c06b205cf3b7bce749b3) Thanks [@thymikee](https://github.com/thymikee)! - Use agent-device 0.21.44's ref formatter when pinning snapshot targets so interactions follow the installed SDK's live-ref grammar. Keep the hosted providers' SDKs and plugins on that version. E2B requires mobile 0.12.10 or newer so its client and the SDK installed in its sandbox match.

## 0.0.2

### Patch Changes

- [#1975](https://github.com/e2e-inc/e2e/pull/1975) [`1676981`](https://github.com/e2e-inc/e2e/commit/1676981ab76fd7a8b7262057a74b320545b0e3bb) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Update agent-device to 0.21.42. On iOS, `device.dismissKeyboard()` no longer presses the keyboard's Hide Keyboard or Done key: an iPad keyboard now goes away by the same short drag as an iPhone one. Pressing Enter sends one Return to the focused input, a fill reaches only the input a tap at that point reaches, and a command on a session whose simulator was deleted fails at once instead of waiting about 20 seconds. A fill on iOS is also a little faster.

- [#1947](https://github.com/e2e-inc/e2e/pull/1947) [`8255089`](https://github.com/e2e-inc/e2e/commit/82550897f47469272d464fa92c3580033442af02) Thanks [@KayaanT](https://github.com/KayaanT)! - Tests a local build on Revyl: with `app` left out of `revyl()`, each device starts with no app and the target's `app.appPath` is uploaded to it and installed there.

## 0.0.1

### Patch Changes

- [#1958](https://github.com/e2e-inc/e2e/pull/1958) [`ad641be`](https://github.com/e2e-inc/e2e/commit/ad641beeaca6ee56a251bdc0abde8053b0b0ee7c) Thanks [@okwasniewski](https://github.com/okwasniewski)! - Update agent-device to 0.21.39. Android taps and key presses no longer wait for global animations, and screenshots on Android and single-panel iOS simulators read rotation without an extra round trip.

- [#1708](https://github.com/e2e-inc/e2e/pull/1708) [`f659d64`](https://github.com/e2e-inc/e2e/commit/f659d64d80cbb484f539681a6bf72f5047854a99) Thanks [@KayaanT](https://github.com/KayaanT)! - Add `@e2e-dev/revyl`: `revyl({ app, device, osVersion })` runs mobile targets on Revyl's hosted iOS simulators and Android emulators, one device per worker slot, through agent-device's `@agent-device/revyl` plugin. Set `REVYL_API_KEY` in the run environment; Revyl installs the build from the `https` `app` URL. Needs `@e2e-dev/mobile` 0.12.8 or later.
