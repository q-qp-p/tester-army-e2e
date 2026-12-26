import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadNativeDriver, nativeDriver, type NativeMobileDriver } from '../../src/addon.ts';
import type { DriverCall, MobileDriver } from '../../src/driver.ts';
import { buildEngine, mobileRuntime } from '../../src/engine.ts';
import type { MobileOptions } from '../../src/options.ts';
import type { MobileHandle } from '../../src/handle.ts';
import type { DriverFailure } from '../../src/wire.ts';
import { deviceInfo } from '../helpers/fake-driver.ts';
import { contextOn, operation, PROJECT_ROOT, stepFactory } from '../helpers/harness.ts';
import { deferred, testIdQuery } from '../helpers/engine.ts';
import { ANDROID_ID_SNAPSHOT, screenOf, SETTINGS_ID, SETTINGS_SNAPSHOT, type ScreenFixture } from '../helpers/screens.ts';

vi.mock('node:module', async (original) => {
  const { createRequire } = await original<typeof import('node:module')>();
  return {
    createRequire: (from: string) => (specifier: string): unknown => {
      if (/mobile-experimental[.-](?:darwin|linux|win32)/.test(specifier)) throw new Error(`Cannot load ${path.basename(specifier)}`);
      return createRequire(from)(specifier);
    },
  };
});

const CANCELLED: DriverFailure = { code: 'CANCELLED', message: 'the call was cancelled', delivered: false, retryable: false };

interface Addon {
  readonly native: NativeMobileDriver;
  readonly calls: { readonly method: string; readonly args: readonly unknown[] }[];
  readonly cancelled: [sessionId: string | null, requestId: string][];
  hang(method: string): Promise<void>;
}

function addon(platform: MobileOptions['platform'] = 'ios', screen: ScreenFixture = SETTINGS_SNAPSHOT): Addon {
  const calls: Addon['calls'] = [];
  const cancelled: Addon['cancelled'] = [];
  const hung = new Map<string, () => void>();
  const pending = new Map<string, () => void>();
  const device = deviceInfo(platform);
  const values: Readonly<Record<string, unknown>> = {
    listDevices: { devices: [device], warnings: [] },
    bootDevice: device,
    openSession: { sessionId: 'native-1', device, unit: platform === 'ios' ? 'pt' : 'dp', scale: 3 },
    openApp: { bundleId: SETTINGS_ID },
    snapshot: screenOf(screen, platform),
    settle: { settled: true, waitedMs: 0, frames: 2 },
  };
  const native = new Proxy({}, {
    get: (_target, name) => {
      if (name === 'cancel') {
        return (sessionId: string | null, requestId: string) => {
          cancelled.push([sessionId, requestId]);
          pending.get(requestId)?.();
        };
      }
      return async (...args: unknown[]) => {
        const method = String(name);
        calls.push({ method, args });
        const started = hung.get(method);
        if (started === undefined) return { ok: true, value: values[method] ?? null };
        const { requestId } = args.at(-1) as { requestId: string };
        return new Promise((resolve) => {
          pending.set(requestId, () => resolve({ ok: false, error: CANCELLED }));
          started();
        });
      };
    },
  }) as NativeMobileDriver;
  return {
    native,
    calls,
    cancelled,
    hang: (method) => {
      const started = deferred();
      hung.set(method, () => started.resolve());
      return started.promise;
    },
  };
}

const call = (signal: AbortSignal, timeoutMs = 5_000): DriverCall => ({ signal, timeoutMs });

const ending: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(ending.splice(0).map((end) => end()));
});

async function opened(fake: Addon, platform: MobileOptions['platform'] = 'ios'): Promise<MobileHandle> {
  const runtime = mobileRuntime({ platform, transition: 0, settle: false, app: { bundleId: SETTINGS_ID } }, nativeDriver(() => fake.native));
  const worker = await buildEngine(runtime).start!({
    projectRoot: PROJECT_ROOT,
    resource: { binding: { deviceId: deviceInfo(platform).id, device: deviceInfo(platform).name }, session: 'cancel' },
    headed: false,
    signal: new AbortController().signal,
    onEvent: () => undefined,
  });
  ending.push(() => worker.dispose({ signal: AbortSignal.timeout(1_000) }));
  const handle = await worker.launch({ signal: new AbortController().signal });
  await handle.openApp!({ restart: true }, operation());
  return handle;
}

it('cancels the native request an aborted call started, on its own session, and sends nothing for one aborted already', async () => {
  const fake = addon();
  const driver = nativeDriver(() => fake.native);
  const session = await driver.openSession({ platform: 'ios', deviceId: 'A' }, call(new AbortController().signal));
  if (!session.ok) throw new Error(session.error.message);
  const started = fake.hang('tap');
  const controller = new AbortController();
  const tapping = session.value.tap!({ point: { x: 1, y: 2 } }, call(controller.signal, 1_500.4));
  await started;
  controller.abort();
  expect(await tapping).toEqual({ ok: false, error: CANCELLED });
  const [sessionId, params, options] = fake.calls.at(-1)!.args as [string, unknown, { requestId: string; timeoutMs: number }];
  expect([sessionId, params, options.timeoutMs]).toEqual(['native-1', { point: { x: 1, y: 2 } }, 1_501]);
  expect(fake.cancelled).toEqual([['native-1', options.requestId]]);

  const before = fake.calls.length;
  expect(await session.value.tap!({ point: { x: 1, y: 2 } }, call(controller.signal))).toMatchObject({ ok: false, error: { code: 'CANCELLED', delivered: false } });
  expect(fake.calls).toHaveLength(before);
});

