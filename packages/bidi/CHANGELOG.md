# @e2e-dev/bidi

## 0.0.1

### Patch Changes

- [#2681](https://github.com/e2e-inc/e2e/pull/2681) [`64b5902`](https://github.com/e2e-inc/e2e/commit/64b590249c880266d8784273120182be5cccc951) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.cookies()` on a `bidi()` target no longer reports `sameSite: 'None'` for a cookie set with no SameSite. On Chromium it reads `'Lax'`, as on `@e2e-dev/web`; on Firefox the field is left out, so `browser.setCookies(await browser.cookies())` no longer fails there.

- [#2680](https://github.com/e2e-inc/e2e/pull/2680) [`cb99963`](https://github.com/e2e-inc/e2e/commit/cb99963f5ee2edfd5e302307152a833ed8b40b53) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `dragTo` and `swipeTo` on a `bidi()` target now drag with the pointer when the app cancels `dragstart`, as a list sorted by pointer does. Before, the action resolved after moving the pointer without pressing it, so the app saw no drag.

- [#2652](https://github.com/e2e-inc/e2e/pull/2652) [`94f688b`](https://github.com/e2e-inc/e2e/commit/94f688b6c7688e25989bb137d1233f2ab3426e42) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/bidi`, an experimental browser engine that drives Chromium or Firefox over the W3C WebDriver BiDi protocol. `engine: bidi()` (Chromium) or `engine: bidi({ browser: 'firefox' })` launches a pinned Chrome for Testing (its headless shell for a headless run) or Firefox build it downloads and checks against its SHA-256 (or `executablePath`), runs the chromium-bidi mapper in a child process for Chromium, and gives each attempt its own user context. It reads pages with its own in-page reader, so the `screen` locators and actions, frames, `agent` steps, and masked screenshots work as on `@e2e-dev/web`, and its `browser` fixture is a subset of web's with the same names: navigation, `locator`, `frameLocator`, `evaluate`, keyboard and mouse, cookies, `setViewport`, tabs, `onDialog`, and `expect(browser)`. Saved sessions keep cookies and `localStorage`. Routes, the clock, video, downloads, permissions, and providers are not supported yet. It imports only the public engine contract and no automation library.

- [#2682](https://github.com/e2e-inc/e2e/pull/2682) [`8cec56d`](https://github.com/e2e-inc/e2e/commit/8cec56d3c341c9e7c2323606caa35cea537de9c1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An agent's `typeText` with `replace` on a `bidi()` target now clears a field inside an iframe before it types. Before, the new text was added after the old.

- [#2683](https://github.com/e2e-inc/e2e/pull/2683) [`08f1edb`](https://github.com/e2e-inc/e2e/commit/08f1edbb8fecdaefc30e8f487d0969e7fa0743e5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A step that timed out no longer sends one more input to the app. The timeout and the check before each input read different clocks, so the next input could get through.
