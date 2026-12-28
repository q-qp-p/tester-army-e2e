import path from 'node:path';
import { decodeSync } from '@swc/anyfiles-image';
import { EngineError, type EngineCall, type EngineEvent, type EngineStepFactory, type EngineStepOptions, type EngineRuntime, type Screen } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineDesktop, desktop } from '../../src/engine.ts';
import type { DesktopExtension, DesktopMouse } from '../../src/fixtures.ts';
import { resolveOptions, type DesktopAppOptions } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { alive, fakeDriver, killSpawned, snapshotAnswer, type Answer, type FakeDriver } from '../helpers/fake-driver.ts';
import { gone } from '../helpers/surface.ts';

const signal = new AbortController().signal;
const runtimes: EngineRuntime<DesktopExtension>[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose({ signal }).catch(() => undefined);
  killSpawned();
});

const call = (extra: Partial<EngineCall> = {}): EngineCall => ({ signal, timeoutMs: 10_000, origin: 'test', ...extra });

const steps: EngineStepFactory = <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (step: EngineCall, ...args: Args) => Promise<Result>) =>
  async (...args: Args): Promise<Result> => {
    return await run(call(), ...args);
  };

async function started(fake: FakeDriver = fakeDriver({ snapshot: [snapshotAnswer('macos/sign-in-form')] }), options: Parameters<typeof resolveOptions>[0] = {}) {
  const engine = defineDesktop(resolveOptions({ settle: false, ...options }), 'macos', () => fake, { bundleId: 'dev.e2e.spike.form' });
  const notices: string[] = [];
  const runtime = await engine.start!({ projectRoot: process.cwd(), headed: false, signal, onEvent: (event) => notices.push(event.message) });
  runtimes.push(runtime);
  return { engine, runtime, fake, notices };
}

