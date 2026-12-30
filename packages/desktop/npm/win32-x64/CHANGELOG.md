# @e2e-dev/desktop-win32-x64

## 0.2.0

### Patch Changes

- Add experimental Windows x64 support to `@e2e-dev/desktop` (with `@e2e-dev/desktop-win32-x64`). ([#2625](https://github.com/e2e-inc/e2e/pull/2625))
  
  ```ts
  targets: [{ name: 'win', engine: desktop({ app: { appPath: 'build/App.exe' } }) }]
  ```
  
  `desktop()` now reports its platform as `macos` or `windows` based on the host OS. See [Desktop](https://e2e.com/docs/desktop).
