<!--
Title: Conventional Commits, `!` for a breaking change. It becomes the squash commit.
Body: the context a reviewer cannot get from the diff. At most 180 words outside code and
<details> folds. Do not list what the diff touches. Keep it true to the latest commit:
edit it in place with every push that changes behavior, API, scope, or a number.
See .dev/skills/writing-pr/SKILL.md.
When CI is green and all review feedback is handled, comment `/ready` to ask for human review
(CONTRIBUTING.md#ready-for-human-review).
-->

## Why

<!-- Two to four plain sentences for someone who has not seen this code: the problem,
who hits it, and what this PR does about it. -->

## What

<!-- New or changed API as a code sample. Then what behaves differently for existing users,
one line each, three at most. More go in a <details> fold. -->

-

## Trade-offs

<!-- Optional, delete if none. One line each: **Chose X, not Y.** The reason, or what it costs. -->

## How it works

<!-- One sentence with a file:line for a small fix. Otherwise a <details> fold:
two or three sentences on the flow, then the file:line of each moving part. -->

## Issue

<!-- Fixes #123. Required for fix, chore, test, perf, ci, build, and revert PRs (CONTRIBUTING.md#pull-requests). -->

## Verified

<!--
Up to three bullets on what you saw, in plain words. `Not run: ...` for what you could not check.
Exact commands and output go in a <details> fold. Then what the change calls for:
- A fix: the bug and the fix in a `| main | this PR |` table.
- A speedup, or a runner, agent, or engine change: the `pnpm bench:ab` output in the fold.
- Terminal output or UI: a recording from `pnpm record:terminal`.
- On-screen behavior: the video from `e2e run --video`.
-->

Ran it locally: yes | no - <why>

-

## Checklist

- [ ] Changeset added (`pnpm changeset`) for any change to a published package, or the change is testbed, docs, or CI only.
- [ ] Breaking change: title carries `!`, the changeset body names what breaks and what replaces it, and the deprecation warning landed a window earlier (stability policy in CONTRIBUTING.md).
- [ ] Docs updated in the same PR: the `docs/**/*.mdx` page for the behavior, and `skills/e2e/` if the skill describes it.
- [ ] Contract change: emitted `.d.ts` reviewed, `tests/types/sdk-types.ts` updated; wire change edits the schema and both fixtures.
- [ ] Engine contract change (`e2e/engine`): changesets for `e2e`, `@e2e-dev/web`, and `@e2e-dev/mobile`.
