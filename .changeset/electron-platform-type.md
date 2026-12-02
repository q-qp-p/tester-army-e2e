---
'@e2e-dev/electron': patch
---

`electron()` types its platform as `'electron'`, so a test typed from a config with an Electron target can narrow its fixtures on `platform`.
