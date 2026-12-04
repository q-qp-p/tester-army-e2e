---
'e2e': patch
'@e2e-dev/core': patch
---

`e2e run --ignore-snapshots`, or `ignoreSnapshots: true` in `e2e.config.ts`, passes every `toHaveScreenshot` without comparing, so a suite with Linux screenshots from CI runs on a Mac: `ignoreSnapshots: process.platform !== 'linux'`. Nothing is written, with `--update-snapshots` too. [ignoreSnapshots](https://e2e.com/docs/reference/config#ignoresnapshots)
