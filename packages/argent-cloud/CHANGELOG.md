# @e2e-dev/argent-cloud

## 0.0.1

### Patch Changes

- Add `@e2e-dev/argent-cloud`: `argent()` runs iOS targets on Argent Cloud hosted simulators, one cloud machine and simulator per worker slot, and installs the target's build. Set `ARGENT_CLOUD_API_KEY` in the run environment. The Argent Cloud client comes from the `argent-cloud` 1.9.2 npm package, with its binary an optional dependency for each platform; `ARGENT_CLOUD_BIN` names another build, and `PATH` is not searched. The client runs on Apple silicon Macs or Linux (x86_64 or arm64, glibc 2.35 or later) and needs no Xcode. Needs `@e2e-dev/mobile` 0.13.1 or later, and uses the agent-device it installs: 0.21.45 or 0.22.4. ([#2672](https://github.com/e2e-inc/e2e/pull/2672))
