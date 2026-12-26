import { randomUUID } from 'node:crypto';
import { EngineError, raceAbort, revocableHandle, type EngineDisposeOptions, type EngineLaunchOptions, type EngineStartOptions, type EngineRuntime } from '@e2e-dev/core/engine';
import type { NamedMobileApp } from './app.ts';
import type { MobileResource } from './bindings.ts';
import type { MobileExtension } from './engine.ts';
import { sessionHandle, type MobileHandle } from './handle.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';
import { findDevice, type DevicePool } from './pool.ts';
import type { StateCommandRunner } from './state/index.ts';
import { pruneDirtySlotLedger, receiptDirectory } from './state/lifecycle.ts';
import { NativeMobileSurface } from './surface.ts';
import type { SurfaceSettings } from './surface-settings.ts';
import type { DeviceInfo } from './wire.ts';

export interface MobileRuntime<Platform extends MobilePlatform = MobilePlatform> {
  readonly options: MobileOptions<Platform>;
  readonly app: NamedMobileApp;
  readonly pool: DevicePool;
  readonly settings: SurfaceSettings;
  readonly open: Set<NativeMobileSurface>;
  readonly stateRunner?: StateCommandRunner | undefined;
}

const CLEANUP_MS = 10_000;

type WorkerSettings = Pick<EngineStartOptions<MobileResource>, 'projectRoot' | 'getReservedResources'>;

interface FreeDeviceStart extends WorkerSettings {
  readonly session: string;
  readonly receiptDir?: string | undefined;
  readonly primary: boolean;
  readonly device?: string | undefined;
}

type DrivenDevice = Pick<DeviceInfo, 'id' | 'name' | 'booted'>;

interface HeldSurface {
  readonly surface: NativeMobileSurface;
  readonly release: () => void;
}

