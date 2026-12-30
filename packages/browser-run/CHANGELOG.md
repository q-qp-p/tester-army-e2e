# @e2e-dev/browser-run

## 0.1.2

### Patch Changes

- Fix `browserRun()` leaving a Cloudflare browser running when a run is cancelled or another worker slot fails while Cloudflare is still starting it. The browser is now deleted once Cloudflare returns it, instead of billing until `keepAlive` ends it. ([#3516](https://github.com/e2e-inc/e2e/pull/3516))

- Correct the minimum `@e2e-dev/web` version to 0.16.0, the first published version that satisfies the previous range. ([#3239](https://github.com/e2e-inc/e2e/pull/3239))

## 0.1.1

### Patch Changes

- [#1965](https://github.com/e2e-inc/e2e/pull/1965) [`60d29cf`](https://github.com/e2e-inc/e2e/commit/60d29cfe4c9d88b00659e0d0e00b8973d61e7391) Thanks [@szymonrybczak](https://github.com/szymonrybczak)! - List the maintainers' `@e2e.com` addresses in `contributors`.

## 0.1.0

### Minor Changes

- [#1634](https://github.com/e2e-inc/e2e/pull/1634) [`352b774`](https://github.com/e2e-inc/e2e/commit/352b774b33d1b12c6493876ca73532ea0e3506ae) Thanks [@irvinebroque](https://github.com/irvinebroque)! - **Release:** New package: `@e2e-dev/browser-run`. A Cloudflare Browser Run browser provider for hosted Chromium leases.
