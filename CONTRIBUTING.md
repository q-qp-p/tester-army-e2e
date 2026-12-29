# Contributing

Contributions are welcome, no matter how large or small. Bug reports and docs
fixes count as much as features.

## License and contribution terms

The code is Apache-2.0 (see [`LICENSE`](./LICENSE)). There is no CLA and
no DCO bot. Section 5 of the license covers contributions: by opening a pull
request you agree that your contribution is licensed under the same
Apache-2.0 terms as the project (inbound = outbound). Only submit work you
have the right to license that way.

Please read the [code of conduct](./CODE_OF_CONDUCT.md) before you post.
Security issues go through [`SECURITY.md`](./SECURITY.md), not public issues
or pull requests.

## Issues

- **Do not open an issue just to accompany a pull request.** If you already
  have a bug fix, docs fix, test, refactor, or performance improvement ready,
  open a pull request directly instead. Issues opened just to link to your own
  PR will be closed as duplicates.
- Questions and help requests go to [Discord](https://tester.army/discord),
  not issues. Question issues are closed.
- Bug reports need a link to a public repository or sandbox that reproduces a
  real problem users hit in practice, plus the steps to run it. Reports
  without a reproduction, or contrived edge cases from synthetic inputs that
  do not occur in real test suites, are closed.
- Feature requests need the proposed API, its upsides, and its downsides.

## Pull requests

The changes most likely to be accepted:

- Bug fixes for real user-facing problems (not contrived edge cases that do
  not occur in real test suites)
- Docs fixes
- Engine and platform fixes (a browser, device, or OS that misbehaves)
- Performance improvements backed by measurements (`pnpm bench:ab` or a
  reproducible benchmark)
- Community examples: a link to your own example repository on
  [e2e.com/examples](https://e2e.com/examples), added to
  [`examples/examples.json`](./examples/examples.json) as
  [`examples/CONTRIBUTING.md`](./examples/CONTRIBUTING.md) describes

For the changes above, open a pull request directly. Do not open an issue
first just to link to your PR. If your PR solves an issue that is already
open, link it with `Fixes #123` under `## Issue` and comment on the issue
first if you plan to pick it up so nobody duplicates the work.

New features, and changes to the public contract below, need agreement before
any code. Open a feature request with the problem and the API you have in
mind, and wait for a maintainer to agree before opening a PR. Do not open a
feature request and its PR at the same time; an unagreed feature PR will
likely be closed.

A bot checks every community PR:

- The title is a [conventional commit](#commit-message-convention).
- The description is filled in, and `## Verified` from the
  [PR template](./.github/PULL_REQUEST_TEMPLATE.md) says how you checked it.

A PR that fails the check gets the `needs:compliance` label and a comment
listing what to fix. If it is still failing 72 hours later, it is closed.
Once a day, community PRs open for more than a month with fewer than 2
positive reactions (👍 ❤️ 🎉 🚀) and no maintainer approval are closed too.
If one was closed by mistake, say so on the PR.

A maintainer adds the `needs:maintainer-decision` label when a PR waits on
them to accept its issue or set its direction, and comments on the PR with
what is undecided. While the label is on, the month-old close skips the PR
and it cannot get `Ready for Human Review`. The 72-hour close still applies:
fix anything the check flagged. Then wait until a maintainer decides and
removes the label.

### Maintainer takeover

A maintainer may finish a community PR themselves, for example when it is
close to done and landing it is faster than another review round. They add the
`maintainer takeover` label, and a comment on the PR names who took it over.
From then on:

- The maintainer owns the PR: review comments, failing checks, conflicts, and
  the merge. You do not need to do anything else.
- Do not push more commits to the branch. If you have something to add,
  comment on the PR.
- You keep the credit for the change.
- The bot above no longer flags or closes the PR.

If you would rather finish it yourself, say so on the PR and the maintainer
removes the label.

The PR description is the source of truth for the change. Reviewers read it
before the diff, so it follows the template:

- `## Why`: what's broken for a user or what this enables, in 1-2 plain
  sentences.
- `## What`: new or changed API as a code sample, then a few short,
  high-level bullets on what changed.
- `## Verified`: 1-2 short lines on what you checked locally (plus a
  screenshot, GIF, or video for visual/CLI changes, or `pnpm bench:ab` for
  perf, runner, agent, or engine changes). Skip raw terminal log dumps.

Keep it to at most 120 words outside code and folds, and do not list what the
diff touches.

Keep it true to the latest commit: when a push changes the behavior, the
scope, or a number, edit the description too.

Keep PRs small, and write the description yourself, briefly. Long
AI-generated descriptions may be ignored. If you can't explain the change in
a few lines per section, the PR is probably too big.

### Ready for Human Review

Maintainers review PRs that carry the `Ready for Human Review` label. It says
that everything a machine can check is done, so a person only spends time on
judgment. Same-repo team `risk:low` PRs targeting `main` with no `public-api`
change and `e2e bot approved` skip the label because they do not need human
review. Whether you or a coding agent drives the PR, the steps are the same.

Contributors cannot add labels. When the PR is ready, its author comments
exactly `/ready`, alone in the comment. A workflow adds the label, or replies
with what is missing, when all of these hold:

- No merge conflict, not a draft, and no `needs:compliance` or
  `needs:maintainer-decision` label.
- Checks have reported on the latest commit, and none is failing or still
  running. On your first PR here a maintainer has to approve the CI run
  before it starts.
- No maintainer's latest review requests changes.
- Every review thread, from a maintainer or a review bot, is resolved. Fix it
  or reply with why it does not apply, then resolve it. A thread someone else
  opened does not count if you resolved it without replying.

A merge conflict, a failing CI check, a maintainer's review that requests
changes, a move back to draft, the `needs:compliance` or
`needs:maintainer-decision` label, or qualifying for low-risk self-merge
removes it; plain comments and pushes do not remove it unless CI fails or a
conflict appears. Comment `/ready` again once the PR is back in shape. Do not
ask for the label while review feedback is still open.

## The contract

There is no separate spec document. The code is the contract, pinned in three
places, and a change to any of them is a contract change:

- The emitted `packages/e2e/dist/index.d.ts` and `dist/engine/index.d.ts`
  are the public API. `packages/e2e/tests/types/sdk-types.ts` holds
  compile-time assertions for the parts that are easy to loosen by accident;
  it runs under `typecheck`.
- Wire formats are the JSON Schemas in `packages/e2e/schema/` (report,
  session, agent judgment, agent tool), each with a valid and an invalid
  fixture. A wire change edits the producer, the schema, and both fixtures in
  one review.
- Security boundaries are the list under "What e2e enforces" in
  [`SECURITY.md`](./SECURITY.md). [`AGENTS.md`](./AGENTS.md) names the tests
  that cover them. Redaction is best effort, not a boundary.

Where the docs and the code disagree, the code wins and the docs are a bug.
Fix the prose when you find it stale.

## Development workflow

This project is a pnpm monorepo. `packages/` holds what publishes to npm,
`apps/` the private apps and suites that consume the built packages:

- `packages/core`: the published `@e2e-dev/core` package: engines, locators, agent, and replay cache without the test runner, and the engine contract
- `packages/e2e`: the published `e2e` package (SDK, runner, CLI), built on `@e2e-dev/core`
- `packages/web`: the published `@e2e-dev/web` browser engine
- `packages/mobile`: the published `@e2e-dev/mobile` mobile engine
- `packages/mobile-experimental`: `@e2e-dev/mobile-experimental`, the mobile engine on a native Rust driver from `crates/`
- `packages/decision`: the decision-model executor and test filter on the public `StepExecutor` and `TestFilter` contracts
- `packages/acp`: the `@e2e-dev/acp` executor that runs agent steps on a coding agent over ACP
- `apps/testbed`: private dogfood suite that consumes the built packages
- `apps/web-benchmark`: private Next.js app of hard-surface scenarios plus the e2e suites written against them
- `apps/mobile-benchmark`: private Expo app of hard mobile surfaces plus the e2e suites written against them
- `docs/`: the documentation pages
- `skills/e2e/`: the agent skill shipped with the package and installed by `e2e init`
- `skills/create-verification-skill/`: the generator of a project-local `verify-<app>` skill, installed with `npx skills add e2e-inc/e2e --skill create-verification-skill`
- `plugins/e2e/`: the Claude Code, Codex, Cursor, and Devin plugin for the two skills and MCP server, installed from this repository as a marketplace with `claude plugin marketplace add e2e-inc/e2e` or `codex plugin marketplace add e2e-inc/e2e`, or copied into `~/.cursor/plugins/local/` for Cursor, or added in Devin from this repository with the subdirectory `plugins/e2e`
- `.dev/skills/`: the skills coding agents use to work on this repo, symlinked from `.claude/skills/` so `npx skills add e2e-inc/e2e` offers only `skills/*`

On Windows, enable Developer Mode and clone with
`git clone -c core.symlinks=true` so those symlinks check out as links rather
than text files.

Install dependencies from the root:

```sh
pnpm install
```

Build first; nearly everything downstream consumes `dist`:

```sh
pnpm build
```

Before sending a pull request, make sure the full gate passes:

```sh
pnpm check   # typecheck -> lint -> check:dead-code -> docs:check
pnpm test    # unit + integration
```

`pnpm test` builds once, then runs four groups of suites in parallel. The
runner integration tests use half the available CPUs locally, rounded down,
with at least one worker and at most nine. To reduce load, build once and
run the groups in order with `pnpm run --sequential "/^test:local:/"`.
Set `VITEST_MAX_WORKERS` to limit workers inside the Vitest suites.

Integration tests need Chromium:

```sh
node packages/web/dist/bin.js install chromium
```

Docs are part of the change, not a follow-up. A user-facing behavior change
updates its page under `docs/` in the same review (user-relevant edge cases
go in `docs/reference/`; skip docs for implementation details or unimportant
bugfix caveats). Update `skills/e2e/` only when an existing rule, workflow,
or doc route in the skill would otherwise be wrong.

```sh
pnpm docs:check   # check the links, anchors, examples, package manager tabs, and logos
```

### Documentation and `docs-live`

`e2e.com` deploys from the `docs-live` branch so live docs match the latest
npm release instead of exposing unreleased APIs from `main`.

- **Always open PRs against `main`**, including docs-only fixes, guides, and
  translations. Do not open PRs directly against `docs-live`.
- **Keep docs-only fixes separate** from unreleased feature or refactor PRs so
  they can go live right away.
- **How changes reach `e2e.com`**:
  - On every push to `main`, `docs-cherry-pick.yml` inspects new commits that
    touch `docs/`, `examples/examples.json`, or `examples/icons/`. Changes
    that apply to already-released packages (typos, links, guides,
    translations) are cherry-picked onto `docs-live` and deployed right away.
    Docs for unreleased APIs stay on `main` until the next release.
  - On every npm release, `release.yml` force-syncs `docs-live` to the
    released `main` commit and redeploys `e2e.com`.
  - If an automatic cherry-pick hits a conflict or fails `pnpm docs:check` on
    `docs-live`, the workflow opens a draft PR targeting `docs-live` for a
    maintainer to resolve (or close if the change should wait for the next
    release). Those bot-opened PRs are the only PRs that target `docs-live`.
- **No version markers for unreleased APIs**: because unreleased docs stay off
  `docs-live` until publish, do not add `Available from <pkg> <version>` notes
  for pending features.

A change that claims to be faster, or that touches the runner, the agent
loop, or an engine, gets measured against `main` on the benchmark suites:

```sh
pnpm bench:ab -- tests-agent/control-inventory.e2e.ts --config e2e.agent.config.ts
```

It prints a markdown table to paste into the PR, and lists first any test
whose behavior changed (see `scripts/bench-ab.ts` for options).

### Commit message convention

We follow the [conventional commits specification](https://www.conventionalcommits.org/en):

- `fix`: bug fixes, e.g. fix a crash when the engine disconnects.
- `feat`: new features, e.g. add a new assertion.
- `refactor`: code refactor with no behavior change.
- `docs`: documentation changes.
- `test`: adding or updating tests.
- `chore`: tooling changes, e.g. change CI config.

Mark a breaking change with `!` after the type (`feat(config)!: ...`). PRs are
squash-merged, so the PR title is the commit; the
[`writing-pr`](./.dev/skills/writing-pr/SKILL.md) skill describes the body,
including the `## Verified` section every PR carries. Coding agents open PRs
through the [`ship-pr`](./.dev/skills/ship-pr/SKILL.md) skill and babysit
them until either merged (for eligible team `risk:low` PRs with no public API
change) or the [`Ready for Human Review`](#ready-for-human-review) label is
on.

### Changesets

We use [changesets](https://github.com/changesets/changesets) to publish new
versions. It handles bumping the version based on semver, writing the
changelog, and creating tags and GitHub releases.

If your change affects `e2e`, `@e2e-dev/core`, `@e2e-dev/web`,
`@e2e-dev/mobile`, `@e2e-dev/decision`, or `@e2e-dev/acp`, add a changeset
following the [`writing-changesets`](./.dev/skills/writing-changesets/SKILL.md)
skill:

```sh
pnpm changeset
```

While a package is `0.x`, a feature or fix is a `patch`. A breaking change
is a `minor` whose summary opens with `**Breaking:**`. A release a maintainer
calls (a big launch, `1.0`) opens with `**Release:**` and may be a `minor` or
`major`. `pnpm check` fails on any other `0.x` minor or major. `e2e init` writes
`^0.x.y`, which on `0.x` takes patches only, so features as patches reach
users without a `package.json` edit.

A sibling peer minimum must name a published version or one in the pending
Changesets release. If raising the minimum drops a supported `0.x` minor,
give the dependent a `minor` changeset starting with `**Breaking:**`.
Run `pnpm check:peer-ranges` with release tags available. In a shallow
checkout, run `git fetch --unshallow --tags` first.

Changes limited to the apps (testbed, web benchmark, mobile benchmark), docs,
or CI don't need one. Everything under `apps/` is private and skipped entirely
(`privatePackages: false`), so none gets a version bump, a changelog, or a git
tag. Never hand-edit a package `version` or
`CHANGELOG.md`; `changesets/action` owns both.

## Releases

The runner publishes to npmjs as `e2e`; engines and reporters publish under
the `@e2e-dev` scope. All are public packages: anyone can install them and read
the release on GitHub. After a PR with a changeset lands on `main`, the release
workflow opens a `chore: version packages` pull request that applies the
pending changesets. That PR gets no CI of its own (it is opened with
`GITHUB_TOKEN`), so check `main` is green before merging it. Merging it checks
peer ranges, builds, publishes the new versions, and creates the matching
GitHub release. A release that published `e2e` then lists it in the MCP
Registry (`mcp-registry.yml`); to retry a failed listing, run that workflow
by hand with the version. It also publishes the skills under `skills/` to
ClawHub as `@e2e/<skill>` (`clawhub.yml`, with the `CLAWHUB_TOKEN` secret);
retry it the same way with `dry-run` unchecked (a dispatch only previews by
default), and with the newest version only, since an older tag would
publish older skills. `@e2edev/e2e` is the
runner's retired name, and the `@e2edev` scope is the engines' and reporters'
retired scope; both are deprecated on npm.

### npm Trusted Publishing

The release workflow carries no npm token. Each package grants `release.yml`
publish rights through an npm trusted publisher (OIDC). Once the repository
is public, npm also attaches provenance automatically: the "built and signed
on GitHub Actions" badge on npmjs (skipped while the repository is private).
npm has no org-wide setting for this; every package is connected one by one.
The `release` job must stay on a GitHub-hosted runner: npm rejects OIDC
tokens from self-hosted runners, third-party runner services included.

When adding a new public package:

1. Publish the first version by hand from a clean commit on `main`. Trusted
   publishers live in package settings on npmjs, so the package has to exist
   before one can be added. Once npm confirms the release, tag the exact
   commit you published with `git tag <package>@<version> <commit>` and run
   `git push origin refs/tags/<package>@<version>`. The offline peer check
   needs this tag before a sibling can require that version.
2. On npmjs.com open the package, then Settings, then Trusted Publisher:
   - Publisher: GitHub Actions
   - Organization: `e2e-inc`, Repository: `e2e`
   - Workflow filename: `release.yml`
   - Environment name: leave blank
   - Allowed actions: check `Allow npm publish`. Changesets publishes
     directly, not through npm's staged flow, so without it the publish is
     rejected. Leave `npm dist-tag` unchecked.
3. From then on the release workflow publishes every version. There is no
   `NPM_TOKEN` fallback: a package without this connection fails the publish
   step.

If an automated publish stops before pushing a tag, a maintainer should
verify the version on npm and the commit in the publishing run or npm
provenance. Run the two Git commands in step 1 to tag that commit, then
rerun `pnpm check:peer-ranges` before retrying the release.

### Release channels

- `latest`: the current stable release. Install with no tag.
- `beta`: a numbered prerelease of `main` (`<next version>-beta.<N>`) published
  on demand by dispatching `release.yml` with `channel: beta` (requires a
  passing `spec.yml` push run on `main` `HEAD`). Install with `@beta`.
- `next`: release candidates cut from `main` ahead of a `latest` release.
  This is the build we ask reporters to confirm a fix against. Install with
  `@next`.
- `nightly`: a snapshot of `main` published by the release workflow every
  night at 03:00 UTC, and on demand by running the workflow by hand from the
  Actions tab. It ships the newest commit on `main` whose `spec.yml` push run
  passed (waiting briefly if `HEAD` is still running, and falling back to an
  earlier passing commit when `HEAD` failed). A night with nothing new on
  `main` publishes nothing, and a night where no commit since the last nightly
  passed fails the run instead of shipping. Install with `@nightly`.
- `canary`: a build of `main` cut by hand ahead of the next versioned release.
  Install with `@canary`. The quickstart installs `latest`.

Versioned releases publish to `latest`: the root `release` script passes no
`--tag`, and each publishable package carries `publishConfig.tag: "latest"` as
a backstop for a hand-run `npm publish`. `next` is not cut yet.

A nightly is the same snapshot release run from the `nightly` job in
`release.yml`, versioned as `<next version>-nightly-<datetime>` and published
with `--tag nightly`. A canary is the hand-run form, published from a
maintainer's machine:

```sh
GITHUB_TOKEN=<token> pnpm run canary
pnpm run canary:publish
git checkout -- packages .changeset
```

The first script writes a changeset that bumps every public package, versions
them as `<next version>-canary-<datetime>`, and builds, the native drivers of
the desktop and experimental mobile engines for both Mac architectures
included: run it on a Mac with [rustup](https://rustup.rs) installed. A Mac
cannot build the Windows and Linux drivers: build them there and copy each,
with its `.build.json`, into `packages/desktop/npm/win32-x64`,
`packages/mobile-experimental/npm/win32-x64`, and
`packages/mobile-experimental/npm/linux-x64-gnu`, or the second script stops
before it publishes anything. The second publishes with `--tag canary`; it is a separate step because npm's two-factor prompt
(a hardware key, for instance) has to be answered at the terminal. Bumping all
of them together is what keeps the engines installable: their peer ranges are
rewritten to the runner's exact canary version, and `init` pins the engine
build it shipped with. The build has to run after versioning for that pin to
hold, and each build stamps `dist/.build.json` with its version; a
`prepublishOnly` hook in every package refuses to publish a `dist` whose stamp
does not match `package.json`, so a publish without the build step in front of
it fails instead of shipping the previous build. Nothing the scripts write is
committed.

## Stability policy

### What is covered

The following are the public contract. A change that breaks any of them is a
breaking change and follows the rules below:

- Public types exported from `e2e`, `e2e/engine`, `@e2e-dev/core`,
  `@e2e-dev/core/agent`, and `@e2e-dev/core/engine`, as emitted in `dist/index.d.ts`
  and `dist/engine/index.d.ts` of `e2e`, and `dist/core/*.d.ts` and
  `dist/engine/index.d.ts` of `@e2e-dev/core`. Removing an
  export, narrowing an accepted input, widening a returned type, or changing a
  fixture's runtime behavior all count.
- Config keys in `e2e.config.ts`, their types, and their defaults.
- CLI commands, flags, exit codes, and environment variables (`E2E_*`).
- Wire formats: the report, session, and agent protocol schemas in
  `packages/e2e/schema/`, and the replay cache layout under `.e2e/cache/`.
  Adding an optional field is compatible; renaming, removing, or changing the
  meaning of one is not.

Not covered: anything under `internal`, `@e2e-dev/core/lib/*` (the modules `e2e`
reaches at the exact `@e2e-dev/core` version it depends on), the testbed, the exact text of error
messages and reporter output (error *codes* are covered), and the agent's
prompts and tool descriptions.

### Breaking changes

- While the packages are `0.x`, breaking changes to a covered surface land in
  a minor release (semver treats `0.x` minors as breaking) and in a major
  release from `1.0` onward. The changeset body opens with `**Breaking:**`,
  names both the removed form and its replacement, and the PR title carries the `!`.
- When an old form is kept temporarily as deprecated, announce it in the
  changeset, mark it deprecated on its reference page, and print a one-line
  runtime warning naming the replacement on first use.
- Security fixes that require removing a vulnerable form may land in a patch
  release, noted in the advisory.

### Engine contract

`@e2e-dev/core/engine` (re-exported as `e2e/engine`) is what `@e2e-dev/web`,
`@e2e-dev/mobile`, `@e2e-dev/desktop`, and `@e2e-dev/electron` build against, and what a third-party
engine builds against too. A change to that contract bumps `@e2e-dev/core`,
`e2e`, and every engine together in one release, with a changeset for each,
so an engine and a runner from the same release always match. `e2e` and `@e2e-dev/core` are a changesets
`fixed` group: they always share a version, and `e2e` depends on that exact
`@e2e-dev/core`. Engines declare a peer range on `@e2e-dev/core` that points one way
only (engine to core, `>=x <1`), plus an optional one on `e2e` for the main
entry that adds the engine's fixture to `test`, and each integration (`@e2e-dev/kernel`, `@e2e-dev/notte`, `@e2e-dev/lightpanda`, `@e2e-dev/eas`, `@e2e-dev/smol`, `@e2e-dev/testmu`, `@e2e-dev/browserstack`, `@e2e-dev/e2b`, `@e2e-dev/revyl`) does
the same on the engines it plugs into; do not make it mutual or narrow it.

### Driver nightly compatibility

`nightly-agent-device.yml` runs daily at 08:17 UTC, after agent-device's
usual 01:30–07:30 UTC publishing window. A manual dispatch accepts an npm
tag or version, defaulting to `nightly`. It resolves the version once, then
uses temporary overrides and checks the installed dependency graphs. No
lockfile update is committed.

The run calls the existing spec, web benchmark, mobile benchmark, examples,
and agent workflows with that version. This includes `pnpm check`, unit and
integration tests across the Node matrix, Bun and fresh-install checks,
testbed, both mobile suites on Android and iOS, every example/platform,
and the live agent and dogfood suites. It inherits the existing model key.
Hand-run OAuth and cloud-provider live checks are not CI suites and remain
manual; they need provider accounts, stored logins, or provisioned devices.

The run summary records the version, workflow results, and failed jobs.
This compatibility run sends no Slack messages or PR comments. Normal
workflow triggers keep their existing reporting behavior.
