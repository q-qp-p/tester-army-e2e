import { createHash, randomUUID } from 'node:crypto';
import { ConfigurationError, EngineError, rejectUnknownOptions, TestError } from '@e2e-dev/core/engine';
import { isApksimId, isEmulatorSerial, readsAsDeviceId, reservationId, type SlotBinding } from './bindings.ts';
import type { DeviceAccess } from './connection.ts';
import type { MobileDriver } from './driver.ts';
import { answered, isHeldElsewhere, runCommand } from './errors.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';
import type { DeviceInfo, DeviceList } from './wire.ts';

const DEVICE_VARIABLE = 'E2E_DEVICE';
const LIST_MS = 60_000;
const RESERVE_MS = 10_000;
const BOOT_MS = 300_000;

type PoolDevice = Pick<DeviceInfo, 'id' | 'name' | 'booted'> & Partial<Pick<DeviceInfo, 'kind' | 'osVersion'>>;

export function listDevices(driver: MobileDriver, platform: MobilePlatform, signal: AbortSignal): Promise<DeviceList> {
  return runCommand('list devices', async () => answered(await driver.listDevices(platform, { signal, timeoutMs: LIST_MS })), signal);
}

function normalizeDeviceName(name: string): string {
  return name.trim().toLowerCase().replaceAll(/[\s_]+/g, ' ');
}

