<a href="https://e2e.com?utm_source=e2e&utm_medium=github&utm_campaign=readme_banner"><img src="./.github/assets/readme-banner.png" alt="e2e, the agentic testing framework" width="100%" /></a>

<p align="center">
  <a href="https://www.npmjs.com/package/e2e"><img alt="npm version" src="https://img.shields.io/npm/v/e2e.svg?style=for-the-badge&labelColor=000000" /></a>
  <a href="https://www.npmjs.com/package/e2e"><img alt="npm monthly downloads" src="https://img.shields.io/npm/dm/e2e.svg?style=for-the-badge&labelColor=000000" /></a>
  <a href="./LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-green.svg?style=for-the-badge&labelColor=000000" /></a>
  <a href="https://www.skills.sh/e2e-inc/e2e"><img alt="skills.sh installs" src="https://www.skills.sh/b/e2e-inc/e2e?style=for-the-badge&labelColor=000000" /></a>
  <a href="https://e2e.com/discord"><img alt="Join the community on Discord" src="https://img.shields.io/badge/Join%20the%20community-5865F2.svg?style=for-the-badge&logo=discord&logoColor=white&labelColor=000000" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/274762" target="_blank"><img src="https://trendshift.io/api/badge/repositories/274762" alt="e2e-inc/e2e | Trendshift" width="250" height="55" /></a>
</p>

# e2e

