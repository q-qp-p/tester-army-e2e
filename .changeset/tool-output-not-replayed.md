---
'e2e': patch
'@e2e-dev/core': patch
---

A new recording no longer replays a value the agent typed after a tool returned it, such as a one-time code or a freshly issued id from a read-only tool. It used to type the recorded run's value and finish the step without calling the tool. That part of the step is recorded as a gap and runs live, and the report names it with the new `step.cache.derived` value `tool-output`. This covers project tools, tools passed to one `agent.act` call, and tools a `createToolLoopExecutor` executor adds itself. A recording made before this release still types its recorded value: delete it (`npx e2e cache clear`, or the entry's file) to record the step again. [Limits and gaps](https://e2e.com/docs/cache#limits-and-gaps)
