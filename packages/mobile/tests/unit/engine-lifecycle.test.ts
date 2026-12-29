import { AppError } from 'agent-device';
import { EngineError } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, contextOn, harness, openHandle, operation, testCall, IOS_TARGET, OWNER, HOST_TAG } from '../helpers/harness.ts';
import { surfaceOf } from '../../src/handle.ts';
import { autoAdvanceTimers, deferred, observed, screenRootOf, testIdQuery } from '../helpers/engine.ts';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (file: import('node:fs').PathLike) => String(file).startsWith('/project/') || fs.existsSync(file) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('lifecycle', () => {
  it('boots once per worker under the session it was handed, launches the app only when asked, and closes on dispose', async () => {
    const h = harness();
    await openHandle(h);
    expect(h.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`]);
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.open', 'capture.snapshot']);
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', pick: 'newest' });
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios', relaunch: true });

    await h.handle.dispose(cleanup());
    await h.handle.dispose(cleanup());
    await h.open();
    expect(h.fake.methods().filter((m) => m === 'apps.open')).toHaveLength(1);

    await h.worker.dispose(cleanup());
    expect(h.fake.methods().at(-1)).toBe('sessions.close');
    await h.worker.dispose(cleanup());
    expect(h.fake.methods().filter((m) => m === 'sessions.close')).toHaveLength(1);

    await h.start({ resource: { binding: {}, session: 'e2e-second', runId: 'run-1', targetName: 'second' } });
    expect(h.sessions).toEqual([`e2e-${OWNER}-run_1-${IOS_TARGET}-0`, 'e2e-second']);
  });

  it('app.open() starts the pinned app fresh once, brings it forward after, relaunches on restart, and starts fresh again after close()', async () => {
    const h = harness();
    await h.start();
    const handle = await h.open();
    const opens = () => h.fake.methods().filter((m) => m === 'apps.open').length;
    await expect(handle.keyboard!.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios', relaunch: true });
    await handle.openApp!(undefined, operation());
    expect(opens()).toBe(2);
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios' });
    await expect(handle.openApp!({ launchArguments: ['-flag'] }, operation())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('the app is already running; pass { restart: true } or call app.close() first'),
    });
    expect(opens()).toBe(2);
    await handle.openApp!({ restart: true, launchArguments: ['-flag'] }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios', relaunch: true, launchArgs: ['-flag'] });
    await handle.closeApp!(operation());
    expect(h.fake.methods()).toContain('apps.close');
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['-flag'] }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios', relaunch: true, launchArgs: ['-flag'] });
    await handle.openApp!({ app: 'com.apple.Preferences' }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'com.apple.Preferences', platform: 'ios' });
    await handle.closeApp!(operation());
    expect(h.fake.lastArgs('apps.close')).toMatchObject({ app: 'Settings' });
    await expect(handle.openApp!({ app: '' }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await handle.dispose(cleanup());

    const unpinned = harness({}, false);
    await unpinned.start();
    const bare = await unpinned.open();
    await expect(bare.openApp!(undefined, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(unpinned.fake.methods()).not.toContain('apps.open');
  });

  it('opens another app for one call and guards launch options per app', async () => {
    const h = harness();
    await h.start();
    const handle = await h.open();
    const app = 'com.example.other';
    await handle.openApp!(undefined, operation());
    await handle.openApp!({ app }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app, relaunch: true });
    await expect(handle.openApp!({ app, permissions: 'all' }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handle.openApp!({ app, launchArguments: ['-flag'] }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await handle.openApp!({ app, restart: true, permissions: 'all', launchArguments: ['-flag'] }, operation());
    expect(h.fake.lastArgs('settings.update')).toMatchObject({ app, permission: 'all', state: 'grant' });
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app, relaunch: true, launchArgs: ['-flag'] });
    await handle.closeApp!(operation());
    expect(h.fake.lastArgs('apps.close')).toMatchObject({ app: 'Settings' });
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'Settings', relaunch: true });
    await handle.openApp!({ app }, operation());
    await handle.reset!(operation());
    expect(h.fake.calls.slice(-2).map((call) => call.args)).toMatchObject([
      { setting: 'clear-app-state', app: 'Settings' },
      { setting: 'permission', permission: 'all', state: 'reset', app: 'Settings' },
    ]);
    await handle.dispose(cleanup());
  });

  it('leaves the app closed after a storage clear, so app.open() launches it fresh again', async () => {
    const h = harness();
    await h.start();
    const handle = await h.open();
    await handle.openApp!(undefined, operation());
    await handle.reset!(operation());
    expect(h.fake.lastArgs('settings.update')).toEqual({ platform: 'ios', setting: 'permission', permission: 'all', state: 'reset', app: 'Settings' });
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(h.fake.methods().filter((m) => m === 'apps.open')).toHaveLength(1);
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios', relaunch: true });
  });

  it('screen.navigate() starts an app that has launch arguments before it sends the first link', async () => {
    const h = harness({ launchArguments: ['--fresh'] });
    await h.start();
    const handle = await h.open();
    await handle.navigate!({ url: 'myapp://orders/42' }, { ...operation(), origin: 'test' });
    expect(h.fake.calls.filter((call) => call.method === 'apps.open').map((call) => call.args)).toEqual([
      { snapshot: false, app: 'Settings', platform: 'ios', relaunch: true, launchArgs: ['--fresh'] },
      { snapshot: false, app: 'Settings', platform: 'ios', url: 'myapp://orders/42' },
    ]);
  });

  it('screen.navigate() starts a closed pinned app with its first link and permissions, then delivers links to it as it runs', async () => {
    const h = harness({ permissions: { camera: 'grant' } });
    await h.start();
    const handle = await h.open();
    const navigate = (url: string, options?: object) =>
      handle.navigate!({ url, ...(options === undefined ? {} : { options }) }, { ...operation(), origin: 'test' });
    await navigate('myapp://orders/42');
    expect(h.fake.methods()).toEqual(expect.arrayContaining(['settings.update', 'apps.open']));
    expect(h.fake.methods()).not.toContain('capture.snapshot');
    await navigate('https://example.com/verify');
    expect(h.fake.calls.filter((call) => call.method === 'apps.open').map((call) => call.args)).toEqual([
      { snapshot: false, app: 'Settings', platform: 'ios', url: 'myapp://orders/42', relaunch: true },
      { snapshot: false, app: 'Settings', platform: 'ios', url: 'https://example.com/verify' },
    ]);
    for (const refused of ['file:///etc/passwd', 'intent://scan#Intent;end', 'content://contacts/people/1', 'javascript:alert(1)']) {
      await expect(navigate(refused)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    await expect(navigate('/orders/42')).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    await expect(navigate('myapp://x', { bogus: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('never lets a stale handle disposed again close the handle that replaced it on the worker\'s device', async () => {
    const h = harness();
    const first = await openHandle(h);
    await first.dispose(cleanup());
    const second = await h.open();
    const primary = surfaceOf(second)!;
    await first.dispose(cleanup());
    expect(h.runtime.open.has(primary)).toBe(true);
    expect(surfaceOf(first)).toBeUndefined();
    await expect(first.observe!({}, testCall())).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'this mobile handle was disposed' });
    await second.dispose(cleanup());
    expect(h.runtime.open.has(primary)).toBe(false);
  });

  it('honours an explicit session and device, and does not open anything without a pinned app', async () => {
    const h = harness({ session: 'qa-run', device: 'iPhone 16e' }, false);
    await openHandle(h);
    expect(h.sessions).toEqual([`qa-run-${OWNER}-run_1-${IOS_TARGET}-0`]);
    expect(h.fake.methods()).toEqual(['devices.boot']);
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'iPhone 16e' });
  });

  it('starts each worker on the device prepare bound it, in this process or another, under its slot\'s session', async () => {
    const pool = ['iPhone 17', 'iPhone 17 Pro'] as const;
    const h = harness({ device: pool, session: 'qa' });
    const { resources } = await h.prepare({ demand: 2 });
    expect(resources?.map(({ session }) => session)).toEqual([`qa-${OWNER}-run_1-${IOS_TARGET}-0`, `qa-${OWNER}-run_1-${IOS_TARGET}-1`]);

    const second = harness({ device: pool, session: 'qa' });
    await second.start({ resource: resources![1]! });
    expect(second.sessions).toEqual([`qa-${OWNER}-run_1-${IOS_TARGET}-1`]);
    expect(second.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', device: 'iPhone 17 Pro' });
    await second.open();
    await second.handle.openApp!({ restart: true }, operation());
    expect(second.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'Settings', platform: 'ios', device: 'iPhone 17 Pro', relaunch: true });
  });

  it('names a second context\'s session after the worker\'s own process, so a run reclaims it when the worker dies', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await openHandle(h, { resource: { binding: { device: 'iPhone 17' }, session: `e2e-h${HOST_TAG}-p2000000000-run_1-${IOS_TARGET}-0`, runId: 'run-1', targetName: 'ios' } });
    await h.worker.launch({ signal: new AbortController().signal });
    expect(h.sessions.at(-1)).toMatch(new RegExp(`^e2e-${OWNER}-run_1-${IOS_TARGET}-0-ctx-[0-9a-f]{8}$`));
  });

  it('reports extra context cleanup failures after disposing every device', async () => {
    const target = harness({ device: ['iPhone 17', 'iPhone 17 Pro', 'iPhone 16'] });
    await openHandle(target);
    const second = await target.worker.launch({ signal: new AbortController().signal });
    const third = await target.worker.launch({ signal: new AbortController().signal });
    const primaryDispose = vi.spyOn(surfaceOf(target.handle)!, 'dispose');
    const finish = deferred();
    vi.spyOn(surfaceOf(third)!, 'dispose').mockReturnValueOnce(finish.promise);
    vi.spyOn(surfaceOf(second)!, 'dispose').mockRejectedValueOnce(new Error('scrub failed'));
    const disposal = target.worker.dispose(cleanup());
    try {
      const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve('pending')));
      await expect(Promise.race([disposal, nextTurn])).resolves.toBe('pending');
    } finally {
      finish.resolve();
    }
    await expect(disposal).rejects.toThrow('scrub failed');
    expect(primaryDispose).toHaveBeenCalledOnce();
  });

  it('opens a second handle on another free device of the pool, and refuses one when none is free', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await openHandle(h);
    const first = h.handle;
    const second = await h.worker.launch({ signal: new AbortController().signal });
    expect(surfaceOf(second)).not.toBe(surfaceOf(first));
    expect(h.sessions.at(-1)).toMatch(new RegExp(`^e2e-${OWNER}-run_1-${IOS_TARGET}-0-ctx-[0-9a-f]{8}$`));
    expect(h.fake.calls.filter((call) => call.method === 'devices.boot').map((call) => call.args)).toContainEqual({ platform: 'ios', device: 'iPhone 17 Pro' });
    const closes = h.fake.methods().filter((m) => m === 'sessions.close').length;
    await second.dispose(cleanup());
    expect(h.fake.methods().filter((m) => m === 'sessions.close').length).toBe(closes + 1);
    const again = await h.worker.launch({ signal: new AbortController().signal });
    await again.dispose(cleanup());

    const single = harness({ device: 'iPhone 17' });
    await openHandle(single);
    await expect(single.worker.launch({ signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('another context needs another ios device'),
    });

    const lease = { leaseId: 'lease-0', daemon: { baseUrl: 'https://0.example' }, device: 'sim-0' };
    const leased = harness({ device: { name: 'toy-cloud', acquire: async () => ({ id: 'lease-0' }), release: async () => undefined } });
    await leased.start({
      resource: { binding: { ...lease, session: 'e2e-lease-lease-0' }, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' },
      getReservedResources: async () => { throw new Error('leased devices never query local reservations'); },
    });
    await leased.open();
    await expect(leased.worker.launch({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('refuses an open whose signal already aborted, taking neither the worker\'s device nor another one', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await h.start();
    const calls = h.fake.calls.length;
    await expect(h.worker.launch({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED', retryable: false });
    expect(h.fake.calls.slice(calls)).toEqual([]);
    const first = await h.worker.launch({ signal: new AbortController().signal });
    await expect(h.worker.launch({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
    const second = await h.worker.launch({ signal: new AbortController().signal });
    expect(surfaceOf(second)).not.toBe(surfaceOf(first));
    await second.dispose(cleanup());
    await first.dispose(cleanup());
  });

  it('gives two contexts opened at once distinct devices, booting each shut-down simulator once to learn its id', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro', 'iPhone Air'] });
    await openHandle(h);
    const calls = h.fake.calls.length;
    const sessions = h.sessions.length;
    const [second, third] = await Promise.all([
      h.worker.launch({ signal: new AbortController().signal }),
      h.worker.launch({ signal: new AbortController().signal }),
    ]);
    expect(h.sessions.slice(sessions).filter((session) => /-boot-[0-9a-f]{8}$/.test(session))).toHaveLength(2);
    const booted = h.fake.calls.slice(calls).filter((call) => call.method === 'devices.boot').map((call) => (call.args as { device?: string }).device);
    expect(booted.toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['iPhone 17 Pro', 'iPhone 17 Pro', 'iPhone Air', 'iPhone Air']);
    const [secondDevices, thirdDevices] = [second, third].map((handle) => surfaceOf(handle)!.drives!.devices);
    expect(secondDevices!.some((device) => thirdDevices!.includes(device))).toBe(false);
    await second.dispose(cleanup());
    await third.dispose(cleanup());
  });

  it.each([
    { hung: 1, answers: true, what: 'the boot that learns its id' },
    { hung: 2, answers: true, what: 'the new surface\'s boot' },
    { hung: 2, answers: false, what: 'the new surface\'s boot, which never answers' },
  ])('stops a second context opening when the worker is disposed during $what', async ({ hung, answers }) => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await openHandle(h);
    let boots = 0;
    let finish: (() => void) | undefined;
    h.fake.respond('devices.boot', (args) => {
      if ((args as { device?: string }).device !== 'iPhone 17 Pro' || ++boots !== hung) return {};
      return new Promise((resolve) => (finish = answers ? () => resolve({}) : () => undefined));
    });
    const opening = h.worker.launch({ signal: new AbortController().signal });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await h.worker.dispose({ signal: AbortSignal.timeout(5_000), timeoutMs: 5_000 });
    finish!();
    await expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'this mobile worker was disposed while a context opened on it' });
    expect(h.runtime.open.size).toBe(0);
    await expect(h.worker.launch({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('fails context device members kept past their handle with INVALID_STATE instead of driving the next handle', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextOn(h.handle);
    await device.home();
    await h.handle.dispose(cleanup());
    await h.open();
    const homes = h.fake.methods().filter((method) => method === 'command.home').length;
    await expect(device.home()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(() => device.unstable_raw).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(h.fake.methods().filter((method) => method === 'command.home')).toHaveLength(homes);
    await contextOn(h.handle).home();
    expect(h.fake.methods().filter((method) => method === 'command.home')).toHaveLength(homes + 1);
  });

  it('never hands a second context the device the first one drives under the `session` option', async () => {
    const booted = (id: string) => ({ platform: 'ios', id, name: id, booted: true });
    const h = harness({ device: undefined, session: 'qa' });
    h.fake.respond('devices.list', () => [booted('A')]);
    h.fake.respond('devices.boot', (args) => ({ id: (args as { udid?: string }).udid ?? 'A', device: 'A' }));
    await openHandle(h, { resource: null });
    expect(h.surface.boundDevice).toMatchObject({ session: expect.stringMatching(new RegExp(`^qa-${OWNER}-[0-9a-f_]{36}-t[0-9a-f]{8}-0$`)), deviceId: 'A' });
    await expect(h.worker.launch({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    const second = await h.worker.launch({ signal: new AbortController().signal });
    expect(surfaceOf(second)!.boundDevice).toMatchObject({ session: expect.stringMatching(new RegExp(`^qa-${OWNER}-[0-9a-f_]{36}-t[0-9a-f]{8}-0-ctx-[0-9a-f]{8}$`)), deviceId: 'B' });
    await second.dispose(cleanup());
  });

  it('binds a worker to the device E2E_DEVICE names and a second context to another free one', async () => {
    vi.stubEnv('E2E_DEVICE', 'A');
    const booted = (id: string) => ({ platform: 'ios', id, name: id, booted: true });
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    h.fake.respond('devices.boot', (args) => ({ id: (args as { udid?: string; device?: string }).udid ?? (args as { device?: string }).device ?? 'A' }));
    await openHandle(h, { resource: null });
    expect(h.surface.boundDevice).toMatchObject({ deviceId: 'A' });
    const second = await h.worker.launch({ signal: new AbortController().signal });
    expect(surfaceOf(second)!.boundDevice).toMatchObject({ deviceId: 'B' });
    await second.dispose(cleanup());
  });

  it('starts a worker without prepare on the first device no other session holds, under a run id of its own', async () => {
    const booted = (id: string, name: string, claimedBy?: string) => ({ platform: 'ios', id, name, booted: true, ...(claimedBy === undefined ? {} : { claimedBy: { session: claimedBy } }) });
    const pool = ['iPhone 17', 'iPhone 17 Pro'] as const;
    const h = harness({ device: pool });
    h.fake.respond('devices.list', () => [booted('U-17', 'iPhone 17', 'e2e-other-0'), booted('U-17P', 'iPhone 17 Pro')]);
    await h.start({ resource: null });
    expect(h.sessions.at(-1)).toMatch(new RegExp(`^e2e-${OWNER}-[0-9a-f_]{36}-t[0-9a-f]{8}-0$`));
    expect(h.fake.lastArgs('devices.boot')).toEqual({ platform: 'ios', udid: 'U-17P' });

    const held = harness({ device: pool });
    held.fake.respond('devices.list', () => [booted('U-17', 'iPhone 17', 'e2e-other-0'), booted('U-17P', 'iPhone 17 Pro', 'e2e-other-1')]);
    await expect(held.start({ resource: null })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('no free ios device for this worker'),
    });
  });

  it('keeps a leased session open for a replacement worker on reuseSignal, and closes a local one either way', async () => {
    const binding = { leaseId: 'lease-0', daemon: { baseUrl: 'https://0.example' }, device: 'sim-0', session: 'e2e-lease-lease-0' };
    const leased = harness();
    await leased.start({ resource: { binding, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    expect(leased.connections).toEqual([{ ...binding }]);
    await leased.worker.dispose(cleanup(true));
    expect(leased.fake.methods()).not.toContain('sessions.close');

    const revoked = harness();
    await revoked.start({ resource: { binding, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    const reuse = new AbortController();
    const disposing = revoked.worker.dispose(cleanup(reuse.signal));
    reuse.abort();
    await disposing;
    expect(revoked.fake.methods()).toContain('sessions.close');

    const replaced = harness();
    await replaced.start({ resource: { binding, session: 'e2e-lease-lease-0', runId: 'run-1', targetName: 'ios' } });
    await replaced.worker.dispose(cleanup());
    expect(replaced.fake.methods()).toContain('sessions.close');

    const local = harness();
    await local.start();
    await local.worker.dispose(cleanup(true));
    expect(local.fake.methods()).toContain('sessions.close');
  });

  it('carries the configured settle window on actions, and none when settle is false; both budgets are non-negative integers', async () => {
    const slow = harness({ settle: 600 });
    await openHandle(slow);
    const node = await observed(slow, 'About');
    await slow.handle.perform!(node.ref, { kind: 'tap' }, operation());
    expect(slow.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4', settle: true, settleQuietMs: 600 });

    const none = harness({ settle: false });
    await openHandle(none);
    const target = await observed(none, 'About');
    await none.handle.perform!(target.ref, { kind: 'tap' }, operation());
    expect(none.fake.lastArgs('interactions.press')).toEqual({ ref: '@e4' });
    await none.handle.back!(operation());
    expect(none.fake.lastArgs('command.back')).toEqual({});
    const screen = await screenRootOf(none);
    await none.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    expect(none.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 633, dx: 0, dy: -422, durationMs: 400 });

    const step = testCall();
    const slowScreen = await screenRootOf(slow);
    await slow.handle.perform!(slowScreen.ref, { kind: 'swipe', direction: 'up', distance: 0.25, durationMs: 400 }, step);
    expect(slow.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 211, dx: 0, dy: 211, durationMs: 400 });

    expect(() => harness({ settle: -1 })).toThrow(/non-negative integer/);
    expect(() => harness({ settle: 1.5 })).toThrow(/non-negative integer/);
    expect(() => harness({ transition: -5 })).toThrow(/non-negative integer/);
    expect(() => harness({ transition: 0.5 })).toThrow(/non-negative integer/);
  });

  it.each([
    [{ device: '' }, /must not be blank/],
    [{ device: ['iPhone 17', ' '] }, /must not be blank/],
    [{ device: [] }, /empty pool/],
  ] as const)('rejects a blank device name or an empty pool at config time: %j', (options, message) => {
    expect(() => harness(options)).toThrow(message);
  });

  it('rejects invalid snapshot and videoTouches values', () => {
    expect(() => harness({ snapshot: 'Interactive' } as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: "mobile: `snapshot` must be 'full' or 'interactive', got \"Interactive\"" }),
    );
    expect(() => harness({ videoTouches: 'false' } as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'mobile: `videoTouches` must be true or false, got "false"' }),
    );
  });

  it('takes coordinates on Android only, as dp or px', () => {
    expect(() => harness({ platform: 'android', coordinates: 'DP' } as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: `mobile: \`coordinates\` must be 'dp' or 'px', got "DP"` }),
    );
    expect(() => harness({ platform: 'ios', coordinates: 'dp' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'mobile: `coordinates` is Android only; iOS always uses points, so leave it out' }),
    );
    expect(() => harness({ platform: 'android', coordinates: 'px' })).not.toThrow();
  });

  it('keeps worker slots reserved and rechecks dedicated clients before each device acquisition', async () => {
    const booted = (id: string) => ({ platform: 'ios', id, name: id, booted: true });
    const h = harness({ device: undefined });
    h.fake.respond('devices.list', () => [booted('A'), booted('B')]);
    const { resources, reservedResources } = await h.prepare({ demand: 2 });
    const worker0 = harness({ device: undefined });
    worker0.fake.respond('devices.list', () => [booted('A'), booted('B'), booted('C')]);
    const held = [...reservedResources!, 'C'];
    await worker0.start({ resource: resources![0]!, getReservedResources: async () => [...held] });
    await worker0.open();
    await expect(worker0.open()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(worker0.open({ overrides: { device: 'C' } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    held.pop();
    held.push('D');
    worker0.fake.respond('devices.list', () => [booted('D'), booted('E'), booted('C')]);
    await expect(worker0.open({ overrides: { device: 'D' } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await worker0.open({ overrides: { device: 'C' } });
    expect(worker0.surface.selection()).toEqual({ platform: 'ios', udid: 'C' });
  });

  it('installs nothing on its own; app.install() with no path installs the engine build and pins what it installed', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({
      app: './build/App.app',
      appPath: '/project/build/App.app',
      platform: 'ios',
      bundleId: 'com.example.app',
      identifiers: {},
    }));
    await h.start();
    await h.open();
    expect(h.fake.methods()).toEqual(['devices.boot']);

    const signal = new AbortController().signal;
    expect(await h.surface.installApp(undefined, {}, signal)).toEqual({ app: 'com.example.app', bundleId: 'com.example.app' });
    expect(h.fake.lastArgs('apps.install')).toEqual({ platform: 'ios', appPath: '/project/build/App.app' });
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'com.example.app', platform: 'ios', relaunch: true });
    await h.handle.reset!(operation());
    expect(h.fake.lastArgs('settings.update')).toEqual({ platform: 'ios', setting: 'permission', permission: 'all', state: 'reset', app: 'com.example.app' });
    expect(h.fake.methods().filter((m) => m === 'apps.install')).toHaveLength(1);

    await h.surface.installApp('build/App.app', {}, signal);
    expect(h.fake.lastArgs('apps.install')).toEqual({ platform: 'ios', appPath: '/project/build/App.app' });
    await h.surface.installApp('other/Other.app', {}, signal);
    expect(h.fake.lastArgs('apps.install')).toEqual({ platform: 'ios', appPath: '/project/other/Other.app' });
    expect(h.surface.pinnedApp).toBe('com.example.app');
  });

  it('unpins the build installApp pinned once uninstallApp removes it', async () => {
    const signal = new AbortController().signal;
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({ app: './build/App.app', appPath: '/project/build/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.uninstall', () => ({ app: 'com.example.app', wasInstalled: true }));
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, signal);
    expect(h.surface.pinnedApp).toBe('com.example.app');
    expect(await h.surface.uninstallApp(undefined, signal)).toBe(true);
    expect(h.fake.lastArgs('apps.uninstall')).toEqual({ platform: 'ios', app: 'com.example.app' });
    expect(h.surface.pinnedApp).toBeUndefined();
    await expect(h.handle.openApp!({ restart: true }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('app.install()'),
    });
    expect(h.fake.methods()).not.toContain('apps.open');
  });

  it('unpins by the id agent-device removed when uninstallApp is given a display name', async () => {
    const signal = new AbortController().signal;
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({ app: './build/App.app', appPath: '/project/build/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.uninstall', () => ({ app: 'Example', appId: 'com.example.app', wasInstalled: true }));
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, signal);
    expect(await h.surface.uninstallApp('Example', signal)).toBe(true);
    expect(h.surface.pinnedApp).toBeUndefined();
  });

  it('drops a handle located before uninstallApp', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: 'com.example.app' }));
    h.fake.respond('apps.uninstall', () => ({ app: 'Example', appId: 'com.example.app', wasInstalled: true }));
    const about = await observed(h, 'About');
    await h.surface.uninstallApp('Example', new AbortController().signal);
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('drops a handle when the session knows the app by display name and uninstallApp gets its id', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: undefined, appName: 'Example' }));
    h.fake.respond('apps.uninstall', () => ({ app: 'com.example.app', appId: 'com.example.app', wasInstalled: true }));
    const about = await observed(h, 'About');
    await h.surface.uninstallApp('com.example.app', new AbortController().signal);
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await h.surface.closeApp(operation().signal);
    expect(h.fake.lastArgs('apps.close')).not.toMatchObject({ app: 'Example' });
  });

  it('pins the package an Android install reports, and refuses the build path as an app id', async () => {
    const signal = new AbortController().signal;
    const h = harness({ appPath: './build/app.apk', platform: 'android' }, false);
    h.fake.respond('apps.install', () => ({
      app: '/project/build/app.apk',
      appPath: '/project/build/app.apk',
      platform: 'android',
      appId: 'dev.example.app',
      package: 'dev.example.app',
      identifiers: {},
    }));
    await h.start();
    await h.open();
    expect(await h.surface.installApp(undefined, {}, signal)).toEqual({ app: 'dev.example.app', bundleId: 'dev.example.app' });
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'dev.example.app', platform: 'android', relaunch: true });

    const unnamed = harness({ appPath: './build/app.apk', platform: 'android' }, false);
    unnamed.fake.respond('apps.install', () => ({ app: '/project/build/app.apk', appPath: '/project/build/app.apk', platform: 'android', identifiers: {} }));
    await unnamed.start();
    await unnamed.open();
    await expect(unnamed.surface.installApp(undefined, {}, signal)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported no bundle id or package'),
    });
    expect(unnamed.surface.pinnedApp).toBeUndefined();
    await expect(unnamed.handle.openApp!({ restart: true }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('app.install()'),
    });
    expect(unnamed.fake.methods()).not.toContain('apps.open');

    expect(await unnamed.surface.installApp(undefined, { app: 'dev.example.app' }, signal)).toEqual({ app: 'dev.example.app' });
    expect(unnamed.surface.pinnedApp).toBe('dev.example.app');
  });

  it('installs the engine build under the pinned app and device, and keeps opening the pinned app', async () => {
    const h = harness({ bundleId: 'com.example.app', appPath: '/builds/app.apk', device: 'Pixel 8', platform: 'android' });
    h.fake.respond('apps.install', () => ({ app: 'com.example.app', appPath: '/builds/app.apk', platform: 'android', identifiers: {} }));
    await openHandle(h);
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.open', 'capture.snapshot']);
    await h.surface.installApp(undefined, {}, new AbortController().signal);
    expect(h.fake.lastArgs('apps.install')).toEqual({
      platform: 'android',
      device: 'Pixel 8',
      app: 'com.example.app',
      appPath: '/builds/app.apk',
    });
    expect(h.fake.lastArgs('apps.open')).toEqual({ snapshot: false, app: 'com.example.app', platform: 'android', device: 'Pixel 8', relaunch: true });
  });

  it('refuses installApp() without a build, and reports a build that does not install as the install step', async () => {
    const none = harness();
    await openHandle(none);
    await expect(none.surface.installApp(undefined, {}, new AbortController().signal)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const h = harness({ appPath: './missing.app' }, false);
    h.fake.respond('apps.install', () => {
      throw new Error('no such file: missing.app');
    });
    await h.start();
    await expect(h.surface.installApp(undefined, {}, new AbortController().signal)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.install']);
  });

  it('refuses a second open on one surface, and treats a cold worker\'s dispose as a no-op', async () => {
    const h = harness();
    await h.start();
    await h.open();
    await expect(h.surface.open({ signal: new AbortController().signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const cold = harness();
    await cold.start();
    await expect(cold.worker.dispose(cleanup())).resolves.toBeUndefined();
    await expect(cold.worker.dispose(cleanup())).resolves.toBeUndefined();
  });

  it('gives up on a session close that outlives the cleanup budget, a worker\'s or a second context\'s', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    await openHandle(h);
    const second = await h.worker.launch({ signal: new AbortController().signal });
    h.fake.respond('sessions.close', () => new Promise(() => undefined));
    await expect(second.dispose({ signal: AbortSignal.abort() })).resolves.toBeUndefined();
    await expect(h.worker.dispose({ signal: AbortSignal.abort() })).resolves.toBeUndefined();
  });

  it('app.open() fails at once on a non-transient readiness snapshot error', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => {
      throw new AppError('COMMAND_FAILED', 'runner unresponsive', { runnerErrorCode: 'RUNNER_WEDGED' });
    });
    await h.start();
    await h.open();
    await expect(h.handle.openApp!(undefined, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('The app is fine'),
    });
    expect(h.fake.methods()).toEqual(['devices.boot', 'apps.open', 'capture.snapshot']);
  });

  it('retries an incomplete Android capture only while opening, without launching the app twice', async () => {
    autoAdvanceTimers();
    const errorType = 'com.callstack.agentdevice.snapshothelper.AccessibilityCaptureStabilizer$IncompleteCaptureException';
    for (const details of [{ errorType }, { helper: { errorType } }]) {
      const h = harness({ platform: 'android' });
      const incomplete = new AppError('COMMAND_FAILED', 'Android accessibility capture remained incomplete after 500 ms', details);
      let reads = 0;
      h.fake.respond('capture.snapshot', () => {
        if (++reads === 2) return SETTINGS_SNAPSHOT;
        throw incomplete;
      });
      await h.start();
      await h.open();
      await expect(h.handle.openApp!(undefined, operation())).resolves.toBeUndefined();
      expect(h.fake.methods().filter(method => method === 'apps.open')).toHaveLength(1);

      await expect(h.handle.locate!(testIdQuery('ABOUT'), operation()))
        .rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      await h.worker.dispose(cleanup());
    }
  });

  it('app.open() retries transient startup snapshot failures (iOS APP_NOT_RUNNING, Android unreadable, presentation) and clears launching', async () => {
    vi.useFakeTimers();
    const cases = [
      {
        platform: 'ios' as const,
        retry: () => new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' }),
      },
      {
        platform: 'android' as const,
        retry: () => new AppError('COMMAND_FAILED', 'empty helper output', { androidSnapshotHelperFailureReason: 'empty-helper-output' }),
      },
      {
        platform: 'ios' as const,
        retry: () => new AppError('IOS_SNAPSHOT_ENGINE_FAILED', 'invalid viewport', { reason: 'invalid-viewport' }),
      },
    ];
    for (const one of cases) {
      const h = harness({ platform: one.platform });
      let snapshots = 0;
      h.fake.respond('capture.snapshot', () => {
        snapshots += 1;
        if (snapshots <= 2) throw one.retry();
        return SETTINGS_SNAPSHOT;
      });
      await h.start();
      await h.open();
      const opened = h.handle.openApp!(undefined, { ...operation(), timeoutMs: 2_000 });
      await vi.advanceTimersByTimeAsync(500);
      await expect(opened).resolves.toBeUndefined();
      expect(snapshots).toBe(3);
      expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: true });
      let exit: unknown;
      if (one.platform === 'ios') {
        h.fake.respond('capture.snapshot', () => {
          throw new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
        });
        exit = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: false } } }, operation()).catch((cause: unknown) => cause);
      }
      const appExited = expect.objectContaining({ code: 'ENGINE_FAILURE' });
      expect(exit).toEqual(one.platform === 'ios' ? appExited : undefined);
      await h.worker.dispose(cleanup());
    }
  });

  it('app.open() retries a deferred sparse snapshot on iOS and still opens a permanently sparse screen', async () => {
    vi.useFakeTimers();
    const sparse = { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' as const } };
    const h = harness();
    let calls = 0;
    h.fake.respond('capture.snapshot', () => {
      calls += 1;
      return calls === 1 ? sparse : SETTINGS_SNAPSHOT;
    });
    await h.start();
    await h.open();
    const opened = h.handle.openApp!(undefined, { ...operation(), timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(opened).resolves.toBeUndefined();
    expect(calls).toBe(2);

    let sparseCalls = 0;
    h.fake.respond('capture.snapshot', () => {
      sparseCalls += 1;
      return sparse;
    });
    const permanent = h.handle.openApp!({ restart: true }, { ...operation(), timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(permanent).resolves.toBeUndefined();
    expect(sparseCalls).toBe(3);

    let mixedCalls = 0;
    h.fake.respond('capture.snapshot', () => {
      mixedCalls += 1;
      if (mixedCalls === 1) throw new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
      if (mixedCalls === 2) return sparse;
      return SETTINGS_SNAPSHOT;
    });
    const mixed = h.handle.openApp!({ restart: true }, { ...operation(), timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(1_600);
    await expect(mixed).resolves.toBeUndefined();
    expect(mixedCalls).toBe(3);
  });

  it('app.open() aborts the SDK request on a stalled capture so the worker can open a new handle cleanly', async () => {
    vi.useFakeTimers();
    const h = harness();
    let aborted = false;
    h.fake.respond('capture.snapshot', (args) => {
      const requestSignal = (args as { readonly signal?: AbortSignal }).signal;
      return new Promise((_, reject) => {
        requestSignal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(Object.assign(new Error('request canceled'), { name: 'AbortError' }));
          },
          { once: true },
        );
      });
    });
    await h.start();
    const first = await h.open();
    const stalled = first.openApp!(undefined, { ...operation(), timeoutMs: 350 });
    const rejected = expect(stalled).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('launched the app, but its screen could not be read before the timeout'),
    });
    await vi.advanceTimersByTimeAsync(400);
    await rejected;
    expect(aborted).toBe(true);
    await first.dispose(cleanup());

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const second = await h.open();
    await expect(second.openApp!(undefined, operation())).resolves.toBeUndefined();
  });

  it('app.open() anchors the 10 s APP_NOT_RUNNING cap at the first failure and lets slow Android launch screens use the full timeout', async () => {
    vi.useFakeTimers();
    const ios = harness();
    let iosCalls = 0;
    ios.fake.respond('capture.snapshot', () => {
      iosCalls += 1;
      if (iosCalls === 1) {
        return new Promise((_, reject) =>
          setTimeout(() => reject(new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' })), 9_800),
        );
      }
      return SETTINGS_SNAPSHOT;
    });
    await ios.start();
    await ios.open();
    const slowFirst = ios.handle.openApp!(undefined, { ...operation(), timeoutMs: 25_000 });
    await vi.advanceTimersByTimeAsync(10_500);
    await expect(slowFirst).resolves.toBeUndefined();
    expect(iosCalls).toBe(2);
    await ios.worker.dispose(cleanup());

    const android = harness({ platform: 'android' });
    const start = Date.now();
    android.fake.respond('capture.snapshot', () => {
      if (Date.now() - start < 12_000) {
        throw new AppError('COMMAND_FAILED', 'content-poor window', { androidSnapshotHelperFailureReason: 'content-poor-app-window' });
      }
      return SETTINGS_SNAPSHOT;
    });
    await android.start();
    await android.open();
    const slowAndroid = android.handle.openApp!(undefined, { ...operation(), timeoutMs: 20_000 });
    await vi.advanceTimersByTimeAsync(13_000);
    await expect(slowAndroid).resolves.toBeUndefined();
    await android.worker.dispose(cleanup());
  });

  it('app.open() bounds a stalled first capture and slow retry before a deadline-bound signal aborts', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.fake.respond('capture.snapshot', () => new Promise(() => undefined));
    await h.start();
    await h.open();
    const firstTimeout = new AbortController();
    const firstTimer = setTimeout(() => firstTimeout.abort(new EngineError('OPERATION_TIMEOUT', 'budget expired', { retryable: false })), 350);
    try {
      const stalled = h.handle.openApp!(undefined, { ...operation(), signal: firstTimeout.signal, timeoutMs: 350 });
      const rejected = expect(stalled).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('launched the app, but its screen could not be read before the timeout'),
      });
      await vi.advanceTimersByTimeAsync(400);
      await rejected;
    } finally {
      clearTimeout(firstTimer);
    }

    let retryCalls = 0;
    h.fake.respond('capture.snapshot', () => {
      retryCalls += 1;
      if (retryCalls === 1) throw new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
      return new Promise(() => undefined);
    });
    const retryTimeout = new AbortController();
    const retryTimer = setTimeout(() => retryTimeout.abort(new EngineError('OPERATION_TIMEOUT', 'budget expired', { retryable: false })), 350);
    try {
      const stuck = h.handle.openApp!({ restart: true }, { ...operation(), signal: retryTimeout.signal, timeoutMs: 350 });
      const rejected = expect(stuck).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('launched the app, but its screen stayed unreadable'),
      });
      await vi.advanceTimersByTimeAsync(400);
      await rejected;
    } finally {
      clearTimeout(retryTimer);
    }
  });

  it('app.open() caps transient startup retries at 10 s instead of burning a 60 s test timeout', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.fake.respond('capture.snapshot', () => {
      throw new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
    });
    await h.start();
    await h.open();
    const started = Date.now();
    const opening = h.handle.openApp!(undefined, { ...operation(), timeoutMs: 60_000 });
    const rejected = expect(opening).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('launched the app, but its screen stayed unreadable'),
    });
    await vi.advanceTimersByTimeAsync(11_000);
    await rejected;
    expect(Date.now() - started).toBeLessThanOrEqual(11_000);
  });

  it('app.open() does not dispatch a readiness snapshot on a new handle if disposed and reopened during retry sleep', async () => {
    vi.useFakeTimers();
    const h = harness();
    let snapshots = 0;
    h.fake.respond('capture.snapshot', () => {
      snapshots += 1;
      if (snapshots === 1) throw new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
      return SETTINGS_SNAPSHOT;
    });
    await h.start();
    const first = await h.open();
    const opening = first.openApp!(undefined, { ...operation(), timeoutMs: 5_000 });
    const rejected = expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await vi.advanceTimersByTimeAsync(50);
    await first.dispose(cleanup());
    await h.open();
    await vi.advanceTimersByTimeAsync(300);
    await rejected;
    expect(snapshots).toBe(1);
  });

  it('app.open() stops retrying and stops taking snapshots on caller cancellation', async () => {
    vi.useFakeTimers();
    const h = harness();
    let snapshots = 0;
    h.fake.respond('capture.snapshot', () => {
      snapshots += 1;
      if (snapshots === 1) throw new AppError('COMMAND_FAILED', "app 'com.apple.Preferences' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
      return SETTINGS_SNAPSHOT;
    });
    await h.start();
    await h.open();
    const controller = new AbortController();
    const opening = h.handle.openApp!(undefined, { ...operation(), signal: controller.signal, timeoutMs: 5_000 });
    const cancelledCheck = expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await cancelledCheck;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(snapshots).toBe(1);
  });
});
