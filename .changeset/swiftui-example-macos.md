---
'e2e': patch
---

The SwiftUI example that `e2e init --example with-swiftui` copies now runs on macOS as well as iOS: one Xcode target builds both apps, and the same tests run on an iPhone simulator with `@e2e-dev/mobile` and on the Mac with `@e2e-dev/desktop`. Its test scripts are now `test:e2e:ios` and `test:e2e:macos`. [Example projects](https://e2e.com/docs/example-projects)
