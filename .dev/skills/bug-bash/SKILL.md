---
name: bug-bash
description: Run a local, time- or count-boxed bug bash on the e2e engines and the pinned e2e-browser Firefox and WebKit builds with parallel agents, admit only findings that a re-run repro confirms, attribute each one to e2e or e2e-browser, and export a local findings report. Use only when a human explicitly invokes $bug-bash or asks to run this workflow; editing or describing the skill does not start it.
disable-model-invocation: true
metadata:
  internal: true
---

# Bug bash

Find as many real, user-hittable engine bugs as the budget allows, with a reproduction for each one. The main targets are the engines (`@e2e-dev/web`, `@e2e-dev/electron`, `@e2e-dev/mobile`, and the others) and the [`e2e-browser`](https://github.com/e2e-inc/e2e-browser) Firefox and WebKit CDP builds that `packages/web/browsers.json` pins. Every finding names the repository that owns the defect: `e2e` or `e2e-browser`.

This version is **local only**: it writes a report under the run directory and never files issues, opens PRs, or posts anywhere. Hand the report to the human. Each finding in the report carries its full repro script, so a finding filed as an issue keeps a repro that runs without the run directory.

## 1. Budget and scope

- Default: stop at **50 verified findings or 1 hour**, whichever comes first, with **8 workers** on the default areas below. Explicit conditions replace both defaults. Limits apply to all workers combined.
- `$bug-bash 20 findings` -> `--count 20`. `$bug-bash input and network for 20m` -> `--scope input,network --duration 20m --workers 2`.
- Other measurable conditions go to `--until "<text>"`. The coordinator judges that text after each admission and stops with `finish --reason`.
- On resume, reuse the same run directory, check `status` and `pending`, and keep the original deadline.

## 2. Prepare

Run from the repository root on a clean, committed checkout (`accept` rejects findings if `HEAD` moves).

1. Run `pnpm install --frozen-lockfile && pnpm build`.
2. Check what this machine can run before you assign areas: the installed browsers under `E2E_BROWSERS_PATH` (default `~/Library/Caches/e2e/browsers` on macOS, `~/.cache/e2e/browsers` on Linux), a booted iOS Simulator or Android emulator for `mobile`, and `apps/electron-testbed` for `electron`. A web run downloads a missing pinned browser by itself, so run one small web test per browser now, so that no worker spends budget on the download.
3. `start` starts the clock, so run it only when you are ready to launch workers. Then clone the read-only `e2e-browser` checkout, where workers find the source of a browser defect and `accept` checks e2e-browser sources:

```sh
ledger=.dev/skills/bug-bash/scripts/ledger.mjs
run=$(node "$ledger" start --count 50 --duration 1h --workers 8)
node "$ledger" status "$run"     # prints the pinned e2e-browser versions as "browsers"
git clone --quiet --depth 1 --branch <pinned version> https://github.com/e2e-inc/e2e-browser "$run/e2e-browser-<pinned version>"
```

`start` prints the run directory relative to the repository root, under the gitignored `.bug-bash/`, which lint and dead-code checks skip. Workers must not run `pnpm build`, `pnpm install`, or anything that writes outside `$run`: they share one checkout.

## 3. Split the work

Split web by feature, not by browser: every web worker runs each scenario on **Chromium, Firefox, and WebKit** and compares them. Chromium serves real CDP and is the reference; a scenario that passes on Chromium and fails on Firefox or WebKit is a lead for e2e-browser or for a browser-specific branch in `packages/web`.

| Area slug | Owns | e2e-browser side |
|---|---|---|
| `input` | keyboard, mouse, wheel, touch, drag, `fill`, `select`, uploads, focus (`packages/web/src/chromium/cdp/`) | Firefox `engines/firefox/E2EInput.sys.mjs`, WebKit `engines/webkit/Input.m`, `engines/cdp` |
| `navigation` | `goto`, reload, history, frames and cross-origin frames, popups and tabs, dialogs, `beforeunload`, workers | Firefox `E2EChild`/`E2EDocument`, WebKit `Events.m`/`Host.m`, `engines/cdp` |
| `network` | routes, request tracking, cookies, storage state, downloads, WebSockets, `app.headers`, offline | Firefox `E2ENetwork`/`E2EStorage`/`E2EDownloads`/`E2EWebSockets`, WebKit `Network.m`/`Downloads.m` |
| `reading` | `packages/dom` in-page reading on each engine: locators, visibility, roles and names, shadow DOM, password masking, assertions | `engines/cdp/injected-*.ts`, Firefox `E2ESnapshot`, WebKit `Inspector.js`/`Mask.js` |
| `rendering` | screenshots, masks, viewport, device scale, emulation (locale, time zone, color scheme, reduced motion, media), video, clock, permissions | Firefox `E2EEmulation`, WebKit `Emulation.mm`, `engines/cdp` screencast |
| `lifecycle` | launch, close, crash and disconnect recovery, leaked processes, many workers at once, `storage.clear()` between tests, timeouts and cancellation through the engine host, install and SHA-256 verification, `e2e doctor` | `engines/cdp` launcher and native host |
| `electron` | `packages/electron` with `apps/electron-testbed` | none |
| `mobile` | `packages/mobile` and `packages/mobile-experimental` on the booted simulator or emulator, one worker per device | none |
| `desktop` (opt-in) | `packages/desktop` with `apps/desktop-testbed`; needs the native addon and accessibility permission | none |
| `remote` (opt-in) | `lightpanda`, `browser-run`, `kernel`, `notte`, `browserstack`, `testmu`, `e2b`, `limrun`, `revyl`, `argent-cloud`, `eas`, `moli`, `smol`; needs binaries, accounts, or network | none |
| `framework` (opt-in) | `packages/core`, the CLI, reporters, and the agent loop, outside any engine | none |

Drop an area the machine cannot run and list it as not covered. Add an opt-in area only when the human asks for it; never use real keys or paid accounts without the human's consent.

Fill in `<run>`, `<area>`, `<owns>`, `<browser side>`, `<version>`, and `<deadline>` in [references/worker-prompt.md](references/worker-prompt.md). **Launch the workers in the background** (subagents that return immediately), so that you can verify while they work. Run every worker on **Claude Sonnet 5.6** (`claude-sonnet-5-6`) at high effort unless the human names another model; select it explicitly, because subagents otherwise inherit the coordinator's model. If the harness has only blocking subagents, launch them all in one batch, verify after they return, and say so in the report. Workers never spawn subagents, edit tracked files, call cloud services, use real LLM API keys, or file issues.

## 4. Verify and admit as candidates arrive

Workers append candidates to `$run/workers/<area>.jsonl`. The deadline ends discovery, not verification: keep reviewing candidates that workers appended before it. Repeat until no candidate is pending and every worker has stopped, or until the count limit fires:

```sh
node "$ledger" pending "$run"
```

`pending` prints each candidate not yet reviewed, with a `ref` such as `input:3`, and the current `stop` value. A `sameSource` list names the accepted findings and other candidates that cite the same `repo` and `source`. `pending` also copies each candidate's repro script alone into an empty directory under `$run/verify/` and prints the command that runs the copy as `verify`. That copy is the script that the report attaches, and running it proves that it needs no other file. When a repro is malformed, longer than 40,000 characters, or names the run or home directory, `pending` prints `verifyError` instead. Workers report faster than one coordinator can re-run repros one by one, so start the `verify` commands of all pending candidates at once, each in its own background shell, and review each one as its run ends. Run them one at a time when they share one simulator, emulator, or desktop session. For each candidate:

1. Read the result of its `verify` run. It must still show the `actual` behavior on the engines it lists. For a browser difference, it must also show the Chromium control behaving as expected. A copy that fails because it needs a file beside the original is not a reproduction: reject the candidate, and tell the worker, if it still runs, to append a corrected candidate.
2. Check the owner. `e2e-browser` needs evidence below `packages/web`: a raw CDP exchange against the `e2e-browser-cdp` executable that differs from Chromium's, or a cited line in the e2e-browser checkout that causes it. Otherwise the owner is `e2e`, including browser-specific branches in `packages/web` that handle Firefox or WebKit wrongly.
3. Read the cited `source` line and the owning docs or tests. It must be the line whose change would fix the defect. If it only shows the symptom, find the cause and correct `source`, or reject the candidate when you cannot. Reject intended behavior, behavior that matches Playwright or the docs, documented limits (for example the WebKit time zone note in `docs/reference/web.mdx`), planted bugs in benchmark or testbed apps, missing optional dependencies, sandbox or network failures, and code-only speculation.
4. Check it against the accepted findings, starting with its `sameSource` entries: a second symptom of one cause is a duplicate, even when another area found it. Set the severity yourself: 1 (cosmetic) to 5 (data loss, wrong pass/fail result, security invariant broken).
5. Admit it, or reject it with the reason:

```sh
node "$ledger" accept "$run" "$run/reviewed.jsonl"
node "$ledger" reject "$run" --ref input:3 --ref network:1 --reason "matches Playwright keyboard behavior"
```

Overwrite `reviewed.jsonl` before each `accept` with only the rows you just confirmed, one line of English JSON each, with the `ref` kept (`accept` refuses a ref it has already reviewed):

```json
{"ref":"input:1","area":"input","repo":"e2e-browser","engine":"web-webkit","title":"drop the second click of a dblclick on WebKit","severity":4,"proof":"Test","steps":"Double-click a button that counts dblclick events.","expected":"One dblclick event, as on Chromium.","actual":"Zero dblclick events on WebKit; Chromium and Firefox report one.","source":"engines/webkit/Input.m:212","repro":"node .bug-bash/bug-bash-20261228-abc/repro/input/dblclick.mjs","evidence":"chromium=1 firefox=1 webkit=0; raw CDP Input.dispatchMouseEvent clickCount=2 also gives 0"}
```

- `repo`: `e2e` (source is a tracked file in this repository) or `e2e-browser` (source is a tracked file in `$run/e2e-browser-<version>`).
- `engine`: the engines that show the bug, comma-separated: `web-chromium`, `web-firefox`, `web-webkit`, `electron`, `mobile-ios`, `mobile-android`, `desktop`, or a remote engine name.
- `proof`: `Test` (a script against built `dist/` or raw CDP) or `CLI` (the built `e2e` binary).

`accept` stores the staged copy of each repro script with the finding. The ledger rejects missing fields, sources that are not committed, bad lines, line 1, an e2e-browser checkout at the wrong tag, a repro that is not `node <run>/repro/<area>/<name>.mjs`, private paths, and credentials in the other fields. It records a repeated title within a repository and area as a duplicate. When no candidate is pending, wait for a worker to report or finish. When the deadline passes, stop the workers and finish reviewing what they appended. When the count limit fires, stop the workers; `accept` admits nothing more.

## 5. Finish

```sh
node "$ledger" finish "$run"                     # after a limit fires
node "$ledger" finish "$run" --reason "<why>"    # custom condition or early stop
```

This freezes the register and writes `findings.md` (accepted findings, each with its repro script inline, then rejected candidates with reasons, then unreviewed ones), `findings.csv`, and `findings.jsonl` (with the script in `script`) in `$run`. A human who files a finding as an issue can copy its section of `findings.md`, so that the issue carries the repro. Report the e2e revision and the e2e-browser version, the areas and engines covered and not covered, the stop reason, the accepted counts per repository, the rejected count, a severity-sorted list of titles, and the path of `findings.md`. Leave the run directory in place.
