import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { ANDROID_APP_PACKAGE, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { navigationLabel } from '@e2e-dev/core/engine';
import { cleanup, harness, navigatorFor, openHandle, operation, recordedExtensions, stepFactory, UNREAD_SCREEN } from '../helpers/harness.ts';
import { deferred, remoteTool } from '../helpers/engine.ts';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, existsSync: (file: import('node:fs').PathLike) => String(file).startsWith('/project/') || fs.existsSync(file) };
});

afterEach(() => {
  vi.useRealTimers();
});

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
    h.fake.respond('apps.open', () => ({ appName: 'Settings', appBundleId: 'com.apple.Preferences' }));
    const handle = await openHandle(h);
    h.fake.respond('apps.reinstall', () => ({ bundleId: 'com.apple.Preferences' }));
    await appFor(h).install('/project/b/App.app', { app: 'com.apple.Preferences', reinstall: true });
    await expect(handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await handle.openApp!({ launchArguments: ['--fresh'] }, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'Settings', relaunch: true, launchArgs: ['--fresh'] });
  });

  it('closes only a pinned app the handle launched, once, even across an unfinished launch', async () => {
    const h = harness();
    await h.start();
    await h.open();
    await h.handle.closeApp!(operation());
    const launch = deferred<object>();
    h.fake.respond('apps.open', () => launch.promise);
    const opened = h.handle.openApp!(undefined, operation());
    await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));
    const closed = h.handle.closeApp!(operation());
    expect(h.fake.methods()).not.toContain('apps.close');
    launch.resolve({ appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    await Promise.all([opened, closed]);
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().filter((method) => method === 'apps.close')).toHaveLength(1);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().filter((method) => method === 'apps.close')).toHaveLength(1);
  });

  it('ends a session opened by a link to another app without terminating either app', async () => {
    const h = harness();
    await h.start();
    await h.open();
    h.fake.respond('apps.open', () => ({ appBundleId: 'com.example.other' }));
    await navigatorFor(h)('https://example.com', { app: 'com.example.other' });
    const before = h.fake.calls.length;
    await h.handle.closeApp!(operation());
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().slice(before)).toEqual(['sessions.close']);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(h.handle.keyboard!.press({ key: 'Enter' }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it.each(['close', 'uninstall'])('waits for a pending launch before %s', async (action) => {
    const h = harness();
    await h.start();
    await h.open();
    const launch = deferred<object>();
    h.fake.respond('apps.open', () => launch.promise);
    h.fake.respond('apps.uninstall', () => ({ wasInstalled: true }));
    const controller = new AbortController();
    const opening = Promise.allSettled([h.handle.openApp!(undefined, operation(controller.signal))]);
    await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));
    if (action === 'close') {
      controller.abort({ name: 'EngineError', code: 'OPERATION_TIMEOUT' });
      await opening;
    }
    const ending = action === 'close' ? h.handle.closeApp!(operation()) : appFor(h).uninstall();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.fake.methods()).not.toContain(`apps.${action}`);
    launch.resolve({ appName: 'Settings', appBundleId: 'com.apple.Preferences' });
    const mayHaveCommitted = expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const [opened] = await opening;
    expect(opened).toMatchObject(action === 'close' ? { status: 'rejected', reason: mayHaveCommitted } : { status: 'fulfilled' });
    await ending;
    expect(h.fake.lastArgs(`apps.${action}`)).toMatchObject({ app: 'Settings' });
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.closeApp!(operation());
    expect(h.fake.methods().filter((method) => method === 'apps.close')).toHaveLength(action === 'close' ? 1 : 0);
  });

  it('keeps a timed-out link launch ahead of close until the SDK answers', async () => {
    const h = harness();
    const handle = await openHandle(h);
    const link = deferred<object>();
    h.fake.respond('apps.open', () => link.promise);
    vi.useFakeTimers();
    const opening = handle.navigate!({ url: 'https://example.test/reset' }, operation(undefined, 100));
    const timedOut = expect(opening).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await vi.advanceTimersByTimeAsync(300);
    await timedOut;
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ url: 'https://example.test/reset' });
    const closing = handle.closeApp!(operation());
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fake.methods()).not.toContain('apps.close');
    link.resolve({ appName: 'Settings' });
    await closing;
    expect(h.fake.lastArgs('apps.close')).toMatchObject({ app: 'Settings' });
  });

  it('installs a build from a test, replacing by default and removing first on reinstall', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('apps.install', () => ({ app: './b/App.app', appPath: '/b/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.reinstall', (args) => ({ app: (args as { app: string }).app, appPath: '/b/App.app', platform: 'ios', identifiers: {} }));
    const app = appFor(h);
    const before = h.fake.calls.length;
    expect(await app.install('./b/App.app')).toEqual({ app: 'com.example.app', bundleId: 'com.example.app' });
    expect(await app.install('/project/b/App.app', { reinstall: true })).toEqual({ app: 'Settings' });
    expect(await app.install('/project/b/App.app', { app: 'com.other', reinstall: true })).toEqual({ app: 'com.other' });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.install', { platform: 'ios', appPath: '/project/b/App.app' }],
      ['apps.reinstall', { platform: 'ios', app: 'Settings', appPath: '/project/b/App.app' }],
      ['apps.reinstall', { platform: 'ios', app: 'com.other', appPath: '/project/b/App.app' }],
    ]);

    const free = harness({}, false);
    await openHandle(free);
    await expect(appFor(free).install('/project/b/App.app', { reinstall: true })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).toEqual(['devices.boot']);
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
    h.fake.respond('apps.uninstall', (args) => ({ app: (args as { app: string }).app, wasInstalled: (args as { app: string }).app !== 'dev.gone' }));
    h.fake.respond('apps.list', () => ['Settings (com.apple.Preferences)', 'e2e Benchmark (dev.e2e.benchmark)', 'dev.bare.package']);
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
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ...Array.from({ length: 5 }, () => ['apps.list', { platform: 'ios', appsFilter: 'all' }]),
      ['apps.uninstall', { platform: 'ios', app: 'dev.e2e.benchmark' }],
      ['apps.uninstall', { platform: 'ios', app: 'dev.gone' }],
      ['apps.uninstall', { platform: 'ios', app: 'Settings' }],
    ]);
    expect(steps.get('app.uninstall')).toMatchObject({ name: 'app.uninstall' });
    expect(labelOf('app.isInstalled')).toBe('Settings');

    const free = harness({}, false);
    await openHandle(free);
    await expect(appFor(free).uninstall()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(appFor(free).isInstalled()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).toEqual(['devices.boot']);
  });

  it('issues one settings or system command per method', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('command.appState', () => ({ platform: 'ios', appName: 'Settings', appBundleId: 'com.apple.Preferences' }));
    h.fake.respond('command.lockScreen', (args) => ({
      action: 'lock-screen',
      state: (args as { action: string }).action === 'lock' ? 'locked' : 'unlocked',
      message: 'done',
    }));
    h.fake.respond('command.clipboard', (args) =>
      (args as { action: string }).action === 'read' ? { action: 'read', text: 'pasted' } : { action: 'write', textLength: 1 },
    );
    const device = contextFor(h);
    const before = h.fake.calls.length;
    await device.setPermission('camera', 'grant');
    await device.setLocation({ latitude: 37.3349, longitude: -122.009 });
    await device.clearLocation();
    await device.setAppearance('dark');
    await device.setOrientation('landscape-left');
    await device.fold('half-open');
    await device.setBiometrics('faceid', 'match');
    await device.setBiometrics('fingerprint', 'nonmatch');
    await device.enrollBiometrics('touchid', true);
    await h.handle.openApp!({ app: 'Reminders', restart: true }, operation());
    await h.handle.closeApp!(operation());
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.openApp!(undefined, operation());
    expect(await device.foregroundApp()).toEqual({ name: 'Settings', bundleId: 'com.apple.Preferences' });
    await device.home();
    await h.handle.back!(operation());
    await device.shake();
    await device.lock();
    await device.unlock();
    expect(await device.isLocked()).toBe(false);
    await device.alert('accept');
    await h.handle.keyboard!.dismiss!(operation());
    expect(await device.clipboard()).toBe('pasted');
    await device.setClipboard('x');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'camera', state: 'grant', platform: 'ios', app: 'Settings' }],
      ['settings.update', { platform: 'ios', setting: 'location', state: 'set', latitude: 37.3349, longitude: -122.009 }],
      ['settings.update', { platform: 'ios', setting: 'location', state: 'off' }],
      ['settings.update', { platform: 'ios', setting: 'appearance', state: 'dark' }],
      ['command.orientation', { platform: 'ios', orientation: 'landscape-left' }],
      ['command.fold', { platform: 'ios', pose: 'half-open' }],
      ['settings.update', { platform: 'ios', setting: 'faceid', state: 'match' }],
      ['settings.update', { platform: 'ios', setting: 'fingerprint', state: 'nonmatch' }],
      ['settings.update', { platform: 'ios', setting: 'touchid', state: 'enroll' }],
      ['apps.open', { snapshot: false, app: 'Reminders', platform: 'ios', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.close', { platform: 'ios', app: 'Settings' }],
      ['apps.open', { snapshot: false, app: 'Settings', platform: 'ios', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['command.appState', {}],
      ['command.home', { platform: 'ios' }],
      ['command.back', { settle: true, settleQuietMs: 150 }],
      ['command.shake', { platform: 'ios' }],
      ['command.lockScreen', { platform: 'ios', action: 'lock' }],
      ['command.lockScreen', { platform: 'ios', action: 'unlock' }],
      ['command.lockScreen', { platform: 'ios', action: 'status' }],
      ['command.alert', { platform: 'ios', action: 'accept' }],
      ['command.keyboard', { action: 'dismiss' }],
      ['command.clipboard', { platform: 'ios', action: 'read' }],
      ['command.clipboard', { platform: 'ios', action: 'write', text: 'x' }],
    ]);
  });

  it.each([
    { platform: 'ios' as const, device: '73329AAC-8EB6-4AAD-B33C-8A8E911CD2A6', selection: { platform: 'ios', udid: '73329AAC-8EB6-4AAD-B33C-8A8E911CD2A6' } },
    { platform: 'android' as const, device: 'emulator-5554', selection: { platform: 'android', serial: 'emulator-5554' } },
  ])('keeps device commands on the selected $platform device before open and after closeApp, while leaving app commands to the session', async ({ platform, device, selection }) => {
    const h = harness({ platform, device, bundleId: 'com.example.app' });
    h.fake.respond('recording.record', () => ({ recording: 'started' }));
    h.fake.respond('command.appState', () => ({ platform, appName: 'Example', appBundleId: 'com.example.app' }));
    h.fake.respond('command.clipboard', (args) =>
      (args as { action: string }).action === 'read' ? { action: 'read', text: 'pasted' } : { action: 'write', textLength: 1 },
    );
    await h.start();
    await h.open();
    await contextFor(h).setPermission('microphone', 'reset');
    expect(h.fake.lastArgs('settings.update')).toEqual({
      ...selection,
      setting: 'permission',
      permission: 'microphone',
      state: 'reset',
      app: 'com.example.app',
    });

    await h.handle.openApp!(undefined, operation());
    await contextFor(h).foregroundApp();
    expect(h.fake.lastArgs('command.appState')).toEqual({});
    await h.handle.observe!({}, operation());
    expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: false });

    await h.surface.closeApp(operation().signal);
    const selected = contextFor(h);
    const commands = [
      () => selected.setLocation({ latitude: 37.3349, longitude: -122.009 }),
      () => selected.clearLocation(),
      () => selected.setAppearance('dark'),
      () => selected.setOrientation('landscape-left'),
      () => selected.fold('half-open'),
      () => selected.setBiometrics(platform === 'ios' ? 'faceid' : 'fingerprint', 'match'),
      () => selected.alert('accept'),
      () => selected.clipboard(),
      () => selected.setClipboard('x'),
      () => selected.setPermission('camera', 'grant'),
      () => selected.pressRemote('home'),
      () => remoteTool(h, 'home'),
      () => selected.pressButton('volume-up'),
      () => h.handle.artifacts!.startVideo!(operation()),
      ...(platform === 'ios'
        ? [() => selected.enrollBiometrics('touchid', true), () => selected.clearKeychain()]
        : [() => selected.setNetwork('offline'), () => selected.setAirplaneMode(true)]),
    ];
    for (const command of commands) {
      const before = h.fake.calls.length;
      await command();
      expect(h.fake.calls.length).toBeGreaterThan(before);
      for (const call of h.fake.calls.slice(before)) expect(call.args).toMatchObject(selection);
    }
    const beforeReset = h.fake.calls.length;
    await h.handle.reset!(operation());
    const resetCalls = h.fake.calls.slice(beforeReset);
    expect(resetCalls[0]?.args).toEqual({ ...selection, setting: 'clear-app-state', state: 'clear', app: 'com.example.app' });
    for (const call of resetCalls) expect(call.args).toMatchObject({ ...selection, app: 'com.example.app' });
    await h.handle.dispose(cleanup());
  });

  it("leaves the app to agent-device's session when the target pins none", async () => {
    const h = harness({}, false);
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setPermission('camera', 'deny');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'camera', state: 'deny', platform: 'ios' }],
    ]);
  });

  it('switches Android location services on before a fix, since clearLocation leaves them off, and reads the foreground package', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.android.settings' });
    await openHandle(h);
    h.fake.respond('command.appState', () => ({ platform: 'android', package: 'com.android.settings', activity: '.Main' }));
    expect(await contextFor(h).foregroundApp()).toEqual({ name: 'com.android.settings', bundleId: 'com.android.settings' });
    const before = h.fake.calls.length;
    const device = contextFor(h);
    await device.setLocation({ latitude: 52.2297, longitude: 21.0122 });
    await device.clearLocation();
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'location', state: 'on' }],
      ['settings.update', { platform: 'android', setting: 'location', state: 'set', latitude: 52.2297, longitude: 21.0122 }],
      ['settings.update', { platform: 'android', setting: 'location', state: 'off' }],
    ]);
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
    expect(h.fake.lastArgs('settings.update')).toEqual({ platform: 'android', setting: 'location', state: 'set', latitude: -90, longitude: 180 });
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
      h.fake.respond('apps.open', () => { throw new Error(`ECONNREFUSED ${link}`); });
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
    h.fake.respond('capture.snapshot', () => ({ nodes: SETTINGS_NODES }));
    const before = h.fake.calls.length;
    const navigate = navigatorFor(h);
    await navigate('e2e-benchmark://orders/42?token=abc');
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Safari', appBundleId: 'com.apple.mobilesafari', identifiers: {} }));
    await navigate('https://example.com/verify', { app: 'com.apple.mobilesafari' });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'e2e-benchmark://orders/42?token=abc' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.apple.mobilesafari', url: 'https://example.com/verify' }],
    ]);
    expect((await h.handle.observe!({}, operation())).location).toBe('com.apple.mobilesafari / General');
  });

  it('agent navigate joins paths on app.linkBase, restricts schemes, and requires linkBase for paths', async () => {
    const withBase = harness({ linkBase: 'e2e-benchmark://' });
    await openHandle(withBase);
    withBase.fake.respond('apps.open', () => ({ session: 's', appName: 'Benchmark', appBundleId: 'dev.e2e.benchmark', identifiers: {} }));
    const before = withBase.fake.calls.length;
    await withBase.handle.navigate!({ url: '/orders/42' }, operation());
    await withBase.handle.navigate!({ url: ' e2e-benchmark://orders/7 ' }, operation());
    await withBase.handle.navigate!({ url: 'https://example.com/verify' }, operation());
    expect(withBase.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'e2e-benchmark://orders/42' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'e2e-benchmark://orders/7' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'Settings', url: 'https://example.com/verify' }],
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
    expect(noBase.fake.lastArgs('apps.open')).toEqual({ snapshot: false, platform: 'ios', app: 'Settings', url: 'https://example.com/verify' });
  });

  it('lets Android route a link without an app, and needs one on iOS, where an unbound open leaves no session', async () => {
    const android = harness({ platform: 'android' }, false);
    await openHandle(android);
    android.fake.respond('capture.snapshot', () => ({ nodes: SETTINGS_NODES }));
    android.fake.respond('apps.open', () => ({ session: 's', appName: 'myapp://orders/42', identifiers: {} }));
    await navigatorFor(android)('myapp://orders/42');
    expect(android.fake.lastArgs('apps.open')).toEqual({ snapshot: false, platform: 'android', app: 'myapp://orders/42' });
    expect((await android.handle.observe!({}, operation())).location).toBe('General');
    android.fake.respond('apps.open', () => ({ session: 's', appName: 'https://example.com', appBundleId: 'com.android.chrome', identifiers: {} }));
    await navigatorFor(android)('https://example.com');
    expect((await android.handle.observe!({}, operation())).location).toBe('com.android.chrome / General');

    const ios = harness({}, false);
    await openHandle(ios);
    for (const url of ['https://example.com/verify', 'myapp://orders/42']) {
      await expect(navigatorFor(ios)(url)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(ios.fake.methods()).toEqual(['devices.boot']);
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
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['apps.open', { snapshot: false, app: 'com.apple.mobilesafari', platform: 'ios', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
    ]);
  });

  it('presets the configured permissions and passes the launch arguments on every fresh launch of the pinned app, and on no other open', async () => {
    const h = harness({ bundleId: 'com.example.app', launchArguments: ['-e2e', 'YES'], permissions: { camera: 'grant', location: 'deny' } });
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: 'com.example.app', identifiers: {} }));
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
    const open = (extra: Record<string, unknown>): [string, unknown][] => [
      ['apps.open', { snapshot: false, platform: 'ios', ...extra }],
      ['capture.snapshot', { interactiveOnly: true }],
    ];
    const permission = (name: string, state: string): [string, unknown] => [
      'settings.update',
      { setting: 'permission', permission: name, state, platform: 'ios', app: 'com.example.app' },
    ];
    const fresh = open({ app: 'com.example.app', relaunch: true, launchArgs: ['-e2e', 'YES'] });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
      ['settings.update', { platform: 'ios', setting: 'clear-app-state', state: 'clear', app: 'com.example.app' }],
      permission('all', 'reset'),
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
      ...open({ app: 'com.example.app' }),
      ...open({ app: 'com.other', relaunch: true }),
      ['apps.close', { platform: 'ios', app: 'com.example.app' }],
      permission('camera', 'grant'),
      permission('location', 'deny'),
      ...fresh,
    ]);
  });

  it("grants every permission before each fresh launch with 'all', in one agent-device all on either platform, and for one openApp", async () => {
    for (const platform of ['ios', 'android'] as const) {
      const h = harness({ platform, bundleId: 'com.example.app', permissions: 'all' });
      h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: 'com.example.app', identifiers: {} }));
      await h.start();
      await h.open();
      const before = h.fake.calls.length;
      await h.handle.openApp!({ restart: true }, operation());
      await h.handle.reset!(operation());
      await h.handle.openApp!({ app: 'com.other', restart: true, permissions: 'all' }, operation());
      const all = (app: string, state = 'grant'): [string, unknown][] => [['settings.update', { setting: 'permission', permission: 'all', state, platform, app }]];
      const fresh: [string, unknown][] = [
        ['apps.open', { snapshot: false, platform, app: 'com.example.app', relaunch: true }],
        ['capture.snapshot', { interactiveOnly: true }],
      ];
      expect(h.fake.calls.slice(before).map((call) => [call.method, call.args]), platform).toEqual([
        ...all('com.example.app'),
        ...fresh,
        ['settings.update', { platform, setting: 'clear-app-state', state: 'clear', app: 'com.example.app' }],
        ...(platform === 'ios' ? all('com.example.app', 'reset') : []),
        ...all('com.other'),
        ['apps.open', { snapshot: false, platform, app: 'com.other', relaunch: true }],
        ['capture.snapshot', { interactiveOnly: true }],
      ]);
    }
  });

  it('clears storage on an iOS simulator runtime that refuses the permission reset', async () => {
    const h = harness({ bundleId: 'com.example.app' });
    await h.start();
    const handle = await h.open();
    h.fake.respond('settings.update', (args) => {
      if ((args as { setting?: string }).setting === 'permission') throw new AppError('UNSUPPORTED_OPERATION', 'cannot reset all permission on this runtime');
      return {};
    });
    await handle.reset!(operation());
    expect(h.fake.lastArgs('settings.update')).toMatchObject({ permission: 'all', state: 'reset' });
  });

  it('clears storage on a hosted iOS simulator whose provider refuses the permission reset', async () => {
    const h = harness({ bundleId: 'com.example.app' });
    await h.start();
    const handle = await h.open();
    h.fake.respond('settings.update', (args) => {
      if ((args as { setting?: string }).setting === 'permission') {
        throw new AppError('COMMAND_FAILED', 'Revyl rejected the set_permissions action', { reason: 'provider-refused' });
      }
      return {};
    });
    await handle.reset!(operation());
    expect(h.fake.lastArgs('settings.update')).toMatchObject({ permission: 'all', state: 'reset' });
  });

  it('launches fresh after a storage clear whose iOS permission reset failed', async () => {
    const h = harness({ bundleId: 'com.example.app' });
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: 'com.example.app', identifiers: {} }));
    await h.start();
    const handle = await h.open();
    await handle.openApp!(undefined, operation());
    h.fake.respond('settings.update', (args) => {
      if ((args as { setting?: string }).setting === 'permission') throw new Error('simctl privacy failed');
      return {};
    });
    await expect(handle.reset!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await handle.openApp!(undefined, operation());
    expect(h.fake.lastArgs('apps.open')).toMatchObject({ app: 'com.example.app', relaunch: true });
  });

  it.each([
    ['restarts an Android app that stays behind its crash dialog', 'com.android.launcher', ANDROID_APP_PACKAGE, ['aerr_app_info', 'aerr_close'], [undefined, true], /^opened$/],
    ['fails when an Android app crashes again on that restart', 'com.android.launcher', 'com.android.launcher', ['aerr_app_info', 'aerr_close'], [undefined, true], /crashed as it started/],
    ['fails when the crash dialog is still up after that restart and the app in front cannot be read', 'com.android.launcher', undefined, ['aerr_app_info', 'aerr_close'], [undefined, true], /crashed as it started/],
    ['leaves an Android app that may still answer as it is', 'com.android.launcher', ANDROID_APP_PACKAGE, ['aerr_close', 'aerr_wait'], [undefined], /^opened$/],
    ['leaves an Android app in front as it is behind the crash dialog of another app', ANDROID_APP_PACKAGE, ANDROID_APP_PACKAGE, ['aerr_app_info', 'aerr_close'], [undefined], /^opened$/],
  ])('%s', async (_name, front, frontAfterRestart, buttons, relaunches, outcome) => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE, launchArguments: { deviceId: 'default' } });
    h.fake.respond('apps.open', () => ({ session: 's', appName: ANDROID_APP_PACKAGE, appBundleId: ANDROID_APP_PACKAGE, identifiers: {} }));
    await h.start();
    const handle = await h.open();
    await handle.openApp!(undefined, operation());
    const before = h.fake.calls.length;
    const restarted = (): boolean => h.fake.calls.slice(before).some((call) => call.method === 'apps.open' && (call.args as { relaunch?: boolean }).relaunch === true);
    h.fake.respond('command.appState', () => ({ platform: 'android', package: restarted() ? frontAfterRestart : front, activity: '.Main' }));
    h.fake.respond('capture.snapshot', () =>
      restarted() && frontAfterRestart !== undefined ? SETTINGS_SNAPSHOT : { nodes: buttons.map((id, position) => ({ ref: `@e${position + 1}`, type: 'android.widget.Button', label: id, identifier: `android:id/${id}` })) });
    const said = await handle.openApp!(undefined, operation()).then(() => 'opened', (cause: unknown) => (cause as Error).message);
    expect(said).toMatch(outcome);
    const launches = h.fake.calls.slice(before).filter((call) => call.method === 'apps.open').map((call) => call.args as { relaunch?: boolean; launchArgs?: string[] });
    expect(launches.map((open) => open.relaunch)).toEqual(relaunches);
    expect(launches.map((open) => open.launchArgs !== undefined)).toEqual(relaunches.map((relaunch) => relaunch === true));
  });

  it.each([
    ['fails when the app crashes as it starts', 'com.android.launcher', /crashed as it started/],
    ['opens an app that starts behind the crash dialog of another app', ANDROID_APP_PACKAGE, /^opened$/],
  ])('%s', async (_name, inFront, outcome) => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE });
    h.fake.respond('apps.open', () => ({ session: 's', appName: ANDROID_APP_PACKAGE, appBundleId: ANDROID_APP_PACKAGE, identifiers: {} }));
    h.fake.respond('command.appState', () => ({ platform: 'android', package: inFront, activity: '.Main' }));
    h.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'android.widget.Button', label: 'Close app', identifier: 'android:id/aerr_close' }] }));
    await h.start();
    const handle = await h.open();
    const said = await handle.openApp!(undefined, operation()).then(() => 'opened', (cause: unknown) => (cause as Error).message);
    expect(said).toMatch(outcome);
    expect(h.fake.methods().filter((method) => method === 'apps.open')).toHaveLength(1);
  });

  it('leaves the first Android launch after a storage clear to the test, with its own extras', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE, launchArguments: { deviceId: 'default' } });
    await h.start();
    const handle = await h.open();
    const before = h.fake.calls.length;
    await handle.reset!(operation());
    expect(h.fake.calls.slice(before)).toMatchObject([
      { method: 'settings.update', args: { platform: 'android', app: ANDROID_APP_PACKAGE, setting: 'clear-app-state', state: 'clear' } },
    ]);
    await handle.openApp!({ launchArguments: { e2e: true, deviceId: 'test-device' } }, operation());
    const launches = h.fake.calls.filter((call) => call.method === 'apps.open');
    expect(launches).toMatchObject([
      { args: { platform: 'android', app: ANDROID_APP_PACKAGE, relaunch: true, launchArgs: ['--ez', 'e2e', 'true', '--es', 'deviceId', 'test-device'] } },
    ]);
  });

  it('passes configured Android launch arguments as extras and refuses iOS launch arguments in Android openApp', async () => {
    const h = harness({ platform: 'android', bundleId: ANDROID_APP_PACKAGE, launchArguments: { e2e: true } });
    await openHandle(h);
    await h.handle.openApp!({ restart: true }, operation());
    expect(h.fake.lastArgs('apps.open')).toEqual({
      snapshot: false,
      platform: 'android',
      app: ANDROID_APP_PACKAGE,
      relaunch: true,
      launchArgs: ['--ez', 'e2e', 'true'],
    });

    const before = h.fake.calls.length;
    await expect(h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: { AppleLocale: 'fr_FR' } }, operation())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('app.open({ launchArguments }).AppleLocale is an iOS launch argument'),
    });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('launches any app with per-call launch arguments and permissions, and refuses unknown permissions before any device command', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: ['--reset-onboarding'], permissions: { photos: 'reset' } }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: { AppleLocale: 'fr_FR', resetOnboarding: true } }, operation());
    await h.handle.openApp!({ app: 'com.other', restart: true, launchArguments: [], permissions: {} }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { setting: 'permission', permission: 'photos', state: 'reset', platform: 'ios', app: 'com.other' }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true, launchArgs: ['--reset-onboarding'] }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true, launchArgs: ['-AppleLocale', 'fr_FR', '-resetOnboarding', 'YES'] }],
      ['capture.snapshot', { interactiveOnly: true }],
      ['apps.open', { snapshot: false, platform: 'ios', app: 'com.other', relaunch: true }],
      ['capture.snapshot', { interactiveOnly: true }],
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
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['settings.update']);
  });

  it('switches Wi-Fi and airplane mode on Android; on iOS, where simctl only repaints the status bar, refuses going offline and restores with no device command', async () => {
    const ios = harness();
    await openHandle(ios);
    const before = ios.fake.calls.length;
    const device = contextFor(ios);
    await expect(device.setNetwork('offline')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('status bar') });
    await expect(device.setAirplaneMode(true)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('status bar') });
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
    expect(android.fake.calls.slice(count).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'wifi', state: 'off' }],
      ['settings.update', { platform: 'android', setting: 'wifi', state: 'on' }],
      ['settings.update', { platform: 'android', setting: 'airplane', state: 'on' }],
      ['settings.update', { platform: 'android', setting: 'airplane', state: 'off' }],
    ]);
  });

  it('resets the simulator keychain on iOS and refuses on Android before any device command', async () => {
    const ios = harness();
    await openHandle(ios);
    const before = ios.fake.calls.length;
    await contextFor(ios).clearKeychain();
    expect(ios.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'ios', setting: 'reset-keychain', state: 'clear' }],
    ]);

    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    await expect(contextFor(android).clearKeychain()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(android.fake.calls).toHaveLength(count);
  });

  it("shakes the selected simulator or emulator, and maps agent-device's refusal of a physical device to UNSUPPORTED_CAPABILITY with its hint", async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    await expect(contextFor(android).shake()).resolves.toBeUndefined();
    expect(android.fake.lastArgs('command.shake')).toEqual({ platform: 'android', serial: 'emulator-5554' });

    const phone = harness({ platform: 'android', device: 'R58M123ABC', bundleId: 'com.example.app' });
    await openHandle(phone);
    const hint = 'shake overrides the accelerometer through the Android emulator console; a physical device has no console, so shake it by hand.';
    phone.fake.respond('command.shake', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'Runtime operation shake is unavailable', { reason: 'unsupported-device-kind', hint });
    });
    await expect(contextFor(phone).shake()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(hint),
    });
  });

  it('locks and unlocks the selected device, maps lock-screen refusals to UNSUPPORTED_CAPABILITY with hints, and keeps unverified states as ENGINE_FAILURE', async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    android.fake.respond('command.lockScreen', (args) => ({
      action: 'lock-screen',
      state: (args as { action: string }).action === 'lock' ? 'locked' : 'unlocked',
      message: 'done',
    }));
    const before = android.fake.calls.length;
    await contextFor(android).lock();
    await contextFor(android).unlock();
    expect(android.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['command.lockScreen', { platform: 'android', serial: 'emulator-5554', action: 'lock' }],
      ['command.lockScreen', { platform: 'android', serial: 'emulator-5554', action: 'unlock' }],
    ]);

    const hint = 'unlock never enters a credential. Unlock the device by hand, or remove its screen lock in Settings > Security, then retry.';
    android.fake.respond('command.lockScreen', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'The screen lock of Pixel 9 asks for a credential (pin), which lock-screen unlock does not enter', {
        reason: 'lock-screen-secure',
        credentialType: 'pin',
        dispatched: 'no',
        hint,
      });
    });
    await expect(contextFor(android).unlock()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringMatching(/asks for a credential \(pin\).*Hint: unlock never enters a credential/),
    });

    android.fake.respond('command.lockScreen', () => {
      throw new AppError('COMMAND_FAILED', 'Pixel 9 still reports the keyguard hidden', { reason: 'lock-screen-unverified', dispatched: 'unknown' });
    });
    await expect(contextFor(android).lock()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('still reports the keyguard hidden'),
    });
  });

  it('reads lock state on Android and iOS, and maps unsupported devices, pre-0.21.47 daemons, and missing sessions', async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    let state: 'locked' | 'unlocked' = 'unlocked';
    android.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state, message: `Screen is ${state}` }));
    await expect(contextFor(android).isLocked()).resolves.toBe(false);
    state = 'locked';
    await expect(contextFor(android).isLocked()).resolves.toBe(true);
    expect(android.fake.lastArgs('command.lockScreen')).toEqual({ platform: 'android', serial: 'emulator-5554', action: 'status' });

    const ios = harness({ device: 'iPhone 16e' });
    await openHandle(ios);
    ios.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state: 'locked', message: 'Screen is locked' }));
    await expect(contextFor(ios).isLocked()).resolves.toBe(true);
    expect(ios.fake.lastArgs('command.lockScreen')).toEqual({ platform: 'ios', device: 'iPhone 16e', action: 'status' });

    const unsupportedCases = [
      new AppError('UNSUPPORTED_OPERATION', 'Runtime operation lock-screen status is unavailable', {
        reason: 'unsupported-device-kind',
        hint: 'lock-screen is supported on iPhone and iPad simulators only.',
      }),
      new AppError('INVALID_ARGS', 'lock-screen requires exactly one action: lock, unlock.'),
      new AppError('COMMAND_FAILED', 'lock-screen has no runtime execution on the generic route', {
        reason: 'generic-route-runtime-missing',
      }),
    ];
    for (const error of unsupportedCases) {
      ios.fake.respond('command.lockScreen', () => { throw error; });
      await expect(contextFor(ios).isLocked()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: expect.stringContaining(error.message),
      });
    }

    const sessionCases = [
      new AppError('SESSION_NOT_FOUND', 'No active session "e2e-ios-0". Run open with --session e2e-ios-0 first.'),
      new AppError('INVALID_ARGS', 'lock-screen requires an active session or an explicit device selector.', {
        reason: 'session_or_device_selector_required',
        dispatched: 'no',
      }),
    ];
    for (const error of sessionCases) {
      ios.fake.respond('command.lockScreen', () => { throw error; });
      await expect(contextFor(ios).isLocked()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    }
  });

  it('reports selector conflicts, unreadable status, and unexpected lock states on isLocked() as ENGINE_FAILURE', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(h);

    h.fake.respond('command.lockScreen', () => {
      throw new AppError('INVALID_ARGS', 'Session "e2e-ios-0" is already bound to iPhone 16e, but this request selected device=iPhone 17 Pro.', {
        session: 'e2e-ios-0',
        conflicts: ['device=iPhone 17 Pro'],
        hint: 'To use the selected device, open it with a different --session name.',
      });
    });
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/already bound to iPhone 16e.*Hint: To use the selected device, open it with a different --session name\./),
    });

    h.fake.respond('command.lockScreen', () => {
      throw new AppError('COMMAND_FAILED', 'Unable to read the keyguard state of Pixel 9', {
        reason: 'lock-screen-state-unreadable',
        dispatched: 'no',
      });
    });
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Unable to read the keyguard state'),
    });

    h.fake.respond('command.lockScreen', () => ({ action: 'lock-screen' }));
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported no lock state'),
    });

    h.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state: 'unknown' }));
    await expect(contextFor(h).isLocked()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('unexpected lock state "unknown"'),
    });
  });

  it('measures toBeInViewport against the unfolded screen after fold', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    h.fake.respond('capture.screenshot', () => ({ width: 1236, height: 2745 }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 412, height: 915 } }));
    await openHandle(h);
    await h.handle.observe!({}, operation());
    await contextFor(h).fold('open');
    const inner = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Inner pane', rect: { x: 600, y: 100, width: 120, height: 40 } };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, inner], viewport: { width: 841, height: 701 } }));
    const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Inner pane', exact: true } } }, operation());
    expect(await h.handle.measureViewportIntersection!(node!.ref, operation())).toEqual({ intersects: true });
  });

  it('folds an iOS simulator or an Android emulator through the one device command, and maps a hingeless device to UNSUPPORTED_CAPABILITY', async () => {
    const ios = harness();
    await openHandle(ios);
    ios.fake.respond('command.fold', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'fold requires a foldable iOS simulator such as iPhone Duo');
    });
    await expect(contextFor(ios).fold('open')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(labelOf('context.fold', 'half-open')).toBe('half-open');

    const android = harness({ platform: 'android', bundleId: 'com.example.app' });
    await openHandle(android);
    const count = android.fake.calls.length;
    await contextFor(android).fold('half-open');
    expect(android.fake.calls.slice(count).map((call) => [call.method, call.args])).toEqual([
      ['command.fold', { platform: 'android', pose: 'half-open' }],
    ]);
  });

  it('fails an open, a clear-state, and a permission change of an app the device does not have as a setup error in e2e words', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextFor(h);
    const hint = 'Run apps --all for the exact bundle id or package name, or install the app, then retry with that id in --app.';
    const missing = () => {
      throw new AppError('APP_NOT_INSTALLED', 'No app found matching "Settings"', { hint });
    };
    const notInstalled = (verb: string) =>
      expect.objectContaining({
        code: 'TEST_SETUP_FAILED',
        message: expect.stringMatching(new RegExp(`^${verb} Settings failed: Settings is not installed on the device `)),
      });
    h.fake.respond('apps.open', missing);
    const restart = await h.handle.openApp!({ restart: true }, operation()).then(() => undefined, (error: unknown) => error as Error);
    expect(restart).toEqual(notInstalled('open'));
    expect(restart?.message).toContain('app.install(path)');
    expect(restart?.message).toContain("set the engine's app.appPath and call app.install()");
    expect(restart?.message).not.toContain(hint);
    await expect(h.handle.openApp!({ app: 'Settings', restart: true }, operation())).rejects.toEqual(notInstalled('open'));
    await expect(navigatorFor(h)('https://example.com/verify', { app: 'Other' })).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('Other is not installed') });
    h.fake.respond('settings.update', missing);
    await expect(device.setPermission('camera', 'grant')).rejects.toEqual(notInstalled('permission camera grant for'));
    await expect(h.handle.reset!(operation())).rejects.toEqual(notInstalled('clear app state of'));
    h.fake.respond('apps.open', () => {
      throw new AppError('COMMAND_FAILED', 'Simulator device failed to launch com.example.missing.', {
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

  describe('device session recovery before app.open()', () => {
    const noActiveSession = (session = 'e2e-ios-0'): AppError =>
      new AppError(
        'SESSION_NOT_FOUND',
        `No active session "${session}". Run agent-device open <app> --session ${session} first, or omit --session to run against a device selector.`,
      );

    function statefulSession(h: ReturnType<typeof harness>): { active: () => boolean } {
      let active = false;
      const requireSession = <T>(answer: () => T): T => {
        if (!active) throw noActiveSession();
        return answer();
      };
      h.fake.respond('apps.open', (args) => {
        const { app } = args as { app?: string };
        if (active && app === undefined) {
          throw new AppError('INVALID_ARGS', 'Session already active. Close it first or pass a new --session name.');
        }
        active = true;
        return app === undefined
          ? { session: 's', identifiers: {} }
          : { session: 's', appName: 'Settings', appBundleId: 'com.apple.Preferences', identifiers: {} };
      });
      h.fake.respond('sessions.close', () => {
        active = false;
        return {};
      });
      h.fake.respond('apps.close', () => {
        active = false;
        return {};
      });
      h.fake.respond('command.orientation', () => requireSession(() => ({})));
      h.fake.respond('command.home', () => requireSession(() => ({})));
      h.fake.respond('command.lockScreen', (args) =>
        requireSession(() => {
          const { action } = args as { action: string };
          return { action: 'lock-screen', state: action === 'lock' ? 'locked' : 'unlocked', message: 'done' };
        }),
      );
      h.fake.respond('command.shake', () => requireSession(() => ({})));
      h.fake.respond('command.fold', () => requireSession(() => ({})));
      h.fake.respond('command.hardwareButton', () => requireSession(() => ({})));
      h.fake.respond('command.tvRemote', () => requireSession(() => ({})));
      h.fake.respond('command.alert', () => requireSession(() => ({})));
      h.fake.respond('command.clipboard', (args) =>
        requireSession(() =>
          (args as { action: string }).action === 'read' ? { action: 'read', text: 'copied' } : { action: 'write', textLength: 2 },
        ),
      );
      h.fake.respond('command.appState', () =>
        requireSession(() => ({ platform: 'ios', appName: 'Settings', appBundleId: 'com.apple.Preferences' })),
      );
      return { active: () => active };
    }

    it.each([
      { name: 'setOrientation', method: 'command.orientation', run: (device: ReturnType<typeof contextFor>) => device.setOrientation('portrait'), expected: undefined },
      { name: 'home', method: 'command.home', run: (device: ReturnType<typeof contextFor>) => device.home(), expected: undefined },
      { name: 'lock', method: 'command.lockScreen', run: (device: ReturnType<typeof contextFor>) => device.lock(), expected: undefined },
      { name: 'unlock', method: 'command.lockScreen', run: (device: ReturnType<typeof contextFor>) => device.unlock(), expected: undefined },
      { name: 'shake', method: 'command.shake', run: (device: ReturnType<typeof contextFor>) => device.shake(), expected: undefined },
      { name: 'fold', method: 'command.fold', run: (device: ReturnType<typeof contextFor>) => device.fold('open'), expected: undefined },
      { name: 'pressButton', method: 'command.hardwareButton', run: (device: ReturnType<typeof contextFor>) => device.pressButton('volume-up'), expected: undefined },
      { name: 'pressRemote', method: 'command.tvRemote', run: (device: ReturnType<typeof contextFor>) => device.pressRemote('home'), expected: undefined },
      { name: 'isLocked', method: 'command.lockScreen', run: (device: ReturnType<typeof contextFor>) => device.isLocked(), expected: false },
      { name: 'alert', method: 'command.alert', run: (device: ReturnType<typeof contextFor>) => device.alert('accept'), expected: undefined },
      { name: 'clipboard', method: 'command.clipboard', run: (device: ReturnType<typeof contextFor>) => device.clipboard(), expected: 'copied' },
      { name: 'setClipboard', method: 'command.clipboard', run: (device: ReturnType<typeof contextFor>) => device.setClipboard('hi'), expected: undefined },
    ])('opens a device-only session without launching an app and retries context.$name before app.open()', async ({ method, run, expected }) => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      await h.start();
      await h.open();
      const before = h.fake.calls.length;

      expect(await run(contextFor(h))).toBe(expected);

      const recorded = h.fake.calls.slice(before);
      expect(recorded.map((call) => call.method)).toEqual([method, 'apps.open', method]);
      expect(recorded[1]!.args).toEqual({ platform: 'ios', device: 'iPhone 16e', snapshot: false });
      expect(recorded[1]!.args).not.toHaveProperty('app');
      await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({
        code: 'INVALID_STATE',
        message: expect.stringContaining('the app is not open'),
      });
    });

    it('recovers the session on a recycled worker after a failed test disposed the previous worker', async () => {
      const h = harness({ device: 'iPhone 16e', bundleId: 'com.apple.Preferences' });
      const session = statefulSession(h);

      await h.start();
      const firstHandle = await h.open();
      await firstHandle.openApp!(undefined, operation());
      expect(session.active()).toBe(true);
      await firstHandle.dispose(cleanup());
      await h.worker.dispose(cleanup());
      expect(session.active()).toBe(false);

      await h.start();
      const secondHandle = await h.open();
      expect(session.active()).toBe(false);
      const beforeDeviceCall = h.fake.calls.length;

      await contextFor(h).setOrientation('portrait');
      expect(session.active()).toBe(true);
      expect(h.fake.calls.slice(beforeDeviceCall).map((call) => [call.method, call.args])).toEqual([
        ['command.orientation', { platform: 'ios', device: 'iPhone 16e', orientation: 'portrait' }],
        ['apps.open', { platform: 'ios', device: 'iPhone 16e', snapshot: false }],
        ['command.orientation', { platform: 'ios', device: 'iPhone 16e', orientation: 'portrait' }],
      ]);

      await expect(secondHandle.observe!({}, operation())).rejects.toMatchObject({
        code: 'INVALID_STATE',
        message: expect.stringContaining('the app is not open'),
      });

      await secondHandle.openApp!(undefined, operation());
      expect(h.fake.lastArgs('apps.open')).toEqual({
        platform: 'ios',
        device: 'iPhone 16e',
        app: 'com.apple.Preferences',
        snapshot: false,
        relaunch: true,
      });
      await expect(secondHandle.observe!({}, operation())).resolves.toMatchObject({ viewport: { width: 390, height: 844 } });
    });

    it('does not auto-open a device session for context.foregroundApp()', async () => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      await h.start();
      await h.open();
      const before = h.fake.calls.length;

      await expect(contextFor(h).foregroundApp()).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.appState']);
    });

    it('does not auto-open a device session after app.close() on the same handle', async () => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      await openHandle(h);
      await h.handle.closeApp!(operation());
      const before = h.fake.calls.length;

      await expect(contextFor(h).isLocked()).rejects.toMatchObject({ code: 'INVALID_STATE' });
      await expect(contextFor(h).setOrientation('portrait')).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([
        'command.lockScreen',
        'command.orientation',
      ]);

      await h.handle.openApp!(undefined, operation());
      await expect(contextFor(h).isLocked()).resolves.toBe(false);
    });

    it('serializes concurrent device calls before app.open() so apps.open runs only once', async () => {
      const h = harness({ device: 'iPhone 16e' });
      let active = false;
      const openGate = deferred<object>();
      h.fake.respond('apps.open', () => openGate.promise.then((res) => {
        active = true;
        return res;
      }));
      h.fake.respond('command.orientation', () => {
        if (!active) throw noActiveSession();
        return {};
      });
      h.fake.respond('command.home', () => {
        if (!active) throw noActiveSession();
        return {};
      });
      await h.start();
      await h.open();
      const device = contextFor(h);
      const before = h.fake.calls.length;

      const first = device.setOrientation('portrait');
      const second = device.home();
      await vi.waitFor(() => {
        expect(h.fake.calls.slice(before).filter((call) => call.method === 'apps.open')).toHaveLength(1);
      });
      openGate.resolve({ session: 's', identifiers: {} });
      await Promise.all([first, second]);

      const opens = h.fake.calls.slice(before).filter((call) => call.method === 'apps.open');
      expect(opens).toHaveLength(1);
      expect(opens[0]!.args).toEqual({ platform: 'ios', device: 'iPhone 16e', snapshot: false });
    });

    it('retries and succeeds when the device-only apps.open races with an already-active session', async () => {
      const h = harness({ device: 'iPhone 16e' });
      let orientationCalls = 0;
      h.fake.respond('command.orientation', () => {
        orientationCalls += 1;
        if (orientationCalls === 1) throw noActiveSession();
        return {};
      });
      h.fake.respond('apps.open', () => {
        throw new AppError('INVALID_ARGS', 'Session already active. Close it first or pass a new --session name.');
      });
      await h.start();
      await h.open();
      const before = h.fake.calls.length;

      await expect(contextFor(h).setOrientation('portrait')).resolves.toBeUndefined();
      expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([
        'command.orientation',
        'apps.open',
        'command.orientation',
      ]);
    });

    it('cancels promptly if the signal aborts while waiting to open the device session', async () => {
      const h = harness({ device: 'iPhone 16e' });
      let rejectOpen!: (cause: unknown) => void;
      const openPromise = new Promise<object>((_resolve, reject) => {
        rejectOpen = reject;
      });
      h.fake.respond('command.orientation', () => {
        throw noActiveSession();
      });
      h.fake.respond('apps.open', () => openPromise);
      await h.start();
      await h.open();
      const controller = new AbortController();
      const device = contextFor(h, () => operation(controller.signal));

      const pending = device.setOrientation('portrait');
      await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });

      rejectOpen(new AppError('COMMAND_FAILED', 'late failure'));
      await new Promise<void>((resolve) => setImmediate(resolve));
    });

    it('keeps context.foregroundApp() failing with INVALID_STATE after device-only recovery until app.open()', async () => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      h.fake.respond('command.appState', () => {
        throw new AppError('COMMAND_FAILED', 'No foreground app is tracked for this iOS session');
      });
      await h.start();
      await h.open();
      const device = contextFor(h);

      await device.setOrientation('portrait');
      const before = h.fake.calls.length;
      await expect(device.foregroundApp()).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);

      h.fake.respond('command.appState', () => ({ appName: 'Settings', appBundleId: 'com.apple.Preferences' }));
      await h.handle.openApp!(undefined, operation());
      await expect(device.foregroundApp()).resolves.toEqual({ name: 'Settings', bundleId: 'com.apple.Preferences' });
    });

    it('closes a late device-only recovery open after dispose without closing a replacement worker session', async () => {
      const h1 = harness({ device: 'iPhone 16e' });
      const openGate1 = deferred<object>();
      h1.fake.respond('command.orientation', () => {
        throw noActiveSession();
      });
      h1.fake.respond('apps.open', () => openGate1.promise);
      await h1.start();
      await h1.open();
      const stepAbort1 = new AbortController();
      const pending1 = contextFor(h1, () => operation(stepAbort1.signal)).setOrientation('portrait');
      await vi.waitFor(() => expect(h1.fake.methods()).toContain('apps.open'));
      stepAbort1.abort();
      await expect(pending1).rejects.toMatchObject({ code: 'CANCELLED' });

      const disposeAbort1 = new AbortController();
      const disposing1 = h1.worker.dispose({ signal: disposeAbort1.signal });
      disposeAbort1.abort();
      await disposing1;
      expect(h1.fake.methods()).not.toContain('sessions.close');
      openGate1.resolve({ session: 's', identifiers: {} });
      await vi.waitFor(() => expect(h1.fake.methods()).toContain('sessions.close'));

      const h2 = harness({ device: 'iPhone 16e' });
      const openGate2 = deferred<object>();
      h2.fake.respond('command.orientation', () => {
        throw noActiveSession();
      });
      h2.fake.respond('apps.open', () => openGate2.promise);
      await h2.start();
      await h2.open();
      const stepAbort2 = new AbortController();
      const pending2 = contextFor(h2, () => operation(stepAbort2.signal)).setOrientation('portrait');
      await vi.waitFor(() => expect(h2.fake.methods()).toContain('apps.open'));
      stepAbort2.abort();
      await expect(pending2).rejects.toMatchObject({ code: 'CANCELLED' });

      const disposeAbort2 = new AbortController();
      const reuse2 = new AbortController();
      const disposing2 = h2.worker.dispose({ signal: disposeAbort2.signal, reuseSignal: reuse2.signal });
      disposeAbort2.abort();
      await disposing2;
      openGate2.resolve({ session: 's', identifiers: {} });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h2.fake.methods()).not.toContain('sessions.close');
    });

    it('closes a device-only recovered session on app.close() and suppresses further recovery on the handle', async () => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      await h.start();
      await h.open();
      const device = contextFor(h);

      await device.setOrientation('portrait');
      const beforeClose = h.fake.calls.length;
      await h.handle.closeApp!(operation());
      expect(h.fake.calls.slice(beforeClose).map((call) => call.method)).toEqual(['sessions.close']);

      const afterClose = h.fake.calls.length;
      await expect(device.setOrientation('landscape-left')).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(afterClose).map((call) => call.method)).toEqual(['command.orientation']);
    });

    it('propagates missing-session errors instead of opening an app-less session when an app is already open on the handle', async () => {
      const h = harness({ device: 'iPhone 16e' });
      await openHandle(h);
      h.fake.respond('command.orientation', () => {
        throw noActiveSession();
      });
      const before = h.fake.calls.length;

      await expect(contextFor(h).setOrientation('landscape-left')).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.orientation']);
    });

    it('preserves deviceOnlySession across handle reuse so foregroundApp() still fails with INVALID_STATE and app.close() closes the session', async () => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      h.fake.respond('command.appState', () => {
        throw new AppError('COMMAND_FAILED', 'No foreground app is tracked for this iOS session');
      });
      await h.start();
      await h.open();
      await contextFor(h).setOrientation('portrait');
      await h.handle.dispose(cleanup());

      await h.open();
      const device = contextFor(h);
      const beforeFg = h.fake.calls.length;
      await expect(device.foregroundApp()).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(beforeFg).map((call) => call.method)).toEqual([]);

      const beforeClose = h.fake.calls.length;
      await h.handle.closeApp!(operation());
      expect(h.fake.calls.slice(beforeClose).map((call) => call.method)).toEqual(['sessions.close']);
    });

    it('marks appClosed when app.close() is called on a fresh handle so subsequent device commands do not auto-open a session', async () => {
      const h = harness({ device: 'iPhone 16e' });
      statefulSession(h);
      await h.start();
      await h.open();
      await h.handle.closeApp!(operation());

      const before = h.fake.calls.length;
      await expect(contextFor(h).setOrientation('portrait')).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.orientation']);
    });

    it('does not leave appClosed set when app.close() aborts while waiting for an in-flight recovery open', async () => {
      const h = harness({ device: 'iPhone 16e' });
      const openGate = deferred<object>();
      let hasSession = false;
      h.fake.respond('command.orientation', () => {
        if (!hasSession) throw noActiveSession();
        return {};
      });
      h.fake.respond('apps.open', () => openGate.promise.then((res) => {
        hasSession = true;
        return res;
      }));
      await h.start();
      await h.open();
      const device = contextFor(h);

      const pendingRotate = device.setOrientation('portrait');
      await vi.waitFor(() => expect(h.fake.methods()).toContain('apps.open'));

      const closeAbort = new AbortController();
      const pendingClose = h.handle.closeApp!(operation(closeAbort.signal));
      await new Promise<void>((resolve) => setImmediate(resolve));
      closeAbort.abort();
      await expect(pendingClose).rejects.toMatchObject({ code: 'CANCELLED' });

      openGate.resolve({ session: 's', identifiers: {} });
      await expect(pendingRotate).resolves.toBeUndefined();
    });
  });
});
