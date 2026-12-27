import { Refusal } from '../helpers/fake-driver.ts';
import { describe, expect, it, vi } from 'vitest';
import { defineEngine } from '@e2e-dev/core/engine';
import { foldTools, unstable_deviceSession, mobileTools, tvTools } from '../../src/tools.ts';
import { SETTINGS_ID } from '../helpers/screens.ts';
import { cleanup, harness, type Harness, type HarnessOptions, IOS_TARGET } from '../helpers/harness.ts';

async function started(options: HarnessOptions, app: { readonly bundleId?: string } = {}): Promise<Harness> {
  const h = harness({ ...options, bundleId: app.bundleId }, false);
  await h.start();
  return h;
}

const foreign = defineEngine({
  name: 'other',
  version: '1',
  platform: 'other',
  appIdentity: () => 'other',
  start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
});

describe('agent tool pack', () => {
  it('scopes every tool to the platforms of its engines and rejects a foreign handle', () => {
    const ios = harness({ platform: 'ios' }).engine;
    const android = harness({ platform: 'android' }).engine;
    const tools = mobileTools(ios);
    expect(Object.keys(tools).toSorted()).toEqual(['alert', 'open_app']);
    for (const defined of Object.values(tools)) {
      expect(defined.annotations.platforms).toEqual(['ios']);
    }
    for (const defined of Object.values(mobileTools(ios, android))) {
      expect(defined.annotations.platforms).toEqual(['ios', 'android']);
    }
    expect(() => mobileTools(foreign)).toThrowError(expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringContaining('import mobile() from @e2e-dev/mobile-experimental and the tools from @e2e-dev/mobile-experimental/tools') }));
  });

  it('dispatches to the engine with a handle open, and refuses with none', async () => {
    const iosH = await started({ platform: 'ios' });
    const androidH = await started({ platform: 'android', device: 'emulator-5554' });
    iosH.fake.respond('listApps', () => [{ bundleId: 'com.apple.reminders', name: 'Reminders', system: true }]);
    androidH.fake.respond('listApps', () => [{ bundleId: 'com.android.deskclock', name: 'Clock', system: true }]);
    const [ios, android, iosFake, androidFake] = [iosH.engine, androidH.engine, iosH.fake, androidH.fake];
    const tools = mobileTools(ios, android);
    const run = async (name: string, input: unknown) =>
      (tools[name]!.tool.execute as (input: unknown, options: object) => Promise<unknown>)(input, {
        toolCallId: 'c1',
        messages: [],
      });

    await expect(run('alert', { action: 'dismiss' })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await androidH.open();
    expect(await run('open_app', { app: 'Clock', relaunch: true })).toBe('Opened Clock.');
    expect(await run('alert', { action: 'dismiss' })).toBe('Alert dismissed.');
    expect(androidFake.methods()).toEqual(['openSession', 'listApps', 'openApp', 'snapshot', 'alert']);
    expect(androidFake.lastArgs('openApp')).toMatchObject({ bundleId: 'com.android.deskclock', relaunch: true });
    expect(androidFake.lastArgs('alert')).toBe('dismiss');
    expect(iosFake.methods()).toEqual(['openSession']);
    await androidH.handle.dispose(cleanup());

    await iosH.open();
    expect(await run('open_app', { app: 'Reminders' })).toBe('Opened Reminders.');
    expect(iosFake.lastArgs('openApp')).toMatchObject({ bundleId: 'com.apple.reminders', relaunch: false });
  });

  it('keeps the TV remote in a pack of its own, which presses the button on the running device once per press', async () => {
    const h = harness({ platform: 'android', device: 'emulator-5554' }, false);
    const { engine: tv, fake } = h;
    expect(Object.keys(mobileTools(tv))).not.toContain('tv_remote');
    const tools = tvTools(tv);
    expect(Object.keys(tools)).toEqual(['tv_remote']);
    expect(tools.tv_remote!.annotations).toEqual({ mutates: true, platforms: ['android'] });
    expect(() => tvTools(foreign)).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));

    await h.start();
    const run = (input: unknown) =>
      (tools.tv_remote!.tool.execute as (input: unknown, options: object) => Promise<unknown>)(input, { toolCallId: 'c1', messages: [] });
    await expect(run({ key: 'down' })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await h.open();
    const before = fake.calls.length;
    expect(await run({ key: 'play-pause' })).toBe('Pressed play-pause on the remote.');
    expect(await run({ key: 'down', times: 3 })).toBe('Pressed down on the remote 3 times.');
    expect(fake.sent(before)).toEqual([['pressRemote', 'play-pause'], ['pressRemote', 'down'], ['pressRemote', 'down'], ['pressRemote', 'down']]);

    fake.respond('pressRemote', () => {
      throw new Refusal('UNSUPPORTED_CAPABILITY', 'tv-remote is not supported on this device');
    });
    await expect(run({ key: 'menu' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('keeps the hinge in a pack of its own, which folds the running device to the pose', async () => {
    const h = harness({ platform: 'ios', device: 'iPhone Duo' }, false);
    const { engine: duo, fake } = h;
    expect(Object.keys(mobileTools(duo))).not.toContain('fold');
    const tools = foldTools(duo);
    expect(Object.keys(tools)).toEqual(['fold']);
    expect(tools.fold!.annotations).toEqual({ mutates: true, platforms: ['ios'] });
    expect(() => foldTools(foreign)).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));

    await h.start();
    const run = (input: unknown) =>
      (tools.fold!.tool.execute as (input: unknown, options: object) => Promise<unknown>)(input, { toolCallId: 'c1', messages: [] });
    await expect(run({ pose: 'open' })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await h.open();
    const before = fake.calls.length;
    expect(await run({ pose: 'open' })).toBe('Unfolded the device flat; the app is on the inner display.');
    expect(await run({ pose: 'half-open' })).toBe('Folded the device half-open; the app is on the inner display.');
    expect(await run({ pose: 'closed' })).toBe('Folded the device closed; the app is on the outer display.');
    expect(fake.of('fold', before)).toEqual(['open', 'half-open', 'closed']);

    fake.respond('fold', () => {
      throw new Refusal('UNSUPPORTED_CAPABILITY', 'fold is not supported on this device');
    });
    await expect(run({ pose: 'open' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('hands a custom tool the open handle\'s device and driver', async () => {
    const iosH = await started({ platform: 'ios' });
    const androidH = await started({ platform: 'android', device: 'emulator-5554' });
    const [ios, android] = [iosH.engine, androidH.engine];

    expect(() => unstable_deviceSession(ios, android)).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));
    expect(() => unstable_deviceSession(foreign)).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));

    await androidH.open();
    const session = unstable_deviceSession(ios, android);
    expect(session).toMatchObject({ platform: 'android', session: `e2e-run_1-${IOS_TARGET}-0`, deviceId: 'emulator-5554', deviceName: 'Pixel 9' });
    expect(await session.driver.isLocked({ signal: new AbortController().signal, timeoutMs: 1_000 })).toEqual({ ok: true, value: false });
    expect(androidH.fake.methods()).toContain('isLocked');

    await iosH.open();
    expect(() => unstable_deviceSession(ios, android)).toThrowError(
      expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringContaining('several mobile devices are open') }),
    );
    await iosH.handle.dispose(cleanup());
    await androidH.handle.dispose(cleanup());
    expect(() => unstable_deviceSession(ios, android)).toThrowError(expect.objectContaining({ code: 'INVALID_STATE' }));
    await iosH.worker.dispose(cleanup());
    await androidH.worker.dispose(cleanup());
  });

  it('refuses a link the model hands to open_app before the device sees it', async () => {
    const h = await started({ platform: 'ios' });
    await h.open();
    const { engine: ios, fake } = h;
    const tools = mobileTools(ios);
    const open = (app: string) =>
      (tools.open_app!.tool.execute as (input: unknown, options: object) => Promise<unknown>)({ app }, {
        toolCallId: 'c1',
        messages: [],
      });
    const before = fake.calls.length;
    for (const denied of ['file:///etc/passwd', 'data:text/html,hi', 'javascript:alert(1)', 'view-source:file:///etc/passwd']) {
      await expect(open(denied)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    }
    for (const link of ['https://example.com/verify', 'myapp://orders/42']) {
      await expect(open(link)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('screen.navigate'),
      });
    }
    expect(fake.calls.length).toBe(before);
    expect(tools.open_app!.tool.description).toContain('not a URL');
    expect(await open('com.apple.Preferences')).toBe('Opened com.apple.Preferences.');
    expect(fake.lastArgs('openApp')).toMatchObject({ bundleId: SETTINGS_ID, relaunch: false });
  });

  async function openTools(script: (h: Harness) => void, app: { readonly bundleId?: string }) {
    const h = await started({ platform: 'ios' }, app);
    script(h);
    await h.open();
    const tools = mobileTools(h.engine);
    const open = (input: unknown) =>
      (tools.open_app!.tool.execute as (input: unknown, options: object) => Promise<unknown>)(input, {
        toolCallId: 'c1',
        messages: [],
      });
    return { open, fake: h.fake };
  }

  it('returns to the app under test when open_app names no app', async () => {
    const { open, fake } = await openTools(() => undefined, { bundleId: 'dev.e2e.benchmark' });
    expect(await open({})).toBe('Opened the app under test (dev.e2e.benchmark).');
    expect(fake.lastArgs('openApp')).toMatchObject({ bundleId: 'dev.e2e.benchmark', relaunch: false });
    expect(await open({ relaunch: true })).toBe('Opened the app under test (dev.e2e.benchmark).');
    expect(fake.lastArgs('openApp')).toMatchObject({ bundleId: 'dev.e2e.benchmark', relaunch: true });
  });

  it('asks for an app when the target pins none', async () => {
    const { open, fake } = await openTools(() => undefined, {});
    const before = fake.calls.length;
    await expect(open({})).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('needs the app') });
    expect(fake.calls.length).toBe(before);
  });

  it.each(['e2eBenchmark', 'dev.e2e.benchmrk'])('points %s, which no installed app matches, at the app under test', async (app) => {
    const { open } = await openTools((h) =>
      h.fake.respond('openApp', ({ bundleId }) => {
        throw new Refusal('APP_NOT_INSTALLED', `${bundleId} is not installed`);
      }), { bundleId: 'dev.e2e.benchmark' });
    await expect(open({ app })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('Omit app to return to the app under test') });
  });

  it('reports a setup error when the app under test is not installed', async () => {
    const { open } = await openTools((h) =>
      h.fake.respond('openApp', () => {
        throw new Refusal('APP_NOT_INSTALLED', 'No app found matching "dev.e2e.benchmark"');
      }), { bundleId: 'dev.e2e.benchmark' });
    const failure = await open({}).then(
      () => undefined,
      (error: unknown) => error as Error & { code: string },
    );
    expect(failure?.code).toBe('TEST_SETUP_FAILED');
    expect(failure?.message).toContain('dev.e2e.benchmark is not installed on the device');
    expect(failure?.message).not.toContain('Omit app');
  });

  it('bounds readiness retries in open_app when the caller passes no abort deadline', async () => {
    vi.useFakeTimers();
    try {
      const { open } = await openTools((h) => {
        h.fake.respond('snapshot', () => {
          throw new Refusal('APP_NOT_OPEN', 'dev.e2e.benchmark is not running');
        });
      }, { bundleId: 'dev.e2e.benchmark' });
      const rejected = expect(open({})).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('launched the app, but its screen stayed unreadable'),
      });
      await vi.advanceTimersByTimeAsync(11_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });
});
