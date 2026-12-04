---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/mobile': minor
---

**Breaking:** `mobileTools()` no longer returns a `swipe` tool. The agent swipes between two points with the built-in `swipe_at`, which takes screenshot pixels like `tap_at` and is offered on an engine with the `swipeTo` pointer kind and no `dragTo` one, such as a device. A swipe was a project tool call, so every step with one recorded as a `gap`, ran the model on each run, and failed under `cache.strict` with `REPLAY_MISSING`. It now records as the `swipeAt` action, its start placed inside the node under it and its path kept from there, and replays with no model call. `onAction` reports it as `swipeAt` with `from` and `to`, executors get `actions.swipeAt(from, to)`, and `swipe_at` prints a `screen.swipe({ from, to })` test line in an MCP session. `@e2e-dev/mobile` now needs `@e2e-dev/core` and `e2e` 0.27.0 or later. Re-record a step whose recording holds a `tool swipe` gap with a read-write run.
