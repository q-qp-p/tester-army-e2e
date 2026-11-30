---
'@e2e-dev/desktop': patch
---

A locator before `app.open()`, or after `desktop.closeApp()`, now fails at once with `APP_NOT_OPEN`, as on the Electron engine. Before, the engine read an empty screen, so a negative assertion such as `not.toBeVisible()` passed on an app that was not running, and a tap waited out its timeout. An app that runs with no window still reads as empty.
