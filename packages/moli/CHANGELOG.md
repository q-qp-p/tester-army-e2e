# @e2e-dev/moli

## 0.0.2

### Patch Changes

- Fix a Moli binary that exits before its CDP server answers sometimes failing without the stderr it printed. ([#3658](https://github.com/e2e-inc/e2e/pull/3658))

- Fix `moli()` assigning the same port to workers starting together. ([#3541](https://github.com/e2e-inc/e2e/pull/3541))

## 0.0.1

### Patch Changes

- [#1843](https://github.com/e2e-inc/e2e/pull/1843) [`29a0261`](https://github.com/e2e-inc/e2e/commit/29a0261775fc362aa26e7ea0fe53e671c864dbc1) Thanks [@ldm0](https://github.com/ldm0)! - Add `moli()` for `web({ browser: moli() })`. Each worker gets a local Moli CDP server with layout and resources enabled, automatic port selection, startup cancellation, and process cleanup when its lease ends.
