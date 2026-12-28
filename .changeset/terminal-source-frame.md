---
"e2e": patch
---

Fix the terminal leaving out the failing line and its code frame for a failed `expect(screen).toHaveTitle()` with a short timeout. When the assertion's deadline cut off an engine read, the error's stack came from a timer and named no test line, so the Failed Tests block showed none. It now falls back to the line the report already records, the same one the markdown report and `trace.md` show.
