---
"e2e": patch
"@e2e-dev/core": patch
---

Fix `agent.act()` giving up on a plain-text password in `params`.

An agent that tried to fill it as a secret was refused without being told to type it. The refusal now says so, and names the secrets the step declares.
