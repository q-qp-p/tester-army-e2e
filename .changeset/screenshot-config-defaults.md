---
'e2e': patch
'@e2e-dev/core': patch
---

`expect.toHaveScreenshot` in `e2e.config.ts` sets the tolerance of every screenshot comparison once: `expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } }`. It takes `threshold`, `maxDiffPixels`, and `maxDiffPixelRatio`, and a call's own tolerance replaces it. [expect](https://e2e.com/docs/reference/config#expect)
