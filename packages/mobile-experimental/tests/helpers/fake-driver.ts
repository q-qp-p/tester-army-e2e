import type { DriverCall, MobileDriver, MobileDriverOperations, OpenMobileDriver } from '../../src/driver.ts';
import type { MobilePlatform } from '../../src/options.ts';
import type { DeviceInfo, DeviceSessionConfig, DriverErrorCode, DriverFailure, Envelope, ForegroundAppInfo } from '../../src/wire.ts';
import { screenOf, SETTINGS_ID, SETTINGS_SNAPSHOT, type ScreenFixture } from './screens.ts';

export type DriverMethod = keyof MobileDriverOperations | keyof MobileDriver | 'close';

export type Responder = (args: any, call: DriverCall, device: string) => unknown;

export interface RecordedCall {
  readonly method: DriverMethod;
  readonly args: unknown;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly device: string | undefined;
}

export interface FakeDriver {
  readonly driver: MobileDriver;
  readonly calls: RecordedCall[];
  readonly reserved: ReadonlySet<string>;
  respond(method: DriverMethod, responder: Responder): void;
  holdElsewhere(...ids: readonly string[]): void;
  list(...devices: readonly (string | Partial<DeviceInfo>)[]): void;
  methods(from?: number): DriverMethod[];
  steps(from?: number): DriverMethod[];
  sent(from?: number): unknown[][];
  tapped(from?: number): unknown[];
  of(method: DriverMethod, from?: number): unknown[];
  lastArgs(method: DriverMethod): any;
}

export class Refusal extends Error {
  readonly failure: DriverFailure;

  constructor(code: DriverErrorCode, message: string, rest: Partial<DriverFailure> = {}) {
    super(message);
    this.failure = { code, message, delivered: false, retryable: false, ...rest };
  }
}

function held(device: string): Refusal {
  return new Refusal('DEVICE_BUSY', `another session drives the device ${device}`, { retryable: true });
}

export function unreadable(): Refusal {
  return new Refusal('ENGINE_FAILURE', 'the screen has no content to read yet', { retryable: true });
}

export function deviceInfo(platform: MobilePlatform, given: Partial<DeviceInfo> = {}): DeviceInfo {
  const ios = platform === 'ios';
  const id = given.id ?? (ios ? IPHONE_ID : 'emulator-5554');
  return { id, name: ios ? 'iPhone 17' : 'Pixel 9', platform, kind: ios ? 'simulator' : 'emulator', backend: ios ? 'ios-sim' : 'android', booted: true, ...given };
}

export const IPHONE_ID = 'A0000000-0000-4000-8000-000000000001';

const READS: ReadonlySet<DriverMethod> = new Set(['snapshot', 'screenshot', 'settle', 'listApps', 'foregroundApp', 'listDevices', 'bootDevice', 'openSession', 'close', 'doctor']);

function described({ method, args }: RecordedCall): unknown[] {
  if (args === undefined) return [method];
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return [method, args];
  const { point, target, ...rest } = args as { point?: object; target?: { label?: string; identifier?: string; role: string } };
  const at = target === undefined ? point : (target.label ?? target.identifier ?? target.role);
  return [method, ...(at === undefined ? [] : [at]), ...(Object.keys(rest).length === 0 ? [] : [rest])];
}