[e2e](https://e2e.com?utm_source=e2e&utm_medium=github&utm_campaign=readme_intro) is an end-to-end testing framework for web, mobile, Electron, and desktop apps, plus HTTP APIs. Describe a goal in natural language and an agent drives the app to reach it. Check the result with locators and assertions in the same test.

```ts
// tests/checkout.e2e.ts
import { test, expect } from 'e2e';

test('a member upgrades to Pro', async ({ agent, screen }) => {
  await screen.navigate('/settings/billing');

  await agent.act('upgrade the workspace to the Pro plan');
  await agent.assert('the invoice preview shows a prorated amount');

  await expect(screen.getByRole('status')).toContainText('Pro');
});
```

You can use Claude Code, Codex, GitHub Copilot or another subscription
without a separate API key. Local models and API keys work too.

When a coding agent sets up or migrates tests, it should keep your chosen
or configured provider. If you haven't picked one, it should ask which
login to use and wait for your answer before writing config or tests.
Ask explicitly for locators only to skip agent setup.

## A release gate in CI

A suite that gates a release must give the same result every time it runs
on a commit. e2e can run that suite with no model call:

- Your coding agent writes tests with exact locators and assertions. They
  need no model and no key. On the web, they drive browsers directly over CDP.
- A passing `agent.act` step with valid replay checks saves its actions and
  checks as reviewable YAML files in `.e2e/cache/`. Commit the recordings and
  CI replays them with no model call. With `npx e2e run --strict-cache`,
  `agent.act` never calls a model: a step with no recording, an incomplete one,
  or one that no longer matches the app fails.
- `expect(locator)` calls no model. With the built-in agent, `agent.assert`
  can reuse recorded checks when the screen hasn't changed, and calls the
  model on misses. `agent.waitFor` and `agent.extract` always call the model.

See [Caching](https://e2e.com/docs/cache) for what replays and when.

## Quick start

```bash
npx e2e init
```

`init` asks for your engines (web, mobile, Electron, or desktop) and a
subscription or model provider, writes a config, typed fixtures, and an example
test, and offers to set up your coding agent and CI. The
[quickstart](https://e2e.com/docs/quickstart) covers the rest.

To explore an app toward a goal without writing a test file first, run
`npx e2e explore` (see [Explore and bug bashes](https://e2e.com/docs/explore)).

To see a finished setup in your stack, open
[`examples/`](https://github.com/e2e-inc/e2e/tree/main/examples):
Vite, Next.js, Astro, Angular, Expo, SwiftUI, Jetpack Compose, Kotlin Multiplatform,
Flutter, .NET MAUI, and Electron, each a standalone project with a passing suite.
Start from one with `npx e2e init my-app --example`, or browse community
examples at [e2e.com/examples](https://e2e.com/examples).

## MCP server

`npx e2e mcp` is a [Model Context Protocol](https://modelcontextprotocol.io)
server over stdio. It gives a coding agent such as Claude Code, Codex, or
Cursor a live session on your app, on web, iOS, Android, Electron, or desktop:
the agent sees the screen, acts on it, gets back the test line that repeats
each action, and can run a test and stop where it fails. The server needs no
model.

```json
{
  "mcpServers": {
    "e2e": { "command": "npx", "args": ["e2e", "mcp"] }
  }
}
```

Prefer a CLI without MCP? [`npx e2e session`](https://e2e.com/docs/reference/cli#e2e-session)
drives the same live sessions from the terminal. Claude Code, Codex, Cursor,
GitHub Copilot, and Devin can also install the skills and MCP server as a
[plugin](./plugins/e2e/README.md).

See the [MCP server docs](https://e2e.com/docs/coding-agents#let-the-agent-use-the-app) for setup and
every tool.

## Packages

### Core

| Package | What it does |
| --- | --- |
| [`e2e`](https://www.npmjs.com/package/e2e) | The SDK, runner, and CLI. |
| [`@e2e-dev/core`](https://e2e.com/docs/core) | Drives a browser, a mobile device, or a desktop app from your own program, with an optional agent and no test runner. `e2e` is built on it. |
| [`@e2e-dev/web`](https://www.npmjs.com/package/@e2e-dev/web) | Drives Chromium, Firefox, and WebKit directly over CDP without Playwright. |
| [`@e2e-dev/mobile`](https://www.npmjs.com/package/@e2e-dev/mobile) | iOS and Android engine: simulators, emulators, and connected phones through agent-device. |
| [`@e2e-dev/mobile-experimental`](./packages/mobile-experimental/README.md) | Mobile engine, experimental: iOS simulators, Android emulators, and connected phones through a Rust driver loaded in process, with no daemon. |
| [`@e2e-dev/desktop`](https://www.npmjs.com/package/@e2e-dev/desktop) | Desktop engine, experimental: native apps on macOS and Windows through its own Rust accessibility driver. |
| [`@e2e-dev/electron`](https://e2e.com/docs/electron) | Electron engine, experimental: launches an Electron app and drives its windows over CDP. |
| [`@e2e-dev/decision`](https://e2e.com/docs/decision-models) | Decision-model executors for bounded semantic actions and assertions, and `decisionFilter()`, which leaves out the tests a pull request is unlikely to affect. |
| [`@e2e-dev/acp`](https://e2e.com/docs/subscriptions#use-your-coding-agent) | Runs agent steps and `e2e explore` on your own coding agent (Claude Code, Codex, Devin, Antigravity, or another ACP agent) over the Agent Client Protocol. |

The web engine downloads Chromium from Chrome for Testing and standalone
Firefox and WebKit builds from `downloads.e2e.com`. See the
[web guide](https://e2e.com/docs/web) for supported platforms.

### Integrations

| Package | What it does |
| --- | --- |
| [`@e2e-dev/browser-run`](https://www.npmjs.com/package/@e2e-dev/browser-run) | Cloudflare Browser Run hosted Chromium for the web engine. |
| [`@e2e-dev/kernel`](https://www.npmjs.com/package/@e2e-dev/kernel) | Kernel hosted browsers for the web engine. |
| [`@e2e-dev/notte`](https://www.npmjs.com/package/@e2e-dev/notte) | Notte cloud browsers for the web engine, one session per test attempt. |
| [`@e2e-dev/lightpanda`](https://www.npmjs.com/package/@e2e-dev/lightpanda) | Lightpanda, the open-source headless browser, started per worker slot for the web engine. |
| [`@e2e-dev/moli`](https://www.npmjs.com/package/@e2e-dev/moli) | Local Moli browsers with on-demand layout and screenshots, started per worker slot for the web engine. |
| [`@e2e-dev/smol`](https://www.npmjs.com/package/@e2e-dev/smol) | smol machines browsers for the web engine: by default, each attempt branches a warm Chromium microVM. |
| [`@e2e-dev/testmu`](https://www.npmjs.com/package/@e2e-dev/testmu) | TestMu AI (formerly LambdaTest) hosted Android emulators, iOS simulators, and real devices for the mobile engine, and hosted Chrome and Edge for the web engine. |
| [`@e2e-dev/e2b`](https://www.npmjs.com/package/@e2e-dev/e2b) | E2B sandboxes: Android 16 for the mobile engine, and Chromium for the web engine. |
| [`@e2e-dev/browserstack`](https://www.npmjs.com/package/@e2e-dev/browserstack) | BrowserStack App Automate real Android and iOS devices for the mobile engine. |
| [`@e2e-dev/limrun`](https://www.npmjs.com/package/@e2e-dev/limrun) | Limrun hosted iOS simulators and Android emulators for the mobile engine. |
| [`@e2e-dev/argent-cloud`](https://www.npmjs.com/package/@e2e-dev/argent-cloud) | Argent Cloud hosted iOS simulators and Android emulators for the mobile engine. |
| [`@e2e-dev/revyl`](https://www.npmjs.com/package/@e2e-dev/revyl) | Revyl hosted iOS simulators and Android emulators for the mobile engine, and Chrome for the web engine. |
| [`@e2e-dev/eas`](https://www.npmjs.com/package/@e2e-dev/eas) | Expo Simulators hosted iOS simulators and Android emulators for the mobile engine. |
| [`@e2e-dev/github`](https://www.npmjs.com/package/@e2e-dev/github) | Reporter that posts results as a pull request comment. |
| [`@e2e-dev/html-reporter`](https://www.npmjs.com/package/@e2e-dev/html-reporter) | Reporter that writes the run as one HTML page, with steps, screenshots, and video. |
| [`@e2e-dev/otel`](https://e2e.com/docs/reference/cli#output) | Records AI calls from `e2e run --ai-trace` as OpenTelemetry OTLP JSON traces. |

### Community

See [Community packages](https://e2e.com/docs/community-packages) for third-party integrations and how to add yours.

## Documentation

[e2e.com/docs](https://e2e.com/docs). The `e2e` package ships
every page, so coding agents can read them offline in `node_modules/e2e/docs`.

## Join us

Join us in changing how software gets tested.
[We are hiring.](https://e2e.com/careers?utm_source=e2e&utm_medium=github&utm_campaign=readme_hiring)

Questions? Ask on [Discord](https://e2e.com/discord). Issues are for bugs
and feature requests.

Want to hack on e2e? See [Contributing](./CONTRIBUTING.md). Open a pull request
directly for bug fixes, docs, and performance improvements; open an issue first
for new features or public API changes.

## Security

Please don't open public issues for security vulnerabilities. Follow
[SECURITY.md](./SECURITY.md) and report them to
[security@e2e.com](mailto:security@e2e.com).

## Telemetry

The CLI sends anonymous usage data, such as which commands and engines run and
where runs fail, but no test content, app content, or credentials. Opt out with
`npx e2e telemetry disable`, `E2E_TELEMETRY_DISABLED=1`, or `DO_NOT_TRACK=1`.
`telemetry: false` in `e2e.config.ts` covers commands that load the config.
[Telemetry](https://e2e.com/docs/telemetry) lists every field.

## Status

> [!NOTE]
> e2e is in active development on the way to 1.0. APIs and config can still
> change between minor releases.
