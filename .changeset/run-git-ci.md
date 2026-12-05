---
'e2e': minor
---

**Breaking:** `run-started` and the report describe the checkout as `git` and the CI run as `ci`. In the report, `run.vcs` is renamed `run.git`, and `run.environment.ci` is gone: `run.ci` is present whenever the run is in CI. On GitHub Actions, GitLab CI, CircleCI, and Buildkite it names the `provider`, the `runId` the shards of one pipeline share, and the attempt, job, run page, and pull request, and `e2e merge-reports` keeps each shard's `ci` in `run.merge.shards`. On another CI it's `{}`. A provider key or a fixed-value config secret in a branch name, job name, or run page URL is redacted. `run-started` carries the same `git` and `ci`, with the run's `runner`, `environment`, and `shard`, so a reporter can describe the run before its first test. Its `ci` boolean is replaced by the `ci` object: `if (event.ci)` still works.
