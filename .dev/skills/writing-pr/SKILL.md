---
name: writing-pr
description: Use when writing or editing a pull request title or body, and after every push to a branch that has an open PR - a fix, a review change, a rebase that changes behavior, a new benchmark - to bring the PR description back in line with the change.
metadata:
  internal: true
---

# Writing a PR title and body

Write like a release note or changeset for a teammate: immediately clear what changes for users, scannable in 10 seconds, zero exhaustive lists or internal details. If someone wants every detail, they'll read the diff.

## Voice: high-level, never stuffed

The #1 mistake agents make is packing every method name, number, filename, and parenthetical into dense bullets. Keep each bullet to one short plain thought (~8-15 words). Don't enumerate every method, runner name, timing, or edge case.

```markdown
Too detailed:
- Plans `spec.yml` jobs from changed files and the workspace graph (cuts meta/docs/leaf PRs from 76 jobs to 3-4, and pushes to `main` from 77 to 38).
- Runs Node 26 on PRs (22/24/26 on `main`), halves runner shards 8 -> 4, shards Android deterministic in 2, and consolidates PR triage into one `ubuntu-slim` job.
- Speeds up desktop launch-wait tests with fake timers (161s -> 57s) and caches Playwright browsers and Rust artifacts.

Right level:
- Cut from 76 jobs to 38, reducing concurrency wait times
- Reduced the number of shards and moved older Node runs to main only
- Fixed slow timers on desktop tests
- Improved CI caching
```

```markdown
Too detailed:
- Pointer actions (`tap`, `hover`, `check`, `uncheck`, `dragTo`, `swipe`, and file-chooser `setInputFiles`) now wait until the target stays still for two frames, or fail with `ACTION_FAILED`.

Right level:
- Pointer actions now wait for moving elements to settle before firing
```

- **Stay under 120 visible words** (outside code blocks, media, and bot summaries). Run [unslop](../../../.claude/skills/unslop/SKILL.md); use straight quotes and no em or en dashes.
- **Skip boilerplate**: no `## How it works`, `## Trade-offs`, `## Checklist`, file lists, `All behavior changes` folds, or raw terminal/test log dumps. Put open questions in chat, not the PR body.
- **Stay truthful to `HEAD`**: remove template placeholders and never claim anything the diff doesn't do.

## Title

- Conventional Commits (`!` for breaking changes), naming the outcome. PRs squash-merge, so the title becomes the commit message.
- **Team PRs end with the Linear ticket id**: `fix(web): wait for the frame before clicking (ENG-123)`. Search Linear if you have a tool; otherwise ask the user (never guess or create one unasked; omit if none). Community PRs skip this.

## Body

Use [.github/PULL_REQUEST_TEMPLATE.md](../../../.github/PULL_REQUEST_TEMPLATE.md). Omit `## Issue` if there's no linked issue.

### `## Why`

One or two plain sentences on the problem or goal. No file names, function names, or internal root-cause walkthroughs.

### `## What`

Write this like a changeset so a reader immediately sees what changes for users (or for contributors, on CI/internal PRs):
- **New, changed, or breaking public API / CLI / config / contract**: show a short usage snippet or before/after `diff` (or minimal exported type diff for public contracts).
- **Short high-level bullets**: one plain line each (~8-15 words), focused on user-visible outcome rather than internal mechanics (skip "on the native thread pool", "row by row", method enumerations, or parenthetical dumps).

### `## Issue`

Optional. Link the Linear ticket, or use `Fixes #123` for an already-open GitHub issue. Omit the section if there is neither, and do not open a new issue just to link to a PR. Always write Linear tickets in PR bodies and comments as clickable links (`[ENG-123](https://linear.app/e2e-inc/issue/ENG-123)`), never bare IDs.

### `## Verified`

Keep it short and skip raw stdout/test logs:
- **Visual, terminal, or on-screen change**: attach a screenshot, GIF (`pnpm record:terminal`), or video (`e2e run --video`).
- **Perf claim, or runner / agent / engine change**: 1-line `pnpm bench:ab` verdict + table in a `<details>` fold.
- **Everything else**: 1-2 short lines on what you actually tried locally (plus `Not run:` if something couldn't be tested, like Windows or iOS).

Attach media with `gh pr create|edit --body-file body.md --attach <file>` (`gh` 2.99+): reference images/GIFs in markdown, omit video paths (GitHub appends attached videos as players).

## After pushing to an open PR

When a push changes behavior, API, scope, or verified results:
1. Fetch the current body (`body=$(mktemp) && gh pr view --json body -q .body > "$body"`), keeping any appended bot summary intact.
2. Edit in place (never append an "Updates" section), update `!` if breaking, and refresh or drop stale media/benchmarks.
3. Re-check the word budget and [unslop](../../../.claude/skills/unslop/SKILL.md), then `gh pr edit <pr> --body-file "$body"` before replying on threads.
