import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceInfo, Refusal, type DriverMethod } from '../helpers/fake-driver.ts';
import { ANDROID_APP_PACKAGE, SETTINGS_ID, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/screens.ts';
import { navigationLabel } from '@e2e-dev/core/engine';
import { harness, navigatorFor, openHandle, operation, recordedExtensions, stepFactory, UNREAD_SCREEN } from '../helpers/harness.ts';
import { deferred, remoteTool } from '../helpers/engine.ts';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (file: import('node:fs').PathLike) => String(file).startsWith('/project/') || fs.existsSync(file) };
});

afterEach(() => {
  vi.useRealTimers();
});

function opening(bundleId: string, given: Record<string, unknown> = {}): [string, unknown] {
  return ['openApp', { bundleId, relaunch: true, arguments: [], environment: {}, ...given }];
}

describe('context apps and settings', () => {
  const { steps, labelOf, appFor, contextFor } = recordedExtensions();

  it('puts the locator, keyboard, navigate, and back on screen and the builds on app, not on context', async () => {
    const h = harness();
    await openHandle(h);
    const extension = h.handle.extend!(stepFactory(), UNREAD_SCREEN);
    for (const moved of ['viewport', 'locator', 'keyboard', 'dismissKeyboard', 'isKeyboardShown', 'back', 'openLink', 'openApp', 'closeApp', 'installApp', 'uninstallApp', 'isAppInstalled']) expect(extension.context).not.toHaveProperty(moved);
    expect(Object.keys(extension.app ?? {})).toEqual(['install', 'uninstall', 'isInstalled']);
    const screen = extension.screen!(UNREAD_SCREEN, stepFactory()) as { locator(selector: string): unknown };
    expect(Object.keys(screen)).toEqual(['viewport', 'locator']);
    expect(() => screen.locator('id=ABOUT')).toThrow(expect.objectContaining({ code: 'INVALID_LOCATOR' }));
    const core = { type: async () => undefined, press: async () => undefined, dismiss: async () => undefined };
    const keyboard = extension.keyboard!(core, stepFactory());
    expect(Object.keys(keyboard)).toEqual(['type', 'press', 'dismiss', 'isShown']);
    expect(keyboard.type).toBe(core.type);
    expect(keyboard).toHaveProperty('dismiss', core.dismiss);
  });

  it('forgets every launch alias when reinstalling by bundle id and allows fresh launch arguments', async () => {
    const h = harness();
    h.fake.respond('openApp', () => ({ name: 'Settings', bundleId: 'com.apple.Preferences' }));
    const handle = await openHandle(h);
    h.fake.respond('installApp', () => ({ bundleId: 'com.apple.Preferences' }));
    await appFor(h).install('/project/b/App.app', { app: 'com.apple.Preferences', reinstall: true });
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['--fresh'] }, operation());
    expect(h.fake.lastArgs('openApp')).toMatchObject({ bundleId: SETTINGS_ID, relaunch: true, arguments: ['--fresh'] });
  });

  it('launches the pinned app afresh after an upgrade of it, and not after an install of another app', async () => {
    const h = harness({ launchArguments: ['-Mode', 'audit'] });
    h.fake.respond('openApp', () => ({ name: 'Settings', bundleId: SETTINGS_ID }));
    const handle = await openHandle(h);
    const open = async (options?: { readonly launchArguments: string[] }): Promise<unknown> => {
      await handle.openApp!(options, operation());
      return h.fake.lastArgs('openApp');
    };
    h.fake.respond('installApp', () => ({ bundleId: 'com.example.helper' }));
    await appFor(h).install('/project/b/Helper.app');
    await handle.observe!({}, operation());
    expect(await open()).toMatchObject({ relaunch: false, arguments: [] });

    h.fake.respond('installApp', () => ({ bundleId: SETTINGS_ID }));
    await appFor(h).install('/project/b/App.app');
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await open()).toMatchObject({ relaunch: true, arguments: ['-Mode', 'audit'] });
    await appFor(h).install('/project/b/App.app');
    expect(await open({ launchArguments: ['--fresh'] })).toMatchObject({ relaunch: true, arguments: ['--fresh'] });
  });

  it('starts an app that a permission change may have ended with its launch arguments, without restarting one that still runs', async () => {
    const h = harness({ launchArguments: ['-Mode', 'audit'], permissions: { camera: 'grant' } });
    const handle = await openHandle(h);
    const show = (front: string | null): void => h.fake.respond('foregroundApp', () => (front === null ? null : { bundleId: front }));
    const change = async (after: string | null, before: string | null = SETTINGS_ID): Promise<number> => {
      show(before);
      h.fake.respond('setPermission', () => show(after));
      await contextFor(h).setPermission('camera', 'deny');
      return h.fake.calls.length;
    };
    const launchArguments = ['--fresh'];

    let before = await change(SETTINGS_ID);
    await expect(handle.openApp!({ launchArguments }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await handle.openApp!(undefined, operation());
    expect(h.fake.sent(before)).toEqual([opening(SETTINGS_ID, { relaunch: false })]);

    before = await change(null);
    await handle.openApp!(undefined, operation());
    expect(h.fake.sent(before), 'the arguments reach it only if it has to start, and the test keeps its permission').toEqual([
      opening(SETTINGS_ID, { relaunch: false, arguments: ['-Mode', 'audit'] }),
    ]);

    before = await change(null);
    await handle.openApp!({ launchArguments }, operation());
    expect(h.fake.sent(before)).toEqual([opening(SETTINGS_ID, { relaunch: false, arguments: launchArguments })]);

    before = await change('com.example.other', 'com.example.other');
    await expect(handle.openApp!({ launchArguments }, operation()), 'it may run in the background').rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('may still be running'),
    });
    expect(h.fake.sent(before)).toEqual([]);
    await handle.openApp!({ launchArguments, restart: true }, operation());
    expect(h.fake.lastArgs('openApp')).toMatchObject({ relaunch: true, arguments: launchArguments });

    before = await change(null);
    await navigatorFor(h)('myapp://orders/42');
    expect(h.fake.sent(before)).toEqual([opening(SETTINGS_ID, { relaunch: false, arguments: ['-Mode', 'audit'], url: 'myapp://orders/42' })]);

    before = h.fake.calls.length;
    await handle.openApp!(undefined, operation());
    expect(h.fake.of('foregroundApp', before)).toEqual([]);
  });

  it('starts an app that crashed as a restart does, with its launch arguments and permissions', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE, launchArguments: { audit: true }, permissions: { camera: 'grant' } });
    const handle = await openHandle(h);
    h.fake.respond('openApp', ({ bundleId, relaunch }) => {
      if (!relaunch) throw new Refusal('APP_CRASHED', `${bundleId} crashed`);
      return { bundleId };
    });
    const url = 'myapp://orders/42';
    const grant = ['setPermission', { bundleId: ANDROID_APP_PACKAGE, permission: 'camera', state: 'grant' }];
    for (const [act, given] of [[() => handle.openApp!(undefined, operation()), {}], [() => navigatorFor(h)(url), { url }]] as const) {
      const before = h.fake.calls.length;
      await act();
      expect(h.fake.sent(before)).toEqual([
        opening(ANDROID_APP_PACKAGE, { relaunch: false, ...given }),
        grant,
        opening(ANDROID_APP_PACKAGE, { arguments: ['--ez', 'audit', 'true'], ...given }),
      ]);
    }
  });

  it.each([[true, 1], [false, 0]])('closes an app whose first link failed after it was delivered: %s', async (delivered, closes) => {
    const h = harness();
    await h.start();
    await h.open();
    h.fake.respond('openApp', () => {
      throw new Refusal('ENGINE_FAILURE', 'the link was refused', { delivered });
    });
    await expect(navigatorFor(h)('myapp://orders/42')).rejects.toMatchObject({ code: expect.any(String) });
    await h.handle.closeApp!(operation());
    expect(h.fake.of('closeApp')).toHaveLength(closes);
  });

  it('drops the nodes of the last screen after a link started the app again and failed', async () => {
    const h = harness();
    const handle = await openHandle(h);
    const [about] = await handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } }, operation());
    h.fake.respond('foregroundApp', () => ({ bundleId: SETTINGS_ID }));
    h.fake.respond('setPermission', () => h.fake.respond('foregroundApp', () => null));
    await contextFor(h).setPermission('camera', 'deny');
    h.fake.respond('openApp', () => {
      h.fake.respond('foregroundApp', () => ({ bundleId: SETTINGS_ID }));
      throw new Refusal('ENGINE_FAILURE', 'the link was refused', { delivered: true });
    });
    await expect(navigatorFor(h)('myapp://orders/42')).rejects.toMatchObject({ code: expect.any(String) });
    await expect(handle.measureViewportIntersection!(about!.ref, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
  });

  it('reads an app whose first link failed only when it is in front', async () => {
    const read = async (front: string): Promise<unknown> => {
      const h = harness();
      await h.start();
      await h.open();
      h.fake.respond('foregroundApp', () => ({ bundleId: front }));
      h.fake.respond('openApp', () => {
        throw new Refusal('ENGINE_FAILURE', 'the link was refused', { delivered: true });
      });
      await expect(navigatorFor(h)('myapp://orders/42')).rejects.toMatchObject({ code: expect.any(String) });
      return h.handle.observe!({}, operation());
    };
    await expect(read(SETTINGS_ID)).resolves.toBeDefined();
    await expect(read('com.example.other')).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('reads no screen after the restart of a crashed app ran out of time', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE });
    const handle = await openHandle(h);
    h.fake.respond('openApp', ({ relaunch }) => {
      throw relaunch ? new Refusal('TIMEOUT', 'ran out of time', { delivered: true }) : new Refusal('APP_CRASHED', 'crashed');
    });
    h.fake.respond('foregroundApp', () => {
      throw new Refusal('TIMEOUT', 'no time left');
    });
    await expect(navigatorFor(h)('myapp://orders/42')).rejects.toMatchObject({ code: expect.any(String) });
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('starts an app afresh after a link failed to bring it to the front, and can still close it', async () => {
    const h = harness();
    const handle = await openHandle(h);
    const failLink = async (): Promise<void> => {
      h.fake.respond('foregroundApp', () => ({ bundleId: SETTINGS_ID }));
      h.fake.respond('setPermission', () => h.fake.respond('foregroundApp', () => null));
      await contextFor(h).setPermission('camera', 'deny');
      h.fake.respond('openApp', () => {
        throw new Refusal('APP_NOT_OPEN', 'it did not come to the front', { delivered: true });
      });
      await expect(navigatorFor(h)('myapp://orders/42')).rejects.toMatchObject({ code: expect.any(String) });
      h.fake.respond('openApp', () => ({ bundleId: SETTINGS_ID }));
    };
    await failLink();
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await navigatorFor(h)('myapp://orders/42');
    expect(h.fake.lastArgs('openApp')).toMatchObject({ relaunch: true, url: 'myapp://orders/42' });
    await failLink();
    await handle.openApp!({ launchArguments: ['--fresh'] }, operation());
    expect(h.fake.lastArgs('openApp')).toMatchObject({ relaunch: true, arguments: ['--fresh'] });
    await failLink();
    await handle.closeApp!(operation());
    expect(h.fake.of('closeApp')).toHaveLength(1);
  });

  it('closes only a pinned app the handle launched, once, even across an unfinished launch', async () => {
    const h = harness();
    await h.start();
    await h.open();
    await h.handle.closeApp!(operation());
    const launch = deferred<object>();
    h.fake.respond('openApp', () => launch.promise);
    const opened = h.handle.openApp!(undefined, operation());
    await vi.waitFor(() => expect(h.fake.methods()).toContain('openApp'));
    const closed = h.handle.closeApp!(operation());
    expect(h.fake.methods()).not.toContain('closeApp');
    launch.resolve({ name: 'Settings', bundleId: 'com.apple.Preferences' });
    await Promise.all([opened, closed]);
    await h.handle.closeApp!(operation());
    expect(h.fake.of('closeApp')).toHaveLength(1);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.closeApp!(operation());
    expect(h.fake.of('closeApp')).toHaveLength(1);
  });

  it('ends a session opened by a link to another app without terminating either app', async () => {
    const h = harness();
    await h.start();
    await h.open();
    h.fake.respond('openApp', () => ({ bundleId: 'com.example.other' }));
    await navigatorFor(h)('https://example.com', { app: 'com.example.other' });
    const before = h.fake.calls.length;
    await h.handle.closeApp!(operation());
    await h.handle.closeApp!(operation());
    expect(h.fake.methods(before)).toEqual([]);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(h.handle.keyboard!.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it.each(['close', 'uninstall'] as const)('waits for a pending launch before %s', async (action) => {
    const h = harness();
    await h.start();
    await h.open();
    const launch = deferred<object>();
    h.fake.respond('openApp', () => launch.promise);
    const controller = new AbortController();
    const pending = Promise.allSettled([h.handle.openApp!(undefined, operation(controller.signal))]);
    await vi.waitFor(() => expect(h.fake.methods()).toContain('openApp'));
    if (action === 'close') {
      controller.abort({ name: 'EngineError', code: 'OPERATION_TIMEOUT' });
      await pending;
    }
    const ending = action === 'close' ? h.handle.closeApp!(operation()) : appFor(h).uninstall();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.fake.methods()).not.toContain(`${action}App`);
    launch.resolve({ name: 'Settings', bundleId: 'com.apple.Preferences' });
    const mayHaveCommitted = expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const [opened] = await pending;
    expect(opened).toMatchObject(action === 'close' ? { status: 'rejected', reason: mayHaveCommitted } : { status: 'fulfilled' });
    await ending;
    expect(h.fake.lastArgs(`${action}App`)).toBe(SETTINGS_ID);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.closeApp!(operation());
    expect(h.fake.of('closeApp')).toHaveLength(action === 'close' ? 1 : 0);
  });

  it('keeps a timed-out link launch ahead of close until the driver answers', async () => {
    const h = harness();
    const handle = await openHandle(h);
    const link = deferred<object>();
    h.fake.respond('openApp', () => link.promise);
    vi.useFakeTimers();
    const pending = handle.navigate!({ url: 'https://example.test/reset' }, operation(undefined, 100));
    const timedOut = expect(pending).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await vi.advanceTimersByTimeAsync(300);
    await timedOut;
    expect(h.fake.lastArgs('openApp')).toMatchObject({ url: 'https://example.test/reset' });
    const closing = handle.closeApp!(operation());
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fake.methods()).not.toContain('closeApp');
    link.resolve({ bundleId: SETTINGS_ID });
    await closing;
    expect(h.fake.lastArgs('closeApp')).toBe(SETTINGS_ID);
  });

  it('installs a build from a test, replacing by default and removing first on reinstall', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('installApp', ({ bundleId }) => ({ bundleId: bundleId ?? 'com.example.app', system: false }));
    const app = appFor(h);
    const before = h.fake.calls.length;
    expect(await app.install('./b/App.app')).toEqual({ app: 'com.example.app', bundleId: 'com.example.app' });
    expect(await app.install('/project/b/App.app', { reinstall: true })).toEqual({ app: SETTINGS_ID, bundleId: SETTINGS_ID });
    expect(await app.install('/project/b/App.app', { app: 'com.other', reinstall: true })).toEqual({ app: 'com.other', bundleId: 'com.other' });
    expect(h.fake.sent(before)).toEqual([
      ['installApp', { path: '/project/b/App.app', reinstall: false }],
      ['installApp', { path: '/project/b/App.app', reinstall: true, bundleId: SETTINGS_ID }],
      ['installApp', { path: '/project/b/App.app', reinstall: true, bundleId: 'com.other' }],
    ]);

    const free = harness({}, false);
    await openHandle(free);
    await expect(appFor(free).install('/project/b/App.app', { reinstall: true })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).toEqual(['openSession']);
  });

  it('refuses a build path with nothing at it as INVALID_ARGUMENT before any device command', async () => {
    const h = harness({ appPath: '../elsewhere/Missing.app' });
    await openHandle(h);
    const app = appFor(h);
    const before = h.fake.calls.length;
    for (const missing of ['../missing/App.app', '/missing/App.app']) {
      await expect(app.install(missing)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: `app.install(${JSON.stringify(missing)}): no build at /missing/App.app; the path resolves against the project root`,
      });
      await expect(app.install(missing, { reinstall: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(app.install('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.fake.calls.slice(before)).toEqual([]);
  });

  it('uninstalls and looks up apps by id or listed name, the pinned app by default', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('uninstallApp', (bundleId) => bundleId !== 'dev.gone');
    h.fake.respond('listApps', () => [
      { bundleId: SETTINGS_ID, name: 'Settings', system: true },
      { bundleId: 'dev.e2e.benchmark', name: 'e2e Benchmark', system: false },
      { bundleId: 'dev.bare.package', system: false },
    ]);
    const app = appFor(h);
    const before = h.fake.calls.length;
    expect(await app.isInstalled('dev.e2e.benchmark')).toBe(true);
    expect(await app.isInstalled('e2e Benchmark')).toBe(true);
    expect(await app.isInstalled('dev.bare.package')).toBe(true);
    expect(await app.isInstalled('dev.e2e')).toBe(false);
    expect(await app.isInstalled()).toBe(true);
    expect(await app.uninstall('dev.e2e.benchmark')).toBe(true);
    expect(await app.uninstall('dev.gone')).toBe(false);
    expect(await app.uninstall()).toBe(true);
    expect(h.fake.sent(before)).toEqual([
      ['uninstallApp', 'dev.e2e.benchmark'],
      ['uninstallApp', 'dev.gone'],
      ['uninstallApp', SETTINGS_ID],
    ]);
    expect(steps.get('app.uninstall')).toMatchObject({ name: 'app.uninstall' });
    expect(labelOf('app.isInstalled')).toBe(SETTINGS_ID);

    const free = harness({}, false);
    await openHandle(free);
    await expect(appFor(free).uninstall()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(appFor(free).isInstalled()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).toEqual(['openSession']);
  });

  it.each([
    { platform: 'ios' as const, device: '73329AAC-8EB6-4AAD-B33C-8A8E911CD2A6' },
    { platform: 'android' as const, device: 'emulator-5556' },
  ])('sends one driver command per method to the selected $platform device before the app opens and after it closes, without opening it', async ({ platform, device }) => {
    const h = harness({ platform, device, bundleId: 'com.example.app' });
    h.fake.respond('listDevices', () => ({ devices: [deviceInfo(platform, { id: device })], warnings: [] }));
    const resource = { binding: { deviceId: device, device: device }, session: 's' };
    await h.start({ resource });
    await h.open();
    const selected = contextFor(h);
    const foreground = { name: 'Example', bundleId: 'com.example.app' };
    h.fake.respond('foregroundApp', () => foreground);
    h.fake.respond('readClipboard', () => 'pasted');
    const sensor = platform === 'ios' ? 'faceid' : 'fingerprint';
    const commands: readonly (readonly [run: () => Promise<unknown>, method: DriverMethod, args?: unknown, answer?: unknown])[] = [
      [() => selected.setPermission('microphone', 'reset'), 'setPermission', { bundleId: 'com.example.app', permission: 'microphone', state: 'reset' }],
      [() => selected.setLocation({ latitude: 37.3349, longitude: -122.009 }), 'setLocation', { latitude: 37.3349, longitude: -122.009 }],
      [() => selected.clearLocation(), 'clearLocation'],
      [() => selected.setAppearance('dark'), 'setAppearance', 'dark'],
      [() => selected.setOrientation('landscape-left'), 'setOrientation', 'landscape-left'],
      [() => selected.fold('half-open'), 'fold', 'half-open'],
      [() => selected.setBiometrics(sensor, 'match'), 'biometric', { sensor, result: 'match' }],
      [() => selected.setBiometrics(sensor, 'nonmatch'), 'biometric', { sensor, result: 'nonmatch' }],
      [() => selected.home(), 'home'],
      [() => selected.lock(), 'lock'],
      [() => selected.unlock(), 'unlock'],
      [() => selected.shake(), 'shake'],
      [() => selected.isLocked(), 'isLocked', undefined, false],
      [() => selected.foregroundApp(), 'foregroundApp', undefined, foreground],
      [() => selected.alert('accept'), 'alert', 'accept'],
      [() => selected.clipboard(), 'readClipboard', undefined, 'pasted'],
      [() => selected.setClipboard('x'), 'writeClipboard', 'x'],
      [() => selected.pressRemote('home'), 'pressRemote', 'home'],
      [() => remoteTool(h, 'home'), 'pressRemote', 'home', expect.anything()],
      [() => selected.pressButton('volume-up'), 'pressButton', 'volume-up'],
      ...(platform === 'ios'
        ? [
            [() => selected.enrollBiometrics('touchid', true), 'enrollBiometric', { sensor: 'touchid', enrolled: true }],
            [() => selected.clearKeychain(), 'clearKeychain'],
          ] as const
        : [
            [() => selected.setNetwork('offline'), 'setWifi', false],
            [() => selected.setAirplaneMode(true), 'setAirplaneMode', true],
          ] as const),
    ];
    const runAll = async (): Promise<void> => {
      for (const [run, method, args, answer] of commands) {
        const before = h.fake.calls.length;
        expect(await run()).toEqual(answer);
        expect(h.fake.calls.slice(before).map((call) => [call.device, call.method, call.args])).toEqual([[device, method, args]]);
      }
      await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('the app is not open') });
    };
    await runAll();
    expect(h.fake.methods()).not.toContain('openApp');
    await h.handle.openApp!(undefined, operation());
    await h.handle.closeApp!(operation());
    await runAll();
    expect(h.fake.of('openApp')).toHaveLength(1);
  });

  it('refuses a permission change when the target pins no app', async () => {
    const h = harness({}, false);
    await openHandle(h);
    const before = h.fake.calls.length;
    await expect(contextFor(h).setPermission('camera', 'deny')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('names an Android foreground app by its package, and fails when no app is in front', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.android.settings' });
    await openHandle(h);
    h.fake.respond('foregroundApp', () => ({ bundleId: 'com.android.settings' }));
    expect(await contextFor(h).foregroundApp()).toEqual({ name: 'com.android.settings', bundleId: 'com.android.settings' });
    h.fake.respond('foregroundApp', () => null);
    await expect(contextFor(h).foregroundApp()).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('refuses coordinates out of range or not finite as INVALID_ARGUMENT before any device command', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.android.settings' });
    await openHandle(h);
    const device = contextFor(h);
    const before = h.fake.calls.length;
    const refused: [unknown, string][] = [
      [{ latitude: 152.5, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got 152.5'],
      [{ latitude: Number.NaN, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got NaN'],
      [{ latitude: 52.23, longitude: 181 }, 'longitude must be a finite number from -180 to 180, got 181'],
      [{ latitude: 52.23, longitude: Number.POSITIVE_INFINITY }, 'longitude must be a finite number from -180 to 180, got Infinity'],
      [{ latitude: '52.23', longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got "52.23"'],
      [{ latitude: {}, longitude: 21.01 }, 'latitude must be a finite number from -90 to 90, got type object'],
      [undefined, 'latitude must be a finite number from -90 to 90, got undefined'],
    ];
    for (const [coordinates, message] of refused) {
      await expect(device.setLocation(coordinates as { latitude: number; longitude: number })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: `context.setLocation: ${message}`,
      });
    }
    expect(h.fake.calls.slice(before)).toEqual([]);
    await device.setLocation({ latitude: -90, longitude: 180 });
    expect(h.fake.lastArgs('setLocation')).toEqual({ latitude: -90, longitude: 180 });
  });

  it('redacts link labels and driver failures for query, fragment, userinfo, and bare-scheme credentials', async () => {
    const h = harness({ linkBase: 'myapp://' });
    await openHandle(h);
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['myapp://reset?token=SECRET#HASH', 'myapp://reset'],
      ['/reset?token=SECRET#HASH', '/reset'],
      ['myapp://user:secret@example/test', 'myapp://example/test'],
      ['/user:secret@example/test', ''],
    ];
    for (const [link, expectedLabel] of cases) {
      expect(navigationLabel(link)).toBe(expectedLabel);
      h.fake.respond('openApp', () => { throw new Error(`ECONNREFUSED ${link}`); });
      const error = await navigatorFor(h)(link).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(String(error)).toContain('ECONNREFUSED');
      expect(String(error)).not.toMatch(/secret|HASH|app\.url|app\.command/i);
      expect(error).not.toHaveProperty('cause');
    }
  });

  it('screen.navigate opens a link into the pinned app or a named one, and the location follows the app it landed in', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', () => ({ nodes: SETTINGS_NODES }));
    const before = h.fake.calls.length;
    const navigate = navigatorFor(h);
    await navigate('e2e-benchmark://orders/42?token=abc');
    h.fake.respond('openApp', () => ({ name: 'Safari', bundleId: 'com.apple.mobilesafari' }));
    await navigate('https://example.com/verify', { app: 'com.apple.mobilesafari' });
    expect(h.fake.sent(before)).toEqual([
      opening(SETTINGS_ID, { relaunch: false, url: 'e2e-benchmark://orders/42?token=abc' }),
      opening('com.apple.mobilesafari', { relaunch: false, url: 'https://example.com/verify' }),
    ]);
    expect((await h.handle.observe!({}, operation())).location).toBe('com.apple.mobilesafari / General');
  });

  it('agent navigate joins paths on app.linkBase, restricts schemes, and requires linkBase for paths', async () => {
    const withBase = harness({ linkBase: 'e2e-benchmark://' });
    await openHandle(withBase);
    withBase.fake.respond('openApp', () => ({ name: 'Benchmark', bundleId: 'dev.e2e.benchmark' }));
    const before = withBase.fake.calls.length;
    await withBase.handle.navigate!({ url: '/orders/42' }, operation());
    await withBase.handle.navigate!({ url: ' e2e-benchmark://orders/7 ' }, operation());
    await withBase.handle.navigate!({ url: 'https://example.com/verify' }, operation());
    expect(withBase.fake.sent(before)).toEqual([
      opening(SETTINGS_ID, { relaunch: false, url: 'e2e-benchmark://orders/42' }),
      opening(SETTINGS_ID, { relaunch: false, url: 'e2e-benchmark://orders/7' }),
      opening(SETTINGS_ID, { relaunch: false, url: 'https://example.com/verify' }),
    ]);
    await expect(withBase.handle.navigate!({ url: 'otherapp://pay' }, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(withBase.fake.calls).toHaveLength(before + 3);

    const noBase = harness();
    await openHandle(noBase);
    const noBaseBefore = noBase.fake.calls.length;
    await expect(noBase.handle.navigate!({ url: '/orders/42' }, operation())).rejects.toMatchObject({ code: 'APP_URL_REQUIRED', message: expect.stringContaining('app.linkBase') });
    await expect(noBase.handle.navigate!({ url: 'e2e-benchmark://orders/42' }, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(noBase.fake.calls).toHaveLength(noBaseBefore);
    await noBase.handle.navigate!({ url: 'https://example.com/verify' }, operation());
    expect(noBase.fake.lastArgs('openApp')).toMatchObject({ bundleId: SETTINGS_ID, url: 'https://example.com/verify' });
  });

  it('lets Android route a link without an app, and needs one on iOS, where the link names no app to observe', async () => {
    const android = harness({ platform: 'android' }, false);
    await openHandle(android);
    android.fake.respond('snapshot', () => ({ nodes: SETTINGS_NODES }));
    android.fake.respond('openApp', () => ({ bundleId: '' }));
    await navigatorFor(android)('myapp://orders/42');
    expect(android.fake.lastArgs('openApp')).toEqual({ url: 'myapp://orders/42', relaunch: false, arguments: [], environment: {} });
    expect((await android.handle.observe!({}, operation())).location).toBe('General');
    android.fake.respond('openApp', () => ({ name: 'https://example.com', bundleId: 'com.android.chrome' }));
    await navigatorFor(android)('https://example.com');
    expect((await android.handle.observe!({}, operation())).location).toBe('com.android.chrome / General');

    const ios = harness({}, false);
    await openHandle(ios);
    for (const url of ['https://example.com/verify', 'myapp://orders/42']) {
      await expect(navigatorFor(ios)(url)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(ios.fake.methods()).toEqual(['openSession']);
  });

  it('refuses forbidden schemes and malformed links to screen.navigate, and any link to openApp, before any device command; openApp still opens an app by id', async () => {
    const h = harness();
    await openHandle(h);
    const navigate = navigatorFor(h);
    const before = h.fake.calls.length;
    for (const denied of ['file:///etc/passwd', 'intent://scan#Intent;end']) {
      await expect(navigate(denied)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      await expect(h.handle.openApp!({ app: denied }, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    await expect(navigate('https://')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(navigate('orders/42')).rejects.toMatchObject({ code: 'APP_URL_REQUIRED' });
    await expect(h.handle.openApp!({ app: 'myapp://orders/42', restart: true }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.fake.calls).toHaveLength(before);
    await h.handle.openApp!({ app: 'com.apple.mobilesafari' }, operation());
    expect(h.fake.sent(before)).toEqual([
      opening('com.apple.mobilesafari'),
    ]);
  });

  it('presets the configured permissions and passes the launch arguments on every fresh launch of the pinned app, and on no other open', async () => {
    const h = harness({ bundleId: 'com.example.app', launchArguments: ['-e2e', 'YES'], permissions: { camera: 'grant', location: 'deny' } });
    h.fake.respond('openApp', () => ({ name: 'Example', bundleId: 'com.example.app' }));
    await h.start();
    await h.open();
    const before = h.fake.calls.length;
    await h.handle.openApp!({ restart: true }, operation());
    await h.handle.openApp!({ restart: true }, operation());
    await h.handle.reset!(operation());
    await h.handle.openApp!({ app: 'com.example.app' }, operation());
    await h.handle.openApp!({ app: 'com.example.app' }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true }, operation());
    await h.handle.closeApp!(operation());
    await h.handle.openApp!({ restart: true }, operation());
    const permission = (name: string, state: string): [string, unknown] => ['setPermission', { bundleId: 'com.example.app', permission: name, state }];
    const fresh = opening('com.example.app', { arguments: ['-e2e', 'YES'] });
    expect(h.fake.sent(before)).toEqual([
      permission('camera', 'grant'),
      permission('location', 'deny'),
      fresh,
      permission('camera', 'grant'),
      permission('location', 'deny'),
      fresh,
      ['clearAppData', 'com.example.app'],
      permission('all', 'reset'),
      permission('camera', 'grant'),
      permission('location', 'deny'),
      fresh,
      opening('com.example.app', { relaunch: false }),
      opening('com.other'),
      ['closeApp', 'com.example.app'],
      permission('camera', 'grant'),
      permission('location', 'deny'),
      fresh,
    ]);
  });

  it("grants every permission before each fresh launch with 'all', in one command on either platform, and for one openApp", async () => {
    for (const platform of ['ios', 'android'] as const) {
      const h = harness({ platform, bundleId: 'com.example.app', permissions: 'all' });
      h.fake.respond('openApp', () => ({ name: 'Example', bundleId: 'com.example.app' }));
      await h.start();
      await h.open();
      const before = h.fake.calls.length;
      await h.handle.openApp!({ restart: true }, operation());
      await h.handle.reset!(operation());
      await h.handle.openApp!({ app: 'com.other', restart: true, permissions: 'all' }, operation());
      const all = (bundleId: string, state = 'grant'): [string, unknown] => ['setPermission', { bundleId, permission: 'all', state }];
      expect(h.fake.sent(before), platform).toEqual([
        all('com.example.app'),
        opening('com.example.app'),
        ['clearAppData', 'com.example.app'],
        ...(platform === 'ios' ? [all('com.example.app', 'reset')] : []),
        all('com.other'),
        opening('com.other'),
      ]);
    }
  });

  it('reports completed Android permission presets when the locked device refuses to launch', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE });
    h.fake.respond('openApp', () => {
      throw new Refusal('APP_NOT_OPEN', 'the Android screen is locked');
    });
    await h.start();
    const handle = await h.open();
    const before = h.fake.calls.length;
    await expect(handle.openApp!({ permissions: { camera: 'grant' } }, operation())).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.stringMatching(/screen is locked[\s\S]*permission presets ran/),
    });
    expect(h.fake.sent(before)).toContainEqual(['setPermission', { bundleId: ANDROID_APP_PACKAGE, permission: 'camera', state: 'grant' }]);

    await expect(handle.openApp!({ permissions: {} }, operation())).rejects.toMatchObject({
      code: 'INVALID_STATE',
      message: expect.not.stringContaining('permission presets ran'),
    });

    h.fake.respond('openApp', () => {
      throw new Refusal('TIMEOUT', 'checking the Android screen lock timed out');
    });
    await expect(handle.openApp!({ permissions: { camera: 'grant' } }, operation())).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
      message: expect.stringMatching(/screen lock timed out[\s\S]*permission presets ran/),
    });
  });

  it('clears storage on an iOS simulator runtime that refuses the permission reset', async () => {
    const h = harness({ bundleId: 'com.example.app' });
    await h.start();
    const handle = await h.open();
    h.fake.respond('setPermission', () => {
      throw new Refusal('UNSUPPORTED_CAPABILITY', 'cannot reset all permission on this runtime');
    });
    await handle.reset!(operation());
    expect(h.fake.lastArgs('setPermission')).toMatchObject({ permission: 'all', state: 'reset' });
  });

  it('launches fresh after a storage clear whose iOS permission reset failed', async () => {
    const h = harness({ bundleId: 'com.example.app' });
    h.fake.respond('openApp', () => ({ name: 'Example', bundleId: 'com.example.app' }));
    await h.start();
    const handle = await h.open();
    await handle.openApp!(undefined, operation());
    h.fake.respond('setPermission', () => {
      throw new Error('simctl privacy failed');
    });
    await expect(handle.reset!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('openApp')).toMatchObject({ bundleId: 'com.example.app', relaunch: true });
  });

  it('leaves the first Android launch after a storage clear to the test, with its own extras', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE, launchArguments: { deviceId: 'default' } });
    await h.start();
    const handle = await h.open();
    const before = h.fake.calls.length;
    await handle.reset!(operation());
    expect(h.fake.sent(before)).toEqual([['clearAppData', ANDROID_APP_PACKAGE]]);
    await handle.openApp!({ launchArguments: { e2e: true, deviceId: 'test-device' } }, operation());
    expect(h.fake.of('openApp')).toEqual([opening(ANDROID_APP_PACKAGE, { arguments: ['--ez', 'e2e', 'true', '--es', 'deviceId', 'test-device'] })[1]]);
  });

  it('launches any app with per-call launch arguments and permissions, and refuses unknown permissions before any device command', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: ['--reset-onboarding'], permissions: { photos: 'reset' } }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: { AppleLocale: 'fr_FR', resetOnboarding: true } }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: [], permissions: {} }, operation());
    expect(h.fake.sent(before)).toEqual([
      ['setPermission', { bundleId: 'com.other', permission: 'photos', state: 'reset' }],
      opening('com.other', { arguments: ['--reset-onboarding'] }),
      opening('com.other', { arguments: ['-AppleLocale', 'fr_FR', '-resetOnboarding', 'YES'] }),
      opening('com.other'),
    ]);

    const afterValid = h.fake.calls.length;
    await expect(h.handle.openApp!({ app: 'com.other', restart: true, permissions: { notification: 'grant' } }, operation())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('app.open({ permissions }) has unknown key "notification"'),
    });
    expect(h.fake.calls).toHaveLength(afterValid);
  });

  it('refuses a setPermission name or state it does not know before any device command, and still sends a valid one', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextFor(h);
    const before = h.fake.calls.length;
    await expect(device.setPermission('camra' as never, 'grant')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'context.setPermission has unknown key "camra"; did you mean "camera"?',
    });
    await expect(device.setPermission('camera', 'allow' as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'context.setPermission.camera must be one of grant, deny, reset, got "allow"',
    });
    await expect(device.setPermission('camera', undefined as never)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'context.setPermission.camera must be one of grant, deny, reset, got undefined',
    });
    await expect(device.setPermission(42 as never, 'grant')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringMatching(/^context\.setPermission permission must be one of camera, .*, got type number$/),
    });
    expect(h.fake.calls).toHaveLength(before);
    await device.setPermission('camera', 'deny');
    expect(h.fake.steps(before)).toEqual(['foregroundApp', 'setPermission', 'foregroundApp']);
  });

  it('switches Wi-Fi and airplane mode on Android; on iOS, where the simulator shares the network, refuses going offline and restores with no device command', async () => {
    const ios = harness();
    await openHandle(ios);
    const before = ios.fake.calls.length;
    const device = contextFor(ios);
    await expect(device.setNetwork('offline')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("shares the Mac's network") });
    await expect(device.setAirplaneMode(true)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("shares the Mac's network") });
    await device.setNetwork('online');
    await device.setAirplaneMode(false);
    expect(ios.fake.calls).toHaveLength(before);

    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    const radios = contextFor(android);
    await radios.setNetwork('offline');
    await radios.setNetwork('online');
    await radios.setAirplaneMode(true);
    await radios.setAirplaneMode(false);
    expect(android.fake.sent(count)).toEqual([
      ['setWifi', false],
      ['setWifi', true],
      ['setAirplaneMode', true],
      ['setAirplaneMode', false],
    ]);
  });

  it('resets the simulator keychain on iOS and refuses on Android before any device command', async () => {
    const ios = harness();
    await openHandle(ios);
    const before = ios.fake.calls.length;
    await contextFor(ios).clearKeychain();
    expect(ios.fake.sent(before)).toEqual([
      ['clearKeychain'],
    ]);

    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    await expect(contextFor(android).clearKeychain()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(android.fake.calls).toHaveLength(count);
  });

  it('measures toBeInViewport against the unfolded screen after fold', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 412, height: 915 } }));
    await openHandle(h);
    await h.handle.observe!({}, operation());
    await contextFor(h).fold('open');
    const inner = { depth: 1, role: 'button', label: 'Inner pane', rect: { x: 600, y: 100, width: 120, height: 40 } };
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, inner], viewport: { width: 841, height: 701 } }));
    const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Inner pane', exact: true } } }, operation());
    expect(await h.handle.measureViewportIntersection!(node!.ref, operation())).toEqual({ intersects: true });
  });

  it('fails an open, a clear-state, and a permission change of an app the device does not have as a setup error in e2e words', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextFor(h);
    const hint = 'List the apps for the exact bundle id or package name, or install the app, then retry.';
    const missing = () => {
      throw new Refusal('APP_NOT_INSTALLED', 'no app with that id is installed', { hint });
    };
    const notInstalled = (verb: string) =>
      expect.objectContaining({
        code: 'TEST_SETUP_FAILED',
        message: expect.stringMatching(new RegExp(`^${verb} ${SETTINGS_ID} failed: ${SETTINGS_ID} is not installed on the device `)),
      });
    h.fake.respond('openApp', missing);
    const restart = await h.handle.openApp!({ restart: true }, operation()).then(() => undefined, (error: unknown) => error as Error);
    expect(restart).toEqual(notInstalled('open'));
    expect(restart?.message).toContain('app.install(path)');
    expect(restart?.message).toContain("set the engine's app.appPath and call app.install()");
    expect(restart?.message).not.toContain(hint);
    await expect(h.handle.openApp!({ app: SETTINGS_ID, restart: true }, operation())).rejects.toEqual(notInstalled('open'));
    await expect(navigatorFor(h)('https://example.com/verify', { app: 'Other' })).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('Other is not installed') });
    h.fake.respond('setPermission', missing);
    h.fake.respond('clearAppData', missing);
    await expect(device.setPermission('camera', 'grant')).rejects.toEqual(notInstalled('permission camera grant for'));
    await expect(h.handle.reset!(operation())).rejects.toEqual(notInstalled('clear app state of'));
    h.fake.respond('openApp', () => {
      throw new Refusal('ENGINE_FAILURE', 'Simulator device failed to launch com.example.missing.', {
        hint: 'The app bundle is not installed on this simulator. Run install before open.',
      });
    });
    await expect(h.handle.openApp!({ app: 'com.example.missing' }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Run install before open.'),
    });
  });

  it('labels app.uninstall and screen.navigate steps without the link query and setClipboard by length, so a token never enters the report', async () => {
    const h = harness();
    await openHandle(h);
    contextFor(h);
    appFor(h);
    expect(labelOf('app.uninstall', 'https://user:pw@app.example.com/magic?token=s3cret#frag')).toBe('<link>');
    expect(labelOf('app.uninstall', 'com.apple.Preferences')).toBe('com.apple.Preferences');
    expect(navigationLabel('myapp://orders/42?ref=mail')).toBe('myapp://orders/42');
    expect(navigationLabel('https://user:pw@app.example.com/magic?token=s3cret#frag')).toBe('https://app.example.com/magic');
    expect(labelOf('context.setClipboard', '482913')).toBe('6 chars');
  });
});
