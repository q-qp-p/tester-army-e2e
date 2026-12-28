---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `locator.boundingBox()` in Firefox and WebKit returning a box far larger than the shape for some SVG arcs with `vector-effect: non-scaling-stroke`, such as progress rings.
