---
'@e2e-dev/desktop': patch
---

Fix the macOS desktop engine reading a window whose root answered with an accessibility error (such as a SwiftUI `kAXErrorFailure`) as an empty window marked complete, so a negative assertion could pass on a window that was never read.
