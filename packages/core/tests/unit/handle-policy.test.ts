import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runLimits } from '../../src/config/agent.ts';
import { resolveAgents, resolveSecrets } from '../../src/config/resolve.ts';
import { startHost } from '../../src/run/standalone.ts';
import { launch, prepare } from '../../src/core/launch.ts';
import { type Engine, type EngineExtension, type EngineSessionHandle, type EngineSnapshot } from '../../src/engine/index.ts';
import { replayIdentity } from '../../src/run/sessions.ts';

const signal = new AbortController().signal;
const dispose = async () => undefined;
const fileApp = pathToFileURL(path.join(tmpdir(), 'site', 'index.html')).href;
const snapshot: EngineSnapshot = {
  root: { ref: { id: 'root', revision: '1' }, role: 'heading', name: 'Account' },
  viewport: { width: 320, height: 640 },
};

function engine(handle: EngineSessionHandle): Engine {
  return {
    name: 'example', version: '1', platform: 'test', appIdentity: () => 'example',
    start: async () => ({ launch: async () => handle, dispose }),
  };
}

describe('handle metadata', () => {
  it.each(['ftp://shop.test', 'https://user:pass@shop.test', 'https://shop.test/?x', 'https://shop.test/#x'])('refuses %s and closes the handle', async (baseUrl) => {
    const close = vi.fn(dispose);
    await expect(launch(engine({ baseUrl, dispose: close }))).rejects.toMatchObject({ code: 'INVALID_APP_URL' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('gives an agent the screen and pixels of a file app', async () => {
    const observe = vi.fn<NonNullable<EngineSessionHandle['observe']>>(async () => ({ ...snapshot, location: fileApp }));
    const handle = { baseUrl: fileApp, observe, dispose };
    let seen: string | undefined;
    await using context = await launch(engine(handle), {
      agents: { default: { executor: { name: 'reader', runStep: async (step) => {
        seen = (await step.observe({ pixels: true })).text;
        return { status: 'passed', summary: 'read' };
      } } } },
    });
    await context.agent.act('Read this screen');
    expect(seen).toContain('Account');
    expect(observe.mock.calls.some(([request]) => request.pixels === true)).toBe(true);
  });

  it('redacts engine credentials before a prepared runtime can fail during provisioning', async () => {
    const value = 'synthetic-transport-key';
    const driver: Engine = {
      ...engine({ dispose }),
      redactions: () => [{ name: 'transport', values: [value] }],
      provision: async () => { throw new Error(`cannot connect with ${value}`); },
    };
    await using prepared = prepare(driver);
    await expect(launch(prepared)).rejects.toThrow(/cannot connect with <secret:transport>/);
  });

  it('validates client overrides before startup and on subsequent launches', async () => {
    const validateOverrides = vi.fn(() => undefined);
    const driver: Engine<unknown, string, EngineExtension, { size: number }> = { ...engine({ dispose }), validateOverrides };
    await using prepared = prepare(driver);
    await using first = await launch(prepared, { overrides: { size: 1 } });
    await using second = await launch(prepared, { overrides: { size: 2 } });
    expect(first).not.toBe(second);
    expect(validateOverrides.mock.calls).toEqual([[{ size: 1 }], [{ size: 2 }]]);
  });

  it('rejects an async validateOverrides hook synchronously', async () => {
    const driver: Engine<unknown, string, EngineExtension, { size: number }> = {
      ...engine({ dispose }),
      validateOverrides: (async () => { throw new Error('late rejection'); }) as unknown as (overrides: { size: number }) => void,
    };
    await expect(launch(driver, { overrides: { size: 1 } })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('validateOverrides() must be synchronous'),
    });
  });
});

describe('storage and replay identity', () => {
  const set = vi.fn(dispose);
  const app = (appIdentity: string) => ({
    ...engine({ dispose, storage: { get: async () => ({ data: new Blob(['data']) }), set } }), appIdentity: () => appIdentity,
  });

  it("binds blobs and replays to the engine's app identity", async () => {
    set.mockClear();
    await using source = await launch(app('shop'));
    const storage = await source.storage.get();
    await expect(launch(app('admin'), { storage })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    await using other = await launch(app('admin'));
    await expect(other.storage.set(storage)).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    expect(set).not.toHaveBeenCalled();
    await using restored = await launch(app('shop'), { storage });
    expect(await restored.storage.get()).toBeInstanceOf(Blob);
    expect(set).toHaveBeenCalledOnce();
    const target = { name: 'test', platform: 'test', engine: app('shop'), environment: 'test' } as const;
    expect(replayIdentity({ ...target, appIdentity: 'shop' })).not.toEqual(replayIdentity({ ...target, appIdentity: 'admin' }));
  });

  it('shares explicit identities only within the same environment', async () => {
    const appIdentity = 'shop';
    await using source = await launch(app('preview-1'), { appIdentity });
    const storage = await source.storage.get();
    await using restored = await launch(app('preview-2'), { appIdentity, storage });
    expect(await restored.storage.get()).toBeInstanceOf(Blob);
    await expect(launch(app('preview-2'), { appIdentity, storage, environment: 'production' })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
  });
});

it('exposes service values only when starting the runtime', async () => {
  expect.assertions(2);
  const services = { frontend: { url: 'http://localhost:3000' } };
  const driver: Engine = {
    ...engine({ dispose }), service: 'frontend',
    provision: async (options) => {
      expect(options).not.toHaveProperty('services');
      return {};
    },
    start: async ({ services: values }) => {
      expect(values).toEqual(services);
      return { launch: async () => ({ dispose }), dispose };
    },
  };
  const agents = resolveAgents(undefined, undefined);
  const host = await startHost({
    services, signal, headed: false,
    target: { name: 'test', platform: 'test', appIdentity: 'example', environment: 'test', engine: driver },
    config: {
      ...resolveSecrets({}, {}), ...agents, limits: runLimits(agents.agents.values()),
      projectRoot: tmpdir(), ci: false, cache: { mode: 'off', dir: tmpdir(), store: undefined, strict: false },
      timeout: 1_000, cleanupTimeout: 1_000, launchTimeout: 1_000, actionTimeout: 1_000, assertionTimeout: 1_000,
    },
  });
  await host.close();
});
