---
"@e2e-dev/web": patch
---

Fix `e2e doctor` passing `web({ chromiumSandbox: true })` on a Linux host where the Chromium sandbox cannot start. The `browser` check now fails and names the option, so the problem shows up before `e2e run`.
