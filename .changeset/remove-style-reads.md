---
'e2e': minor
'@e2e-dev/core': minor
'@e2e-dev/web': minor
'@e2e-dev/electron': minor
---

**Breaking:** Remove `ToolContext.read()`, `StepExecutorContext.read()`, and the optional `EngineSessionHandle.readStyle()` hook.

#### Migration

Move exact CSS checks into web tests. Read-only tools and executors can still call `observe()` for redacted text, the node tree, or screenshots.

```diff
- const { style } = await getToolContext(options).read({ id }, { style: ['color'] });
- return style.color;
+ const color = await context.evaluate(() => getComputedStyle(document.querySelector('[role="alert"]')!).color);
+ expect(color).toBe('rgb(255, 0, 0)');
```

Remove `readStyle` from custom engines and drop imports of `ExecutorReadOptions`, `ExecutorReadResult`, `ComputedStyleProperty`, `ComputedStyleValues`, and `validateComputedStyleProperties`. Upgrade browser and Electron engines alongside `@e2e-dev/core`.
