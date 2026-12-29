---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Replace JSON recordings for `agent.act()` with editable YAML files that verify the outcome using checks returned by the agent. Each file shows the redacted instruction in `prompt` for review. A passing test can save a verified step without a separate assertion.

Replay finds controls by stable test IDs and checks the control label, input placeholder, row and page before acting.

Changing an earlier `agent.act()` prompt or parameter invalidates later recordings in the attempt. Replay waits for the result using the project's `assertionTimeout`.

The built-in `agent.assert()` judge can save exact text and checked state checks. On an unchanged screen, e2e reruns those checks without a model call. A miss still calls the judge, including under `--strict-cache`.

#### Migration

Run the tests once with a model and commit the new recordings before enabling strict replay again. Then delete the old `.json` files from `.e2e/cache/`, which no longer replay. Custom executors can return `verify` on a passing verdict to record a step. Upgrade `@e2e-dev/acp` and `@e2e-dev/decision` together with `e2e`: their earlier versions return no checks, so their steps pass but are never recorded.

```diff
- pnpm exec e2e run --strict-cache
+ pnpm exec e2e run
```

If you commit recordings, update `.gitignore` so only active ones are tracked:

```diff
- .e2e/cache/
+ .e2e/cache/*
+ !.e2e/cache/*.replay.yaml
```

A custom `CacheStore` must return `trace-2` entries from `read()`. Discard stored `trace-1` entries and record them again:

```diff
- return { status: 'hit', bytes, entry: { schemaVersion: 'trace-1', createdAt, payload } };
+ return { status: 'hit', bytes, entry: { schemaVersion: 'trace-2', createdAt, payload } };
```

See [replay recordings](https://e2e.com/docs/cache).
