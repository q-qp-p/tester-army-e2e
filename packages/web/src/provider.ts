import path from 'node:path';
import {
  callAborted,
  ConfigurationError,
  EngineError,
  isE2EError,
  raceAbort,
  type EngineDisposeOptions,
  type EngineProvisionOptions,
  type EngineProvisionResult,
} from '@e2e-dev/core/engine';
import type { CdpTarget } from './browser-connection.ts';
import { obj } from './objects.ts';
import { isProviderRecording, type ProviderRecordContext, type ProviderRecording } from './provider-recording.ts';
import { invalidState, message } from './support.ts';

/**
 * How long a lease lives. `worker` (the default) is one browser per worker
 * slot, acquired in `provision` and released after the last worker ends;
 * `attempt` is a fresh browser per handle (a test's context, and each
 * `launch()`), acquired when the handle opens and released when it
 * is disposed, reconnected through the lease's `reconnectEndpoint` after a
 * transport drop.
 */
export type BrowserProviderScope = 'worker' | 'attempt';

/** What the engine asks a provider for: one browser for one worker slot, or for one attempt, of a run. */
export interface BrowserRequest {
  /** The run id, for naming the session at the provider. */
  readonly runId: string;
  /** The target the browser serves. */
  readonly targetName: string;
  /** Worker slot the browser serves, `0` to `slots - 1`; in `worker` scope `slots` leases are acquired at once. */
  readonly slot: number;
  /** Worker slots the run uses for this target, in all. */
  readonly slots: number;
  /** Present only for a per-attempt lease: the handle the browser serves. */
  readonly attemptId?: string | undefined;
  /** The environment of the process that asks: where a provider reads its token from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts on interrupt, when the worker or handle that needs the browser is cancelled or exceeds its budget, and when another worker slot of the same run fails to lease. */
  readonly signal: AbortSignal;
  /** Reports one line of progress to the run's reporter (a session URL to watch), from the runner and from a worker alike. */
  readonly log: (line: string) => void;
}

/**
 * One leased browser, as `acquire` returns it and `release` gets it back.
 * JSON data only: a lease travels from the runner process to the worker that
 * attaches to it.
 */
export interface BrowserLease {
  /**
   * The provider's handle on the lease (a session id); named in progress
   * lines and handed back to `release`. A provider may keep further fields on
   * the object it returns: `release` gets that same object, while only the
   * fields declared here travel to the worker.
   */
  readonly id: string;
  /** `ws://`, `wss://`, or `http://` DevTools endpoint to attach to over CDP. */
  readonly cdpEndpoint: string;
  /**
   * Endpoint to reattach to the same browser after a transport drop, when it
   * differs from `cdpEndpoint`; only meaningful for a per-attempt lease.
   */
  readonly reconnectEndpoint?: string | undefined;
}

