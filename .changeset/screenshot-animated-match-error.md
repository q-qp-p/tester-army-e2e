---
'e2e': patch
---

Fix `toHaveScreenshot` failing with an unclear error on an element that an animation moves.

A locator whose match never holds still in view now fails with `ASSERTION_FAILED` and says it can't be cropped, not with `ACTION_FAILED` from the scroll. When the screenshots never match the stored one or each other, the failure names the match or `mask` locator that moved between them and suggests `maskRegions` or a container that holds still.
