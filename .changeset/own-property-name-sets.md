---
'@e2e-dev/core': patch
'e2e': patch
---

A step verdict's `errorCode` and an agent error's code are checked against the closed code set by an own-name lookup, so a name every object inherits (`constructor`, `toString`, `__proto__`) is refused as unknown instead of passing. `e2e mcp` resolves only its session's own tools: `call` and `tools` answer `UNKNOWN_TOOL` for an inherited name, and a project tool named `toString` is served instead of dropped as a clash with a built-in tool.
