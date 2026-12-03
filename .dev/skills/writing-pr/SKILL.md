---
name: writing-pr
description: Use when writing or editing a pull request title or body, and after every push to a branch that has an open PR - a fix, a review change, a rebase that changes behavior, a new benchmark - to bring the PR description back in line with the change.
metadata:
  internal: true
---

# Writing a PR title and body

The reader is about to review this PR and knows nothing about it yet. The
body is the context they cannot get from the diff, in this order of
importance: why the change exists, what it does to the public API and to
existing users, and which trade-offs you took. It is not a review, not the
diff retold, and not a log of your work. Everything else is one click away
in a fold.

## Fewest words

A crowded body does not get read. The budget is at most 180 words a reader
sees: everything outside code blocks and `<details>` folds, tables and fold
labels included. The template's section headings and checklist are not
counted, and neither is a summary a review bot appended to the body.

- One line per bullet, three visible bullets per section at most. A cap is a
  ceiling, not a target: one bullet is normal.
- One fact has one home. A behavior change is under `## What`, its reason
  or cost under `## Trade-offs`. No other section repeats it.
- Plain words. A term from inside the codebase is explained in passing or
  left out.
- No tables above the fold, except the `| main | this PR |` table.
  Three facts read faster as three bullets.
- The body is not an inventory of the diff. Tests, docs pages, changesets,
  synced files, helpers, and hardening are never listed.
- No adjectives, no hedges on something you checked.
- Detail that is still worth keeping goes in a fold: the full list of
  behavior changes, the flow and file paths, exact commands and output.
- Over budget after cutting means the PR is two PRs. Say that instead of
  writing more.

## Source of truth

- The body describes the head commit. A push that changes behavior, API,
  scope, or a measured number updates the body in the same step.
- Every change a user or caller meets is under `## What`, visible or in its
  fold, and the body claims nothing the diff does not do. Either gap is a
  review finding.
- Evidence comes from the head. When a push could change a benchmark, a
  recording, or pasted output, capture it again or delete it.
- A decision made in review is folded into the body, not left in a thread.

## Title

- Conventional Commits, matching `git log`:
  `fix(playwright): provision the browser in a runner-side prepare hook`.
  PRs squash-merge with the number appended, so the title is the commit.
- Mark spec or API breaks with `!` (`feat(config)!: ...`), same as the commit.
- Name the outcome, not the activity. "install builds with the appPath
  option", not "agent-device changes".
- e2e team members end the title with the Linear ticket the PR resolves:
  `fix(web): wait for the frame before the click (ENG-123)`. Linear links
  the PR from the id and closes the ticket on merge. Finding the ticket:
  - With a Linear tool (plugin, MCP server, CLI), search for it yourself by
    the branch name, the issue the PR fixes, and the change's keywords.
    Use a ticket only when it clearly covers this change.
  - Without one, or when the search finds nothing or several candidates,
    ask the user for the ticket id. Never guess an id, and do not create a
    ticket unasked. If they say there is none, leave the title without one.

  Community PRs skip this.

## Body

The sections of the
[PR template](../../../.github/PULL_REQUEST_TEMPLATE.md), in its order. A
small fix is one sentence per section with no folds.

### `## Why`

