---
'e2e': patch
'@e2e-dev/core': patch
---

`snapshotPathTemplate` in `e2e.config.ts` sets where `toHaveScreenshot` keeps stored screenshots, for example `'__screenshots__/{testFilePath}/{arg}-{target}{ext}'` to keep them in one folder and share a file between operating systems. The default is unchanged: `{testFilePath}-snapshots/{arg}-{target}-{platform}{ext}`. [snapshotPathTemplate](https://e2e.com/docs/reference/config#snapshotpathtemplate)
