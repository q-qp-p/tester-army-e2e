---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** Every target needs an engine and gets its platform from that engine. A target without `engine` or with a `platform` key fails with `INVALID_CONFIG`. Move the label to the engine, or drop it if the engine already declares it. An API-only project now runs its tests on a target with a `defineEngine({ name: 'empty', version: '1.0.0', spiVersion: 1, platform: 'none' })` engine that drives nothing, as [API testing](https://e2e.com/docs/api-testing#without-a-browser) shows. `Engine.platform`, `EngineHandle.platform`, and `EngineManifest.platform` are required. If an engine omits `platform`, `defineEngine()` and `connectEngine()` reject it with `INVALID_CONFIG` and name the engine. `engine-manifest-v1.schema.json` lists `platform` in `required`. `e2e doctor --json` always names each target's engine, and `doctor-v1.schema.json` requires `engine` on each target. `e2e init` no longer offers `--engine none`. `e2e mcp` from an earlier release can no longer attach to a test that `e2e run` holds at `screen.pause()` or `--step`, or the reverse. Run the same e2e version for both.
