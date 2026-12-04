---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Screenshots are now decoded, encoded, and compared off the main thread, on libuv's thread pool. A full-page screenshot used to block the worker's event loop for up to about 240 ms while it was encoded, which delayed engine messages, timers, and the runner's IPC. It now blocks it for about 3 ms, and each call takes the same time as before. Resizing a screenshot, for a model or for `toHaveScreenshot` on a screen whose scale is above 1, now runs there too, in the same call as the decode: on a full page it blocks the loop for about 2 ms and takes about 30% less time. The native resize gives the same pixels as the JavaScript one did. The desktop engine finds the window in a capture natively, about 10 ms sooner on a Retina window.
