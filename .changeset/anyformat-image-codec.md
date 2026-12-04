---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Screenshots are now decoded, encoded, and compared with `@swc/anyformat-image` instead of `@napi-rs/image` and `pixelmatch`. Its comparison reproduces `pixelmatch` 8, so a `toHaveScreenshot` call counts the same pixels as before. It compares two screenshots about 2 times faster (about 5 times when they are equal), draws the diff image about 2 times faster, and encodes 15 to 30% faster. The native binding is about 0.9 MB unpacked instead of 14 to 28 MB. Bindings are published for every platform `@napi-rs/image` had one for. A missing binding now fails a comparison too, not only a decode or an encode. A pixel that a PNG's transparent color (`tRNS`) makes transparent now decodes as `0, 0, 0, 0`, as `pngjs` decodes it, not with its color kept. Comparing such a pixel is unchanged, since a transparent pixel is compared as white, but resizing a capture at a scale above 1 now averages it as black, so a stored screenshot of an engine that captures PNGs with a transparent color can stop matching. No engine in this repository does.
