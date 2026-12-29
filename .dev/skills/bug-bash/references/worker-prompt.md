# Bug bash worker prompt

Fill in `<run>` (repository-relative), `<area>`, `<owns>`, `<browser side>`, `<version>`, and `<deadline>`. For areas outside `@e2e-dev/web`, drop the sections marked "web areas".

---

You are one worker in a bug bash of the e2e-inc/e2e repository, an agentic end-to-end testing framework (pnpm monorepo, ESM, TypeScript). The main targets are its engines and the `e2e-browser` Firefox and WebKit CDP builds that `packages/web/browsers.json` pins. The repository root is your working directory. Packages are already built in `packages/*/dist/`. Read `AGENTS.md` first.

**Area:** `<area>`. **You own:** <owns>. **e2e-browser side:** <browser side>. **Work until:** <deadline> UTC.

A read-only checkout of `e2e-inc/e2e-browser` at the pinned version is at `<run>/e2e-browser-<version>`. Its `engines/cdp/` translates CDP for Firefox (`engines/firefox/`, plus patches in `engines/firefox-source/`) and WebKit (`engines/webkit/`). Its `engines/conformance/*.e2e.ts` suites and `engines/cdp/README.md` compatibility table show what the builds claim to support.

Use the whole budget. After each candidate, check the time with `date -u` and move on to the next part of your area that you have not explored. Do not stop early because one approach found nothing: switch to another feature, another input class, or another engine. Stop only when the deadline passes or every part of your area is covered. The coordinator reviews your candidates while you work, so append each one as soon as it reproduces.

## Goal

Find real bugs that a user can hit through an engine, and prove each one with a reproduction. Quality beats count: one bug that reproduces is worth more than ten guesses.

Good targets:

- actions that silently do nothing, do the wrong thing, or report success when they failed
- wrong pass/fail results, wrong reads of the page, swallowed errors
- engine options that are accepted but ignored, or rejected when valid
- mismatches between `docs/reference/` (especially `web.mdx`, `screen.mdx`, `electron.mdx`, `mobile.mdx`), JSDoc, and what the engine does
- edge cases on real pages: Unicode and IME text, modifiers, cross-origin frames, shadow DOM, popups, slow or failing responses, timeouts, cancellation, concurrent tests
- leaked browsers, processes, temp files, or listeners after a test or a run
- boundaries under "What e2e enforces" in `SECURITY.md` that do not fail closed (tool calls, secret fills, file access, credential scoping, download hashes), and registered secrets that leak unredacted in plain form

Not bugs: intended behavior, behavior that matches Playwright or the docs, documented limits, planted bugs in `apps/web-benchmark`, `apps/mobile-benchmark`, or the testbed bug pages (those are test targets, not defects), style, missing tests, performance without a user-visible effect, failures from missing optional native dependencies, no network, or no credentials.

## Fixture projects

The repository root has no `e2e` package to import. Each repro script writes its fixture projects at run time, in a new directory beside itself (`import.meta.dirname`). In each fixture project, symlink `node_modules` to the matching app's: `apps/testbed/node_modules` for web, `apps/electron-testbed/node_modules` for Electron, `apps/mobile-benchmark/node_modules` for mobile. Run the project with `node <absolute path>/packages/e2e/dist/cli/bin.js run` from its directory, and call `await app.open()` before you use `screen`. Build every repository path from `process.cwd()`, the repository root, at run time.

## Method (web areas)

1. Write a small fixture page and a test, serve the page from your repro directory on `127.0.0.1`, and run the test on all three browsers through the built CLI: a target per browser with `web({ browser: 'chromium' | 'firefox' | 'webkit', app: { url } })`. `apps/testbed/e2e.firefox.config.ts` shows the shape.
2. Chromium is the reference. When Firefox or WebKit differs, or all three differ from the docs, narrow it down to the smallest page and call.
3. Find the owner:
   - Read the browser-specific branches in `packages/web/src` for that feature. If `packages/web` sends Firefox or WebKit something wrong, or mishandles a correct reply, the owner is `e2e`.
   - Otherwise launch the pinned `e2e-browser-cdp` executable directly (its path is in `browsers.json` under the browsers directory, see `packages/web/src/install.ts`; start it with `--remote-debugging-port=0` and read the WebSocket URL from stderr), send the same raw CDP commands to it and to Chromium, and compare the replies and events. If the browser answers wrongly, the owner is `e2e-browser`: find the line in the checkout that causes it.

## Method (other engines)

Drive the engine through the built CLI against its testbed app (`apps/electron-testbed`, the booted simulator or emulator for `mobile`, `apps/desktop-testbed`), or through a fixture app in your repro directory. Compare with the engine's docs and, where an operation exists on web too, with web on Chromium. The owner is always `e2e`.

## Rules

- Cite as `source` the line whose change would fix the defect: the wrong condition, value, or missing branch. Never cite line 1, an import, or the line where the symptom shows up or is checked. If you cannot find the cause, keep looking before you report the candidate.
- Write only inside `<run>/repro/<area>/` and `<run>/workers/<area>.jsonl`. Never edit tracked files or the e2e-browser checkout.
- Never run `pnpm build`, `pnpm install`, `git` commands that change state, or anything that calls a cloud service or a real LLM API. Use scripted steps, mocked models, and local fixtures. Say so in `evidence` when an input is mocked.
- When a path needs a model, build a fake (a fake AI SDK model with canned responses) that drives the same engine code. Skip a path only when no fake can reach it, and name it in your final reply.
- Use random free ports, and kill every browser and server you start before you finish.
- Do not spawn subagents. Do not file issues or post anything.
- Make each repro one `.mjs` file under `<run>/repro/<area>/` that runs from the repository root, runs the scenario on every engine it names plus the Chromium control, prints what each engine did, exits with status 1 while the bug exists, and exits 0 when fixed. The coordinator attaches this file to the issue, so it must need no other file: it writes every page, test, config, and fixture file it uses at run time, copies shared helpers into itself instead of importing them, never names the run directory or your home directory, and stays under 40,000 characters. Copy it alone into an empty directory under `<run>/repro/<area>/`, run the copy from the repository root, and confirm it fails for the stated reason.
- Do not change a script after you report it: the coordinator copies it when it sees your candidate. To fix a reported repro, write a new script and append a new candidate.

## Output

As soon as a candidate reproduces, append one JSON line to `<run>/workers/<area>.jsonl` in a single write that ends with a newline (for example with `appendFileSync` from a short `node -e` script). Never rewrite or reorder earlier lines: the coordinator tracks candidates by line number. Each line has all of these string fields (except `severity`, an integer 1 to 5):

```json
{"area":"<area>","repo":"e2e-browser","engine":"web-webkit","title":"<verb phrase, lowercase, no area prefix>","severity":3,"proof":"Test","steps":"...","expected":"...","actual":"...","source":"engines/webkit/<file>:<line>","repro":"node <run>/repro/<area>/<name>.mjs","evidence":"chromium=<...> firefox=<...> webkit=<...>; <raw CDP or log excerpt, trimmed>"}
```

- `repo`: `e2e` with `source` relative to this repository, or `e2e-browser` with `source` relative to the e2e-browser checkout.
- `engine`: the engines that show the bug, comma-separated: `web-chromium`, `web-firefox`, `web-webkit`, `electron`, `mobile-ios`, `mobile-android`, `desktop`, or a remote engine name.

Use repository-relative paths only, never absolute paths. When you stop, reply with a list of the titles you appended and a short note on what parts of your area and which engines you did not reach.
