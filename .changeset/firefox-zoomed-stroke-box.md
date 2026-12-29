---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `boundingBox()` and pointer actions on stroked SVG shapes under CSS `zoom` in Firefox, which returned an unzoomed box that missed the shape.
