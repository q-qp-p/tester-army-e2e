---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Add a redacted file per context of what `app.logs` and `app.errors` captured, one JSON object per line, as `logs/default.jsonl` and `logs/<name>.jsonl` in the attempt's results directory. An attempt writes them when it keeps its trace, so under the default `trace: 'retain-on-failure'` a passing attempt writes none. The report lists each file as a `log` artifact. See [App log files](https://e2e.com/docs/reference/config#app-log-files).

Fail the run when a serial group member's cleanup fails, as an ordinary test's failed cleanup does.
