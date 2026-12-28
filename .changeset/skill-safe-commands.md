---
'e2e': patch
---

Change the commands in the `e2e` skill to `npx --no-install e2e`, so they stop instead of downloading a missing e2e.

The skill also tells agents to ask before testing production or using a real account, and to check reports and videos for private data before sharing them.
