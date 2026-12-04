---
'e2e': patch
'@e2e-dev/core': patch
---

`agent.act` takes `tools`: tools from `defineTool` offered to that one call, beside the agent's configured ones, so a tool can be scoped to a step instead of the whole config. A custom executor receives them as `step.tools` when it declares `tools: true`. [Project tools](https://e2e.com/docs/tools#pass-a-tool-to-one-call)
