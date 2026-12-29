---
'e2e': patch
---

Fix `toHaveScreenshot()` without a name sharing one stored screenshot between tests in a file whose title paths differ only in symbols, case, or spacing, such as `theme C`, `theme C++`, and `theme C#`.

Each of those tests now gets its own file, ending in a digest of its title path (`theme-c-1a2b3c4d-1`). Tests whose names did not collide keep their names. Run those tests once with `--update-snapshots`, commit their new files, and delete the old shared one; for a `.not.toHaveScreenshot()` call, which never writes a file, copy its baseline to the new name first.
