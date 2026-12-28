---
"e2e": patch
---

Fix a skipped serial-group test's reason naming the wrong test. It said "member 1 failed in this group attempt" when the second test failed, counting from zero, which reads as the first test, often one that passed. The reason now names the test that failed, such as `"adds to cart" failed in this group attempt`, in the terminal, the markdown report, JUnit, and the report.
