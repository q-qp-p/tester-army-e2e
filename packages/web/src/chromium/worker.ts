import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigurationError,
  EngineError,
  raceAbort,
  type EngineDisposeOptions,
  type EngineLaunchOptions,
  type EngineRuntime,
  type EngineStartOptions,
} from '@e2e-dev/core/engine';
import type { CdpEndpointResolver, CdpTarget } from '../browser-connection.ts';
import type { ResolvedWebApp } from '../definition.ts';
import type { WebExtension } from '../fixtures.ts';
import { libraryGapsMessage } from '../host-libraries.ts';
import { ConfiguredInitScripts } from '../init-scripts.ts';
import { browserLibraryGaps, projectEnv } from '../install.ts';
import { contextSettings, isPersistent, type WebLaunchOptions } from '../options.ts';
import { credentialOrigins } from '../protected-app.ts';
import { WorkerLeases, type BrowserLease } from '../provider.ts';
import { cancelled, isClassified, message } from '../support.ts';
import type { WebSettings } from '../worker.ts';
import { translateCdpError } from './errors.ts';
import { Ffmpeg } from './ffmpeg.ts';
import { connectChromium, launchChromium, type LaunchedChromium } from './launch.ts';
import { ChromiumConnection } from './shared-browser.ts';
import { ChromiumSurface } from './surface.ts';
import { startWatchdog, type Watchdog } from './watchdog.ts';

const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;

export interface ChromiumPersistentBinding {
  readonly provision: CdpEndpointResolver;
  readonly reconnect: CdpEndpointResolver;
  readonly usedContexts?: Set<string>;
  readonly lease?: BrowserLease;
}

interface EndpointSource {
  readonly name: string;
  readonly resolve: CdpEndpointResolver;
  readonly replaces?: (cause: unknown) => boolean;
}

export class ChromiumWorker implements EngineRuntime<WebExtension, WebLaunchOptions> {
  readonly app: ResolvedWebApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  readonly credentialScope: ReadonlySet<string>;
  readonly leases: WorkerLeases | undefined;
  readonly ffmpeg = new Ffmpeg();
  private readonly connection: ChromiumConnection;
  private readonly initScripts: ConfiguredInitScripts;
  private readonly usedContexts = new Set<string>();
  private readonly handles = new Set<ChromiumSurface>();
  private readonly members = new Set<ChromiumSurface>();
  private scratch: Promise<{ readonly dir: string; readonly watchdog: Watchdog }> | undefined;
  private disposed = false;

  private constructor(readonly settings: WebSettings, options: EngineStartOptions<unknown>, app: ResolvedWebApp) {
    this.app = app;
    this.projectRoot = options.projectRoot;
    this.headed = options.headed;
    this.connection = new ChromiumConnection(settings.viewport);
    this.credentialScope = credentialOrigins(app.origin, settings.credentialOrigins);
    this.initScripts = new ConfiguredInitScripts(settings.initScripts);
    this.leases = settings.provider === undefined ? undefined : new WorkerLeases(settings.provider, options.resource, (line) => options.onEvent({ type: 'notice', message: line }));
  }

  get remote(): boolean {
    return this.settings.connect !== undefined || this.settings.provider !== undefined;
  }

