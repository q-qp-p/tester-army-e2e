import { randomUUID } from 'node:crypto';
import { EngineError, raceAbort, revocableHandle, type EngineDisposeOptions, type EngineLaunchOptions, type EngineStartOptions, type EngineRuntime } from '@e2e-dev/core/engine';
import type { NamedMobileApp } from './app.ts';
import { reservationId, type MobileResource } from './bindings.ts';
import type { MobileExtension } from './engine.ts';
import { isHeldElsewhere } from './errors.ts';
import { sessionHandle, type MobileHandle } from './handle.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';
import { findDevice, type DevicePool } from './pool.ts';
import type { StateCommandRunner } from './state/index.ts';
import { pruneDirtySlotLedger, receiptDirectory } from './state/lifecycle.ts';
import { sleep } from './support.ts';
import { NativeMobileSurface } from './surface.ts';
import type { SurfaceSettings } from './surface-settings.ts';

export interface MobileRuntime<Platform extends MobilePlatform = MobilePlatform> {
  readonly options: MobileOptions<Platform>;
  readonly app: NamedMobileApp;
  readonly pool: DevicePool;
  readonly settings: SurfaceSettings;
  readonly open: Set<NativeMobileSurface>;
  readonly stateRunner?: StateCommandRunner | undefined;
}

const CLEANUP_MS = 10_000;

const HELD_WAIT_MS = 5_000;
const HELD_POLL_MS = 250;

type WorkerSettings = Pick<EngineStartOptions<MobileResource>, 'projectRoot' | 'getReservedResources'>;

interface FreeDeviceStart extends WorkerSettings {
  readonly session: string;
  readonly receiptDir?: string | undefined;
  readonly primary: boolean;
  readonly device?: string | undefined;
}

