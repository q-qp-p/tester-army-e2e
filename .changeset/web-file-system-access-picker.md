---
"@e2e-dev/web": patch
---

Fix `setInputFiles` on Chromium blaming a page change when the clicked button opens a File System Access picker (`showOpenFilePicker()` or `showDirectoryPicker()`). It now fails with `ACTION_FAILED` and says the chooser belongs to no file input.
