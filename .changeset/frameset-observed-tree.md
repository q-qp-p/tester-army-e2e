---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` and the agent's observation listing nothing on a `<frameset>` page. The documents in its same-site `<frame>` elements are now listed like iframe content.
