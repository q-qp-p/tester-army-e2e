import { IPHONE_ID, Refusal, unreadable, type DriverMethod } from '../helpers/fake-driver.ts';
import { EngineError } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_ID, SETTINGS_SNAPSHOT } from '../helpers/screens.ts';
import { cleanup, contextOn, harness, openHandle, operation, testCall, IOS_TARGET, type HarnessOptions } from '../helpers/harness.ts';
import { surfaceOf } from '../../src/handle.ts';
import { deferred, observed, screenRootOf } from '../helpers/engine.ts';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (file: import('node:fs').PathLike) => String(file).startsWith('/project/') || fs.existsSync(file) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const start = (bundleId: string, rest: object = {}) => ({ bundleId, relaunch: true, arguments: [], environment: {}, ...rest });
const forward = (bundleId: string, rest: object = {}) => start(bundleId, { relaunch: false, ...rest });
const notOpen = () => new Refusal('APP_NOT_OPEN', "app 'com.apple.Preferences' is not running");
const launchOn = (h: ReturnType<typeof harness>) => h.worker.launch({ signal: new AbortController().signal });

describe('lifecycle', () => {
  it('opens the device once per worker under the session it was handed, launches the app only when asked, and closes on dispose', async () => {
    const h = harness();
    await openHandle(h);
    expect(h.surface.boundDevice).toEqual({ session: `e2e-run_1-${IOS_TARGET}-0`, deviceId: IPHONE_ID, deviceName: 'iPhone 17' });
    expect(h.fake.methods()).toEqual(['openSession', 'openApp', 'snapshot']);
    expect(h.fake.lastArgs('openSession')).toEqual({ platform: 'ios', deviceId: IPHONE_ID });
    expect(h.fake.lastArgs('openApp')).toEqual(start(SETTINGS_ID));

    await h.handle.dispose(cleanup());
    await h.handle.dispose(cleanup());
    await h.open();
    expect(h.fake.of('openApp')).toHaveLength(1);

    await h.worker.dispose(cleanup());
    expect(h.fake.methods().at(-1)).toBe('close');
    await h.worker.dispose(cleanup());
    expect(h.fake.of('close')).toHaveLength(1);

    await h.start({ resource: { binding: { deviceId: 'B', device: 'B' }, session: 'e2e-second' } });
    expect(h.surface.boundDevice).toMatchObject({ session: 'e2e-second', deviceId: 'B' });
  });

  it('app.open() starts the pinned app fresh once, brings it forward after, relaunches on restart, and starts fresh again after close()', async () => {
    const h = harness({ bundleId: 'Settings' });
    await h.start();
    const handle = await h.open();
    const opens = () => h.fake.of('openApp').length;
    await expect(handle.keyboard!.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start(SETTINGS_ID));
    await handle.openApp!(undefined, operation());
    expect(opens()).toBe(2);
    expect(h.fake.lastArgs('openApp')).toEqual(forward(SETTINGS_ID));
    await expect(handle.openApp!({ launchArguments: ['-flag'] }, operation())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('the app is already running; pass { restart: true } or call app.close() first'),
    });
    expect(opens()).toBe(2);
    await handle.openApp!({ restart: true, launchArguments: ['-flag'] }, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start(SETTINGS_ID, { arguments: ['-flag'] }));
    await handle.closeApp!(operation());
    expect(h.fake.lastArgs('closeApp')).toBe(SETTINGS_ID);
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['-flag'] }, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start(SETTINGS_ID, { arguments: ['-flag'] }));
    await handle.openApp!({ app: SETTINGS_ID }, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(forward(SETTINGS_ID));
    await handle.closeApp!(operation());
    expect(h.fake.of('closeApp')).toEqual([SETTINGS_ID, SETTINGS_ID]);
    await expect(handle.openApp!({ app: '' }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await handle.dispose(cleanup());

    const unpinned = harness({}, false);
    await unpinned.start();
    const bare = await unpinned.open();
    await expect(bare.openApp!(undefined, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(unpinned.fake.methods()).not.toContain('openApp');
  });

  it('opens another app for one call and guards launch options per app', async () => {
    const h = harness();
    await h.start();
    const handle = await h.open();
    const app = 'com.example.other';
    await handle.openApp!(undefined, operation());
    await handle.openApp!({ app }, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start(app));
    await expect(handle.openApp!({ app, permissions: 'all' }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handle.openApp!({ app, launchArguments: ['-flag'] }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await handle.openApp!({ app, restart: true, permissions: 'all', launchArguments: ['-flag'] }, operation());
    expect(h.fake.lastArgs('setPermission')).toEqual({ bundleId: app, permission: 'all', state: 'grant' });
    expect(h.fake.lastArgs('openApp')).toEqual(start(app, { arguments: ['-flag'] }));
    await handle.closeApp!(operation());
    expect(h.fake.lastArgs('closeApp')).toBe(SETTINGS_ID);
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start(SETTINGS_ID));
    await handle.openApp!({ app }, operation());
    await handle.reset!(operation());
    expect(h.fake.sent().slice(-2)).toEqual([
      ['clearAppData', SETTINGS_ID],
      ['setPermission', { bundleId: SETTINGS_ID, permission: 'all', state: 'reset' }],
    ]);
    await handle.dispose(cleanup());
  });

  it('leaves the app closed after a storage clear, so app.open() launches it fresh again', async () => {
    const h = harness();
    await h.start();
    const handle = await h.open();
    await handle.openApp!(undefined, operation());
    await handle.reset!(operation());
    expect(h.fake.lastArgs('clearAppData')).toBe(SETTINGS_ID);
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(h.fake.of('openApp')).toHaveLength(1);
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start(SETTINGS_ID));
  });

  it('screen.navigate() starts the pinned app fresh with its first link, then delivers links to it as it runs', async () => {
    const h = harness();
    await h.start();
    const handle = await h.open();
    const navigate = (url: string, options?: object) =>
      handle.navigate!({ url, ...(options === undefined ? {} : { options }) }, { ...operation(), origin: 'test' });
    await navigate('myapp://orders/42');
    expect(h.fake.of('openApp')).toEqual([{ ...start(SETTINGS_ID), url: 'myapp://orders/42' }]);
    expect(h.fake.methods()).not.toContain('snapshot');
    await navigate('https://example.com/verify');
    expect(h.fake.of('openApp').slice(1)).toEqual([forward(SETTINGS_ID, { url: 'https://example.com/verify' })]);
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
    h.fake.list('iPhone 17', 'iPhone 16e');
    const { resources } = await h.prepare();
    const prepared = h.fake.calls.length;
    await openHandle(h, { resource: resources![0]! });
    expect(h.surface.boundDevice).toEqual({ session: `qa-run-run_1-${IOS_TARGET}-0`, deviceId: 'iPhone 16e', deviceName: 'iPhone 16e' });
    expect(h.fake.methods(prepared)).toEqual(['openSession']);
  });

  it('starts each worker on the device prepare bound it, in this process or another, under its slot\'s session', async () => {
    const pool = ['iPhone 17', 'iPhone 17 Pro'] as const;
    const h = harness({ device: pool, session: 'qa' });
    h.fake.list(...pool);
    const { resources } = await h.prepare({ demand: 2 });
    expect(resources?.map(({ session }) => session)).toEqual([`qa-run_1-${IOS_TARGET}-0`, `qa-run_1-${IOS_TARGET}-1`]);

    const second = harness({ device: pool, session: 'qa' });
    await second.start({ resource: resources![1]! });
    expect(second.fake.of('openSession')).toEqual([{ platform: 'ios', deviceId: 'iPhone 17 Pro' }]);
    expect(second.surface.boundDevice.session).toBe(`qa-run_1-${IOS_TARGET}-1`);
  });

  it('reports extra context cleanup failures after disposing every device', async () => {
    const target = harness({ device: ['iPhone 17', 'iPhone 17 Pro', 'iPhone 16'] });
    target.fake.list('iPhone 17', 'iPhone 17 Pro', 'iPhone 16');
    await openHandle(target);
    const second = await launchOn(target);
    const third = await launchOn(target);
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
    h.fake.list({ name: 'iPhone 17', id: IPHONE_ID }, 'iPhone 17 Pro');
    await openHandle(h);
    const second = await launchOn(h);
    expect(surfaceOf(second)!.boundDevice).toEqual({
      session: expect.stringMatching(new RegExp(`^e2e-run_1-${IOS_TARGET}-0-ctx-[0-9a-f]{8}$`)),
      deviceId: 'iPhone 17 Pro',
      deviceName: 'iPhone 17 Pro',
    });
    await second.dispose(cleanup());
    expect(h.fake.calls.filter(({ method }) => method === 'close').map(({ device }) => device)).toEqual(['iPhone 17 Pro']);
    await (await launchOn(h)).dispose(cleanup());

    const single = harness({ device: 'iPhone 17' });
    await openHandle(single);
    await expect(launchOn(single)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('another context needs another ios device'),
    });
  });

  it('gives a context the device that another one is still letting go of', async () => {
    const h = harness({ device: ['A', 'B'] });
    h.fake.list('A', 'B');
    await openHandle(h, { resource: { binding: { deviceId: 'A', device: 'A' }, session: 'e2e-run-1-0' } });
    const second = await launchOn(h);
    const finish = deferred();
    h.fake.respond('close', () => finish.promise);
    const leaving = second.dispose(cleanup());
    await vi.waitFor(() => expect(h.fake.of('close')).toHaveLength(1));
    const third = h.worker.launch({ signal: new AbortController().signal, overrides: { device: 'B' } });
    expect(h.fake.reserved).toContain('B');
    finish.resolve();
    expect(surfaceOf(await third)!.boundDevice.deviceId).toBe('B');
    await leaving;

    const first = h.handle.dispose(cleanup());
    expect(surfaceOf(await h.open())!.boundDevice.deviceId).toBe('A');
    await first;
    await h.worker.dispose(cleanup());
    expect(h.fake.reserved.size).toBe(0);
  });

  it('gives two waiting contexts the devices of one that closes and one that starts to meanwhile', async () => {
    const h = harness({ device: ['A', 'B', 'C'] });
    h.fake.list('A', 'B', 'C');
    await openHandle(h, { resource: { binding: { deviceId: 'A', device: 'A' }, session: 'e2e-run-1-0' } });
    const [second, third] = [await launchOn(h), await launchOn(h)];
    const closes = { B: deferred(), C: deferred() };
    h.fake.respond('close', (_args, _call, device) => closes[device as 'B' | 'C'].promise);
    const leaving = [second.dispose(cleanup())];
    const waiting = Promise.all([launchOn(h), launchOn(h)]);
    leaving.push(third.dispose(cleanup()));
    closes.B.resolve();
    await leaving[0];
    await new Promise(setImmediate);
    closes.C.resolve();
    expect((await waiting).map((handle) => surfaceOf(handle)!.boundDevice.deviceId).toSorted()).toEqual(['B', 'C']);
    await Promise.all(leaving);
  });

  it('opens a named device that is free while another context still closes', async () => {
    const h = harness({ device: ['A', 'B', 'C'] });
    h.fake.list('A', 'B', 'C');
    await openHandle(h, { resource: { binding: { deviceId: 'A', device: 'A' }, session: 'e2e-run-1-0' } });
    const second = await launchOn(h);
    const finish = deferred();
    h.fake.respond('close', (_args, _call, device) => (device === 'B' ? finish.promise : undefined));
    const leaving = second.dispose(cleanup());
    const third = await h.worker.launch({ signal: new AbortController().signal, overrides: { device: 'C' } });
    expect(surfaceOf(third)!.boundDevice.deviceId).toBe('C');
    expect(h.fake.reserved).toContain('B');
    finish.resolve();
    await leaving;
  });

  it('is disposed once a context that was closing has let go of its device', async () => {
    const h = harness({ device: ['A', 'B'] });
    h.fake.list('A', 'B');
    await openHandle(h, { resource: { binding: { deviceId: 'A', device: 'A' }, session: 'e2e-run-1-0' } });
    const second = await launchOn(h);
    const finish = deferred();
    h.fake.respond('close', (_args, _call, device) => (device === 'B' ? finish.promise : undefined));
    const leaving = second.dispose(cleanup());
    const disposed = h.worker.dispose(cleanup()).then(() => [...h.fake.reserved]);
    await vi.waitFor(() => expect(h.fake.of('close')).toHaveLength(2));
    await new Promise(setImmediate);
    finish.resolve();
    expect(await disposed).toEqual([]);
    await leaving;
  });

  it('refuses an open whose signal already aborted, taking neither the worker\'s device nor another one', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    h.fake.list({ name: 'iPhone 17', id: IPHONE_ID }, 'iPhone 17 Pro');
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

  it('gives two contexts opened at once distinct devices, booting each shut-down simulator once', async () => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro', 'iPhone Air'] });
    h.fake.list({ name: 'iPhone 17', id: IPHONE_ID }, { name: 'iPhone 17 Pro', booted: false }, { name: 'iPhone Air', booted: false });
    await openHandle(h);
    const [second, third] = await Promise.all([launchOn(h), launchOn(h)]);
    expect(new Set(h.fake.of('bootDevice'))).toEqual(new Set([['ios', 'iPhone 17 Pro'], ['ios', 'iPhone Air']]));
    expect([second, third].map((handle) => surfaceOf(handle)!.boundDevice.deviceId).toSorted()).toEqual(['iPhone 17 Pro', 'iPhone Air']);
    await second.dispose(cleanup());
    await third.dispose(cleanup());
  });

  it.each<{ hung: DriverMethod; answers: boolean; what: string }>([
    { hung: 'bootDevice', answers: true, what: 'its device boots' },
    { hung: 'openSession', answers: true, what: 'its device opens' },
    { hung: 'openSession', answers: false, what: 'its device opens, and never answers' },
  ])('stops a second context opening when the worker is disposed while $what', async ({ hung, answers }) => {
    const h = harness({ device: ['iPhone 17', 'iPhone 17 Pro'] });
    h.fake.list({ name: 'iPhone 17', id: IPHONE_ID }, { name: 'iPhone 17 Pro', booted: false });
    await openHandle(h);
    const reached = deferred();
    const finish = deferred();
    h.fake.respond(hung, async () => {
      reached.resolve();
      await finish.promise;
      return hung === 'bootDevice' ? { id: 'iPhone 17 Pro', name: 'iPhone 17 Pro' } : undefined;
    });
    const opening = launchOn(h);
    const refused = expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE', message: 'this mobile worker was disposed while a context opened on it' });
    await reached.promise;
    await h.worker.dispose({ signal: AbortSignal.timeout(5_000), timeoutMs: 5_000 });
    if (answers) finish.resolve();
    await refused;
    const closed = () => h.fake.calls.filter(({ method }) => method === 'close').map(({ device }) => device);
    await vi.waitFor(() => expect(closed()).toEqual([IPHONE_ID, ...(answers && hung === 'openSession' ? ['iPhone 17 Pro'] : [])]));
    expect(h.runtime.open.size).toBe(0);
    await expect(launchOn(h)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('fails context device members kept past their handle with INVALID_STATE instead of driving the next handle', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextOn(h.handle);
    await device.home();
    await h.handle.dispose(cleanup());
    await h.open();
    const homes = h.fake.of('home').length;
    await expect(device.home()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(() => device.unstable_raw).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(h.fake.of('home')).toHaveLength(homes);
    await contextOn(h.handle).home();
    expect(h.fake.of('home')).toHaveLength(homes + 1);
  });

  it('never hands a second context the device the first one drives under the `session` option', async () => {
    const h = harness({ device: undefined, session: 'qa' });
    h.fake.list('A');
    await openHandle(h, { resource: null });
    expect(h.surface.boundDevice).toMatchObject({ session: expect.stringMatching(/^qa-[0-9a-f_]{36}-t[0-9a-f]{8}-0$/), deviceId: 'A' });
    await expect(launchOn(h)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    h.fake.list('A', 'B');
    const second = await launchOn(h);
    expect(surfaceOf(second)!.boundDevice).toMatchObject({ session: expect.stringMatching(/^qa-[0-9a-f_]{36}-t[0-9a-f]{8}-0-ctx-[0-9a-f]{8}$/), deviceId: 'B' });
    await second.dispose(cleanup());
  });

  it('binds a worker to the device E2E_DEVICE names and a second context to another free one', async () => {
    vi.stubEnv('E2E_DEVICE', 'A');
    const h = harness({ device: undefined });
    h.fake.list('B', 'A');
    await openHandle(h, { resource: null });
    expect(h.surface.boundDevice).toMatchObject({ deviceId: 'A' });
    const second = await h.worker.launch({ signal: new AbortController().signal });
    expect(surfaceOf(second)!.boundDevice).toMatchObject({ deviceId: 'B' });
    await second.dispose(cleanup());
  });

  it('opens a second context on a UDID given in lowercase, which booting answers in uppercase', async () => {
    const udid = '6F1C7E2A-8D4B-4F3A-9C1E-2B7D5A9E0F13';
    const h = harness({ device: 'A' });
    h.fake.list('A', { id: udid, name: 'iPhone 17 Pro' });
    h.fake.respond('bootDevice', () => ({ id: udid, name: 'iPhone 17 Pro', platform: 'ios', kind: 'simulator', booted: true }));
    await openHandle(h);
    const second = await h.worker.launch({ signal: new AbortController().signal, overrides: { device: udid.toLowerCase() } });
    expect(surfaceOf(second)!.boundDevice).toMatchObject({ deviceId: udid });
    await second.dispose(cleanup());
  });

  it('opens the first context on the worker\'s own device when a launch spells its name with an underscore', async () => {
    const h = harness({ device: 'iPhone 17' });
    h.fake.list({ id: 'U-17', name: 'iPhone 17' });
    await h.start({ resource: (await h.prepare()).resources![0]! });
    await h.open({ overrides: { device: 'iphone_17' } });
    expect(h.surface.boundDevice).toMatchObject({ deviceId: 'U-17' });
  });

  it('waits for a device that is listed as booted to finish booting before a second context opens on it', async () => {
    const h = harness({ device: ['A', 'B'] });
    h.fake.list('A', 'B');
    await openHandle(h, { resource: { binding: { deviceId: 'A', device: 'A' }, session: 'e2e-run-1-0' } });
    const steps: string[] = [];
    h.fake.respond('bootDevice', async ([platform, id]) => {
      steps.push('boot started');
      await new Promise((resolve) => setImmediate(resolve));
      steps.push('boot finished');
      return { id, name: id, platform, kind: 'simulator', booted: true };
    });
    h.fake.respond('openSession', ({ deviceId }) => {
      steps.push(`opened ${deviceId}`);
    });
    const second = await h.open();
    expect(steps).toEqual(['boot started', 'boot finished', 'opened B']);
    await second.dispose(cleanup());
  });

  it('starts a worker without prepare on the first device no other session holds, under a run id of its own', async () => {
    const pool = ['iPhone 17', 'iPhone 17 Pro'] as const;
    const h = harness({ device: pool });
    h.fake.list(...pool);
    h.fake.holdElsewhere('iPhone 17');
    await h.start({ resource: null });
    expect(h.surface.boundDevice).toEqual({ session: expect.stringMatching(/^e2e-[0-9a-f_]{36}-t[0-9a-f]{8}-0$/), deviceId: 'iPhone 17 Pro', deviceName: 'iPhone 17 Pro' });

    const taken = harness({ device: pool });
    taken.fake.list(...pool);
    taken.fake.holdElsewhere(...pool);
    await expect(taken.start({ resource: null })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('no free ios device for this worker'),
    });
  });

  it('lets a replacement worker open the device again, since a worker closes its own driver alone', async () => {
    const h = harness();
    for (const reuse of [true, false]) {
      await h.start();
      await h.worker.dispose(cleanup(reuse));
    }
    expect(h.fake.methods()).toEqual(['openSession', 'close', 'openSession', 'close']);
  });

  it('carries the configured settle window on actions, and none when settle is false; both budgets are non-negative integers', async () => {
    const slow = harness({ settle: 600, transition: 0 });
    await openHandle(slow);
    const node = await observed(slow, 'About');
    await slow.handle.perform!(node.ref, { kind: 'tap' }, operation());
    expect(slow.fake.lastArgs('settle')).toMatchObject({ quietMs: 600 });

    const none = harness({ settle: false });
    await openHandle(none);
    const target = await observed(none, 'About');
    await none.handle.perform!(target.ref, { kind: 'tap' }, operation());
        await none.handle.back!(operation());
        const screen = await screenRootOf(none);
    await none.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
    expect(none.fake.lastArgs('swipe')).toEqual({ from: { x: 195, y: 633 }, to: { x: 195, y: 211 }, durationMs: 400 });
    expect(none.fake.methods()).not.toContain('settle');

    const step = testCall();
    const slowScreen = await screenRootOf(slow);
    const settles = slow.fake.of('settle').length;
    await slow.handle.perform!(slowScreen.ref, { kind: 'swipe', direction: 'up', distance: 0.25, durationMs: 400 }, step);
    expect(slow.fake.lastArgs('swipe')).toEqual({ from: { x: 195, y: 211 }, to: { x: 195, y: 422 }, durationMs: 400 });
    expect(slow.fake.of('settle')).toHaveLength(settles);

    expect(() => harness({ settle: -1 })).toThrow(/non-negative integer/);
    expect(() => harness({ settle: 1.5 })).toThrow(/non-negative integer/);
    expect(() => harness({ transition: -5 })).toThrow(/non-negative integer/);
    expect(() => harness({ transition: 0.5 })).toThrow(/non-negative integer/);
  });

  it.each([
    [{ device: '' }, /must not be blank/],
    [{ device: ['iPhone 17', ' '] }, /must not be blank/],
    [{ device: [] }, /empty pool/],
    [{ device: { name: 'cloud' } }, /provider works with mobile\(\) from @e2e-dev\/mobile;/],
  ] as const)('rejects a blank device name, an empty pool, or a device provider at config time: %j', (options, message) => {
    expect(() => harness(options as HarnessOptions)).toThrow(message);
  });

  it('rejects invalid session, snapshot, and videoTouches values', () => {
    expect(() => harness({ session: 42 } as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'mobile: `session` must be a string, got 42' }),
    );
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
  });

  it('keeps worker slots reserved and rechecks dedicated clients before each device acquisition', async () => {
    const h = harness({ device: undefined });
    h.fake.list('A', 'B');
    const { resources, reservedResources } = await h.prepare({ demand: 2 });
    const worker0 = harness({ device: undefined });
    worker0.fake.list('A', 'B', 'C');
    const reserved = [...reservedResources!, 'C'];
    await worker0.start({ resource: resources![0]!, getReservedResources: async () => [...reserved] });
    await worker0.open();
    await expect(worker0.open()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(worker0.open({ overrides: { device: 'C' } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    reserved.pop();
    reserved.push('D');
    worker0.fake.list('D', 'E', 'C');
    await expect(worker0.open({ overrides: { device: 'D' } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await worker0.open({ overrides: { device: 'C' } });
    expect(worker0.surface.boundDevice.deviceId).toBe('C');
  });

  it('installs nothing on its own; app.install() with no path installs the engine build and pins what it installed', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    await h.start();
    await h.open();
    expect(h.fake.methods()).toEqual(['openSession']);

    expect(await h.surface.installApp(undefined, {}, operation())).toEqual({ app: 'com.example.app', bundleId: 'com.example.app' });
    expect(h.fake.lastArgs('installApp')).toEqual({ path: '/project/build/App.app', reinstall: false });
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start('com.example.app'));
    await h.handle.reset!(operation());
    expect(h.fake.lastArgs('clearAppData')).toBe('com.example.app');
    expect(h.fake.of('installApp')).toHaveLength(1);

    await h.surface.installApp('build/App.app', {}, operation());
    expect(h.fake.lastArgs('installApp')).toEqual({ path: '/project/build/App.app', reinstall: false });
    await h.surface.installApp('other/Other.app', {}, operation());
    expect(h.fake.lastArgs('installApp')).toEqual({ path: '/project/other/Other.app', reinstall: false });
    expect(h.surface.pinnedApp).toBe('com.example.app');
  });

  it('unpins the build installApp pinned once uninstallApp removes it', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, operation());
    expect(h.surface.pinnedApp).toBe('com.example.app');
    expect(await h.surface.uninstallApp(undefined, operation())).toBe(true);
    expect(h.fake.lastArgs('uninstallApp')).toBe('com.example.app');
    expect(h.surface.pinnedApp).toBeUndefined();
    await expect(h.handle.openApp!({ restart: true }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('app.install()'),
    });
    expect(h.fake.methods()).not.toContain('openApp');
  });

  it('unpins the installed build when uninstallApp is given its display name', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('listApps', () => [{ bundleId: 'com.example.app', name: 'Example', system: false }]);
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, operation());
    expect(await h.surface.uninstallApp('Example', operation())).toBe(true);
    expect(h.surface.pinnedApp).toBeUndefined();
  });

  it('drops a handle located before uninstallApp', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: 'com.example.app' }));
    h.fake.respond('listApps', () => [{ bundleId: 'com.example.app', name: 'Example', system: false }]);
    const about = await observed(h, 'About');
    await h.surface.uninstallApp('Example', operation());
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('pins the package an Android install reports, or the one the caller names', async () => {
    const h = harness({ appPath: './build/app.apk', platform: 'android' }, false);
    h.fake.respond('installApp', ({ bundleId = 'dev.example.app' }) => ({ bundleId, system: false }));
    await h.start();
    await h.open();
    expect(await h.surface.installApp(undefined, {}, operation())).toEqual({ app: 'dev.example.app', bundleId: 'dev.example.app' });
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('openApp')).toEqual(start('dev.example.app'));
    await h.surface.installApp(undefined, { app: 'dev.example.named' }, operation());
    expect(h.fake.lastArgs('installApp')).toEqual({ path: '/project/build/app.apk', reinstall: false, bundleId: 'dev.example.named' });
    expect(h.surface.pinnedApp).toBe('dev.example.named');
  });

  it('installs the engine build under the pinned app, and keeps opening the pinned app', async () => {
    const h = harness({ bundleId: 'com.example.app', appPath: '/builds/app.apk', platform: 'android' });
    await openHandle(h);
    expect(h.fake.methods()).toEqual(['openSession', 'openApp', 'snapshot']);
    await h.surface.installApp(undefined, {}, operation());
    expect(h.fake.lastArgs('installApp')).toEqual({ path: '/builds/app.apk', reinstall: false, bundleId: 'com.example.app' });
    expect(h.fake.lastArgs('openApp')).toEqual(start('com.example.app'));
  });

  it('refuses installApp() without a build, and reports a build that does not install as the install step', async () => {
    const none = harness();
    await openHandle(none);
    await expect(none.surface.installApp(undefined, {}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const h = harness({ appPath: './missing.app' }, false);
    h.fake.respond('installApp', () => {
      throw new Error('no such file: missing.app');
    });
    await h.start();
    await expect(h.surface.installApp(undefined, {}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(h.fake.methods()).toEqual(['openSession', 'installApp']);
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
    h.fake.list({ name: 'iPhone 17', id: IPHONE_ID }, 'iPhone 17 Pro');
    await openHandle(h);
    const second = await launchOn(h);
    h.fake.respond('close', () => new Promise(() => undefined));
    await expect(second.dispose({ signal: AbortSignal.abort() })).resolves.toBeUndefined();
    await expect(h.worker.dispose({ signal: AbortSignal.abort() })).resolves.toBeUndefined();
  });

  it('app.open() fails at once on a non-transient readiness snapshot error', async () => {
    const h = harness();
    h.fake.respond('snapshot', () => {
      throw new Refusal('ENGINE_FAILURE', 'the runner stopped answering');
    });
    await h.start();
    await h.open();
    await expect(h.handle.openApp!(undefined, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('the runner stopped answering'),
    });
    expect(h.fake.methods()).toEqual(['openSession', 'openApp', 'snapshot']);
  });

  it.each([
    { platform: 'ios' as const, what: 'an app that is not running yet', refusal: notOpen },
    { platform: 'android' as const, what: 'a screen that is not readable yet', refusal: unreadable },
  ])('app.open() on $platform reads again after $what', async ({ platform, refusal }) => {
    vi.useFakeTimers();
    const h = harness({ platform });
    let snapshots = 0;
    h.fake.respond('snapshot', () => {
      snapshots += 1;
      if (snapshots <= 2) throw refusal();
      return SETTINGS_SNAPSHOT;
    });
    await h.start();
    await h.open();
    const opened = h.handle.openApp!(undefined, { ...operation(), timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(opened).resolves.toBeUndefined();
    expect(snapshots).toBe(3);
    expect(h.fake.of('openApp')).toHaveLength(1);
    expect(h.fake.lastArgs('snapshot')).toEqual({ interactiveOnly: true });
  });

  it('app.open() aborts the driver call on a stalled capture so the worker can open a new handle cleanly', async () => {
    vi.useFakeTimers();
    const h = harness();
    let aborted = false;
    h.fake.respond('snapshot', (_args, { signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        resolve(SETTINGS_SNAPSHOT);
      }, { once: true });
    }));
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

    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    const second = await h.open();
    await expect(second.openApp!(undefined, operation())).resolves.toBeUndefined();
  });

  it('app.open() anchors the 10 s APP_NOT_OPEN cap at the first failure and lets slow Android launch screens use the full timeout', async () => {
    vi.useFakeTimers();
    const ios = harness();
    let iosCalls = 0;
    ios.fake.respond('snapshot', () => {
      iosCalls += 1;
      if (iosCalls === 1) {
        return new Promise((_, reject) =>
          setTimeout(() => reject(notOpen()), 9_800),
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
    const startedAt = Date.now();
    android.fake.respond('snapshot', () => {
      if (Date.now() - startedAt < 12_000) {
        throw unreadable();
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
    h.fake.respond('snapshot', () => new Promise(() => undefined));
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
    h.fake.respond('snapshot', () => {
      retryCalls += 1;
      if (retryCalls === 1) throw notOpen();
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

  it('app.open() fails when the iOS app left the front as it started, and starts it again on the next open', async () => {
    vi.useFakeTimers();
    const h = harness({ launchArguments: ['-Mode', 'audit'] });
    let front: { bundleId: string } | null = null;
    let readMs = 1_000;
    h.fake.respond('snapshot', () => {
      vi.setSystemTime(Date.now() + readMs);
      return { ...SETTINGS_SNAPSHOT, appName: ' ', appBundleId: 'com.apple.springboard' };
    });
    const pastTimeout: number[] = [];
    let endsAt = Infinity;
    h.fake.respond('foregroundApp', (_args, call) => {
      pastTimeout.push(Math.max(0, Date.now() + call.timeoutMs - endsAt));
      return front;
    });
    await h.start();
    await h.open();
    endsAt = Date.now() + 10_000;
    const rejected = expect(h.handle.openApp!(undefined, { ...operation(), timeoutMs: 10_000 })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.stringContaining('the home screen is in front now'),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(pastTimeout[0], 'the slow screen read uses up the same timeout').toBe(0);
    readMs = 0;

    const calls = h.fake.calls.length;
    const options = { launchArguments: ['-Mode', 'demo'] };
    await expect(h.handle.openApp!(options, operation()), 'the app may be in the background, where it ignores them').rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('may still be running; pass { restart: true }'),
    });
    expect(h.fake.calls.slice(calls).map((call) => call.method)).not.toContain('openApp');

    const reopened = h.handle.openApp!(undefined, operation());
    await vi.advanceTimersByTimeAsync(500);
    front = { bundleId: SETTINGS_ID };
    await vi.advanceTimersByTimeAsync(500);
    await expect(reopened, 'a system alert covers the app that still runs').resolves.toBeUndefined();
    expect(h.fake.lastArgs('openApp')).toMatchObject({ arguments: ['-Mode', 'audit'] });
  });

  it('app.open() caps transient startup retries at 10 s instead of burning a 60 s test timeout', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.fake.respond('snapshot', () => {
      throw notOpen();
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
    h.fake.respond('snapshot', () => {
      snapshots += 1;
      if (snapshots === 1) throw notOpen();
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
    h.fake.respond('snapshot', () => {
      snapshots += 1;
      if (snapshots === 1) throw notOpen();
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
