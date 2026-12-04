---
'@e2e-dev/core': patch
'e2e': patch
---

Fix several agent step edge cases:

- Agent params that use one object in two places, such as `{ billing: address, shipping: address }`, are accepted. Only a real cycle fails with `contains a cycle`.
- `scroll_to` with a list named as `#n42`, the way the screen lists it, checks only that list for the text, so a heading elsewhere with the same text no longer ends the scroll early.
- `attachScreenshot` adds a number to a label that was already used (`evidence-2.png`) instead of overwriting the earlier image that other artifacts still point to.
- A project tool's object result over 16 KiB reaches the model as JSON text cut at 16 KiB, with a notice like a long text result, unless the tool sets its own `toModelOutput`.
- A reply quoted back to the model for repair is cut without splitting an emoji in half, and a text reply in a code fence is parsed in linear time.
