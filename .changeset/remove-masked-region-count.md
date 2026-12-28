---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Remove `maskedRegionCount` from `EngineSnapshot` and from the pixels an executor reads, and drop `MASKING_UNPROVEN` from `pixelsWithheld`.

The harness no longer checks a screenshot against the secure fields in the tree, so a custom engine returns the screen as it is drawn.

#### Migration

```diff
  return {
    root,
    viewport,
    pixels: { data, mediaType: 'image/png' },
-   maskedRegionCount,
  };
```