async function startSurface(runtime: MobileRuntime, projectRoot: string, resource: MobileResource, signal: AbortSignal): Promise<NativeMobileSurface> {
  const surface = new NativeMobileSurface(runtime.pool.access, runtime.settings, runtime.stateRunner);
  try {
    await surface.start({ app: runtime.app, projectRoot, resource, signal });
    return surface;
  } catch (cause) {
    await surface.dispose({ signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
    throw cause;
  }
}

async function startOnFreeDevice(
  runtime: MobileRuntime,
  { projectRoot, getReservedResources, session, receiptDir, primary, device }: FreeDeviceStart,
  driven: ReadonlySet<string>,
  signal: AbortSignal,
  notice: (line: string) => void,
): Promise<HeldSurface | undefined> {
  const skip = new Set([...driven, ...runtime.pool.reservations(await getReservedResources?.(signal))]);
  const held = await runtime.pool.acquire({ skip, signal, log: notice, primary, device });
  if (held === undefined) return undefined;
  const release = (): void => held.release();
  try {
    return { surface: await startSurface(runtime, projectRoot, { binding: held.binding, session, receiptDir }, signal), release };
  } catch (cause) {
    release();
    throw cause;
  }
}

export async function startWorker(runtime: MobileRuntime, options: EngineStartOptions<MobileResource>): Promise<EngineRuntime<MobileExtension>> {
  const { signal, projectRoot, getReservedResources, resource } = options;
  const settings = { projectRoot, ...(getReservedResources === undefined ? {} : { getReservedResources }) };
  const notice = (message: string): void => options.onEvent({ type: 'notice', message });
  if (resource === undefined) return startUnprepared(runtime, settings, signal, notice);
  return new MobileWorkerScope(runtime, await startSurface(runtime, projectRoot, resource, signal), resource, settings, notice);
}

async function startUnprepared(runtime: MobileRuntime, settings: WorkerSettings, signal: AbortSignal, notice: (line: string) => void): Promise<MobileWorkerScope> {
  const own = { session: runtime.pool.sessionFor(randomUUID(), 0, 'unprepared'), receiptDir: receiptDirectory() };
  const started = await startOnFreeDevice(runtime, { ...own, ...settings, primary: true }, new Set(), signal, notice);
  if (started === undefined) {
    throw new EngineError(
      'ENGINE_FAILURE',
      `no free ${runtime.options.platform} device for this worker: every device the target may drive is held by another session`,
      { retryable: false },
    );
  }
  return new MobileWorkerScope(runtime, started.surface, own, settings, notice, () => {
    pruneDirtySlotLedger(own.receiptDir);
    started.release();
  });
}

export class MobileWorkerScope implements EngineRuntime<MobileExtension> {
  private primaryTaken = false;
  private readonly extra = new Set<HeldSurface>();
  private readonly releasing = new Map<Promise<void>, readonly DrivenDevice[]>();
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
    const handle = this.openOn(opening, device).catch((cause: unknown) => {
      throw this.disposed ? disposedWorker() : cause;
    });
    this.pending.add(handle);
    const settled = (): void => {
      this.pending.delete(handle);
    };
    handle.then(settled, settled);
    return handle;
  }

  private async openOn(options: EngineLaunchOptions, device: string | undefined): Promise<MobileHandle> {
    const isWanted = (driven: readonly DrivenDevice[]): boolean => device === undefined || findDevice(device, driven) !== undefined;
    const primaryIsFree = (): boolean => !this.primaryTaken && isWanted(devicesOf(this.primary));
    const leaving = (): Promise<void>[] => [...this.releasing].flatMap(([work, driven]) => (isWanted(driven) ? [work] : []));
    for (let works = leaving(); !primaryIsFree() && works.length > 0; works = leaving()) {
      await raceAbort(Promise.allSettled(works), options.signal, 'waiting for a context to let go of its device');
      if (this.disposed) throw disposedWorker();
    }
    return primaryIsFree() ? this.openPrimary(options) : this.openAnother(options, device);
  }

  private release(surface: NativeMobileSurface, close: () => Promise<void>): Promise<void> {
    const driven = devicesOf(surface);
    const work = close();
    this.releasing.set(work, driven);
    const settled = (): void => {
      this.releasing.delete(work);
    };
    work.then(settled, settled);
    return work;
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
      revocableHandle(this.primary, (closeOptions) => this.release(this.primary, async () => {
        this.runtime.open.delete(this.primary);
        try {
          await this.primary.close(closeOptions);
        } finally {
          this.primaryTaken = false;
        }
      }), 'mobile handle'),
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
    const { onEvent } = options;
    const notice = onEvent ? (message: string) => onEvent({ type: 'notice', message }) : this.notice;
    const started = await startOnFreeDevice(this.runtime, start, this.driven(), options.signal, notice);
    if (started === undefined) {
      if (device !== undefined) throw new EngineError('UNSUPPORTED_CAPABILITY', `device ${device} is already in use or reserved for another worker`, { retryable: false });
      throw new EngineError(
        'UNSUPPORTED_CAPABILITY',
        `another context needs another ${this.runtime.options.platform} device, and none the target may drive is free: boot another simulator or emulator, or list one more in the target's \`device\` option`,
        { retryable: false },
      );
    }
    const { surface } = started;
    try {
      await surface.open(options);
      if (this.disposed) throw disposedWorker();
    } catch (cause) {
      await disposeHeld(started, { signal: AbortSignal.timeout(CLEANUP_MS), timeoutMs: CLEANUP_MS }).catch(() => undefined);
      throw cause;
    }
    this.extra.add(started);
    this.runtime.open.add(surface);
    return sessionHandle(
      revocableHandle(surface, (closeOptions) => this.release(surface, async () => {
        this.runtime.open.delete(surface);
        this.extra.delete(started);
        try {
          await surface.close(closeOptions);
        } finally {
          await disposeHeld(started, closeOptions);
        }
      }), 'mobile handle'),
    );
  }

  private driven(): Set<string> {
    const drives = [this.primary, ...[...this.extra].map(({ surface }) => surface)].flatMap((surface) => surface.drives);
    return new Set(this.runtime.pool.reservations(drives));
  }

  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.closing.abort(disposedWorker());
    const extra = [...this.extra];
    this.extra.clear();
    for (const surface of [this.primary, ...extra.map((held) => held.surface)]) this.runtime.open.delete(surface);
    const budget = options.timeoutMs === undefined ? options.signal : AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
    const results = await Promise.allSettled([
      raceAbort(Promise.allSettled([...this.pending, ...this.releasing.keys()]), budget, 'stopping the opens and closes under way').catch(() => undefined),
      this.primary.dispose(options),
      ...extra.map((held) => disposeHeld(held, { signal: options.signal, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) })),
    ]);
    if (this.releaseWorker !== undefined) this.primary.whenSettled(this.releaseWorker);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

function devicesOf(surface: NativeMobileSurface): readonly DrivenDevice[] {
  return surface.drives.map((id) => ({ id, name: surface.boundDevice.deviceName, booted: true }));
}

async function disposeHeld({ surface, release }: HeldSurface, options: EngineDisposeOptions): Promise<void> {
  try {
    await surface.dispose(options);
  } finally {
    release();
  }
}

function disposedWorker(): EngineError {
  return new EngineError('INVALID_STATE', 'this mobile worker was disposed while a context opened on it', { retryable: false });
}
