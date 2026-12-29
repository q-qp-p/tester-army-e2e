---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Replay a date or time the agent works out itself, such as "tomorrow", like any other value it composes. `agent.act()` used to stop recording at such a value and report `cache.derived: 'date'`, which `DerivedReason` no longer includes.

#### Migration

Compute dates that depend on today in the test and pass them in `params`, so a new date is recorded again instead of replaying the old one:

```diff
- await agent.act('Schedule the delivery for tomorrow');
+ await agent.act('Schedule the delivery for {date}', { params: { date: tomorrow } });
```

See [limits and gaps](https://e2e.com/docs/cache#limits-and-gaps).