/** Handed to `release`, once per lease. */
export interface BrowserReleaseContext {
  readonly runId: string;
  readonly targetName: string;
  /** The environment of the process that releases. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts when the cleanup budget is spent. */
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** Handed to `downloads.read`, once per file. */
export interface BrowserDownloadContext {
  readonly runId: string;
  readonly targetName: string;
  /** The environment of the process that reads. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Aborts when the `context.waitForDownload` call is cancelled or exceeds its timeout. */
  readonly signal: AbortSignal;
  /**
   * The file name the site suggested, as the download event reports it: for
   * a service that stores downloads by name rather than under `file`.
   */
  readonly suggestedFilename: string;
}

/**
 * How a download reaches the runner from a browser on another machine. The
 * browser saves every file to its own disk, where the runner cannot open
 * it, so the engine points the browser's downloads at `dir` there and reads
 * each finished file back through `read`.
 */
export interface BrowserProviderDownloads {
  /** Absolute directory on the browser's machine the browser saves downloads to; created by the browser if missing. */
  readonly dir: string;
  /** The bytes of one finished download, `file` an absolute path under `dir`, read off the leased browser's disk. */
  read(lease: BrowserLease, file: string, context: BrowserDownloadContext): Promise<Uint8Array>;
}

export interface LeaseDownloads {
  readonly provider: string;
  readonly dir: string;
  read(file: string, signal: AbortSignal, suggestedFilename: string): Promise<Uint8Array>;
}

export interface LeaseRecording {
  readonly recording: ProviderRecording;
  readonly provider: string;
  readonly leaseId: string;
}

/**
 * A source of hosted browsers. In `worker` scope `acquire` is called once per
 * worker slot, for every slot at once, in the runner process; a worker whose
 * browser drops calls it again, from its own process, for a replacement. In
 * `attempt` scope every handle a worker opens calls it from the worker. `release`
 * is called exactly once per lease, by the process that acquired it, also
 * after an `acquire` of another slot failed, for a lease that arrived after
 * its request was cancelled, and for one with an id the engine refuses; a
 * worker that dies first never calls it, and `sweep`, when the provider has
 * one, releases what it left.
 * A provider must not rely on runner-process state to serve a request from
 * a worker.
 */
export interface BrowserProvider {
  /** Label in progress lines and error messages. */
  readonly name: string;
  /** How long a lease lives; `worker` when absent. */
  readonly scope?: BrowserProviderScope | undefined;
  acquire(request: BrowserRequest): Promise<BrowserLease>;
  release(lease: BrowserLease, context: BrowserReleaseContext): Promise<void>;
  /** Resolves CDP handshake headers in the worker from its own environment; never serialized with the lease. */
  cdpHeaders?(lease: BrowserLease, context: BrowserRequest): Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  /**
   * Records the leased browser for an attempt that records video, in place
   * of the engine's screencast of the page: the service's own recording of
   * the browser, called from the worker when the attempt starts its video.
   * A provider that cannot record its browsers (a headless session the
   * service cannot replay) leaves it out, and the engine records the
   * screencast.
   */
  record?(lease: BrowserLease, context: ProviderRecordContext): Promise<ProviderRecording>;
  /**
   * Serves `context.waitForDownload` for a browser that runs on another machine.
   * Without it a download on such a browser fails, since the file lands on
   * the browser's disk; a provider whose browsers run on the runner's own
   * machine leaves it out.
   */
  readonly downloads?: BrowserProviderDownloads | undefined;
  /**
   * Releases every lease of the run and target the provider still holds
   * open, and resolves to their ids. Called once per target when the run's
   * preparation is disposed, in the runner, after every worker exited and the leases `provision` made
   * were released: whatever it finds is a lease a worker acquired (a
   * per-attempt browser, a replacement) and never gave back, because the
   * worker died before it could. Find them by service tags or a shared
   * journal scoped to the run id and target.
   */
  sweep?(context: BrowserReleaseContext): Promise<readonly string[]>;
}

const SCOPES: ReadonlySet<string> = new Set<BrowserProviderScope>(['worker', 'attempt']);

export function asBrowserProvider(browser: object): BrowserProvider {
  const candidate = browser as Partial<Record<keyof BrowserProvider, unknown>>;
  if (typeof candidate.name !== 'string' || candidate.name.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'web: a `browser` provider needs a non-empty `name`');
  }
  for (const member of ['acquire', 'release'] as const) {
    if (typeof candidate[member] !== 'function') {
      throw new ConfigurationError('INVALID_CONFIG', `web: browser provider "${candidate.name}" must implement ${member}()`);
    }
  }
  for (const member of ['record', 'sweep', 'cdpHeaders'] as const) {
    if (candidate[member] !== undefined && typeof candidate[member] !== 'function') {
      throw new ConfigurationError('INVALID_CONFIG', `web: browser provider "${candidate.name}" has a ${member} that is not a function`);
    }
  }
  const downloads = candidate.downloads as Partial<Record<keyof BrowserProviderDownloads, unknown>> | null | undefined;
  if (downloads !== undefined) {
    if (typeof downloads !== 'object' || downloads === null || !isNonEmptyString(downloads.dir) || typeof downloads.read !== 'function') {
      throw new ConfigurationError('INVALID_CONFIG', `web: browser provider "${candidate.name}" has downloads that are not { dir, read() }`);
    }
    if (!path.posix.isAbsolute(downloads.dir) && !path.win32.isAbsolute(downloads.dir)) {
      throw new ConfigurationError('INVALID_CONFIG', `web: browser provider "${candidate.name}" has downloads.dir ${JSON.stringify(downloads.dir)}; name an absolute path on the browser's machine`);
    }
  }
  if (candidate.scope !== undefined && (typeof candidate.scope !== 'string' || !SCOPES.has(candidate.scope))) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web: browser provider "${candidate.name}" has scope ${JSON.stringify(candidate.scope)}; use "worker" or "attempt"`,
    );
  }
  return browser as BrowserProvider;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isBrowserLease(value: unknown): value is BrowserLease {
  if (typeof value !== 'object' || value === null) return false;
  const { id, cdpEndpoint, reconnectEndpoint } = value as Record<keyof BrowserLease, unknown>;
  return isNonEmptyString(id) && isNonEmptyString(cdpEndpoint) && (reconnectEndpoint === undefined || isNonEmptyString(reconnectEndpoint));
}

/**
 * What `provision` hands one worker of a provider's target: the run it serves,
 * its slot, and in `worker` scope the lease it attaches to. JSON, since it
 * crosses to the worker's process.
 */
export interface WebResource {
  readonly runId: string;
  readonly targetName: string;
  /** The worker's slot, `0` to `slots - 1`. */
  readonly slot: number;
  /** Worker slots the run uses for the target, in all. */
  readonly slots: number;
  /** The browser the worker attaches to, in `worker` scope: the lease's declared fields only. */
  readonly lease?: BrowserLease;
}

function declaredLease(lease: BrowserLease): BrowserLease {
  return obj({ id: lease.id, cdpEndpoint: lease.cdpEndpoint, reconnectEndpoint: lease.reconnectEndpoint });
}

function isWebResource(value: unknown): value is WebResource {
  if (typeof value !== 'object' || value === null) return false;
  const { runId, targetName, slot, slots, lease } = value as Partial<Record<keyof WebResource, unknown>>;
  return (
    isNonEmptyString(runId) &&
    typeof targetName === 'string' &&
    Number.isInteger(slot) &&
    Number.isInteger(slots) &&
    (slot as number) >= 0 &&
    (slot as number) < (slots as number) &&
    (lease === undefined || isBrowserLease(lease))
  );
}

const discard = (): void => undefined;

function isGrantedLease(value: unknown): value is Pick<BrowserLease, 'id'> {
  return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string';
}

function refusedLease(provider: BrowserProvider): EngineError {
  return new EngineError('ENGINE_FAILURE', `browser provider "${provider.name}" returned a lease without an id and a cdpEndpoint`, { retryable: false });
}

function acquireFailure(provider: BrowserProvider, cause: unknown): ConfigurationError | EngineError {
  const text = `browser provider "${provider.name}" could not lease a browser: ${message(cause)}`;
  if (isE2EError(cause) && cause.category === 'configuration') return new ConfigurationError(cause.code, text, { cause });
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, cause });
}

async function acquireLease(provider: BrowserProvider, request: BrowserRequest): Promise<BrowserLease> {
  let lease: unknown;
  try {
    lease = await provider.acquire(request);
  } catch (cause) {
    if (request.signal.aborted) {
      throw new EngineError('CANCELLED', `browser lease from "${provider.name}" cancelled`, { retryable: false, cause });
    }
    throw acquireFailure(provider, cause);
  }
  if (!isGrantedLease(lease)) throw refusedLease(provider);
  return lease as BrowserLease;
}

async function releaseAll(provider: BrowserProvider, leases: readonly BrowserLease[], context: BrowserReleaseContext, timeoutMs: number | undefined): Promise<void> {
  if (leases.length === 0) return;
  const pending = new Map(leases.map((lease, index) => [index, lease]));
  const rejected: { readonly lease: BrowserLease; readonly cause: unknown }[] = [];
  const releases = Promise.all(
    leases.map(async (lease, index) => {
      try {
        await provider.release(lease, context);
      } catch (cause) {
        rejected.push({ lease, cause });
      } finally {
        pending.delete(index);
      }
    }),
  );
  await raceAbort(releases, context.signal, `releasing browsers of "${provider.name}"`).catch(discard);
  if (pending.size === 0 && rejected.length === 0) {
    context.log(`released ${leases.length} browser(s)`);
    return;
  }
  const within = timeoutMs === undefined ? 'before cleanup was cancelled' : `within ${String(timeoutMs)}ms`;
  const details = [
    ...rejected.map(({ lease, cause }) => `could not release browser ${lease.id}: ${message(cause)}`),
    ...(pending.size === 0 ? [] : [`did not release ${[...pending.values()].map((lease) => `browser ${lease.id}`).join(', ')} ${within}`]),
  ];
  const text = `browser provider "${provider.name}" ${details.join('; ')}`;
  const first = rejected[0]?.cause;
  if (pending.size === 0 && isE2EError(first) && rejected.every(({ cause }) => isE2EError(cause) && cause.category === 'configuration')) throw new ConfigurationError(first.code, text, { cause: first });
  throw new EngineError('ENGINE_FAILURE', text, { retryable: false, ...(first === undefined ? {} : { cause: first }) });
}

const PARTIAL_RELEASE_MS = 30_000;

async function rollback(cause: unknown, release: (signal: AbortSignal) => Promise<void>, notice: (detail: string) => void): Promise<unknown> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), PARTIAL_RELEASE_MS);
  try {
    await release(deadline.signal);
    return cause;
  } catch (failure) {
    const detail = message(failure);
    notice(detail);
    if (isE2EError(cause) && cause.category === 'configuration') return new ConfigurationError(cause.code, `${cause.message}\n${detail}`, { cause });
    if (cause instanceof EngineError) return new EngineError(cause.code, `${cause.message}\n${detail}`, { retryable: cause.retryable, cause });
    return new EngineError('ENGINE_FAILURE', `${message(cause)}\n${detail}`, { retryable: false, cause });
  } finally {
    clearTimeout(timer);
  }
}

async function sweepLeases(provider: BrowserProvider, context: BrowserReleaseContext): Promise<void> {
  const sweep = provider.sweep?.bind(provider);
  if (sweep === undefined) return;
  let released: unknown;
  try {
    released = await raceAbort(sweep(context), context.signal, `sweeping browsers of "${provider.name}"`);
  } catch (cause) {
    context.log(`could not release the browsers a worker left open: ${message(cause)}`);
    return;
  }
  const ids = Array.isArray(released) ? released.filter(isNonEmptyString) : [];
  if (ids.length > 0) context.log(`released ${ids.length} browser(s) a worker left open: ${ids.join(', ')}`);
}

export async function prepareLeases(provider: BrowserProvider, options: EngineProvisionOptions): Promise<EngineProvisionResult<WebResource>> {
  const { runId, targetName, demand: slots } = options;
  if (slots === 0) return {};
  const env = process.env;
  const notice = (line: string): void => options.onEvent({ type: 'notice', message: line });
  const log = (line: string): void => notice(`${provider.name}: ${line}`);
  const releaseContext = (signal: AbortSignal): BrowserReleaseContext => ({ runId, targetName, env, signal, log });
  const resource = (slot: number, lease?: BrowserLease): WebResource => obj({ runId, targetName, slot, slots, lease: lease === undefined ? undefined : declaredLease(lease) });
  if ((provider.scope ?? 'worker') === 'attempt') {
    const sweep = async ({ signal }: EngineDisposeOptions): Promise<void> => sweepLeases(provider, releaseContext(signal));
    return { resources: Array.from({ length: slots }, (_, slot) => resource(slot)), dispose: sweep };
  }
  notice(`leasing ${slots} browser(s) from ${provider.name}`);
  const held: BrowserLease[] = [];
  let late: ((lease: BrowserLease) => void) | undefined;
  let unanswered = 0;
  let requests: Promise<BrowserLease>[] = [];
  const leasing = `browser lease from "${provider.name}"`;
  const failed = new AbortController();
  const requestSignal = AbortSignal.any([options.signal, failed.signal]);
  const request = async (slot: number): Promise<BrowserLease> => {
    unanswered += 1;
    try {
      const lease = await acquireLease(provider, {
        runId,
        targetName,
        slot,
        slots,
        env,
        signal: requestSignal,
        log: (line) => notice(`${provider.name} (${slot + 1} of ${slots}): ${line}`),
      });
      if (late !== undefined) {
        late(lease);
        return lease;
      }
      held.push(lease);
      if (options.signal.aborted) throw callAborted(options.signal, leasing);
      if (!isBrowserLease(lease)) throw refusedLease(provider);
      log(`leased ${lease.id}`);
      return lease;
    } finally {
      unanswered -= 1;
    }
  };
  let leases: readonly BrowserLease[];
  try {
    leases = await raceAbort(() => Promise.all((requests = Array.from({ length: slots }, (_, slot) => request(slot)))), options.signal, leasing);
  } catch (cause) {
    failed.abort();
    const cleanupNotice = (detail: string): void => notice(`cleanup after failed prepare: ${detail}`);
    throw await rollback(
      cause,
      async (signal) => {
        const failures: string[] = [];
        const giveBack = (granted: readonly BrowserLease[]): Promise<void> =>
          releaseAll(provider, granted, releaseContext(signal), PARTIAL_RELEASE_MS).catch((failure: unknown) => {
            failures.push(message(failure));
          });
        const releases = [giveBack(held.splice(0))];
        late = (lease) => {
          if (!signal.aborted) releases.push(giveBack([lease]));
          else void rollback(cause, (own) => releaseAll(provider, [lease], releaseContext(own), PARTIAL_RELEASE_MS), cleanupNotice).catch(discard);
        };
        await raceAbort(Promise.allSettled(requests), signal, leasing).catch(discard);
        await Promise.all(releases);
        if (unanswered > 0) failures.push(`browser provider "${provider.name}" did not answer ${unanswered} browser request(s) within ${PARTIAL_RELEASE_MS}ms`);
        if (failures.length > 0) throw new Error(failures.join('\n'));
      },
      cleanupNotice,
    );
  }
  const dispose = async ({ signal, timeoutMs }: EngineDisposeOptions): Promise<void> => {
    try {
      await releaseAll(provider, held.splice(0), releaseContext(signal), timeoutMs);
    } finally {
      if (!signal.aborted) await sweepLeases(provider, releaseContext(signal));
    }
  };
  return { resources: leases.map((lease, slot) => resource(slot, lease)), dispose };
}

interface WorkerLease {
  readonly lease: BrowserLease;
  readonly owned: boolean;
}

export class WorkerLeases {
  readonly scope: BrowserProviderScope;
  readonly name: string;
  private readonly run: WebResource;
  private readonly env: Readonly<Record<string, string | undefined>> = process.env;
  private current: WorkerLease | undefined;
  private attached = false;
  private disposed = false;

  constructor(
    private readonly provider: BrowserProvider,
    resource: unknown,
    private readonly log: (line: string) => void,
  ) {
    this.scope = provider.scope ?? 'worker';
    this.name = provider.name;
    if (!isWebResource(resource)) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `browser provider "${provider.name}" prepared nothing for this worker; the runner must prepare the target before a worker starts`,
        { retryable: false },
      );
    }
    this.run = resource;
    if (this.scope === 'attempt') return;
    if (resource.lease === undefined) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `worker slot ${resource.slot} has no browser "${provider.name}" leased; the runner must hand each worker the lease prepare made for it`,
        { retryable: false },
      );
    }
    this.current = { lease: resource.lease, owned: false };
  }

  async endpoint(signal: AbortSignal): Promise<CdpTarget> {
    const previous = this.current;
    if (previous !== undefined && !this.attached) {
      this.attached = true;
      return this.cdpTarget(previous.lease, signal);
    }
    const lease = await acquireLease(this.provider, this.request(signal));
    const unusable = this.unusable(lease, signal, 'the worker gave up');
    if (unusable !== undefined) throw await this.giveBack(lease, unusable);
    this.current = { lease, owned: true };
    this.attached = true;
    if (previous?.owned === true) await this.provider.release(previous.lease, this.providerContext(signal)).catch(discard);
    return this.cdpTarget(lease, signal);
  }

  replacesPrepared(cause: unknown): boolean {
    const current = this.current;
    if (current === undefined || current.owned) return false;
    this.log(`${this.provider.name}: could not connect to browser ${current.lease.id}: ${message(cause)}; leasing a replacement`);
    return true;
  }

  async cdpTarget(lease: BrowserLease, signal: AbortSignal, endpoint = lease.cdpEndpoint, log = this.log, attemptId?: string): Promise<CdpTarget> {
    const cdpHeaders = this.provider.cdpHeaders?.bind(this.provider);
    const headers = cdpHeaders === undefined ? undefined : await raceAbort(async () => cdpHeaders(lease, this.request(signal, attemptId, log)), signal, `CDP headers from "${this.provider.name}"`);
    return { endpoint, ...(headers === undefined ? {} : { headers }) };
  }

  async leaseFor(attemptId: string, signal: AbortSignal, log = this.log): Promise<BrowserLease> {
    if (signal.aborted) throw new EngineError('CANCELLED', `browser lease from "${this.provider.name}" cancelled`, { retryable: false });
    const lease = await acquireLease(this.provider, this.request(signal, attemptId, log));
    const unusable = this.unusable(lease, signal, 'the attempt ended');
    if (unusable !== undefined) throw await this.giveBack(lease, unusable, log);
    return lease;
  }

  private unusable(lease: BrowserLease, signal: AbortSignal, ended: string): EngineError | undefined {
    if (signal.aborted || this.disposed) {
      return new EngineError('CANCELLED', `browser lease from "${this.provider.name}" arrived after ${ended}`, { retryable: false });
    }
    return isBrowserLease(lease) ? undefined : refusedLease(this.provider);
  }

  private giveBack(lease: BrowserLease, cause: EngineError, log = this.log): Promise<unknown> {
    return rollback(cause, (signal) => releaseAll(this.provider, [lease], this.providerContext(signal, log), PARTIAL_RELEASE_MS), log);
  }

  async releaseLease(lease: BrowserLease, signal: AbortSignal, log = this.log): Promise<void> {
    try {
      await raceAbort(this.provider.release(lease, this.providerContext(signal, log)), signal, `releasing browser ${lease.id}`);
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError('ENGINE_FAILURE', `browser provider "${this.provider.name}" could not release browser ${lease.id}: ${message(cause)}`, { retryable: false, cause });
    }
  }

  async dispose({ signal }: EngineDisposeOptions): Promise<void> {
    const current = this.current;
    this.current = undefined;
    this.attached = false;
    this.disposed = true;
    if (current === undefined || !current.owned) return;
    await this.releaseLease(current.lease, signal);
  }

  sharedLease(): BrowserLease | undefined {
    return this.scope === 'worker' ? this.current?.lease : undefined;
  }

  recorder(attemptId: string, lease: () => BrowserLease | undefined): ((signal: AbortSignal) => Promise<LeaseRecording>) | undefined {
    const { provider } = this;
    const record = provider.record?.bind(provider);
    if (record === undefined) return undefined;
    const label = `browser provider "${provider.name}"`;
    return async (signal) => {
      const leased = lease();
      if (leased === undefined) throw invalidState(`${label} was asked to record before the attempt had a browser`);
      let recording: unknown;
      try {
        recording = await record(leased, { runId: this.run.runId, targetName: this.run.targetName, attemptId, env: this.env, signal });
      } catch (cause) {
        if (signal.aborted) throw callAborted(signal, `recording from "${provider.name}"`);
        throw new EngineError('ENGINE_FAILURE', `${label} could not start recording browser ${leased.id}: ${message(cause)}`, { retryable: false, cause });
      }
      if (!isProviderRecording(recording)) {
        throw new EngineError('ENGINE_FAILURE', `${label} returned a recording of browser ${leased.id} without a start time and a stop()`, { retryable: false });
      }
      return { recording, provider: label, leaseId: leased.id };
    };
  }

  downloads(lease: () => BrowserLease | undefined): LeaseDownloads | undefined {
    const { provider } = this;
    const served = provider.downloads;
    if (served === undefined) return undefined;
    const label = `browser provider "${provider.name}"`;
    return {
      provider: label,
      dir: served.dir,
      read: async (file, signal, suggestedFilename) => {
        const leased = lease();
        if (leased === undefined) throw invalidState(`${label} was asked for a download before the attempt had a browser`);
        try {
          return await served.read(leased, file, { runId: this.run.runId, targetName: this.run.targetName, env: this.env, signal, suggestedFilename });
        } catch (cause) {
          if (signal.aborted) throw callAborted(signal, `download from "${provider.name}"`);
          throw new EngineError('ENGINE_FAILURE', `${label} could not read download ${file} from browser ${leased.id}: ${message(cause)}`, { retryable: false, cause });
        }
      },
    };
  }

  private request(signal: AbortSignal, attemptId?: string, log = this.log): BrowserRequest {
    const { slot, slots } = this.run;
    return { ...this.providerContext(signal, log), slot, slots, ...(attemptId === undefined ? {} : { attemptId }) };
  }

  private providerContext(signal: AbortSignal, log = this.log): BrowserReleaseContext {
    const { runId, targetName } = this.run;
    return { runId, targetName, env: this.env, signal, log: (line) => log(`${this.provider.name}: ${line}`) };
  }
}
