---
'@e2e-dev/web': patch
---

Fix `context.clock` in a tab the app opens with `window.open` on Firefox and WebKit. `performance.now()` in the tab now follows the clock, and on WebKit the tab's timers no longer stop after the first one fires, so `context.clock.runFor()` no longer times out.
