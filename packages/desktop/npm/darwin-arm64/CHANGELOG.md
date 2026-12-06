# @e2e-dev/desktop-darwin-arm64

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- [#2323](https://github.com/e2e-inc/e2e/pull/2323) [`3d27c26`](https://github.com/e2e-inc/e2e/commit/3d27c26bf205d5ed771603037bceca7efe4e6aa4) Thanks [@kdy1](https://github.com/kdy1)! - **Breaking:** the desktop engine no longer runs agent-desktop. It drives macOS through its own Rust driver, loaded into the test process through NAPI-RS and shipped for each Mac in `@e2e-dev/desktop-darwin-arm64` and `@e2e-dev/desktop-darwin-x64`, which npm installs with the engine. Nothing is downloaded on the first run, and the `desktop({ binary })` option is gone: remove it from your config. Keys and typing now reach an app in the background, so `press` and the keyboard capability no longer need physical input. Without `physicalInput`, a `ControlOrMeta` shortcut reaches only the app's menu bar, so Copy, Paste, and Select All still need `physicalInput: true`. An open context menu or pop-up menu is read as part of its window, and a row scrolled out of its list reads as hidden. `desktop.keyboard.press(key)` presses a key into an app with no control that takes keyboard focus, and `getAttribute` reads a node's `label` and `identifier`. Apple's own apps, Mac App Store apps, and builds signed with `restrict`, whose environment macOS hides, can be launched by `appPath` as well as by `bundleId`; they get `-E2EDesktopLaunch=<token>` as their last launch argument, which is how the engine finds the copy it launched. On Windows and Linux, a run that includes a desktop target now stops with `UNSUPPORTED_CAPABILITY` instead of `INVALID_CONFIG`: the config is valid, and the engine does not support the OS.

- [#2403](https://github.com/e2e-inc/e2e/pull/2403) [`aaf9231`](https://github.com/e2e-inc/e2e/commit/aaf923188e5a96966f6a2861a2a69558cc421faa) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** the `desktop` fixture now works like `browser` and `electron`. `desktop.useWindow()` is gone: `desktop.windows()` returns window handles with `title()`, `isActive()`, `isClosed()`, `activate()`, and `close()`, `desktop.waitForWindow(trigger)` runs the step that opens a window and makes it active, and `desktop.window({ title })` waits for a window by title. When the active window closes, `screen` reads the focused window again instead of failing. `desktop.press(key)` is now `desktop.keyboard.press(key)`, beside a new `desktop.keyboard.type(text)`. The `headed` option is now `physicalInput`, since it turns on the real pointer and keyboard, which the run's `--headed` does not.