First, because it is what the reviewer needs most and what the diff cannot
tell them. Two to four plain sentences for someone who has never seen this
code: the problem, one concrete example of who hits it ("the agent could
not read a one-time code from an inbox"), and what the PR does about it.
When the PR changes more than its title says, the last sentence says so.

Link the issue, the ticket, or the PR this builds on instead of retelling
them.

### `## What`

1. The public surface as code. New API: a fenced block with the call or
   config a user now writes, cut to the lines that are new, with `/* ... */`
   for the rest. Changed API: a `diff` block of the signature or type.
2. **Changes for existing users**: what behaves differently for someone who
   upgrades and changes nothing. The three that matter most, one line each,
   before and after in the same line. None: "Nothing changes for existing
   users."
3. A `<details><summary>All behavior changes</summary>` fold when there are
   more: every default, error code or message, output line, cache or replay
   rule, and platform that changed. This list is exhaustive, because these
   break people silently. A `| Surface | Before | After |` table is fine in
   here.

No public change: "No API or behavior change." and one sentence on what
moved.

### `## Trade-offs`

The decisions you made, so the reviewer does not have to rediscover them or
ask. Each is one line: `**Chose X, not Y.** The reason, or what it costs.`
Only real alternatives you considered. Something a reader would expect and
will not find gets a last line: `Not in this PR: ...`.

Drop the section when there was only one way to do it.

### `## How it works`

A fold under the heading, because the reviewer who wants it is about to
open the diff:

```markdown
## How it works

<details><summary>Flow and files</summary>

Two or three sentences on the flow, in the order the code runs.

- What happens. `path/file.ts:42`
- What happens next. `path/other.ts:10`

</details>
```

Six entries at most, one per moving part, not one per file. Add a mermaid
`flowchart LR` only when the flow has a real branch, a loop, or two actors,
and then drop the sentences. A one-line fix skips the fold: one visible
sentence with its `path:line`.

### `## Issue`

`Fixes #123` when the PR resolves an issue. Required on community `fix`,
`chore`, `test`, `perf`, `ci`, `build`, and `revert` PRs (CONTRIBUTING.md,
Pull requests).

### `## Verified`

Required on every PR.

- First line: `Ran it locally: yes`, or `Ran it locally: no - <why>` (docs
  typo, CI-only, a device you do not have).
- Up to three bullets on what you saw at this head, in plain words, for the
  claims `## What` makes: "Run 2 replayed up to the tool, then typed a
  fresh code."
- `CI only: ...` for what CI ran and you did not. `Not run: ...` with the
  reason for what nobody has shown. Never write one of these as a bullet
  you ran: a unit test that mocks the driver does not prove the driver.
- A `<details><summary>Commands and output</summary>` fold with the exact
  commands, exit codes, and the lines of output that matter as fenced
  `text` blocks, exact enough that a reviewer or a CI job can run them
  again. Its first line names the commit the evidence came from
  (`At 3f2a9c1:`), so a later push that did not touch the behavior does not
  make it look stale. A PR body is public: write a secret in a command as
  the variable that holds it (`$API_TOKEN`), so the command still runs, and
  replace any token, key, password, or private URL in the output with
  `<redacted>`.
- The evidence the change calls for:

| The PR | Evidence | How |
| --- | --- | --- |
| Fixes a bug | `\| main \| this PR \|` table, visible | Same command in both checkouts ([verify, Evidence](../verify/SKILL.md#evidence)) |
| Claims a speedup, or touches the runner, the agent loop, or an engine | One bullet with the verdict. The printed output whole in the fold, never retyped | `pnpm bench:ab` (`AGENTS.md`, "Measuring a change against main") |
| Changes what the terminal shows | A recording, `main` beside `this PR` when existing output changed | `pnpm record:terminal` ([verify, Evidence](../verify/SKILL.md#evidence)) |
| Changes what an engine, locator, or agent does on screen | The run's video | `e2e run --video` |
| Changes a docs page | A screenshot of the rendered page, before and after | The docs site |

- A row that applies and has no evidence is a `Not run:` line.
- Upload media with `gh` 2.99+ `--attach`: reference images and GIFs in the
  body as markdown (`![after](./after.png)`) and pass each file as
  `--attach`; `gh` uploads them and rewrites those paths. Do not write video
  paths in the body: attached videos are appended at the end and render as
  players. Record a `.gif` when the recording belongs inside a table.

### `## Checklist`

Keep the template's checklist and tick what applies. It does not count
toward the budget, and the examples below leave it out for space.

## Leave out

- "I ran lint/tests" lists. CI reports that.
- Intermediate history: what was squashed, refactored twice, or renamed
  midway. Only the final squash commit exists.
- The diff retold, and file lists outside the `## How it works` fold.
- Docs, skills, and changeset edits. The checklist covers them.
- Questions for the reviewer. Those go to the human in the handoff.
- Sign-offs and filler.

## After every push to an open PR

This applies to every push, whichever skill or task produced it.

1. `body=$(mktemp) && gh pr view --json body -q .body > "$body"`. No PR for
   the branch means nothing to do. A review bot may have appended its own
   summary at the end, between `auto-generated comment` markers: leave it
   where it is.
2. Read each section against `git diff <previous head>..HEAD` and fix what
   the push made untrue: the reason, a behavior change, a trade-off, a
   `path:line`, any output, benchmark, or recording the push could have
   changed, and the title (`!` if the push made the change breaking).
3. Edit in place. A line replaces a line. Never append a paragraph, an
   "Updates" section, or a note about a review round. A body that grows
   with every push is how it becomes unreadable.
4. Check the 180 words again, then run the
   [unslop](../../../.claude/skills/unslop/SKILL.md) pass on what you
   changed.
5. `gh pr edit <pr> --body-file "$body"`, with `--attach` for new media,
   before replying on review threads.

Nothing the body describes changed (a typo, a lint fix, a test tweak)?
Leave it.

## Templates

A feature. This is as long as a body gets:

````markdown
## Why

Saving a test and its page object in one editor action made `--watch` run
the test twice, and the second run printed over the first one's summary.
The watcher now waits a moment and reruns once.

## What

```bash
e2e run --watch --debounce 200
```

**Changes for existing users**

- A watch rerun waits 50 ms, also without the flag. It used to start at once.

## Trade-offs

- **Wait, then run once, not cancel the first run.** A cancelled run leaves
  a half-printed summary.
- **On by default at 50 ms.** Format-on-save hits everyone.

Not in this PR: a debounce per project.

## How it works

<details><summary>Flow and files</summary>

The watcher buffers file events for the window, keys pending runs by test
file, and drops a second event for a file that is already queued.

- Buffer events. `packages/e2e/src/watch/queue.ts:31`
- Key pending runs by test file. `packages/e2e/src/watch/schedule.ts:58`
- Clear the summary only when a run starts. `packages/e2e/src/reporters/list.ts:140`

</details>

## Issue

Fixes #123

## Verified

Ran it locally: yes

- Saved a test and its page object together: two runs on main, one here.
- `--debounce 0` keeps the old timing.

Not run: Windows file events, no Windows machine.

| main | this PR |
| --- | --- |
| ![two runs](./main.gif) | ![one run](./branch.gif) |

<details><summary>Commands and output</summary>

At 3f2a9c1:

```text
$ e2e run tests/todos.e2e.ts --watch
...
```

</details>
````

`gh pr edit <pr> --body-file body.md --attach ./main.gif --attach ./branch.gif`

A small fix:

````markdown
## Why

Running `e2e init` twice in one folder wrote `"type": "module"` into
`package.json` a second time, and npm then refused the file.

## What

`e2e init` is safe to run again. No API change.

## How it works

`writeManifest` merges into the parsed JSON instead of appending text
(`packages/e2e/src/init/manifest.ts:44`).

## Issue

Fixes #456

## Verified

Ran it locally: yes

| main | this PR |
| --- | --- |
| `npm error JSON.parse Duplicate key "type"` | `e2e init` twice, `npm install` exits 0 |
````

## Voice

Run the [unslop](../../../.claude/skills/unslop/SKILL.md) pass on the text
before posting it, on the first draft and on every later edit. PR-specific
tells to catch:

- "This PR introduces...", "comprehensive", "robust", "seamless", "ensures",
  "leverages", "enhances".
- Bold label lists that restate the line (`**Performance:** Performance...`).
- Em dashes. Use a comma, a colon, or a new sentence.
- A `## Why` that sells the change, or that only makes sense to whoever
  wrote the code. State the bug or the number in a newcomer's words.
- "now", "also", and "additionally" marking what changed since the last
  push.
