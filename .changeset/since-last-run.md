---
'e2e': patch
---

`e2e run --since-last-run` (`sinceLastRun` on `run()` and `list()`) leaves out every test that has already passed against your working tree as it is. The first run with the flag runs every test and records the working tree, uncommitted and untracked files included. After that, a run with no file changed runs only the tests that have not passed yet, and a run after any change runs every test again. It calls no test filter and cannot be combined with `--changed-since`. The report lists the tests it left out under the filter name `since-last-run`. The project must be in a git repository. [`--since-last-run`](https://e2e.com/docs/reference/cli#since-last-run)
