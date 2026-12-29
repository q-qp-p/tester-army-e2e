---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix `screen.tree()` leaving out MathML formulas, such as the `x = 42` in `<math><mi>x</mi><mo>=</mo><mn>42</mn></math>` or the hidden MathML copy of a KaTeX formula. The tree now lists each formula as one node with its text, which `toHaveText()` and `getByText()` already read.
