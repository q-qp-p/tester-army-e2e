---
'@e2e-dev/web': patch
---

Fix `context.cookies()` reporting `sameSite: 'Lax'` for cookies that have no `SameSite` attribute. It now leaves `sameSite` out for them, since Firefox and WebKit treat such cookies as `None`, not `Lax`.