describe('desktop()', () => {
  it('identifies an app by its bundle id, else by its path relative to the project', () => {
    const identity = (app: DesktopAppOptions, projectRoot: string) => desktop({ app }).appIdentity({ projectRoot });
    const first = path.resolve('/runner-a/repo');
    const second = path.resolve('/runner-b/checkout');
    for (const appPath of ['./build/../Example.app', path.join(first, 'Example.app')]) expect(identity({ appPath }, first)).toBe('Example.app');
    expect(identity({ appPath: path.join(second, 'Example.app') }, second)).toBe('Example.app');
    expect(identity({ appPath: '\\\\buildhost\\share\\App.exe' }, first)).toBe('//buildhost/share/App.exe');
    expect(identity({ appPath: '\\buildhost\\share\\App.exe' }, first)).toBe('/buildhost/share/App.exe');
    expect(identity({ appPath: 'Example.app', bundleId: 'com.example.app' }, first)).toBe('com.example.app');
  });

  it('offers keys without physicalInput, and the pointer-only actions with physicalInput alone', async () => {
    const plainRuntime = (await started()).runtime;
    const plain = await plainRuntime.launch({ signal });
    expect(plain.actions?.kinds).not.toContain('doubleTap');
    expect(plain.actions?.kinds).not.toContain('hover');
    expect(plain.actions?.kinds).toContain('press');
    expect(plain.keyboard).toBeDefined();
    expect(plain.pointerActions).toBeUndefined();
    expect(plain.performAt).toBeUndefined();
    await plain.dispose({ signal });
    const physicalRuntime = (await started(undefined, { physicalInput: true })).runtime;
    const physical = await physicalRuntime.launch({ signal });
    expect(physical.actions?.kinds).toEqual(expect.arrayContaining(['doubleTap', 'hover', 'press']));
    expect(physical.pointerActions?.kinds).toEqual(expect.arrayContaining(['tap', 'doubleTap', 'secondaryTap', 'hover']));
    expect(physical.keyboard).toBeDefined();
    await physical.dispose({ signal });
  });

  it('refuses options it does not take', () => {
    expect(() => resolveOptions({ settle: 1.5 })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ binary: '/usr/local/bin/agent-desktop' } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ snapshot: 'all' as never })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ bogus: 1 } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions({ attach: 'yes' as unknown as boolean })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(resolveOptions({ settle: false })).toMatchObject({ settleMs: 0, physicalInput: false, interactiveOnly: false, attach: false });
    expect(resolveOptions({ attach: true })).toMatchObject({ attach: true });
    expect(resolveOptions({})).toMatchObject({ maxDepth: 24 });
    expect(resolveOptions({ maxDepth: 50 })).toMatchObject({ maxDepth: 50 });
    for (const maxDepth of [0, 51, 2.5]) expect(() => resolveOptions({ maxDepth })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => resolveOptions(null as unknown as undefined)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('refuses apps it cannot launch at factory time', () => {
    const check = (app: object) => () => desktop({ app: app as never });
    expect(check({ url: 'http://localhost:3000' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ url: 'file:///tmp/index.html' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({})).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 42 })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', permissions: { camera: 'grant' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: { '-e2e': true } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: ['--profile', 'test'] })).not.toThrow();
    expect(check({ appPath: 'build/App.zip' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ appPath: 'build/App.app' })).not.toThrow();
    expect(check({ appPath: 'build\\App.exe' })).not.toThrow();
    expect(check({ appPath: 'build/APP.EXE' })).not.toThrow();
    expect(check({ appPath: 'build/App.exe.zip' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', bundleID: 'com.example.app' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/unknown key "bundleID"/) }));
    expect(check({ bundleId: 'com.example.app', linkBase: 'example://' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/opens no links/) }));
    expect(check({ bundleId: 'com.example.app', launchArguments: 'yes' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(check({ bundleId: 'com.example.app', launchArguments: ['--profile', 'test'], identity: 'mac-app', environment: 'test' })).toThrow('app.identity belongs on the target: { engine: desktop({ app }), appIdentity }');
  });

  it('labels its platform with the OS the config loads on', async () => {
    await onPlatform('darwin', async () => expect(desktop({ app: { bundleId: 'Example' } }).platform).toBe('macos'));
    await onPlatform('win32', async () => expect(desktop({ app: { bundleId: 'Example' } }).platform).toBe('windows'));
  });

  it("gives the app's quit the budget core gave the runtime's dispose", async () => {
    const { runtime } = await started();
    const dispose = vi.spyOn(DesktopSurface.prototype, 'dispose');
    try {
      await runtime.dispose({ signal, timeoutMs: 1_234 });
      expect(dispose).toHaveBeenCalledWith(signal, 1_234);
    } finally {
      dispose.mockRestore();
    }
  });

  it('refuses an open once its dispose began, so no context drives the app it quits', async () => {
    const { runtime } = await started();
    const disposing = runtime.dispose({ signal });
    await expect(runtime.launch({ signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await disposing;
  });

  it('limits the target to one runtime, reserves the desktop, and checks the driver', async () => {
    let loads = 0;
    const engine = defineDesktop(resolveOptions({}), 'macos', () => {
      loads += 1;
      return fakeDriver();
    }, { bundleId: 'com.example.app' });
    const scope = {
      runId: 'run', targetName: 'mac',
      projectRoot: process.cwd(), headed: false, signal, onEvent: () => undefined,
    };
    await expect(engine.provision?.({ ...scope, demand: 4 })).resolves.toEqual({ limit: 1, reservedResources: ['desktop'] });
    expect(loads).toBe(1);
  });

  it.each(['linux', 'freebsd'] as const)('loads on %s, and reports a target there as unsupported before it starts', async (platform) => {
    await onPlatform(platform, async () => {
      const engine = desktop({ app: { bundleId: 'Example' } });
      const unsupported = { code: 'UNSUPPORTED_CAPABILITY', message: `desktop() is not supported on ${platform}: it drives macOS and Windows apps only` };
      await expect(Promise.resolve().then(() => engine.provision?.({} as never))).rejects.toMatchObject(unsupported);
      await expect(Promise.resolve().then(() => engine.start!({} as never))).rejects.toMatchObject(unsupported);
      await expect(engine.doctor?.({} as never)).resolves.toEqual([{ id: 'platform', status: 'fail', message: unsupported.message }]);
    });
  });
});

describe('desktop(): runtime and handles', () => {
  it('starts a runtime, says which driver it runs, and opens one handle at a time', async () => {
    const { runtime, notices } = await started();
    expect(notices).toEqual(['desktop driver 0.0.0-test on macOS']);
    const first = await runtime.launch({ signal });
    await expect(first.info?.(call())).resolves.toEqual({ platform: 'macos', 'desktop-driver': '0.0.0-test' });
    await expect(runtime.launch({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/one context at a time/) });
    await first.dispose({ signal });
    await expect(first.info?.(call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(first.openApp?.({ restart: true }, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const second = await runtime.launch({ signal });
    await second.dispose({ signal });
  });

  it.each(['restores the clipboard', 'quits its app'] as const)("keeps the screen taken while a closing context still %s, so its close never quits the next one's app", async (step) => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const fake = fakeDriver({
      snapshot: [snapshotAnswer('macos/sign-in-form')],
      ...(step === 'restores the clipboard' ? { releaseClipboard: [{ ok: true, data: { restored: false }, until: held }] } : {}),
    });
    const { runtime } = await started(fake);
    const first = await runtime.launch({ signal });
    await first.openApp?.({ restart: true }, call());
    const firstApp = fake.pid;
    if (step === 'quits its app') {
      const lookUp = fake.processesCarrying.bind(fake);
      vi.spyOn(fake, 'processesCarrying').mockImplementationOnce(async (token) => {
        await held;
        return lookUp(token);
      });
    }
    const closing = first.dispose({ signal });
    try {
      await vi.waitFor(() => expect(step === 'restores the clipboard' ? fake.of('releaseClipboard') : vi.mocked(fake.processesCarrying).mock.calls).toHaveLength(1));
      await expect(runtime.launch({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/still closing/) });
      void first.dispose({ signal });
      await expect(runtime.launch({ signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(alive(firstApp)).toBe(true);
      expect(fake.of('launch')).toHaveLength(1);
    } finally {
      finish();
    }
    await closing;
    expect(fake.of('releaseClipboard')).toHaveLength(1);
    expect(await gone(firstApp)).toBe(true);
    const second = await runtime.launch({ signal });
    await second.openApp?.({ restart: true }, call());
    expect(alive(fake.pid)).toBe(true);
    await second.dispose({ signal });
  });

  it('frees the screen for the next context when a close fails', async () => {
    const { runtime, fake } = await started();
    const first = await runtime.launch({ signal });
    await first.openApp?.({ restart: true }, call());
    fake.lookupFails = true;
    await expect(first.dispose({ signal })).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    fake.lookupFails = false;
    const second = await runtime.launch({ signal });
    await second.dispose({ signal });
    expect(await gone(fake.pid)).toBe(true);
  });

  it('refuses an open whose signal already aborted, and leaves the runtime free for the next one', async () => {
    const { runtime } = await started();
    await expect(runtime.launch({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED', retryable: false });
    const handle = await runtime.launch({ signal });
    await handle.dispose({ signal });
  });

  it('attaches to a running copy on macOS in any session, and refuses attach on Windows', async () => {
    await expect(started(undefined, { attach: true })).resolves.toBeDefined();
    const windows = defineDesktop(resolveOptions({ attach: true }), 'windows', () => fakeDriver(), { bundleId: 'notepad' });
    await expect(windows.start!({ projectRoot: process.cwd(), headed: false, signal, onEvent: () => undefined })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringMatching(/attaches on macOS only/),
    });
  });

  it('opens a handle whose own keys are contract members only', async () => {
    const { runtime } = await started(undefined, { physicalInput: true });
    const handle = await runtime.launch({ signal });
    expect(Object.keys(handle).toSorted()).toEqual(['actions', 'artifacts', 'closeApp', 'dispose', 'extend', 'info', 'keyboard', 'locate', 'observe', 'openApp', 'perform', 'performAt', 'pointerActions', 'screens']);
    await handle.dispose({ signal });
  });

  it('hands a screenshot over as a PNG blob', async () => {
    const form = JSON.parse(JSON.stringify(snapshotAnswer('macos/sign-in-form')).replaceAll('w-8321', 'w-mine')) as Answer;
    const { width, height } = (form as Answer & { data: { tree: { bounds: { width: number; height: number } } } }).data.tree.bounds;
    const { runtime } = await started(fakeDriver({ snapshot: [form], screenshot: [{ ok: true, writePng: { width, height }, data: { scale_factor: 1 } }] }));
    const handle = await runtime.launch({ signal });
    await handle.openApp?.({ restart: true }, call());
    const shot = await handle.artifacts?.screenshot({ clip: { x: 0, y: 0, width: 100, height: 50 } }, call());
    expect(shot).toBeInstanceOf(Blob);
    expect(shot?.type).toBe('image/png');
    expect(decodeSync(Buffer.from(await shot!.arrayBuffer()))).toMatchObject({ width: 100, height: 50 });
  });

  it('emits the screen a locate read as a snapshot event, and only when the handle is traced', async () => {
    const { runtime } = await started();
    const events: EngineEvent[] = [];
    const traced = await runtime.launch({ signal, traced: true, onEvent: (event) => events.push(event) });
    await traced.openApp?.({ restart: true }, call());
    const button = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } } as const;
    await traced.locate?.(button, call());
    expect(events.map((event) => event.type)).toEqual(['snapshot']);
    await traced.dispose({ signal });
    const quiet = await runtime.launch({ signal, onEvent: (event) => events.push(event) });
    await quiet.openApp?.({ restart: true }, call());
    await quiet.locate?.(button, call());
    expect(events).toHaveLength(1);
  });

  it('presses a key with its modifiers held, and refuses a full-page screenshot and observation', async () => {
    const { runtime, fake } = await started();
    const handle = await runtime.launch({ signal });
    await handle.openApp?.({ restart: true }, call());
    await handle.keyboard?.press({ key: 'a', modifiers: ['ControlOrMeta'] }, call());
    expect(fake.of('press').at(-1)?.args[0]).toMatchObject({ combo: 'cmd+a' });
    await expect(handle.artifacts?.screenshot({ fullPage: true }, call())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const reads = fake.calls.length;
    await expect(handle.observe!({ pixels: true, fullPage: true }, call())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('full-page screenshot is not supported') });
    expect(fake.calls).toHaveLength(reads);
  });

  it('times out, rather than cancels, an open whose budget ran out', async () => {
    const { runtime } = await started();
    const handle = await runtime.launch({ signal });
    const spent = AbortSignal.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false }));
    await expect(handle.openApp?.({ restart: true }, call({ signal: spent }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('adds app.open, driver metadata, and screen.mouse, all revoked when the handle closes', async () => {
    const { runtime, fake } = await started();
    const handle = await runtime.launch({ signal });
    const extension = handle.extend!(steps, {} as Screen);
    expect(Object.keys(extension).toSorted()).toEqual(['metadata', 'screen']);
    expect(extension.metadata?.driverVersion).toBeTypeOf('string');
    const screenMembers = extension.screen!({} as Screen, steps);
    expect(Object.keys(screenMembers)).toEqual(['mouse']);
    const mouse = screenMembers.mouse as DesktopMouse;
    await expect(mouse.move(Number.NaN, 10)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.move(10, 10, { steps: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.move(10, 10, { steps: 1.5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.move(10, 10, { steps: 1001 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.move(10, 10, { steps: 4_294_967_297 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.move(10, 10, { unknown: true } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.down({ button: 'side' as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.down({ button: null as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.up({ button: null as never })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(mouse.up({ unknown: true } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handle.openApp!([], call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handle.openApp!({ unknown: true }, call())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handle.observe!({}, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!(undefined, call());
    await handle.keyboard?.press({ key: 'Enter' }, call());
    expect(fake.of('press').at(-1)?.args[0]).toMatchObject({ combo: 'return' });
    await handle.dispose({ signal });
    await expect(handle.openApp!(undefined, call())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(mouse.move(10, 10)).rejects.toThrow(/closed|disposed/);
    expect(() => extension.metadata?.driverVersion).toThrow(/closed|disposed/);
  });
});

async function onPlatform(platform: NodeJS.Platform, body: () => Promise<void>): Promise<void> {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    await body();
  } finally {
    if (real !== undefined) Object.defineProperty(process, 'platform', real);
  }
}
