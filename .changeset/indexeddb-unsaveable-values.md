---
'@e2e-dev/web': patch
---

Fail `context.storage.get()` and session saves with `UNSUPPORTED_CAPABILITY` when IndexedDB holds a value that browser storage cannot restore, such as a `CryptoKey` or `FileList`. Before, the value was saved as a plain object, so the restored session broke.
