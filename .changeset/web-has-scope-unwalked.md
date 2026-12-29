---
'@e2e-dev/web': patch
---

Fix `filter({ has })` and `filter({ hasNot })` ignoring `<source>`, `<track>`, `<embed>`, `<style>`, and other elements the screen read skips when the inner selector starts from `:scope`.