function newerFirst(a: PoolDevice, b: PoolDevice): number {
  const [left, right] = [a, b].map(({ osVersion }) => (osVersion ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)) as [number[], number[]];
  for (let part = 0; part < Math.max(left.length, right.length); part += 1) {
    const difference = (right[part] ?? 0) - (left[part] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.name.localeCompare(b.name);
}

function formRank({ kind, name }: PoolDevice): number {
  if (kind === 'tv') return 2;
  return /\bipad\b/i.test(name) ? 1 : 0;
}

function firstToBoot(devices: readonly PoolDevice[]): PoolDevice | undefined {
  const offline = ({ id }: PoolDevice): number => Number(isEmulatorSerial(id));
  return devices.filter(({ kind }) => kind !== 'device').toSorted((a, b) => offline(a) - offline(b) || formRank(a) - formRank(b) || newerFirst(a, b))[0];
}

export function findDevice<Device extends PoolDevice>(named: string, listed: readonly Device[], taken: readonly Device[] = []): Device | undefined {
  if (isApksimId(named)) return listed.find(({ id }) => id === named);
  const id = named.toLowerCase();
  const byId = listed.find((device) => device.id.toLowerCase() === id);
  if (byId !== undefined) return byId;
  const name = normalizeDeviceName(named);
  return listed
    .filter((device) => normalizeDeviceName(device.name) === name)
    .toSorted((a, b) => Number(taken.includes(a)) - Number(taken.includes(b)) || Number(b.booted) - Number(a.booted) || newerFirst(a, b))[0];
}

function formatDevice({ id, name }: PoolDevice): string {
  return name === id ? name : `${name} (${id})`;
}

export function noSuchDevice(platform: MobilePlatform, name: string, { devices, warnings }: DeviceList): string {
  const here = devices.length === 0 ? `no ${platform} device is here` : `the ${platform} devices here are ${devices.map(formatDevice).join(', ')}`;
  return `no device is named ${JSON.stringify(name)}; ${[here, ...warnings].join('. ')}`;
}

function namedDevice(device: unknown): string {
  if (typeof device === 'object' && device !== null) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `device` names local devices only here, and a hosted device provider works with mobile() from @e2e-dev/mobile; name a simulator, emulator, or phone, or omit it to use every booted one');
  }
  if (typeof device !== 'string' || device.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `device` names a simulator, emulator, or phone by name, UDID, or serial, and must not be blank; omit it to use every booted one');
  }
  return device;
}

function configuredNames(device: string | readonly string[] | undefined): readonly string[] | undefined {
  if (device === undefined) return undefined;
  const names = [device].flat();
  if (names.length > 0) return names.map(namedDevice);
  throw new ConfigurationError(
    'INVALID_CONFIG',
    'mobile: `device` is an empty pool; name at least one simulator or emulator, or omit it to use every booted one',
  );
}

function isCi(): boolean {
  const value = process.env['CI']?.trim().toLowerCase();
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

export function chosenDevice(named = process.env[DEVICE_VARIABLE]): string | undefined {
  return named === undefined || named.trim() === '' ? undefined : named;
}

export interface PoolPrepareInfo {
  readonly slots: number;
  readonly device?: string | undefined;
  readonly reservedDevices?: ReadonlySet<string> | undefined;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

interface AcquireOptions {
  readonly skip: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly primary: boolean;
  readonly device?: string | undefined;
}

export interface HeldDevice {
  readonly binding: SlotBinding;
  readonly release: () => void;
}

export class DevicePool {
  private readonly configured: readonly string[] | undefined;
  readonly access: DeviceAccess;

  constructor(
    private readonly options: MobileOptions,
    driver: MobileDriver,
  ) {
    this.access = { options, driver };
    this.configured = configuredNames(options.device);
  }

  reservations(ids: readonly string[] = []): ReadonlySet<string> {
    return new Set(ids.map((id) => reservationId(this.options.platform, id)));
  }

  launchDevice(overrides: object | undefined): string | undefined {
    if (overrides === undefined) return undefined;
    rejectUnknownOptions('mobile launch', overrides, ['device']);
    if (!('device' in overrides) || typeof overrides.device !== 'string' || overrides.device.trim() === '') {
      throw new TestError('INVALID_ARGUMENT', 'mobile launch needs a non-empty device name or id');
    }
    return overrides.device;
  }

  sessionFor(runId: string, slot: number, targetName: string): string {
    const trimmed = this.options.session?.trim();
    const prefix = trimmed === undefined || trimmed === '' ? 'e2e' : trimmed;
    const target = createHash('sha256').update(targetName).digest('hex').slice(0, 8);
    return `${prefix}-${runId.replaceAll(/[^A-Za-z0-9._]/g, '_')}-t${target}-${String(slot)}`;
  }

  contextSessionFor(session: string): string {
    return `${session}-ctx-${randomUUID().slice(0, 8)}`;
  }

  async prepare(info: PoolPrepareInfo): Promise<readonly HeldDevice[]> {
    const names = this.namesFor(info.device);
    const slots = Math.min(info.slots, names?.length ?? info.slots);
    if (slots <= 0) return [];
    const devices = await this.devices(names, info.signal);
    const eligible = devices.filter(({ id }) => info.reservedDevices?.has(reservationId(this.options.platform, id)) !== true);
    if (eligible.length === 0) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `device ${devices[0]!.id} is reserved for a worker in this run`);
    if (names === undefined && isCi() && eligible.length > slots) await this.refuseChoice(eligible, slots, info.signal);
    const others = new Set(devices);
    const held = await this.hold(eligible, slots, info, others);
    if (others.size > 0) info.log(`driving ${held.length} ${this.options.platform} device(s); not driving ${[...others].map(formatDevice).join(', ')}`);
    return held;
  }

  async acquire({ skip, signal, log, primary, device }: AcquireOptions): Promise<HeldDevice | undefined> {
    const skipped = (id: string): boolean => skip.has(reservationId(this.options.platform, id));
    if (device !== undefined && skipped(device)) return undefined;
    const names = primary || device !== undefined ? this.namesFor(device) : this.configured;
    for (const candidate of await this.devices(names, signal)) {
      if (skipped(candidate.id)) continue;
      const held = await this.take(candidate, signal, log).catch(passOver(candidate, log));
      if (held !== undefined) return held;
    }
    return undefined;
  }

  private namesFor(named?: string): readonly string[] | undefined {
    const chosen = chosenDevice(named);
    return chosen === undefined ? this.configured : [chosen];
  }

  private devices(names: readonly string[] | undefined, signal: AbortSignal): Promise<readonly PoolDevice[]> {
    return names === undefined ? this.bootedDevices(signal) : this.namedDevices(names, signal);
  }

  private async namedDevices(names: readonly string[], signal: AbortSignal): Promise<readonly PoolDevice[]> {
    const { platform } = this.options;
    const { devices, warnings } = names.every(readsAsDeviceId) ? { devices: [], warnings: [] } : await listDevices(this.access.driver, platform, signal);
    const chosen: PoolDevice[] = [];
    for (const name of names) {
      const found = findDevice(name, devices, chosen) ?? (readsAsDeviceId(name) ? { id: name, name, booted: false } : undefined);
      if (found === undefined) throw new ConfigurationError('INVALID_CONFIG', `mobile: ${noSuchDevice(platform, name, { devices, warnings })}`);
      if (!chosen.some(({ id }) => id === found.id)) chosen.push(found);
    }
    return chosen;
  }

  private async bootedDevices(signal: AbortSignal): Promise<readonly PoolDevice[]> {
    const { platform } = this.options;
    const { devices: listed, warnings } = await listDevices(this.access.driver, platform, signal);
    const devices = listed.filter(({ id }) => !isApksimId(id));
    const booted = devices.filter((device) => device.booted);
    if (booted.length > 0) return booted;
    const next = firstToBoot(devices);
    if (next !== undefined) return [next];
    const unready = devices.length === 0 ? '' : ` (${devices.map(formatDevice).join(', ')} cannot be reached: connect it, unlock it, and trust this computer)`;
    const problem = `no ${platform} device is here to drive${unready}; create a ${platform === 'ios' ? 'simulator in Xcode' : 'virtual device in Android Studio'}, or connect a phone`;
    const instances = listed.filter(({ id }) => isApksimId(id)).map(({ id }) => id);
    const unchosen = instances.length === 0 ? [] : [`apksim runs apps with no sandbox, so set \`device\` to use ${instances.join(' or ')}`];
    throw new ConfigurationError('TEST_SETUP_FAILED', [problem, ...unchosen, ...warnings].join('. '));
  }

  private async refuseChoice(devices: readonly PoolDevice[], slots: number, signal: AbortSignal): Promise<void> {
    const { driver } = this.access;
    const { platform } = this.options;
    const looked = await Promise.all(devices.map(async (device) => {
      const reserved = await driver.reserveDevice(platform, device.id, null, { signal, timeoutMs: RESERVE_MS });
      if (reserved.ok) driver.releaseDevice(platform, device.id);
      else if (reserved.error.code !== 'DEVICE_BUSY') await runCommand(`reserve ${formatDevice(device)}`, async () => answered(reserved), signal);
      return { device, isFree: reserved.ok };
    }));
    const free = looked.filter(({ isFree }) => isFree).map(({ device }) => device);
    if (free.length <= slots) return;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${free.length} free booted ${platform} device(s) match, but this run only needs ${slots} worker slot(s) (${free.map(formatDevice).join(', ')}); in CI, set \`device\` on the target or pass \`--device\` (\`E2E_DEVICE\`) to choose one (fewer runnable work units reduce slots below \`workers\`)`,
    );
  }

  private async hold(eligible: readonly PoolDevice[], slots: number, info: PoolPrepareInfo, others: Set<PoolDevice>): Promise<readonly HeldDevice[]> {
    const failed = new AbortController();
    const signal = AbortSignal.any([info.signal, failed.signal]);
    const waiting = [...eligible];
    const refusals: Error[] = [];
    const fillSlot = async (): Promise<HeldDevice | undefined> => {
      for (let device = waiting.shift(); device !== undefined; device = waiting.shift()) {
        const startedAt = performance.now();
        try {
          const held = await this.take(device, signal, info.log);
          others.delete(device);
          info.log(`${formatDevice(device)} is ready after ${((performance.now() - startedAt) / 1000).toFixed(1)}s`);
          return held;
        } catch (cause) {
          passOver(device, info.log)(cause);
          refusals.push(cause as Error);
        }
      }
      return undefined;
    };
    const filled = await Promise.allSettled(Array.from({ length: slots }, () => fillSlot().catch((cause: unknown) => {
      failed.abort(cause);
      throw cause;
    })));
    const held = filled.flatMap((slot) => (slot.status === 'fulfilled' && slot.value !== undefined ? [slot.value] : []));
    if (failed.signal.aborted) {
      for (const { release } of held) release();
      throw failed.signal.reason;
    }
    if (held.length > 0) return held;
    const { platform } = this.options;
    const refusal = refusals.at(-1)!;
    if (info.device !== undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', refusal.message, { cause: refusal });
    throw new EngineError(
      'ENGINE_FAILURE',
      `${refusal.message.replace(/\.$/, '')}; no other ${platform} device in the pool is free: boot another one, end the run or session that holds it, or name a free one in the target's \`device\` option`,
      { retryable: false, cause: refusal },
    );
  }

  private async take(device: PoolDevice, signal: AbortSignal, log: (line: string) => void): Promise<HeldDevice> {
    const { driver } = this.access;
    const { platform } = this.options;
    const label = formatDevice(device);
    let reserved: string | undefined;
    const reserve = async (id: string, bootedFrom: string | null): Promise<void> => {
      const answer = await driver.reserveDevice(platform, id, bootedFrom, { signal, timeoutMs: RESERVE_MS });
      if (answer.ok) reserved = id;
      await runCommand(`reserve ${label}`, async () => answered(answer), signal);
    };
    const release = (): void => {
      if (reserved !== undefined) driver.releaseDevice(platform, reserved);
      reserved = undefined;
    };
    try {
      await reserve(device.id, null);
      if (!device.booted) log(`booting ${label}`);
      const booted = await driver.bootDevice(platform, device.id, { signal, timeoutMs: BOOT_MS });
      const ready = await runCommand(`boot ${label}`, async () => answered(booted), signal);
      if (reservationId(platform, ready.id) !== reservationId(platform, device.id)) await reserve(ready.id, device.id);
      return { binding: { deviceId: ready.id, device: ready.name }, release };
    } catch (cause) {
      release();
      throw cause;
    }
  }
}

function passOver(device: PoolDevice, log: (line: string) => void): (cause: unknown) => undefined {
  return (cause) => {
    if (!isHeldElsewhere(cause)) throw cause;
    log(`another session drives ${formatDevice(device)}; trying the next free device`);
  };
}
