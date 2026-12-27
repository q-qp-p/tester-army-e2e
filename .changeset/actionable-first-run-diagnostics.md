---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
'@e2e-dev/desktop': patch
---

Improve first-run error diagnostics and `e2e doctor` failure output for `CONFIG_NOT_FOUND`, `CONFIG_LOAD_FAILED`, `INVALID_CONFIG`, `NO_TESTS`, `COLLECTION_ERROR`, and `BROWSER_INSTALL_FAILED`.

Errors now point to concrete fixes, including nested monorepo configs, TypeScript path aliases, ESM syntax and Windows native-binding recovery, misplaced `*.e2e.ts` test directories, proxy/TLS/disk browser install fixes, and macOS/Windows `e2e doctor` recovery steps.
