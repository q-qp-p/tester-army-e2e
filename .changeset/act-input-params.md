---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Bind `unique()` inputs to field fills so a matching label or row ID cannot redirect a replayed action.

#### Migration

Re-record existing `unique()` steps. Use one submit per step and name the button and fixed choices in the instruction or plain params. Unsupported steps call the model on every run and fail under `--strict-cache`.

Custom executors should pass the JSON Pointer from `step.inputParams` to `actions.typeParam`. Implement this method in action adapters. Custom cache stores must accept `{ param: string }` alongside literal strings for recorded fills.

```diff
- await actions.type(target, name)
+ await actions.typeParam(target, '/name')
```
