---
'@e2e-dev/mobile': minor
---

**Breaking:** Remove `'managed'` from `DeviceClientConfig.daemonLifecycle` (`'attach'` only) and refuse non-loopback plain-http `daemon.baseUrl` leases after upgrading `agent-device` to 0.22.19.

Custom `DeviceProvider` implementations whose lease omits `daemon` (attaching to a local daemon at `client.stateDir` or the default state directory) must now install `agent-device` (matching the engine's `0.22.19`) and start that daemon before `acquire` returns; `agentDeviceLeases()` from `@e2e-dev/mobile/lease` already does, and the engine starts the default local daemon automatically for local device pools.

#### Migration

```diff
+ import { ensureDaemon } from 'agent-device';
+
+ await ensureDaemon({ stateDir });
- return { id, client: { stateDir, daemonLifecycle: 'managed' } };
+ return { id, client: { stateDir } };
```

Remote `daemon.baseUrl` endpoints must use `https://` or loopback `http://` (use an SSH tunnel or Tailscale Serve, or set `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` to override). See [Hosted devices](https://e2e.com/docs/mobile#hosted-devices).

On an iOS simulator, `agent-device` now sends taps as native touchscreen events. If the touchscreen service is unavailable, taps fail with `UNSUPPORTED_CAPABILITY` and a hint to restart it. On iOS, `context.alert` now picks the button by its English label, so an alert in another language can fail where it used to tap the localized button.
