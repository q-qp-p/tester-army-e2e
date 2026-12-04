---
'e2e': patch
'@e2e-dev/core': patch
---

The matcher defaults in `e2e.config.ts` live under one `expect` key: `expect: { timeout: 10_000, toPass: { timeout: 10_000 } }`. The top-level `assertionTimeout` and `toPass` still work; setting a default under both spellings is `INVALID_CONFIG`. [expect](https://e2e.com/docs/reference/config#expect)
