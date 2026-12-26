import { createHash, randomUUID } from 'node:crypto';
import { ConfigurationError, EngineError, rejectUnknownOptions, TestError, type EngineProvisionResult } from '@e2e-dev/core/engine';
import { isApksimId, isEmulatorSerial, readsAsDeviceId, reservationId, type MobileResource, type SlotBinding } from './bindings.ts';
import { closeDevice, OPEN_DEVICE_MS, openDevice, type DeviceAccess } from './connection.ts';
import type { MobileDriver } from './driver.ts';
import { answered, isHeldElsewhere, runCommand } from './errors.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';
import type { DeviceInfo, DeviceList } from './wire.ts';

const DEVICE_VARIABLE = 'E2E_DEVICE';
const LIST_MS = 60_000;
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
  readonly runId: string;
  readonly targetName: string;
  readonly slots: number;
  readonly device?: string | undefined;
  readonly reservedDevices?: ReadonlySet<string> | undefined;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

interface AcquireOptions {
  readonly primary?: boolean;
  readonly device?: string | undefined;
  readonly reserve?: ((device: string) => boolean) | undefined;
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

  async prepare(info: PoolPrepareInfo): Promise<EngineProvisionResult<MobileResource>> {
    const names = this.namesFor(info.device);
    const slots = Math.min(info.slots, names?.length ?? info.slots);
    if (slots <= 0) return {};
    const devices = await this.devices(names, info.signal);
    const eligible = devices.filter(({ id }) => !this.isReserved(id, info));
    if (names === undefined && isCi() && eligible.length > slots) await this.refuseChoice(eligible, slots, info);
    const resources = await this.place(devices, slots, info);
    const ids = resources.map(({ binding }) => binding.deviceId);
    return { resources, reservedResources: [...this.reservations(ids)] };
  }

  async acquire(skip: ReadonlySet<string>, signal: AbortSignal, log: (line: string) => void, { primary = false, device, reserve = () => true }: AcquireOptions = {}): Promise<SlotBinding | undefined> {
    const key = (id: string): string => reservationId(this.options.platform, id);
    const skipped = (id: string): boolean => skip.has(id) || skip.has(key(id));
    if (device !== undefined && skipped(device)) return undefined;
    const names = primary || device !== undefined ? this.namesFor(device) : this.configured;
    for (const candidate of await this.devices(names, signal)) {
      if (skipped(candidate.id) || !reserve(candidate.id)) continue;
      const ready = await this.boot(candidate, signal, log);
      if (key(ready.id) !== key(candidate.id) && (skipped(ready.id) || !reserve(ready.id))) continue;
      return { deviceId: ready.id, device: ready.name };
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

  private isReserved(id: string, { reservedDevices }: PoolPrepareInfo): boolean {
    return reservedDevices?.has(reservationId(this.options.platform, id)) === true;
  }

  private async refuseChoice(devices: readonly PoolDevice[], slots: number, info: PoolPrepareInfo): Promise<void> {
    const free: PoolDevice[] = [];
    for (const device of devices) {
      try {
        await this.check(device, info.signal);
        free.push(device);
      } catch (cause) {
        if (!isHeldElsewhere(cause)) throw cause;
      }
    }
    if (free.length <= slots) return;
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${free.length} free booted ${this.options.platform} device(s) match, but this run only needs ${slots} worker slot(s) (${free.map(formatDevice).join(', ')}); in CI, set \`device\` on the target or pass \`--device\` (\`E2E_DEVICE\`) to choose one (fewer runnable work units reduce slots below \`workers\`)`,
    );
  }

  private async place(devices: readonly PoolDevice[], slots: number, info: PoolPrepareInfo): Promise<MobileResource[]> {
    const resources: MobileResource[] = [];
    const placed = new Set<string>();
    let refusal: Error | undefined;
    const reserved = (id: string): Error => new ConfigurationError('UNSUPPORTED_CAPABILITY', `device ${id} is reserved for a worker in this run`);
    for (const device of devices) {
      if (resources.length === slots) break;
      if (this.isReserved(device.id, info)) {
        refusal ??= reserved(device.id);
        continue;
      }
      const took: string[] = [];
      const label = formatDevice(device);
      info.log(`preparing ${label} (${resources.length + 1} of ${slots})`);
      try {
        const ready = await timed(took, 'boot', () => this.boot(device, info.signal, info.log));
        if (placed.has(ready.id) || this.isReserved(ready.id, info)) {
          refusal ??= reserved(ready.id);
          continue;
        }
        await timed(took, 'driver', () => this.check(ready, info.signal));
        placed.add(ready.id);
        const session = this.sessionFor(info.runId, resources.length, info.targetName);
        resources.push({ binding: { deviceId: ready.id, device: ready.name }, session });
      } catch (cause) {
        if (!isHeldElsewhere(cause)) throw cause;
        refusal = cause as Error;
        info.log(`another session drives ${label}; trying the next free device`);
      } finally {
        if (took.length > 0) info.log(`${label}: ${took.join(', ')}`);
      }
    }
    if (resources.length > 0) {
      const others = devices.filter(({ id }) => !placed.has(id));
      if (others.length > 0) info.log(`driving ${resources.length} ${this.options.platform} device(s); not driving ${others.map(formatDevice).join(', ')}`);
      return resources;
    }
    if (refusal === undefined) throw new EngineError('ENGINE_FAILURE', `no ${this.options.platform} device is free for this run`, { retryable: false });
    if (info.device !== undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', refusal.message, { cause: refusal });
    if (refusal instanceof ConfigurationError) throw refusal;
    throw new EngineError(
      'ENGINE_FAILURE',
      `${refusal.message.replace(/\.$/, '')}; no other ${this.options.platform} device in the pool is free: boot another one, close the session that holds it, or name a free one in the target's \`device\` option`,
      { retryable: false, cause: refusal },
    );
  }

  private boot(device: PoolDevice, signal: AbortSignal, log: (line: string) => void): Promise<PoolDevice> {
    const label = formatDevice(device);
    if (!device.booted) log(`booting ${label}`);
    const { driver } = this.access;
    return runCommand(`boot ${label}`, async () => answered(await driver.bootDevice(this.options.platform, device.id, { signal, timeoutMs: BOOT_MS })), signal);
  }

  private async check({ id }: PoolDevice, signal: AbortSignal): Promise<void> {
    await closeDevice(await openDevice(this.access, id, { signal, timeoutMs: OPEN_DEVICE_MS }));
  }
}

async function timed<T>(took: string[], name: string, step: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    took.push(`${name} ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}
