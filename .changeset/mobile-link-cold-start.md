---
'@e2e-dev/mobile': patch
---

Fix `screen.navigate()` launching a closed app before it opens the link. The link now starts the app, so routers such as Expo Router build the screens behind the linked one and `screen.back()` returns to them. Targets with `app.launchArguments`, and web links on an iOS simulator, still launch the app first.