  static async start(settings: WebSettings, options: EngineStartOptions<unknown>, app: ResolvedWebApp): Promise<ChromiumWorker> {
    const resolved = contextSettings(settings, options.overrides);
    const worker = new ChromiumWorker(resolved, options, app);
    const settled = await Promise.allSettled([
      worker.initScripts.load(options.projectRoot),
      isPersistent(resolved) || resolved.dedicatedProcess ? undefined : worker.acquireBrowser(options.signal),
    ]);
    const failed = settled.find((outcome) => outcome.status === 'rejected');
    if (failed !== undefined) {
      const disposing = worker.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) });
      await (worker.leases === undefined ? raceAbort(disposing, options.signal, 'closing the browser') : disposing).catch(() => undefined);
      throw failed.reason;
    }
    return worker;
  }

  configuredInitScripts(): string[] {
    return this.initScripts.forAttempt();
  }

  async launch(options: EngineLaunchOptions<WebLaunchOptions>): Promise<ChromiumSurface> {
    if (this.disposed) throw new EngineError('INVALID_STATE', 'the worker was disposed', { retryable: false });
    const handle = await ChromiumSurface.open(this, options);
    if (this.disposed) {
      await handle.dispose({ signal: AbortSignal.timeout(BROWSER_LAUNCH_TIMEOUT_MS) }).catch(() => undefined);
      throw new EngineError('INVALID_STATE', 'the worker was disposed while a handle opened', { retryable: false });
    }
    this.handles.add(handle);
    return handle;
  }

  async attemptDir(): Promise<string> {
    this.scratch ??= mkdtemp(path.resolve(os.tmpdir(), 'e2e-web-')).then((dir) => ({ dir, watchdog: startWatchdog(undefined, dir) }), (cause: unknown) => {
      this.scratch = undefined;
      throw cause;
    });
    const { dir } = await this.scratch;
    return mkdtemp(path.join(dir, 'attempt-'));
  }

  begin(handle: ChromiumSurface): void {
    if (this.settings.connect?.reconnectEndpoint !== undefined && this.members.size > 0) {
      throw new EngineError(
        'UNSUPPORTED_CAPABILITY',
        'web({ connect: { reconnectEndpoint } }) drives one persistent browser per worker, and a handle is already open on it: close it before opening another context',
        { retryable: false },
      );
    }
    this.members.add(handle);
  }

  forget(handle: ChromiumSurface): void {
    this.members.delete(handle);
    this.handles.delete(handle);
  }

  shares(handle: ChromiumSurface): boolean {
    const [first] = this.members;
    return first !== undefined && first !== handle;
  }

  async dispose(options: EngineDisposeOptions): Promise<void> {
    this.disposed = true;
    this.ffmpeg.dispose();
    const tasks = [
      ...[...this.handles].map((handle) => () => handle.dispose({ signal: options.signal })),
      () => raceAbort(this.connection.dispose(), options.signal, 'closing the browser'),
      async () => this.leases?.dispose(options),
    ];
    let failure: { cause: unknown } | undefined;
    for (const task of tasks) {
      try {
        await task();
      } catch (cause) {
        failure ??= { cause };
      }
    }
    this.handles.clear();
    const scratch = await this.scratch?.catch(() => undefined);
    if (scratch !== undefined) {
      await rm(scratch.dir, { recursive: true, force: true }).catch(() => undefined);
      scratch.watchdog.release();
    }
    if (failure !== undefined) throw translateCdpError(failure.cause, 'dispose');
  }

  async acquireBrowser(signal: AbortSignal, connection: ChromiumConnection = this.connection): Promise<LaunchedChromium> {
    const { settings } = this;
    const source = this.endpointSource();
    const verb = source === undefined ? 'launch' : 'connect';
    if (signal.aborted) throw cancelled(`browser ${verb} cancelled`);
    try {
      return await connection.acquire((shared) => source === undefined ? this.launchLocal(connection, shared) : this.connectRemote(source, shared), signal);
    } catch (cause) {
      if (cause instanceof ConfigurationError || (verb === 'connect' && isClassified(cause))) throw cause;
      if (cause instanceof EngineError && (verb !== 'launch' || cause.code !== 'ENGINE_FAILURE' || cause.message.includes('web({ chromiumSandbox: false })'))) {
        throw cause;
      }
      const gaps = verb === 'launch' ? await browserLibraryGaps(settings.browserName, projectEnv(this.projectRoot), this.headed, { signal }).catch(() => undefined) : undefined;
      const problem = gaps && libraryGapsMessage(settings.browserName, gaps);
      if (problem === undefined && cause instanceof EngineError) throw cause;
      const reason = problem === undefined ? message(cause) : `${problem}\nlaunch error: ${message(cause)}`;
      if (gaps?.outdated.length) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `browser launch failed: ${reason}`, { cause });
      throw new EngineError('ENGINE_FAILURE', `browser ${verb} failed: ${reason}`, { retryable: false, cause });
    }
  }

  private launchLocal({ viewport }: ChromiumConnection, signal: AbortSignal): Promise<LaunchedChromium> {
    const { settings } = this;
    return launchChromium({
      browserName: settings.browserName,
      projectRoot: this.projectRoot,
      headed: this.headed,
      chromiumSandbox: settings.chromiumSandbox,
      deviceScaleFactor: viewport === null ? undefined : (settings.deviceScaleFactor ?? 1),
      launch: settings.launch,
      timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS,
      signal,
    });
  }

  private async connectRemote(source: EndpointSource, signal: AbortSignal): Promise<LaunchedChromium> {
    const resolve = async (): Promise<CdpTarget> => {
      const resolved = await source.resolve(signal);
      const target = typeof resolved === 'string' ? { endpoint: resolved } : resolved;
      if (signal.aborted) throw cancelled('browser connect cancelled');
      if (typeof target?.endpoint !== 'string' || target.endpoint.trim() === '') {
        throw new EngineError('ENGINE_FAILURE', `${source.name} resolved to an empty CDP endpoint`, { retryable: false });
      }
      return target;
    };
    const options = { timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS, signal };
    const target = await resolve();
    try {
      return await connectChromium(target, options);
    } catch (cause) {
      if (signal.aborted || source.replaces?.(cause) !== true) throw cause;
      return connectChromium(await resolve(), options);
    }
  }

  private endpointSource(): EndpointSource | undefined {
    const { connect } = this.settings;
    if (connect !== undefined) return { name: 'connect.cdpEndpoint', resolve: connect.cdpEndpoint };
    const leases = this.leases;
    if (leases === undefined) return undefined;
    return { name: 'the browser provider', resolve: (signal) => leases.endpoint(signal), replaces: (cause) => leases.replacesPrepared(cause) };
  }

  async persistentBinding(attemptId: string, signal: AbortSignal, log?: (line: string) => void): Promise<ChromiumPersistentBinding | undefined> {
    const { connect } = this.settings;
    if (connect?.reconnectEndpoint !== undefined) {
      return { provision: connect.cdpEndpoint, reconnect: connect.reconnectEndpoint, usedContexts: this.usedContexts };
    }
    const leases = this.leases;
    if (leases?.scope !== 'attempt') return undefined;
    const lease = await leases.leaseFor(attemptId, signal, log);
    return {
      provision: (provisionSignal) => leases.cdpTarget(lease, provisionSignal, lease.cdpEndpoint, log, attemptId),
      reconnect: (reconnectSignal) => leases.cdpTarget(lease, reconnectSignal, lease.reconnectEndpoint ?? lease.cdpEndpoint, log, attemptId),
      lease,
    };
  }
}