export function createFakeDriver(platform: MobilePlatform = 'ios', coordinates: 'dp' | 'px' = 'dp'): FakeDriver {
  const calls: RecordedCall[] = [];
  const reserved = new Set<string>();
  let sessions = 0;
  let recording = '';
  let front: ForegroundAppInfo = { bundleId: SETTINGS_ID, name: 'Settings' };
  const unit = platform === 'ios' ? 'pt' : coordinates;
  const scale = { pt: 3, dp: 2.625, px: 1 }[unit];
  let devices = [deviceInfo(platform)];
  const shown = (fixture: ScreenFixture) => screenOf({ unit, scale, ...fixture }, platform);
  const responders = new Map<DriverMethod, Responder>(Object.entries({
    listDevices: () => ({ devices, warnings: [] }),
    bootDevice: ([, id]: [MobilePlatform, string]) => ({ ...(devices.find((device) => device.id === id) ?? deviceInfo(platform, { id })), booted: true }),
    doctor: () => ({ ok: true, checks: [] }),
    openSession: () => undefined,
    snapshot: () => SETTINGS_SNAPSHOT,
    screenshot: () => ({ data: Buffer.alloc(0), width: 1170, height: 2532, scale }),
    settle: () => ({ settled: false, waitedMs: 0, frames: 2 }),
    openApp: ({ bundleId }: { bundleId?: string }) => ({ bundleId: bundleId ?? SETTINGS_ID }),
    installApp: ({ bundleId }: { bundleId?: string }) => ({ bundleId: bundleId ?? 'com.example.app', system: false }),
    uninstallApp: () => true,
    listApps: () => [{ bundleId: SETTINGS_ID, name: 'Settings', system: true }],
    foregroundApp: () => front,
    isLocked: () => false,
    readClipboard: () => '',
    setLocale: () => ({ previous: 'en-US' }),
    startVideo: ({ path }: { path: string }) => {
      recording = path;
    },
    stopVideo: () => ({ path: recording, durationMs: 1_000 }),
  } satisfies Partial<Record<DriverMethod, Responder>>) as [DriverMethod, Responder][]);

  async function answer(method: DriverMethod, args: unknown, call: DriverCall, device?: string): Promise<Envelope<any>> {
    const { signal, timeoutMs } = call;
    calls.push({ method, args, signal, timeoutMs, device });
    try {
      await Promise.resolve();
      const value = (await responders.get(method)?.(args, call, device ?? '')) ?? null;
      if (method === 'openApp') front = value as ForegroundAppInfo;
      return { ok: true, value: method === 'snapshot' ? shown(value as ScreenFixture) : value };
    } catch (cause) {
      const failure = cause instanceof Refusal ? cause.failure : new Refusal('ENGINE_FAILURE', (cause as Error).message).failure;
      return { ok: false, error: failure };
    }
  }

  function openDriver(given: Partial<DeviceInfo>): OpenMobileDriver {
    sessions += 1;
    const device = deviceInfo(platform, given);
    const session = { sessionId: `s${sessions}`, unit, scale, device };
    return new Proxy({ session } as unknown as OpenMobileDriver, {
      get: (target, name) => {
        if (typeof name === 'symbol' || name === 'then' || name in target) return Reflect.get(target, name);
        return (...rest: unknown[]) => {
          const params = rest.slice(0, -1);
          return answer(name as DriverMethod, params.length > 1 ? params : params[0], rest.at(-1) as DriverCall, device.id);
        };
      },
    });
  }

  return {
    driver: {
      listDevices: (on, call) => answer('listDevices', on, call),
      bootDevice: (on, id, call) => answer('bootDevice', [on, id], call),
      doctor: (on, id, call) => answer('doctor', [on, id], call),
      reserveDevice: async (_on, id, bootedFrom, call) => {
        await responders.get('reserveDevice')?.(id, call, id);
        if (reserved.has(id)) return { ok: false, error: held(id).failure };
        reserved.add(id);
        if (bootedFrom !== null) reserved.delete(bootedFrom);
        return { ok: true, value: null };
      },
      releaseDevice: (_on, id) => {
        reserved.delete(id);
      },
      openSession: async (config: DeviceSessionConfig, call) => {
        const opened = await answer('openSession', config, call, config.deviceId);
        if (!opened.ok) return opened;
        const known = (await Promise.resolve(responders.get('listDevices')?.(platform, call, '')).catch(() => undefined)) as { devices?: DeviceInfo[] } | undefined;
        const listed = known?.devices?.find(({ id }) => id === config.deviceId);
        return { ok: true, value: openDriver({ id: config.deviceId, ...listed, ...(opened.value as Partial<DeviceInfo> | null) }) };
      },
    },
    calls,
    reserved,
    holdElsewhere: (...ids) => {
      for (const id of ids) reserved.add(id);
    },
    respond: (method, responder) => {
      responders.set(method, responder);
    },
    list: (...given) => {
      devices = given.map((device) => deviceInfo(platform, typeof device === 'string' ? { id: device, name: device } : { id: device.name!, ...device }));
    },
    methods: (from = 0) => calls.slice(from).map(({ method }) => method),
    steps: (from = 0) => calls.slice(from).map(({ method }) => method).filter((method) => method !== 'settle'),
    tapped: (from = 0) => calls.slice(from).filter(({ method }) => method === 'tap').map((call) => described(call)[1]),
    sent: (from = 0) => calls.slice(from).filter(({ method }) => !READS.has(method)).map(described),
    of: (method, from = 0) => calls.slice(from).filter((call) => call.method === method).map(({ args }) => args),
    lastArgs: (method) => calls.findLast((call) => call.method === method)?.args,
  };
}
