---
'e2e': patch
---

Add `expect.poll.intervals` in `e2e.config.ts` to set the default pauses between `expect.poll` checks for a whole project.

```ts
export default defineConfig({
  expect: { poll: { intervals: [100] } },
});
```

See [expect.poll](https://e2e.com/docs/reference/config#expect-poll).
