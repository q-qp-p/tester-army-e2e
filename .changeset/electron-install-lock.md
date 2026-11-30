---
'@e2e-dev/electron': patch
---

Runs that need the Electron binary at the same time, in one project or in projects that link to one `electron` package, now wait for one download. Each used to extract it over the other, so a run failed with `ELECTRON_INSTALL_FAILED` or went on with a half-written binary.

A run whose `ELECTRON_OVERRIDE_DIST_PATH` points back to the package's own `dist` also waits for extraction to finish and can recover an interrupted download.