async function startOnFreeDevice(
  runtime: MobileRuntime,
  start: FreeDeviceStart,
  driven: ReadonlySet<string>,
  signal: AbortSignal,
  notice: (line: string) => void,
  reserve?: (device: string) => boolean,
): Promise<NativeMobileSurface | undefined> {
  const excluded = new Set(driven);
  for (;;) {
    const reserved = runtime.pool.reservations(await start.getReservedResources?.(signal));
    const skip = new Set([...excluded, ...reserved]);
    const binding = await runtime.pool.acquire(skip, signal, notice, { primary: start.primary, device: start.device, reserve });
    if (binding === undefined) return undefined;
    const surface = new NativeMobileSurface(runtime.pool.access, runtime.settings, runtime.stateRunner);
    try {
      const { session, receiptDir } = start;
      await surface.start({ app: runtime.app, projectRoot: start.projectRoot, resource: { binding, session, receiptDir }, signal });
      return surface;
    } catch (cause) {
      await surface.dispose({ signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
      if (!isHeldElsewhere(cause)) throw cause;
      notice(`another session drives ${binding.device}; trying the next free device`);
      excluded.add(binding.deviceId);
    }
  }
}

export async function startWorker(runtime: MobileRuntime, options: EngineStartOptions<MobileResource>): Promise<EngineRuntime<MobileExtension>> {
  const { signal, projectRoot, getReservedResources } = options;
  const settings = { projectRoot, ...(getReservedResources === undefined ? {} : { getReservedResources }) };
  const notice = (message: string): void => options.onEvent({ type: 'notice', message });
  const { resource } = options;
  if (resource === undefined) return startUnprepared(runtime, settings, signal, notice);
  const giveUpAt = Date.now() + HELD_WAIT_MS;
  for (;;) {
    const primary = new NativeMobileSurface(runtime.pool.access, runtime.settings, runtime.stateRunner);
    try {
      await primary.start({ app: runtime.app, projectRoot, resource, signal });
      return new MobileWorkerScope(runtime, primary, resource, settings, notice);
    } catch (cause) {
      await primary.dispose({ signal: AbortSignal.timeout(CLEANUP_MS) }).catch(() => undefined);
      if (!isHeldElsewhere(cause) || signal.aborted) throw cause;
      if (Date.now() >= giveUpAt) return startElsewhere(runtime, options, resource, settings, notice, cause);
      await sleep(HELD_POLL_MS, signal);
    }
  }
}

async function startElsewhere(
  runtime: MobileRuntime,
  { overrides, signal }: EngineStartOptions<MobileResource>,
  resource: MobileResource,
  settings: WorkerSettings,
  notice: (line: string) => void,
  held: unknown,
): Promise<MobileWorkerScope> {
  const { binding, session, receiptDir } = resource;
  notice(`another session drives ${binding.device}; trying the next free device`);
  const start = { ...settings, session, receiptDir, primary: true, device: runtime.pool.launchDevice(overrides) };
  const primary = await startOnFreeDevice(runtime, start, new Set([binding.deviceId]), signal, notice);
  if (primary === undefined) throw held;
  return new MobileWorkerScope(runtime, primary, resource, settings, notice);
}

async function startUnprepared(runtime: MobileRuntime, settings: WorkerSettings, signal: AbortSignal, notice: (line: string) => void): Promise<MobileWorkerScope> {
  const own = { session: runtime.pool.sessionFor(randomUUID(), 0, 'unprepared'), receiptDir: receiptDirectory() };
  const primary = await startOnFreeDevice(runtime, { ...own, ...settings, primary: true }, new Set(), signal, notice);
  if (primary === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `no free ${runtime.options.platform} device for this worker: every device the target may drive is held by another session`,
      { retryable: false },
    );
  }
  return new MobileWorkerScope(runtime, primary, own, settings, notice, () => pruneDirtySlotLedger(own.receiptDir));
}

export class MobileWorkerScope implements EngineRuntime<MobileExtension> {
  private primaryTaken = false;
  private readonly extra = new Set<NativeMobileSurface>();
  private readonly reserving = new Set<string>();
  private disposed = false;
  private readonly closing = new AbortController();
  private readonly pending = new Set<Promise<MobileHandle>>();

  constructor(
    private readonly runtime: MobileRuntime,
    readonly primary: NativeMobileSurface,
    private readonly own: Pick<MobileResource, 'session' | 'receiptDir'>,
    private readonly settings: WorkerSettings,
    private readonly notice: (line: string) => void,
    private readonly releaseWorker?: () => void,
  ) {}

  async launch(options: EngineLaunchOptions): Promise<MobileHandle> {
    const device = this.runtime.pool.launchDevice(options.overrides);
    if (this.disposed) throw disposedWorker();
    if (options.signal.aborted) throw new EngineError('CANCELLED', 'opening the mobile handle was cancelled', { retryable: false });
    const opening = { ...options, signal: AbortSignal.any([options.signal, this.closing.signal]) };
    const usePrimary = !this.primaryTaken && (device === undefined || this.matchesPrimary(device));
    const handle = (usePrimary ? this.openPrimary(opening) : this.openAnother(opening, device)).catch((cause: unknown) => {
      throw this.disposed ? disposedWorker() : cause;
    });
    this.pending.add(handle);
    const settled = (): void => {
      this.pending.delete(handle);
    };
    handle.then(settled, settled);
    return handle;
  }

  private matchesPrimary(device: string): boolean {
    const { deviceName: name } = this.primary.boundDevice;
    return findDevice(device, this.primary.drives.map((id) => ({ id, name, booted: true }))) !== undefined;
  }

  private async openPrimary(options: EngineLaunchOptions): Promise<MobileHandle> {
    this.primaryTaken = true;
    try {
      await this.primary.open(options);
      if (this.disposed) {
        await this.primary.close({ signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
        throw disposedWorker();
      }
    } catch (cause) {
      this.primaryTaken = false;
      throw cause;
    }
    this.runtime.open.add(this.primary);
    return sessionHandle(
      revocableHandle(this.primary, async (closeOptions) => {
        this.runtime.open.delete(this.primary);
        try {
          await this.primary.close(closeOptions);
        } finally {
          this.primaryTaken = false;
        }
      }, 'mobile handle'),
    );
  }

  private async openAnother(options: EngineLaunchOptions, device: string | undefined): Promise<MobileHandle> {
    const start = {
      ...this.settings,
      session: this.runtime.pool.contextSessionFor(this.own.session),
      receiptDir: this.own.receiptDir,
      primary: false,
      device,
    };
    const claimed: string[] = [];
    const reserve = (name: string): boolean => {
      const id = reservationId(this.runtime.options.platform, name);
      if (this.driven().has(id)) return false;
      this.reserving.add(id);
      claimed.push(id);
      return true;
    };
    let surface: NativeMobileSurface | undefined;
    try {
      const { onEvent } = options;
      const notice = onEvent ? (message: string) => onEvent({ type: 'notice', message }) : this.notice;
      surface = await startOnFreeDevice(this.runtime, start, this.driven(), options.signal, notice, reserve);
      if (surface === undefined) {
        if (device !== undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `device ${device} is already in use or reserved for another worker`, { retryable: false });
        throw new EngineError(
          'UNSUPPORTED_CAPABILITY',
          `another context needs another ${this.runtime.options.platform} device, and none the target may drive is free: boot another simulator or emulator, or list one more in the target's \`device\` option`,
          { retryable: false },
        );
      }
      try {
        await surface.open(options);
        if (this.disposed) throw disposedWorker();
      } catch (cause) {
        await surface.dispose({ signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
        throw cause;
      }
      this.extra.add(surface);
    } finally {
      for (const id of claimed) this.reserving.delete(id);
    }
    this.runtime.open.add(surface);
    return sessionHandle(
      revocableHandle(surface, async (closeOptions) => {
        this.runtime.open.delete(surface);
        this.extra.delete(surface);
        try {
          await surface.close(closeOptions);
        } finally {
          await surface.dispose(closeOptions);
        }
      }, 'mobile handle'),
    );
  }

  private driven(): Set<string> {
    const devices = new Set(this.reserving);
    for (const surface of [this.primary, ...this.extra]) {
      for (const device of surface.drives) devices.add(reservationId(this.runtime.options.platform, device));
    }
    return devices;
  }

  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.closing.abort(disposedWorker());
    const extra = [...this.extra];
    this.extra.clear();
    for (const surface of [this.primary, ...extra]) this.runtime.open.delete(surface);
    const budget = options.timeoutMs === undefined ? options.signal : AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
    const results = await Promise.allSettled([
      raceAbort(Promise.allSettled(this.pending), budget, 'stopping an open under way').catch(() => undefined),
      this.primary.dispose(options),
      ...extra.map((surface) => surface.dispose({ signal: options.signal, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) })),
    ]);
    if (this.releaseWorker !== undefined) this.primary.whenSettled(this.releaseWorker);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

function disposedWorker(): EngineError {
  return new EngineError('INVALID_STATE', 'this mobile worker was disposed while a context opened on it', { retryable: false });
}