it.each<[string, (driver: MobileDriver, given: DriverCall) => Promise<unknown>]>([
  ['listDevices', (driver, given) => driver.listDevices('ios', given)],
  ['bootDevice', (driver, given) => driver.bootDevice('ios', 'A', given)],
  ['doctor', (driver, given) => driver.doctor('ios', null, given)],
  ['openSession', (driver, given) => driver.openSession({ platform: 'ios', deviceId: 'A' }, given)],
])('cancels an aborted %s, which has no session', async (method, start) => {
  const fake = addon();
  const started = fake.hang(method);
  const controller = new AbortController();
  const pending = start(nativeDriver(() => fake.native), call(controller.signal));
  await started;
  controller.abort();
  expect(await pending).toEqual({ ok: false, error: CANCELLED });
  expect(fake.cancelled).toEqual([[null, (fake.calls.at(-1)!.args.at(-1) as { requestId: string }).requestId]]);
});

it('cancels an aborted close on the session it closes', async () => {
  const fake = addon();
  const session = await nativeDriver(() => fake.native).openSession({ platform: 'ios', deviceId: 'A' }, call(new AbortController().signal));
  if (!session.ok) throw new Error(session.error.message);
  const started = fake.hang('closeSession');
  const controller = new AbortController();
  const closing = session.value.close(call(controller.signal));
  await started;
  controller.abort();
  expect(await closing).toEqual({ ok: false, error: CANCELLED });
  expect(fake.cancelled).toEqual([['native-1', (fake.calls.at(-1)!.args.at(-1) as { requestId: string }).requestId]]);
});

it('closes a session that opens after its call was cancelled', async () => {
  const fake = addon();
  const controller = new AbortController();
  const native = { ...fake.native, cancel: () => undefined, closeSession: vi.fn(async () => ({ ok: true, value: null })), openSession: async () => {
    controller.abort();
    return { ok: true, value: { sessionId: 'late', device: deviceInfo('ios'), unit: 'pt', scale: 3 } };
  } } as unknown as NativeMobileDriver;
  const answer = await nativeDriver(() => native).openSession({ platform: 'ios', deviceId: 'A' }, call(controller.signal));
  expect(answer).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
  expect(native.closeSession).toHaveBeenCalledWith('late', expect.anything());
});

it.each(['caller abort', 'input deadline', 'keyboard dismiss abort'] as const)('cancels input pending in the native driver after %s', async (reason) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const fake = addon();
  const handle = await opened(fake);
  const controller = new AbortController();
  const given = operation(controller.signal, reason === 'input deadline' ? 100 : 30_000);
  const method = reason === 'keyboard dismiss abort' ? 'dismissKeyboard' : 'tap';
  const started = fake.hang(method);
  const [target] = await handle.locate!(testIdQuery('ABOUT'), given);
  const sending = method === 'tap' ? handle.perform!(target!.ref, { kind: 'tap' }, given) : handle.keyboard!.dismiss!(given);
  const rejected = expect(sending).rejects.toMatchObject({ code: reason === 'input deadline' ? 'ACTION_MAY_HAVE_COMMITTED' : 'CANCELLED' });
  await started;
  if (reason === 'input deadline') await vi.advanceTimersByTimeAsync(250);
  else controller.abort();
  await rejected;
  const sent = fake.calls.filter((made) => made.method === method);
  expect(sent).toHaveLength(1);
  expect(fake.cancelled).toEqual([['native-1', (sent[0]!.args.at(-1) as { requestId: string }).requestId]]);
});

it('cancels a hardware button press still pending when the input budget runs out', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const fake = addon('android', ANDROID_ID_SNAPSHOT);
  const handle = await opened(fake, 'android');
  const started = fake.hang('pressButton');
  const rejected = expect(contextOn(handle, stepFactory(new AbortController().signal, 100)).pressButton('power')).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  await started;
  await vi.advanceTimersByTimeAsync(250);
  await rejected;
  expect(fake.cancelled).toHaveLength(1);
});

function loadOn(platform: string, arch: string, glibcVersionRuntime?: string): () => NativeMobileDriver {
  return () => {
    const real = { platform: Object.getOwnPropertyDescriptor(process, 'platform')!, arch: Object.getOwnPropertyDescriptor(process, 'arch')! };
    const report = vi.spyOn(process.report, 'getReport').mockReturnValue({ header: { glibcVersionRuntime } });
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
    try {
      return loadNativeDriver();
    } finally {
      Object.defineProperty(process, 'platform', real.platform);
      Object.defineProperty(process, 'arch', real.arch);
      report.mockRestore();
    }
  };
}

it.each([
  ['linux', 'arm64', '2.39'],
  ['win32', 'arm64', undefined],
  ['linux', 'x64', undefined],
])('reports %s on %s with glibc %s as unsupported: no driver is built for it', (platform, arch, glibc) => {
  expect(loadOn(platform, arch, glibc)).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(`no native driver for ${platform} on ${arch}`) }));
});

it('names the package to install when no build of a supported platform loads', () => {
  expect(loadOn('linux', 'x64', '2.39')).toThrow(expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('install @e2e-dev/mobile-experimental-linux-x64-gnu') }));
});
