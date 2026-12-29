---
'@e2e-dev/web': patch
---

Fix `context.storage.get()` saving cookies that have no `SameSite` attribute as `SameSite=Lax`. A restored Firefox or WebKit session now sends those cookies on cross-site form posts again, as the original session did.
