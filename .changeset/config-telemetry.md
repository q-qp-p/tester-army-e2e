---
'e2e': patch
---

`telemetry: false` in `e2e.config.ts` turns anonymous usage telemetry off for the project, on every machine and in CI, without `E2E_TELEMETRY_DISABLED` in each entry point. Every command that loads the config reads it, `run`, `explore`, and `mcp` among them, and `e2e telemetry` names it as the reason. It used to fail with `unknown config key "telemetry"`. The first-run telemetry notice now waits until the config has loaded with telemetry on, so a project that turned it off never prints it. `e2e telemetry --config <path>` exits 2 when that config is missing or does not load. [telemetry](https://e2e.com/docs/reference/config#telemetry)
