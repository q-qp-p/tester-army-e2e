---
name: grill-me
description: Relentlessly interview the user in frontier rounds to settle intent, API budget, preserved invariants, and edge cases before designing or coding in e2e-inc/e2e. Use when asked to grill a plan, design, or idea, or before starting ambiguous features, breaking changes, or core/engine contract work.
metadata:
  internal: true
---

# Grill me

Stress-test an idea, plan, or change before writing code or spawning implementation subagents. Surface hidden assumptions early so review does not turn into a multi-round contract negotiation.

Skip this skill for small, clear fixes where the behavior and boundaries are already unambiguous.

## 1. Facts first, decisions second

Finding facts is your job, never the user's. Before Round 1 (and between rounds), inspect the codebase directly - or dispatch a read-only subagent for wide lookups - so you never ask a question the repo can answer:

- Existing callers, public exports (`dist/*.d.ts`, `packages/e2e/tests/types/sdk-types.ts`), CLI flags, env vars, and wire schemas in the touched area.
- Boundary ownership (`packages/core/src/`, `packages/e2e/src/engine/`, engines, CLI, MCP).
- Existing invariants that could regress: `SECURITY.md` boundaries (tool calls, secret fills, file access, credential scoping), best-effort redaction, cache/replay identity, config digest, shard merge, and docs/skills counterparts.

Put only genuine decisions, intent, and trade-offs to the user.

## 2. Work the design tree in frontier rounds

Model the task as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. Each round asks the **whole frontier**: every independent decision whose prerequisites are already settled, and nothing else. Never put two questions in the same round if one depends on the other.

Format each round like this:

```markdown
❓ **Q1** - **<short title>**: <concise question with concrete options if relevant>

➡️ <your recommended answer>

---

❓ **Q2** - **<short title>**: <concise question>

➡️ <your recommended answer>
```

Rules for rounds:
- Word each question so `"yes"` accepts your `➡️` recommendation (letting the user reply `"1 yes, 2 no - zero new API, 3 option B"`).
- After each reply, recompute the frontier and ask only the newly unblocked questions.
- On major bets, new abstractions, or experimental features, include the strongest case **against** building it so the user can kill or shrink scope early.
- If the user asks for one question at a time or tells you to wrap up, follow that immediately.

## 3. What to probe in `e2e`

Cover only the branches relevant to the task:

- **Intent & non-goals**: what user problem this solves, what is explicitly out of scope, and whether an existing mechanism already covers it.
- **API budget**: is new public API, config surface, CLI flag, or env var allowed, or must this be zero-new-API? Is a breaking (`!`) change acceptable?
- **Boundary ownership**: should this live in `packages/core`, `packages/e2e`, an engine, or the caller?
- **Preserved invariants**: confirm which existing contracts must stay unchanged (secret providers, replay identity, config digest, shard merge, MCP/CLI parity, `SECURITY.md` guarantees).
- **Soundness matrix**: for heuristics, matching/selection rules, or state machines, pin down concrete must-accept and must-reject cases up front.

## 4. Hard stop and decision brief

The interview ends when the frontier is empty and nothing material is silently assumed. **Do not edit files or start implementation subagents** until the user confirms shared understanding.

Close with a short decision brief (keep it compact - no multi-file specs or user-story dumps):

- **Goal & non-goals**
- **Public API delta** (explicitly `none` if zero new API)
- **Key decisions & ownership**
- **Preserved invariants**
- **Must-accept / must-reject cases** (omit if not applicable)

Ask the user to confirm the brief before you start implementing.
