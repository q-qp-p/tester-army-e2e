import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import {
  callAborted,
  ConfigurationError,
  Deadline,
  EngineError,
  FIRST_SCREEN,
  isE2EError,
  OperationQueue,
  raceAbort,
  rejectUnknownOptions,
  TestError,
  withinCleanupBudget,
  withTimeout,
  type EngineArtifacts,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineKeyboard,
  type EngineLaunchOptions,
  type EngineNavigateOptions,
  type EngineObserveOptions,
  type EngineScreens,
  type EngineScreenshotOptions,
  type EngineSessionHandle,
  type EngineSnapshot,
  type EngineStepFactory,
  type EngineStorage,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type SemanticNode,
  type VideoSegment,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import type { AppOpenOptions } from '@e2e-dev/core';
import type { Session } from '@e2e-dev/dom/cdp';
import type { BrowserMembers } from '../browser.ts';
import { BROWSER_TITLES, type BrowserName } from '../browser-connection.ts';
import { clockModel, type ClockCall } from '../clock.ts';
import { DialogRouter } from '../dialogs.ts';
import type { WebExtension } from '../fixtures.ts';
import type { WebMedia } from '../media.ts';
import { withConnectionBudget, withOperationDeadline, type ConnectionBudget, type OperationBound } from '../operation-budget.ts';
import { canonicalTimeZone, contextSettings, isPersistent, persistentContextLimit, type WebLaunchOptions } from '../options.ts';
import { navigationEvent, urlResolver } from '../page-members.ts';
import { grantedPermissions, grantPermissions, requireConnectedPermissions } from '../permissions.ts';
import { RefIds } from '../refs.ts';
import { RouteLimit, routePatternsEqual, toRoutePattern } from '../route-pattern.ts';
import { ProviderVideo } from '../provider-video.ts';
import type { BrowserLease } from '../provider.ts';
import { parseStorageState, serializeStorageState, type StorageSnapshot } from '../storage-state.ts';
import { BackgroundHandlers, invalidState } from '../support.ts';
import { closedScreen, TabSet, type TabOrigin } from '../tab-set.ts';
import { NO_PAGE_OPEN, type OpenPage } from '../tab-target.ts';
import type { WebSettings } from '../worker.ts';
import { dispatchTypeText, performAtPoint, performOnNode, pressKey, WEB_ACTIONS, WEB_POINTER_ACTIONS } from './actions.ts';
import { CdpPageLogTracker, installCdpAppLog } from './app-log.ts';
import { CdpNetworkTrace } from './network-trace.ts';
import { CdpRequestFeed } from './request-tracker.ts';
import { RequestTrackerHub } from '../request-tracker.ts';
import { createChromiumBrowser } from './browser.ts';
import { captureScreenshot } from './capture.ts';
import { HeldInput } from './cdp/input.ts';
import { CdpDownloadManager, downloadCancelSignal } from './downloads.ts';
import { isDisconnectedError, isNavigationRaceError, isTabClosedError, translateCdpError, translateReadError } from './errors.ts';
import type { LaunchedChromium } from './launch.ts';
import { locate } from './locate.ts';
import { CdpNetworkManager, NetworkWaiters } from './network.ts';
import { CdpPage, clockScript, NavigationError, userAgentOverride, type ChildSessionInfo } from './page.ts';
import { chromiumScreenHooks } from './page-members.ts';
import { CdpRefRegistry, measureCdpViewportIntersection, observePage, type ReadSettings } from './read.ts';
import { attachPersistentChromium, recoveryFailed, verifyRecoveredPage, type CdpPersistentIdentity } from './recovery.ts';
import { chromiumScreensOf } from './screens.ts';
import { exportStorageState, importStorageState } from './storage.ts';
import { releaseTarget, TargetRouter } from './targets.ts';
import { UploadStaging } from './uploads.ts';
import { VideoRecorder } from './video.ts';
import { ChromiumConnection } from './shared-browser.ts';
import { WEB_SURFACE, WEB_SURFACE_INSTANCE } from './surface-symbol.ts';
import type { ChromiumPersistentBinding, ChromiumWorker } from './worker.ts';

const OPEN_CLEANUP_MS = 30_000;

const CLOSE_FALLBACK_MS = 60_000;

const ATTACH_TIMEOUT_MS = 10_000;

const TRACE_SCREEN_TIMEOUT_MS = 1_000;

const ENVIRONMENT_TIMEOUT_MS = 1_000;

const CONNECTION_TIMEOUT_MS = 60_000;

const PERMISSION_TYPES: Readonly<Record<string, Protocol.Browser.PermissionType>> = {
  'geolocation': 'geolocation',
  'midi': 'midi',
  'notifications': 'notifications',
  'camera': 'videoCapture',
  'microphone': 'audioCapture',
  'background-sync': 'backgroundSync',
  'ambient-light-sensor': 'sensors',
  'accelerometer': 'sensors',
  'gyroscope': 'sensors',
  'magnetometer': 'sensors',
  'clipboard-read': 'clipboardReadWrite',
  'clipboard-write': 'clipboardSanitizedWrite',
  'payment-handler': 'paymentHandler',
  'midi-sysex': 'midiSysex',
  'storage-access': 'storageAccess',
  'local-fonts': 'localFonts',
  'local-network-access': 'localNetworkAccess',
  'screen-wake-lock': 'wakeLockScreen',
  'persistent-storage': 'durableStorage',
};

const NEWER_PERMISSION_TYPES: Readonly<Record<string, readonly Protocol.Browser.PermissionType[]>> = {
  'local-network-access': ['localNetwork', 'loopbackNetwork'],
};

export interface ChromiumTab {
  page: CdpPage;
  readonly opener: ChromiumTab | undefined;
  shownAt: number;
  readonly refs: CdpRefRegistry;
  observed: boolean;
  observing: Promise<void>;
  needsNavigation: boolean;
}

interface StoredRoute {
  readonly pattern: Parameters<BrowserMembers['route']>[0];
  readonly handler: Parameters<BrowserMembers['route']>[1];
  readonly timeoutMs: number;
  readonly limit?: RouteLimit;
}

interface Binding {
  readonly browser: LaunchedChromium;
  readonly contextId: string;
  readonly commandContextId: string | undefined;
  readonly identity: CdpPersistentIdentity | undefined;
  readonly origins: Set<string>;
  readonly network: CdpNetworkManager;
  readonly downloads: CdpDownloadManager;
  readonly uploads: UploadStaging | undefined;
  readonly sessions: Map<string, string>;
  readonly infos: Map<string, Protocol.Target.TargetInfo>;
  readonly waiters: Map<string, (sessionId: string) => void>;
  readonly pages: Map<string, CdpPage>;
  opening: Protocol.Target.AttachedToTargetEvent[] | undefined;
  readonly windowOpens: Map<string, ViewportSize | undefined>;
  readonly offs: (() => void)[];
}

const MAX_REQUESTED_SIDE = 10_000_000;

function requestedWindowSize(features: readonly string[]): ViewportSize | undefined {
  const side = (name: string): number => {
    const feature = features.find((entry) => entry.startsWith(`${name}=`));
    return feature === undefined ? Number.NaN : Number(feature.slice(name.length + 1));
  };
  const width = side('width');
  const height = side('height');
  return [width, height].every((length) => Number.isInteger(length) && length > 0 && length <= MAX_REQUESTED_SIDE) ? { width, height } : undefined;
}

interface NavigationWatch {
  targetId?: string;
  url?: string;
}

interface AttemptRecording {
  arm(session: Session | null, signal: AbortSignal): Promise<void>;
  pageOpened(session: Session): Promise<void>;
  pageClosing(): Promise<void>;
  pageClosed(next?: Session): Promise<void>;
  stop(signal: AbortSignal): Promise<readonly VideoSegment[]>;
  abandon(signal: AbortSignal): Promise<void>;
}

function providerRecording(video: ProviderVideo): AttemptRecording {
  return {
    arm: (_session, signal) => video.arm(signal),
    pageOpened: async () => undefined,
    pageClosing: async () => undefined,
    pageClosed: async () => undefined,
    stop: (signal) => video.stop(signal),
    abandon: (signal) => video.abandon(signal),
  };
}

function unboundCall(): EngineCall {
  return { signal: AbortSignal.timeout(30_000), timeoutMs: 30_000, origin: 'test' };
}

function waitForPaint(): Promise<void> | undefined {
  if (document.hidden || performance.getEntriesByType('paint').length > 0) return;
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 100);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    }));
  });
}

function closeOnAbort(browser: LaunchedChromium, signal: AbortSignal): () => void {
  const close = () => browser.connection.close();
  if (signal.aborted) close();
  else signal.addEventListener('abort', close, { once: true });
  return () => signal.removeEventListener('abort', close);
}

export class ChromiumTabTarget {
  readonly page: CdpPage;
  private readonly token: object;

  constructor(private readonly surface: ChromiumSurface, readonly tab: ChromiumTab, private readonly named: boolean) {
    this.page = tab.page;
    this.token = surface.token();
  }

  get refs(): CdpRefRegistry {
    return this.tab.refs;
  }

  check(): void {
    this.surface.check(this.token);
    const current = this.named ? this.surface.isOpen(this.tab) : this.surface.shownTab() === this.tab;
    if (!current || this.tab.page !== this.page) {
      throw new EngineError('NODE_STALE', 'the tab changed while reading the screen', { retryable: true });
    }
  }

  checkpoint(signal: AbortSignal, label: string): () => void {
    return () => {
      if (signal.aborted) throw callAborted(signal, label);
      this.check();
    };
  }

  closed(): boolean {
    return this.surface.tabClosed(this.page);
  }

  observed(): void {
    this.check();
    this.tab.observed = true;
  }

  requireObservation(): void {
    if (!this.tab.observed) throw new EngineError('NODE_STALE', 'observe the screen again after CDP recovery before acting', { retryable: true });
  }

  async observeInTurn<T>(operation: EngineCall, capture: (operation: EngineCall) => Promise<T>): Promise<T> {
    const queued = Date.now();
    const before = this.tab.observing;
    let finished!: () => void;
    const mine = new Promise<void>((resolve) => { finished = resolve; });
    this.tab.observing = before.then(() => mine);
    try {
      await raceAbort(before, operation.signal, 'observe');
      return await capture({ ...operation, timeoutMs: Math.max(1, operation.timeoutMs - (Date.now() - queued)) });
    } finally {
      finished();
    }
  }
}

export class ChromiumSurface implements EngineSessionHandle<WebExtension> {
  readonly [WEB_SURFACE_INSTANCE] = true;
  readonly actions = WEB_ACTIONS;
  readonly pointerActions = WEB_POINTER_ACTIONS;
  readonly domClasses = true;
  readonly logs = true;
  readonly errors = true;
  readonly keyboard: EngineKeyboard = {
    type: (options, call) => this.acted(call, this.input(call, 'keyboard.type', (tab, current) => {
      tab.requireObservation();
      return dispatchTypeText(tab.page, options, current);
    })),
    press: (options, call) => this.acted(call, this.input(call, 'keyboard.press', async (tab, current) => {
      tab.requireObservation();
      try {
        await pressKey(tab.page, options, current);
      } catch (cause) {
        if (cause instanceof EngineError && cause.code === 'ACTION_MAY_HAVE_COMMITTED' && tab.closed()) return;
        throw cause;
      }
    })),
  };
  readonly screens: Required<EngineScreens> = chromiumScreensOf(this);
  readonly storage?: EngineStorage;
  readonly artifacts: EngineArtifacts = {
    screenshot: (options, call) => this.screenshot(options, call),
    startVideo: (call) => this.guard(call, 'video', (current) => this.video.arm(this.shown?.page.session ?? null, current.signal)),
    stopVideo: (call) => this.collectVideo(call),
  };
  readonly handlers: BackgroundHandlers;
  readonly dialogs: DialogRouter;
  readonly requestTrackers: RequestTrackerHub;
  private readonly requestFeed: CdpRequestFeed;
  readonly testIdAttribute: string;
  get baseUrl(): string { return this.worker.app.base.href; }
  readonly emit: (event: EngineEvent) => void;
  readonly settings: WebSettings;
  private readonly attemptId: string;
  private readonly persistent: boolean;
  private persistentBinding: ChromiumPersistentBinding | undefined;
  private lease: BrowserLease | undefined;
  private dedicated: ChromiumConnection | undefined;
  private readonly leaseLog: ((line: string) => void) | undefined;
  private readonly traced: boolean;
  private readonly basicAuth: { readonly username: string; readonly password: string } | undefined;
  private video: AttemptRecording;
  private binding: Binding | undefined;
  private failure: Error | undefined;
  private reconnecting: Promise<void> | undefined;
  private readonly lifetime = new AbortController();
  private disposed = false;
  private disposing: Promise<void> | undefined;
  private generation: object = {};
  private appCloses = 0;
  private closingApp = 0;
  private readonly ids = new RefIds();
  private readonly tabs = new TabSet<ChromiumTab>();
  private shown: ChromiumTab | undefined;
  private shownCount = 0;
  private tabWork: Promise<void> = Promise.resolve();
  private pendingPage: { readonly work: Promise<ChromiumTab>; readonly signal: AbortSignal } | undefined;
  private readonly creating = new Set<Promise<unknown>>();
  private readonly ownTargets = new Set<string>();
  private readonly held = new HeldInput();
  private readonly pageLogs = new CdpPageLogTracker();
  private readonly networkTrace: CdpNetworkTrace;
  private readonly navigations = new Set<NavigationWatch>();
  private readonly painted = new WeakMap<Session, string>();
  private readonly documentSetup: string[];
  private clockUsed = false;
  private readonly clockState = clockModel();
  private media: WebMedia;
  private viewport: { readonly width: number; readonly height: number } | null;
  private readonly pendingViewports = new WeakMap<CdpPage, ViewportSize>();
  private viewportRequests = 0;
  private viewportSaved = 0;
  private offline = false;
  private readonly routes: StoredRoute[] = [];
  private readonly networkWaiters = new NetworkWaiters();
  private initial: { readonly targetId: string; readonly sessionId: string } | undefined;
  private firstPage = true;
  private step: EngineStepFactory | undefined;
  private readonly lifecycle = new OperationQueue();
  private readonly routeOps = new OperationQueue();

  private constructor(readonly worker: ChromiumWorker, options: EngineLaunchOptions<WebLaunchOptions>, readonly dir: string) {
    const settings = contextSettings(worker.settings, options.overrides);
    this.settings = settings.timezoneId === undefined ? settings : { ...settings, timezoneId: canonicalTimeZone(settings.timezoneId) };
    this.testIdAttribute = this.settings.testIdAttribute;
    this.attemptId = options.id ?? randomUUID();
    this.persistent = isPersistent(this.settings);
    this.handlers = new BackgroundHandlers((error) => this.emit({ type: 'error', error }));
    this.dialogs = new DialogRouter(this.handlers);
    this.requestTrackers = new RequestTrackerHub(this.handlers);
    this.requestFeed = new CdpRequestFeed(this.requestTrackers);
    this.documentSetup = worker.configuredInitScripts();
    this.media = this.settings.media;
    this.viewport = this.settings.viewport;
    this.traced = options.traced === true;
    this.networkTrace = new CdpNetworkTrace({ traced: this.traced });
    this.basicAuth = worker.app.basicAuth;
    const onEvent = options.onEvent;
    this.emit = (event) => {
      try {
        onEvent?.(event);
      } catch {
      }
    };
    this.leaseLog = onEvent === undefined ? undefined : (line) => this.emit({ type: 'notice', message: line });
    if (!this.persistent) this.storage = this.storageMembers();
    this.video = new VideoRecorder(dir, this.worker.ffmpeg, this.settings.screencast, () => {
      const emulated = this.settings.deviceScaleFactor;
      const native = this.binding?.browser.windowScale;
      return emulated === undefined || native === undefined ? 1 : native / emulated;
    });
  }

  static async open(worker: ChromiumWorker, options: EngineLaunchOptions<WebLaunchOptions>): Promise<ChromiumSurface> {
    const dir = await worker.attemptDir();
    let handle: ChromiumSurface;
    try {
      handle = new ChromiumSurface(worker, options, dir);
    } catch (cause) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw cause;
    }
    try {
      worker.begin(handle);
      await handle.start(options.signal);
    } catch (cause) {
      await handle.dispose({ signal: AbortSignal.timeout(OPEN_CLEANUP_MS) }).catch(() => undefined);
      throw cause;
    }
    return handle;
  }

  private async start(signal: AbortSignal): Promise<void> {
    const { worker } = this;
    if (this.settings.dedicatedProcess) this.dedicated = new ChromiumConnection(this.settings.viewport);
    this.persistentBinding = await worker.persistentBinding(this.attemptId, signal, this.leaseLog);
    this.lease = this.persistentBinding?.lease;
    const recorder = this.lease !== undefined || !worker.shares(this) ? worker.leases?.recorder(this.attemptId, () => this.leaseInUse()) : undefined;
    if (recorder !== undefined) this.video = providerRecording(new ProviderVideo(recorder, this.dir));
    const budget = { signal: AbortSignal.any([signal, this.lifetime.signal]), timeoutMs: CONNECTION_TIMEOUT_MS };
    await withConnectionBudget(budget, 'connection', async (remaining) => {
      const persistent = this.persistentBinding;
      if (persistent === undefined) {
        const browser = await worker.acquireBrowser(remaining().signal, this.dedicated);
        const binding = await this.openContext(browser, undefined, remaining().signal);
        this.accept(binding, remaining);
        return;
      }
      const { signal: connecting } = remaining();
      const attached = await attachPersistentChromium(persistent.provision, remaining()).catch((cause: unknown) => {
        throw translateCdpError(cause, 'browser connect');
      });
      const disown = closeOnAbort(attached.browser, connecting);
      try {
        const { usedContexts } = persistent;
        if (usedContexts !== undefined) {
          if (usedContexts.has(attached.contextId)) {
            await attached.browser.close().catch(() => undefined);
            throw recoveryFailed('cdpEndpoint reused a browser from a previous attempt; provision a fresh browser');
          }
          usedContexts.add(attached.contextId);
        }
        const binding = await this.bindPersistent(attached.browser, attached.contextId, attached.identity);
        const [first, ...others] = binding.opening ?? [];
        binding.opening = undefined;
        for (const event of others) {
          this.pageLogs.markForeign(event.targetInfo.targetId);
          releaseTarget(binding.browser.connection, event.sessionId);
        }
        if (first !== undefined) {
          this.pageLogs.markEarlier(first.targetInfo.targetId);
          this.initial = { targetId: first.targetInfo.targetId, sessionId: first.sessionId };
          void binding.browser.connection.session(first.sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        }
        this.accept(binding, remaining);
      } finally {
        disown();
      }
    });
  }

  private accept(binding: Binding, remaining?: () => ConnectionBudget): void {
    try {
      remaining?.();
      if (this.disposed) throw invalidState('the context this browser belongs to has closed');
      this.binding = binding;
    } catch (cause) {
      void this.release(binding).catch(() => undefined);
      throw cause;
    }
  }

  private leaseInUse(): BrowserLease | undefined {
    return this.lease ?? this.worker.leases?.sharedLease();
  }

  private async openContext(browser: LaunchedChromium, state: StorageSnapshot | undefined, signal: AbortSignal): Promise<Binding> {
    const { root } = browser.connection;
    if (signal.aborted) throw callAborted(signal, 'opening browser context');
    const { browserContextId } = await root.send('Target.createBrowserContext', { disposeOnDetach: true });
    try {
      if (this.disposed) throw invalidState('the context this browser belongs to has closed');
      if (signal.aborted) throw callAborted(signal, 'opening browser context');
      if (state !== undefined) await importStorageState(browser.connection, browserContextId, state, TargetRouter.of(browser.connection), signal);
      if (signal.aborted) throw callAborted(signal, 'opening browser context');
      const binding = await this.bind(browser, browserContextId, browserContextId, undefined);
      for (const { origin } of state?.origins ?? []) binding.origins.add(new URL(origin).origin);
      return binding;
    } catch (cause) {
      await root.send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
      throw cause;
    }
  }

  private bindPersistent(browser: LaunchedChromium, contextId: string, identity: CdpPersistentIdentity): Promise<Binding> {
    return this.bind(browser, contextId, undefined, identity).catch(async (cause: unknown) => {
      await browser.close().catch(() => undefined);
      throw cause;
    });
  }

  private async bind(browser: LaunchedChromium, contextId: string, commandContextId: string | undefined, identity: CdpPersistentIdentity | undefined): Promise<Binding> {
    const { connection } = browser;
    if (this.settings.touchscreen && browser.browser !== 'chromium') {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `web({ touchscreen: true }) is only supported on Chromium, and the connected browser is ${BROWSER_TITLES[browser.browser]}`);
    }
    if (this.settings.timezoneId !== undefined && browser.browser === 'webkit') {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'web({ timezoneId }) is not supported on WebKit, and the connected browser is WebKit');
    }
    requireConnectedPermissions(browser.browser, this.worker.app.permissions);
    const resolveUrl = urlResolver(this.worker.app);
    const network = new CdpNetworkManager({
      resolveUrl,
      projectPath: (file) => this.projectPath(file),
      handlers: this.handlers,
      credentialScope: this.worker.credentialScope,
      headers: this.settings.headers,
      basicAuth: this.basicAuth,
      step: (options, run) => (...args) => (this.step === undefined ? run(unboundCall(), ...args) : this.step(options, run)(...args)),
      onDisconnect: (handler) => connection.onClose(handler),
      waiters: this.networkWaiters,
    });
    const pages = new Map<string, CdpPage>();
    const downloads = new CdpDownloadManager(connection, commandContextId, {
      dir: this.dir,
      downloadRoot: browser.downloadRoot,
      downloads: this.worker.leases?.downloads(() => this.leaseInUse()),
      unserved: this.unservedDownloads(),
      emit: this.emit,
      ownsFrame: (frameId) => [...pages.values()].some((page) => page.targetId === frameId || page.frame(frameId) !== undefined),
    });
    const binding: Binding = {
      browser,
      contextId,
      commandContextId,
      identity,
      origins: new Set(),
      network,
      downloads,
      uploads: browser.downloadRoot === undefined ? undefined : new UploadStaging(browser.downloadRoot),
      sessions: new Map(),
      infos: new Map(),
      waiters: new Map(),
      pages,
      opening: identity === undefined ? undefined : [],
      windowOpens: new Map(),
      offs: [],
    };
    const router = TargetRouter.of(connection);
    binding.offs.push(router.own(contextId, (event) => this.attached(binding, event)));
    try {
      if (identity !== undefined) await this.replayRoutes(network);
      if (this.offline) await network.setOffline(true);
      await router.enable();
      if (binding.opening !== undefined) await this.collectOpen(binding);
      await downloads.configure();
      await this.grant(binding);
    } catch (cause) {
      for (const off of binding.offs) off();
      await downloads.dispose();
      throw cause;
    }
    return binding;
  }

  private async collectOpen(binding: Binding): Promise<void> {
    const { targetInfos } = await binding.browser.connection.root.send('Target.getTargets');
    const open = targetInfos.filter((info) => info.type === 'page' && info.browserContextId === binding.contextId);
    await Promise.all(open.map((info) => this.sessionOf(binding, info.targetId).catch(() => undefined)));
  }

  private async grant(binding: Binding): Promise<void> {
    const { permissions } = this.worker.app;
    const granted = grantedPermissions(binding.browser.browser, permissions);
    if (granted.length === 0) return;
    const { root } = binding.browser.connection;
    const context = binding.commandContextId === undefined ? {} : { browserContextId: binding.commandContextId };
    await grantPermissions({
      grantPermissions: async (names) => {
        const types = [...new Set(names.map((name) => PERMISSION_TYPES[name]).filter((type) => type !== undefined))];
        const newer = names.flatMap((name) => NEWER_PERMISSION_TYPES[name] ?? []);
        try {
          await root.send('Browser.grantPermissions', { permissions: [...types, ...newer], ...context });
        } catch (error) {
          const unknown = /Unknown permission type: ([A-Za-z]+)/.exec(error instanceof Error ? error.message : '')?.[1];
          if (!newer.some((type) => type === unknown)) throw error;
          await root.send('Browser.grantPermissions', { permissions: types, ...context });
        }
      },
      clearPermissions: async () => {
        await root.send('Browser.resetPermissions', context);
      },
    }, granted, permissions === 'all', PERMISSION_TYPES);
  }

  private async release(binding: Binding): Promise<void> {
    try {
      for (const off of binding.offs) off();
      void this.networkTrace.flush(AbortSignal.abort());
      await Promise.allSettled([...binding.pages.values()].map((page) =>
        withTimeout(binding.network.detachSession(page.session), 2_000, () => new Error('the browser did not detach the session in time'))));
    } finally {
      try {
        if (binding.commandContextId === undefined) {
          await binding.browser.close();
        } else {
          await binding.browser.connection.root.send('Target.disposeBrowserContext', { browserContextId: binding.commandContextId }).catch((cause: unknown) => {
            if (binding.browser.isConnected()) throw cause;
          });
        }
      } finally {
        await binding.downloads.dispose();
        await binding.uploads?.dispose();
      }
    }
  }

  private attached(binding: Binding, event: Protocol.Target.AttachedToTargetEvent): void {
    const { targetInfo, sessionId } = event;
    if (targetInfo.type === 'service_worker' || targetInfo.type === 'shared_worker') {
      const { connection } = binding.browser;
      const session = connection.session(sessionId);
      if (targetInfo.type === 'service_worker') {
        installCdpAppLog(session, targetInfo.targetId, (entry) => {
          if (entry.type === 'console') this.emit(entry);
        }, this.pageLogs, { browser: binding.browser.browser, ownNavigation: () => false, testPage: () => undefined });
      }
      const override = userAgentOverride(binding.browser.browser, this.settings.userAgent ?? binding.browser.userAgent, this.settings.locale);
      if (override !== undefined) void session.send('Emulation.setUserAgentOverride', override).catch(() => undefined);
      const { timezoneId } = this.settings;
      if (timezoneId !== undefined) void session.send('Emulation.setTimezoneOverride', { timezoneId }).catch(() => undefined);
      void binding.network.attachServiceWorker(session).catch(() => releaseTarget(connection, sessionId));
      return;
    }
    const { targetId } = targetInfo;
    binding.sessions.set(targetId, sessionId);
    binding.infos.set(targetId, targetInfo);
    if (binding.opening !== undefined) {
      binding.opening.push(event);
      binding.waiters.get(targetId)?.(sessionId);
      return;
    }
    this.pageLogs.hold(targetId);
    const waiter = binding.waiters.get(targetId);
    if (waiter !== undefined) {
      waiter(sessionId);
      return;
    }
    const requested = targetInfo.openerId === undefined ? undefined : binding.windowOpens.get(targetInfo.openerId);
    if (targetInfo.openerId !== undefined) binding.windowOpens.delete(targetInfo.openerId);
    const appCloses = this.appCloses;
    void Promise.allSettled(this.creating).then(() => {
      setImmediate(() => void this.appTarget(binding, targetInfo, sessionId, requested, appCloses).catch(() => undefined));
    });
  }

  private sessionOf(binding: Binding, targetId: string): Promise<string> {
    const known = binding.sessions.get(targetId);
    if (known !== undefined) return Promise.resolve(known);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        binding.waiters.delete(targetId);
        reject(new EngineError('ENGINE_FAILURE', 'the browser did not attach the new tab in time', { retryable: false }));
      }, ATTACH_TIMEOUT_MS);
      binding.waiters.set(targetId, (sessionId) => {
        clearTimeout(timer);
        binding.waiters.delete(targetId);
        resolve(sessionId);
      });
    });
  }

  private async appTarget(binding: Binding, targetInfo: Protocol.Target.TargetInfo, sessionId: string, requested: ViewportSize | undefined, appCloses: number): Promise<void> {
    const { targetId, openerId } = targetInfo;
    if (this.ownTargets.has(targetId) || binding.pages.has(targetId)) return;
    const opener = openerId === undefined ? undefined : this.tabs.open.find((tab) => tab.page.targetId === openerId);
    if (binding !== this.binding || (this.persistent && (openerId === undefined || this.pageLogs.isLeftOut(openerId)))) {
      this.pageLogs.markForeign(targetId);
      releaseTarget(binding.browser.connection, sessionId);
      return;
    }
    if (this.closedWithApp(appCloses)) {
      this.pageLogs.release(targetId);
      await binding.browser.connection.root.send('Target.closeTarget', { targetId }).catch(() => undefined);
      return;
    }
    let page: CdpPage;
    try {
      page = await this.setUpPage(binding, targetId, sessionId, { popupUrl: targetInfo.url, ...(requested === undefined ? {} : { viewport: requested }) });
    } catch {
      this.pageLogs.release(targetId);
      await binding.browser.connection.root.send('Target.closeTarget', { targetId }).catch(() => undefined);
      return;
    }
    this.join(binding, page, opener, appCloses);
  }

  private join(binding: Binding, page: CdpPage, opener: ChromiumTab | undefined, appCloses: number): void {
    const closedWithApp = this.closedWithApp(appCloses);
    if (closedWithApp) void page.close().catch(() => undefined);
    if (closedWithApp || binding !== this.binding || page.isClosed() || this.tabs.open.some((tab) => tab.page === page)) {
      this.pageLogs.release(page.targetId);
      return;
    }
    if (page.url() === '' && !this.painted.has(page.session)) {
      const retry = () => {
        offNavigated();
        offPainted();
        this.join(binding, page, opener, appCloses);
      };
      const offNavigated = page.session.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId === undefined && page.url() !== '') retry();
      });
      const offPainted = page.session.on('Page.lifecycleEvent', ({ frameId, name }) => {
        if (frameId === page.targetId && name === 'firstPaint') retry();
      });
      return;
    }
    this.adopt(page, opener, 'app');
  }

  private async setUpPage(
    binding: Binding,
    targetId: string,
    sessionId: string,
    options: { popupUrl?: string; runInitScriptsNow?: boolean; recovered?: boolean; viewport?: ViewportSize; childSettleDeadline?: number; childSettleSignal?: AbortSignal } = {},
  ): Promise<CdpPage> {
    const { settings } = this;
    const userAgent = settings.userAgent ?? binding.browser.userAgent;
    const attachedViewport = this.viewport;
    const viewport = attachedViewport === null ? null : (options.viewport ?? attachedViewport);
    const page = await CdpPage.attach({
      connection: binding.browser.connection,
      targetId,
      sessionId,
      held: this.held,
      initScripts: this.documentSetup,
      runInitScriptsNow: options.runInitScriptsNow === true,
      recovered: options.recovered === true,
      ...(options.childSettleDeadline === undefined ? {} : { childSettleDeadline: options.childSettleDeadline }),
      ...(options.childSettleSignal === undefined ? {} : { childSettleSignal: options.childSettleSignal }),
      ...(binding.commandContextId === undefined ? {} : { browserContextId: binding.commandContextId }),
      ...(viewport === null && this.persistent ? {} : { viewport }),
      ...(settings.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: settings.deviceScaleFactor }),
      ...(Object.keys(this.media).length === 0 ? {} : { media: this.media }),
      ...(userAgent === undefined ? {} : { userAgent }),
      ...(settings.locale === undefined ? {} : { locale: settings.locale }),
      ...(settings.timezoneId === undefined ? {} : { timezoneId: settings.timezoneId }),
      ...(settings.touchscreen ? { touchscreen: true } : {}),
      remote: this.worker.remote,
      onDialog: (dialog) => void this.dialogs.dispatch(dialog),
      routes: binding.network,
      onSession: (session, info) => this.sessionStarted(binding, targetId, session, info, options.popupUrl),
    });
    binding.pages.set(targetId, page);
    if (this.viewport !== attachedViewport && this.viewport !== null) this.pendingViewports.set(page, this.viewport);
    page.onClose(() => this.pageClosed(binding, page));
    return page;
  }

  private async sessionStarted(binding: Binding, targetId: string, session: Session, info: ChildSessionInfo, popupUrl: string | undefined): Promise<void> {
    if (info.type !== 'page' && info.type !== 'iframe' && info.type !== 'worker') return;
    installCdpAppLog(session, targetId, this.emit, this.pageLogs, {
      browser: binding.browser.browser,
      ownNavigation: (id) => this.navigates(id),
      testPage: () => this.shown?.page.targetId,
      page: () => binding.pages.get(targetId),
      ...(info.type === 'page' && popupUrl !== undefined ? { popupUrl } : {}),
    }, this.networkTrace);
    this.requestFeed.watch(session, () => this.pageLogs.isLeftOut(targetId), (requestId) => binding.network.fulfilledBody(requestId));
    if (info.type === 'worker') {
      await Promise.all([
        binding.network.attachSession(session, 'worker'),
        session.send('Network.enable'),
        session.send('Runtime.enable'),
      ]);
      return;
    }
    const remember = (href: string) => {
      const url = URL.parse(href);
      if (url && (url.protocol === 'http:' || url.protocol === 'https:')) binding.origins.add(url.origin);
    };
    remember(popupUrl || info.url);
    session.on('Page.windowOpen', ({ windowFeatures }) => void binding.windowOpens.set(targetId, requestedWindowSize(windowFeatures)));
    session.on('Page.frameNavigated', ({ frame }) => {
      if (frame.securityOrigin !== '://') remember(frame.url);
    });
    if (info.type === 'page') {
      session.on('Page.lifecycleEvent', ({ frameId, loaderId, name }) => {
        if (frameId === targetId && name === 'firstPaint') this.painted.set(session, loaderId);
      });
    }
    await binding.network.attachSession(session);
  }

  private async createPage(binding: Binding): Promise<CdpPage> {
    const { root } = binding.browser.connection;
    const creating = root.send('Target.createTarget', {
      url: 'about:blank',
      ...(binding.commandContextId === undefined ? {} : { browserContextId: binding.commandContextId }),
    }).then(({ targetId }) => {
      this.ownTargets.add(targetId);
      return targetId;
    });
    this.creating.add(creating);
    void creating.then(() => this.creating.delete(creating), () => this.creating.delete(creating));
    const targetId = await creating;
    try {
      const sessionId = await this.sessionOf(binding, targetId);
      return await this.setUpPage(binding, targetId, sessionId, { runInitScriptsNow: true });
    } catch (cause) {
      await root.send('Target.closeTarget', { targetId }).catch(() => undefined);
      throw cause;
    }
  }

  private async nextPage(binding: Binding): Promise<CdpPage> {
    const first = this.firstPage;
    this.firstPage = false;
    const initial = this.initial;
    this.initial = undefined;
    if (first && initial !== undefined && binding.sessions.get(initial.targetId) === initial.sessionId && binding.browser.isConnected()) {
      try {
        const page = await this.setUpPage(binding, initial.targetId, initial.sessionId, { childSettleDeadline: 0 });
        await page.navigate('about:blank', { timeoutMs: ATTACH_TIMEOUT_MS });
        this.pageLogs.claimEarlier(initial.targetId);
        return page;
      } catch {
      }
    }
    return this.createPage(binding);
  }

  token(): object {
    return this.generation;
  }

  check(token: object): void {
    if (this.generation !== token || this.binding === undefined) {
      throw new EngineError('NODE_STALE', 'the connection changed while reading the screen', { retryable: true });
    }
  }

  private current(): Binding {
    if (this.disposed) throw invalidState('the context this browser belongs to has closed');
    if (this.failure !== undefined) throw this.failure;
    if (this.binding === undefined) throw invalidState('the context this browser belongs to has closed');
    return this.binding;
  }

  private invalidate(): void {
    this.generation = {};
    for (const tab of this.tabs.open) tab.refs.clear();
  }

  async guard<T>(
    operation: EngineCall,
    label: string,
    fn: (operation: EngineCall) => Promise<T>,
    translate: (cause: unknown, label: string) => Error = translateCdpError,
    bound: OperationBound = 'deadline',
  ): Promise<T> {
    try {
      const budget = await this.ready(operation, label);
      return await withOperationDeadline(budget, label, (remaining) => fn({ ...operation, ...remaining() }), bound);
    } catch (cause) {
      throw this.classifyFailure(cause, label, translate);
    }
  }

  private classifyFailure(cause: unknown, label: string, translate: (cause: unknown, label: string) => Error): Error {
    const error = translate(cause, label);
    const dropped = this.failure === undefined && this.binding?.browser.isConnected() === false;
    if (!dropped) return error;
    const tabClosedMessage = /the tab closed/i.test(error.message);
    const closedTabError = (error instanceof EngineError && error.code === 'INVALID_STATE')
      || (error instanceof TestError && error.code === 'ACTION_FAILED' && tabClosedMessage);
    if (!closedTabError) return error;
    const noPageWithTabsOpen = this.tabs.open.length > 0 && error.message.includes(NO_PAGE_OPEN);
    if (!isDisconnectedError(cause) && !tabClosedMessage && !noPageWithTabsOpen) return error;
    const detail = cause instanceof Error ? cause.message.split('\n')[0] : String(cause);
    return new EngineError('ENGINE_FAILURE', `${label}: CDP transport disconnected (${detail})`, { retryable: false, cause });
  }

  private async ready(operation: EngineCall, label: string): Promise<ConnectionBudget> {
    const downloadSignal = downloadCancelSignal();
    const baseSignal = AbortSignal.any([operation.signal, this.lifetime.signal]);
    const signal = downloadSignal === undefined
      ? baseSignal
      : AbortSignal.any([baseSignal, downloadSignal]);
    if (signal.aborted) throw callAborted(signal, label);
    if (this.failure !== undefined) throw this.failure;
    const endsAt = Date.now() + operation.timeoutMs;
    const binding = this.binding;
    if (this.persistentBinding !== undefined && (this.reconnecting !== undefined || (binding !== undefined && !binding.browser.isConnected()))) {
      await raceAbort(
        () => withConnectionBudget({ signal: baseSignal, timeoutMs: operation.timeoutMs }, label, (remaining) => this.reconnect(remaining(), signal)),
        signal,
        label,
      );
    }
    const settling = endsAt - Date.now();
    if (settling > 0) await withConnectionBudget({ signal, timeoutMs: settling }, label, () => this.tabWork);
    const left = endsAt - Date.now();
    if (left <= 0) throw new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false });
    return { signal, timeoutMs: left };
  }

  private async input(operation: EngineCall, label: string, work: (tab: ChromiumTabTarget, call: EngineCall) => Promise<void>): Promise<void> {
    try {
      const budget = await this.ready(operation, label);
      const { tab, remaining } = await withConnectionBudget(budget, label, async (left) => {
        const target = await this.targetOf({ ...operation, ...left() });
        return { tab: target, remaining: left() };
      });
      tab.page.throwIfCrashed();
      await work(tab, { ...operation, ...remaining });
    } catch (cause) {
      throw this.classifyFailure(cause, label, translateCdpError);
    }
  }

  private reconnect(budget: ConnectionBudget, waitSignal: AbortSignal = budget.signal): Promise<void> {
    this.reconnecting ??= this.recover(budget).then(
      () => { this.reconnecting = undefined; },
      (cause: unknown) => {
        this.reconnecting = undefined;
        const error = cause instanceof EngineError || isE2EError(cause) ? cause : translateCdpError(cause, 'connection');
        this.failure = error;
        throw error;
      },
    );
    return raceAbort(this.reconnecting, waitSignal, 'CDP recovery');
  }

  private async recover(budget: ConnectionBudget): Promise<void> {
    const recoverEndsAt = Date.now() + budget.timeoutMs;
    const persistent = this.persistentBinding;
    const previous = this.binding;
    if (persistent === undefined || previous === undefined) throw invalidState('the context this browser belongs to has closed');
    for (const tab of this.tabs.open) tab.observed = false;
    this.invalidate();
    if (this.clockUsed) throw recoveryFailed('the page clock cannot be carried across a reconnect');
    await this.video.pageClosing();
    const shownTarget = this.shown?.page.targetId;
    const info = shownTarget === undefined ? undefined : previous.infos.get(shownTarget);
    const identity: CdpPersistentIdentity = {
      contextId: previous.contextId,
      otherTargetIds: this.tabs.open.map((tab) => tab.page.targetId).filter((id) => id !== shownTarget),
      ...(info === undefined ? {} : {
        target: {
          targetId: info.targetId,
          ...(info.browserContextId === undefined ? {} : { browserContextId: info.browserContextId }),
          ...(info.openerId === undefined ? {} : { openerId: info.openerId }),
        },
      }),
    };
    for (const off of previous.offs) off();
    const attached = await attachPersistentChromium(persistent.reconnect, budget, identity);
    const disown = closeOnAbort(attached.browser, budget.signal);
    let binding: Binding;
    try {
      binding = await this.bindPersistent(attached.browser, attached.contextId, attached.identity);
      try {
        const opening = binding.opening ?? [];
        binding.opening = undefined;
        const found = new Map(opening.map((event) => [event.targetInfo.targetId, event.sessionId]));
        const childSettleDeadline = Date.now() + Math.min(2_000, Math.floor(Math.max(0, recoverEndsAt - Date.now()) / 2));
        const ordered = this.shown !== undefined && this.tabs.has(this.shown)
          ? [this.shown, ...this.tabs.open.filter((tab) => tab !== this.shown)]
          : Array.from(this.tabs.open);
        for (const tab of ordered) {
          budget.signal.throwIfAborted();
          const sessionId = found.get(tab.page.targetId);
          if (sessionId === undefined) {
            this.tabs.drop(tab);
            continue;
          }
          found.delete(tab.page.targetId);
          try {
            tab.page = await this.setUpPage(binding, tab.page.targetId, sessionId, { recovered: true, childSettleDeadline, childSettleSignal: budget.signal });
            await verifyRecoveredPage(tab.page, budget.signal);
          } catch (cause) {
            if (binding.browser.connection.isClosed() || !isTabClosedError(cause)) throw cause;
            if (tab.page.targetId === attached.targetId) throw recoveryFailed('the original page no longer exists');
            this.tabs.drop(tab);
          }
        }
        const original = this.tabs.open.find((tab) => tab.page.targetId === attached.targetId);
        if (attached.targetId !== undefined && (original === undefined || original.page.isClosed())) {
          throw recoveryFailed('the original page no longer exists');
        }
        for (const tab of this.tabs.open.filter((open) => open.page.isClosed())) this.tabs.drop(tab);
        for (const [targetId, sessionId] of found) {
          this.pageLogs.markForeign(targetId);
          releaseTarget(binding.browser.connection, sessionId);
        }
        if (this.shown !== undefined && !this.tabs.has(this.shown)) this.shown = this.returnTo(this.shown);
        budget.signal.throwIfAborted();
      } catch (cause) {
        await this.release(binding).catch(() => undefined);
        throw cause;
      }
    } finally {
      disown();
    }
    this.binding = binding;
    this.invalidate();
    if (this.shown !== undefined) await this.video.pageOpened(this.shown.page.session);
  }

  openTabs(): readonly ChromiumTab[] {
    return this.tabs.open;
  }

  shownTab(): ChromiumTab | undefined {
    const shown = this.shown;
    return shown !== undefined && this.tabs.has(shown) ? shown : undefined;
  }

  isOpen(tab: ChromiumTab): boolean {
    return this.tabs.has(tab) && !tab.page.isClosed();
  }

  isFirst(tab: ChromiumTab): boolean {
    return this.tabs.isFirst(tab);
  }

  idOf(tab: ChromiumTab): string {
    return this.tabs.idOf(tab);
  }

  tabClosed(page: CdpPage): boolean {
    return page.isClosed() && this.binding?.browser.isConnected() === true;
  }

  target(screen: string | undefined): ChromiumTabTarget {
    this.current();
    if (screen === undefined) {
      const tab = this.shownTab();
      if (tab === undefined || tab.page.isClosed()) throw invalidState(NO_PAGE_OPEN);
      return new ChromiumTabTarget(this, tab, false);
    }
    const tab = this.tabs.named(screen);
    if (this.tabClosed(tab.page)) throw closedScreen(screen);
    if (tab.page.isClosed()) throw invalidState(NO_PAGE_OPEN);
    return new ChromiumTabTarget(this, tab, true);
  }

  async targetOf(operation: EngineCall, options: OpenPage = {}): Promise<ChromiumTabTarget> {
    const screen = operation.screenId;
    if (options.openPage === true && (screen === undefined || screen === FIRST_SCREEN)) await this.ensurePage(screen === FIRST_SCREEN, operation.signal);
    const target = this.target(screen);
    await this.prepareViewport(target.page);
    target.checkpoint(operation.signal, 'tab setup')();
    return target;
  }

  onTab<T>(operation: EngineCall, work: (tab: ChromiumTabTarget) => Promise<T>): Promise<T> {
    return this.targetOf(operation).then(work);
  }

  private async ensurePage(first: boolean, signal: AbortSignal): Promise<ChromiumTab> {
    const binding = this.current();
    const shown = this.shownTab();
    if (shown !== undefined && !shown.page.isClosed() && (!first || this.tabs.firstOpen)) return shown;
    const pending = this.pendingPage;
    if (pending !== undefined) {
      try {
        return await pending.work;
      } catch (cause) {
        if (!pending.signal.aborted || signal.aborted) throw cause;
        return this.ensurePage(first, signal);
      }
    }
    const work = first && this.tabs.anyOpen ? this.openFirstTab(binding, signal) : this.openAttemptPage(binding, signal);
    const started = { work, signal };
    this.pendingPage = started;
    try {
      return await work;
    } finally {
      if (this.pendingPage === started) this.pendingPage = undefined;
    }
  }

  private async openAttemptPage(binding: Binding, signal: AbortSignal): Promise<ChromiumTab> {
    this.invalidate();
    const token = this.token();
    const page = await this.nextPage(binding);
    try {
      this.check(token);
      signal.throwIfAborted();
      await this.video.pageOpened(page.session);
      this.check(token);
      signal.throwIfAborted();
      const tab = this.adopt(page, undefined, 'attempt');
      tab.needsNavigation = true;
      this.publish(tab);
      return tab;
    } catch (cause) {
      await page.close().catch(() => undefined);
      throw cause;
    }
  }

  private async openFirstTab(binding: Binding, signal: AbortSignal): Promise<ChromiumTab> {
    const tab = await this.createTab(binding, 'first', signal);
    tab.needsNavigation = true;
    try {
      await this.inTurn(() => this.show(tab, signal), true);
    } catch (cause) {
      if (this.shownTab() !== tab) this.tabs.drop(tab);
      await tab.page.close().catch(() => undefined);
      await this.tabWork;
      throw cause;
    }
    return tab;
  }

  private async createTab(binding: Binding, origin: TabOrigin, signal: AbortSignal): Promise<ChromiumTab> {
    const token = this.token();
    const page = await this.createPage(binding);
    try {
      this.check(token);
      signal.throwIfAborted();
      return this.adopt(page, undefined, origin);
    } catch (cause) {
      await page.close().catch(() => undefined);
      throw cause;
    }
  }

  async openTab(signal: AbortSignal): Promise<ChromiumTab> {
    const binding = this.current();
    if (this.shownTab() === undefined) throw invalidState(NO_PAGE_OPEN);
    return this.createTab(binding, 'blank', signal);
  }

  async showTab(tab: ChromiumTab, signal: AbortSignal): Promise<void> {
    const open = (): void => {
      if (!this.isOpen(tab)) throw new TestError('ACTION_FAILED', 'the tab is closed');
    };
    open();
    await this.inTurn(async () => {
      open();
      await this.show(tab, signal);
    }, true);
  }

  async closeTab(tab: ChromiumTab): Promise<void> {
    if (!tab.page.isClosed()) await tab.page.close();
    await this.waitClosed(tab.page);
    await this.tabWork;
  }

  private waitClosed(page: CdpPage): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve();
      }, 5_000);
      const off = page.onClose(() => {
        clearTimeout(timer);
        setImmediate(() => setImmediate(resolve));
      });
    });
  }

  private adopt(page: CdpPage, opener: ChromiumTab | undefined, origin: TabOrigin): ChromiumTab {
    const tab: ChromiumTab = {
      page, opener, shownAt: 0, refs: new CdpRefRegistry(this.ids), observed: true, observing: Promise.resolve(), needsNavigation: false,
    };
    this.tabs.add(tab, origin);
    this.pageLogs.assign(page.targetId, { id: this.tabs.idOf(tab), first: this.tabs.isFirst(tab) });
    return tab;
  }

  private async show(tab: ChromiumTab, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.shown === tab) return;
    if (!this.tabs.has(tab) || tab.page.isClosed()) return;
    await this.prepareViewport(tab.page);
    signal?.throwIfAborted();
    if (!this.isOpen(tab)) return;
    this.publish(tab);
    await this.video.pageOpened(tab.page.session);
  }

  private publish(tab: ChromiumTab): void {
    tab.shownAt = ++this.shownCount;
    this.shown = tab;
  }

  private inTurn(work: () => Promise<void>, rethrow = false): Promise<void> {
    const run = this.tabWork.then(work);
    this.tabWork = run.catch(() => undefined);
    return rethrow ? run : run.catch(() => undefined);
  }

  private pageClosed(binding: Binding, page: CdpPage): void {
    if (binding.pages.get(page.targetId) === page) {
      binding.pages.delete(page.targetId);
      binding.windowOpens.delete(page.targetId);
    }
    void this.inTurn(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const tab = this.tabs.open.find((candidate) => candidate.page === page);
      if (tab === undefined || this.binding !== binding || !binding.browser.isConnected()) {
        if (tab === undefined) this.pageLogs.release(page.targetId);
        return;
      }
      await this.forget(tab);
    });
  }

  private forget(tab: ChromiumTab): Promise<void> {
    this.tabs.drop(tab);
    if (this.shown !== tab) return Promise.resolve();
    const next = this.returnTo(tab);
    if (next === undefined) {
      this.invalidate();
      this.shown = undefined;
    } else {
      this.publish(next);
    }
    return this.video.pageClosed(next?.page.session);
  }

  private returnTo(closed: ChromiumTab): ChromiumTab | undefined {
    for (let opener = closed.opener; opener !== undefined; opener = opener.opener) {
      if (this.tabs.has(opener)) return opener;
    }
    return this.tabs.open.reduce<ChromiumTab | undefined>((best, tab) => (best === undefined || tab.shownAt > best.shownAt ? tab : best), undefined);
  }

  private closedWithApp(appCloses: number): boolean {
    return this.closingApp > 0 || appCloses !== this.appCloses;
  }

  private async closeAllTabs(): Promise<void> {
    const binding = this.current();
    this.closingApp += 1;
    try {
      this.invalidate();
      const token = this.token();
      this.tabs.dropAll();
      this.shown = undefined;
      await this.video.pageClosing();
      if (!binding.browser.isConnected()) return;
      const closed = await Promise.allSettled(Array.from(binding.pages.values(), (page) => page.close()));
      const failure = closed.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      this.check(token);
    } finally {
      this.closingApp -= 1;
      this.appCloses += 1;
    }
  }

  private async reopenLocalContext(signal: AbortSignal): Promise<void> {
    const previous = this.current();
    if (this.worker.remote || previous.browser.isConnected()) return;
    await this.routeOps.run(async () => {
      await this.closeAllTabs();
      await this.release(previous);
      await previous.browser.close();
      const browser = await this.worker.acquireBrowser(signal, this.dedicated);
      const binding = await this.openContext(browser, undefined, signal);
      try {
        await this.replayRoutes(binding.network);
        signal.throwIfAborted();
      } catch (cause) {
        await this.release(binding).catch(() => undefined);
        throw cause;
      }
      this.accept(binding);
      this.firstPage = true;
    }, signal);
  }

  dispose(options: EngineDisposeOptions): Promise<void> {
    if (this.disposing !== undefined) return raceAbort(this.disposing.catch(() => undefined), options.signal, 'disposing the handle');
    if (this.disposed) return Promise.resolve();
    this.disposed = true;
    const cleanup = this.closeHandle(options);
    this.disposing = cleanup;
    return cleanup.finally(() => {
      this.disposing = undefined;
    });
  }

  private async closeHandle(options: EngineDisposeOptions): Promise<void> {
    this.lifetime.abort();
    this.requestTrackers.dispose();
    this.generation = {};
    this.tabs.dropAll();
    this.shown = undefined;
    const binding = this.binding;
    this.binding = undefined;
    const lease = this.lease;
    this.lease = undefined;
    const budget = { signal: options.signal, timeoutMs: CLOSE_FALLBACK_MS };
    try {
      if (binding !== undefined) {
        await withinCleanupBudget(this.video.abandon(options.signal), budget);
        await withinCleanupBudget(this.release(binding), budget);
      }
    } finally {
      try {
        if (this.dedicated !== undefined) await raceAbort(this.dedicated.dispose(), options.signal, 'closing the dedicated browser');
        if (lease !== undefined) await this.worker.leases?.releaseLease(lease, options.signal, this.leaseLog);
      } finally {
        this.worker.forget(this);
        await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  async flush(call: EngineCall): Promise<void> {
    await this.handlers.flush(call);
    await this.networkTrace.flush(call.signal);
  }

  async info(call: EngineCall): Promise<Readonly<Record<string, string>>> {
    const binding = this.binding;
    const facts: Record<string, string> = binding === undefined ? {} : { browser: `${binding.browser.browser} ${binding.browser.version}` };
    const page = this.shownTab()?.page;
    if (page === undefined || page.isClosed()) return facts;
    const budget = { signal: AbortSignal.any([call.signal, AbortSignal.timeout(ENVIRONMENT_TIMEOUT_MS)]), timeoutMs: ENVIRONMENT_TIMEOUT_MS };
    const userAgent = await withOperationDeadline(budget, 'user agent', () => page.evaluateIsolated<string>(page.mainFrame, 'navigator.userAgent')).catch(() => undefined);
    return typeof userAgent === 'string' ? { ...facts, 'user agent': userAgent } : facts;
  }

  bindStep(step: EngineStepFactory): void {
    this.step ??= step;
  }

  extend(step: EngineStepFactory): WebExtension {
    const resolveUrl = urlResolver(this.worker.app);
    const { members, metadata } = createChromiumBrowser(this, step, resolveUrl);
    Object.defineProperty(members, WEB_SURFACE, { value: this });
    return {
      context: members,
      metadata,
      app: { get baseUrl() { return resolveUrl('').replace(/\/$/, ''); } },
      ...chromiumScreenHooks(this, resolveUrl),
    };
  }

  get closed(): AbortSignal {
    return this.lifetime.signal;
  }

  requirePageSession(): Session {
    return this.target(undefined).page.session;
  }

  requireTargetId(): string {
    return this.target(undefined).page.targetId;
  }

  requireBrowserSession(): Session {
    return this.current().browser.connection.root;
  }

  requireContextId(): string {
    return this.current().contextId;
  }

  browserIdentity(): { name: BrowserName; version: string } {
    const { browser, version } = this.current().browser;
    return { name: browser, version };
  }

  projectPath(file: string): string {
    return path.resolve(this.worker.projectRoot, file);
  }

  private unservedDownloads(): string | undefined {
    const provider = this.settings.provider;
    if (provider === undefined || provider.downloads !== undefined) return undefined;
    return `browser provider "${provider.name}" serves no downloads, so a browser on another machine keeps the file on its own disk (BrowserProvider.downloads)`;
  }

  async addInitScript(source: string): Promise<void> {
    this.throwIfAnyCrashed();
    this.documentSetup.push(source);
    await this.everyPage((page) => page.addInitScript(source));
  }

  async clock(call: ClockCall, signal?: AbortSignal): Promise<void> {
    this.throwIfAnyCrashed();
    this.clockUsed = true;
    const sample = this.livePages()[0];
    const at = sample === undefined
      ? Date.now()
      : await sample.evaluateIsolated<number>(sample.mainFrame, 'Date.now()').catch(() => Date.now());
    if (signal?.aborted) throw callAborted(signal, 'clock');
    this.clockState.apply(call);
    this.documentSetup.push(clockScript([call], at));
    await this.everyPage((page) => page.applyClock(call, at));
  }

  async clockNow(): Promise<number | undefined> {
    const times = await Promise.all(this.livePages().map((page) => page.clockNow().catch(() => undefined)));
    const read = times.filter((time) => typeof time === 'number');
    return read.length === 0 ? this.clockState.now() : Math.max(...read);
  }

  private async replayRoutes(network: CdpNetworkManager): Promise<void> {
    for (const route of Array.from(this.routes)) await network.addRoute(route.pattern, route.handler, { ...unboundCall(), timeoutMs: route.timeoutMs }, route.limit);
  }

  route(pattern: StoredRoute['pattern'], handler: StoredRoute['handler'], call: EngineCall, times?: number): Promise<void> {
    return this.routeOps.run(async () => {
      const binding = this.current();
      this.throwIfAnyCrashed();
      const stored: StoredRoute = {
        pattern,
        handler,
        timeoutMs: call.timeoutMs,
        ...(times === undefined ? {} : { limit: new RouteLimit(times, () => this.detachRoute(stored)) }),
      };
      this.routes.push(stored);
      try {
        await binding.network.addRoute(pattern, handler, call, stored.limit);
      } catch (cause) {
        const index = this.routes.indexOf(stored);
        if (index !== -1) this.routes.splice(index, 1);
        throw cause;
      }
    }, call.signal);
  }

  private detachRoute(stored: StoredRoute): void {
    const { limit } = stored;
    const index = this.routes.indexOf(stored);
    if (index !== -1) this.routes.splice(index, 1);
    if (limit === undefined) return;
    void this.routeOps.run(async () => {
      await this.binding?.network.dropRoute(limit);
    }).catch(() => undefined);
  }

  unroute(pattern: StoredRoute['pattern'], signal?: AbortSignal): Promise<void> {
    return this.routeOps.run(async () => {
      const binding = this.current();
      this.throwIfAnyCrashed();
      await binding.network.removeRoutes(pattern);
      const removed = toRoutePattern('context.unroute', pattern);
      for (let index = this.routes.length - 1; index >= 0; index -= 1) {
        if (routePatternsEqual(toRoutePattern('context.unroute', this.routes[index]!.pattern), removed)) this.routes.splice(index, 1);
      }
    }, signal);
  }

  unrouteAll(signal?: AbortSignal): Promise<void> {
    return this.routeOps.run(async () => {
      const binding = this.current();
      this.throwIfAnyCrashed();
      await binding.network.clearRoutes();
      this.routes.length = 0;
    }, signal);
  }

  network(): CdpNetworkManager {
    return this.current().network;
  }

  downloads(): CdpDownloadManager {
    return this.current().downloads;
  }

  cookieJar(): { readonly root: Session; readonly page: Session | undefined; readonly browserContextId: string | undefined } {
    const binding = this.current();
    return { root: binding.browser.connection.root, page: this.tabs.open.find((tab) => !tab.page.isClosed())?.page.session, browserContextId: binding.commandContextId };
  }

  private async prepareViewport(page: CdpPage): Promise<void> {
    const size = this.pendingViewports.get(page);
    if (size === undefined) return;
    await page.setViewport(size, this.settings.deviceScaleFactor);
    if (this.pendingViewports.get(page) === size) this.pendingViewports.delete(page);
  }

  async setViewport(size: { readonly width: number; readonly height: number }): Promise<void> {
    if (typeof size !== 'object' || size === null) throw new TestError('INVALID_ARGUMENT', 'context.setViewport takes { width, height }');
    const { width, height } = size;
    if (![width, height].every((side) => Number.isInteger(side) && side >= 0)) {
      throw new TestError('INVALID_ARGUMENT', `context.setViewport needs whole, non-negative pixels, got ${width}x${height}`);
    }
    const next = { width, height };
    const request = ++this.viewportRequests;
    const shown = this.shownTab()?.page;
    if (shown !== undefined) await shown.setViewport(next, this.settings.deviceScaleFactor);
    if (request < this.viewportSaved) return;
    this.viewportSaved = request;
    if (shown !== undefined) this.pendingViewports.delete(shown);
    this.viewport = next;
    for (const page of this.livePages()) if (page !== shown) this.pendingViewports.set(page, next);
    const current = this.shownTab()?.page;
    if (current !== undefined && current !== shown) await this.prepareViewport(current);
  }

  async emulateMedia(media: WebMedia): Promise<void> {
    this.throwIfAnyCrashed();
    this.media = { ...this.media, ...media };
    const merged = this.media;
    await this.everyPage((page) => page.emulateMedia(merged));
  }

  async setOffline(offline: boolean): Promise<void> {
    this.throwIfAnyCrashed();
    this.offline = offline;
    await this.current().network.setOffline(offline);
  }

  private async everyPage(change: (page: CdpPage) => Promise<void>): Promise<void> {
    await Promise.all(this.livePages().map(async (page) => {
      try {
        await change(page);
      } catch (cause) {
        if (!page.isClosed()) throw cause;
      }
    }));
  }

  private throwIfAnyCrashed(): void {
    for (const page of this.livePages()) page.throwIfCrashed();
  }

  private livePages(): CdpPage[] {
    return [...(this.binding?.pages.values() ?? [])].filter((page) => !page.isClosed());
  }

  navigate(options: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const run = (current: EngineCall) => this.navigateTab(options, current);
    return operation.screenId === undefined || operation.screenId === FIRST_SCREEN ? this.mutate(operation, 'navigation', run) : run(operation);
  }

  private async navigateTab({ url, options }: EngineNavigateOptions, operation: EngineCall): Promise<void> {
    const waitUntil = navigationEvent(options);
    const settleScripts = options === undefined || (typeof options === 'object' && options !== null && !('waitUntil' in options));
    const resolved = urlResolver(this.worker.app)(url);
    await this.acted(operation, this.guard(
      operation,
      'navigation',
      async (current) => {
        if (current.screenId === undefined || current.screenId === FIRST_SCREEN) await this.reopenLocalContext(current.signal);
        await this.navigating(current, (page, checkRouteAbort) => page.navigate(resolved, { waitUntil, settleScripts, timeoutMs: current.timeoutMs, signal: current.signal, checkRouteAbort, appUnreachable: !this.offline }), { openPage: true, settleScripts });
      },
      translateCdpError,
      'full',
    ));
  }

  back(operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(
      operation,
      'navigation',
      (current) => this.navigating(current, (page) => page.back({ waitUntil: 'load', timeoutMs: current.timeoutMs, signal: current.signal })),
      translateCdpError,
      'full',
    ));
  }

  async navigating(
    operation: EngineCall,
    work: (page: CdpPage, checkRouteAbort: () => string | undefined) => Promise<unknown>,
    options: OpenPage & { readonly settleScripts?: boolean } = {},
  ): Promise<void> {
    const watch: NavigationWatch = {};
    let uncommitted: ChromiumTab | undefined;
    let committed = (): boolean => false;
    const retire = (): void => {
      if (uncommitted === undefined || committed() || !this.tabs.has(uncommitted)) return;
      void this.forget(uncommitted).catch(() => undefined);
    };
    operation.signal.addEventListener('abort', retire, { once: true });
    const binding = this.current();
    const offAbort = binding.network.onRouteAbort((url, _requestId, frameId, resourceType) => {
      if (frameId === watch.targetId && resourceType === 'Document') watch.url ??= url;
    });
    const run = async ({ page, tab }: ChromiumTabTarget): Promise<void> => {
      watch.targetId = page.targetId;
      const before = page.generation;
      committed = () => page.generation !== before && !page.showsErrorPage();
      if (options.openPage === true && tab.needsNavigation) uncommitted = tab;
      const off = options.settleScripts ? page.session.on('Page.domContentEventFired', () => {
        if (page.generation !== before) this.navigations.delete(watch);
      }) : undefined;
      try {
        await work(page, () => watch.url);
      } finally {
        off?.();
        if (uncommitted !== undefined && this.tabs.has(uncommitted) && committed()) {
          uncommitted.needsNavigation = false;
          uncommitted = undefined;
        }
      }
      if (uncommitted !== undefined) {
        operation.signal.throwIfAborted();
        uncommitted.needsNavigation = false;
        uncommitted = undefined;
      }
    };
    this.navigations.add(watch);
    try {
      await (options.openPage === true ? this.targetOf(operation, options).then(run) : this.onTab(operation, run));
    } catch (cause) {
      if (cause instanceof EngineError || isE2EError(cause)) throw cause;
      if (isDisconnectedError(cause)) throw cause;
      if (watch.url !== undefined && (!(cause instanceof NavigationError) || cause.errorText !== 'net::ERR_ABORTED')) {
        throw new TestError('ACTION_FAILED', `navigation failed: a route aborted the request for ${watch.url}: ${(cause as Error).message}`, { cause });
      }
      if (this.offline && this.binding?.browser.isConnected() === true) {
        throw new TestError('ACTION_FAILED', `navigation failed: the browser is offline (context.setNetwork('offline')): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
      if (cause instanceof NavigationError) {
        throw new TestError('ACTION_FAILED', `navigation failed: ${cause.message}`, { cause });
      }
      throw cause;
    } finally {
      this.navigations.delete(watch);
      offAbort();
      if (uncommitted !== undefined) {
        const tab = uncommitted;
        await tab.page.close().catch(() => undefined);
        await this.waitClosed(tab.page).catch(() => undefined);
      }
      operation.signal.removeEventListener('abort', retire);
    }
  }

  private navigates(targetId: string): boolean {
    for (const watch of this.navigations) if (watch.targetId === targetId) return true;
    return false;
  }

  async acted<T>(operation: EngineCall, work: Promise<T>): Promise<T> {
    const result = await work;
    if (this.traced) await this.traceScreen(operation);
    return result;
  }

  private async traceScreen(operation: EngineCall): Promise<void> {
    if (operation.signal.aborted) return;
    try {
      const { page, refs } = this.target(operation.screenId);
      const budget = { signal: operation.signal, timeoutMs: TRACE_SCREEN_TIMEOUT_MS };
      const snapshot = await withOperationDeadline(budget, 'trace screen', (remaining) =>
        observePage(page, new CdpRefRegistry(refs.ids), this.readSettings(), undefined, { ...operation, ...remaining() }));
      this.emit({ type: 'snapshot', snapshot });
    } catch {
    }
  }

  mutate(call: EngineCall, label: string, work: (current: EngineCall) => Promise<void>): Promise<void> {
    return withConnectionBudget(call, label, (remaining) => this.lifecycle.run(() => work({ ...call, ...remaining() }), remaining().signal));
  }

  openApp(options: AppOpenOptions | undefined, call: EngineCall): Promise<void> {
    return this.mutate(call, 'app.open', async (current) => {
      rejectUnknownOptions('app.open', options, ['restart']);
      const deadline = new Deadline(current.timeoutMs);
      const first = await this.guard(current, 'app.open', async () => this.tabs.open.find((tab) => this.tabs.isFirst(tab) && this.isOpen(tab)));
      if (!options?.restart && first !== undefined && !first.needsNavigation) {
        if (first !== this.shownTab()) await this.guard(current, 'tab', (focus) => this.showTab(first, focus.signal));
        return;
      }
      const url = this.baseUrl;
      if (options?.restart) await this.guard(current, 'close', () => this.closeAllTabs(), translateCdpError, 'mutation');
      else if (first?.needsNavigation) await this.guard(current, 'tab', () => this.closeTab(first));
      await this.navigateTab({ url }, { ...current, screenId: FIRST_SCREEN, timeoutMs: deadline.remaining() });
    });
  }

  closeApp(operation: EngineCall): Promise<void> {
    return this.mutate(operation, 'close', (current) => this.guard(current, 'close', () => this.closeAllTabs(), translateCdpError, 'mutation'));
  }

  reset(operation: EngineCall): Promise<void> {
    if (this.persistent) return Promise.reject(persistentContextLimit(this.settings));
    return this.mutate(operation, 'state reset', (current) => this.replaceStorage(undefined, current));
  }

  private replaceStorage(state: StorageSnapshot | undefined, operation: EngineCall): Promise<void> {
    return this.guard(operation, 'state replacement', async ({ signal }) => {
      await this.reopenLocalContext(signal);
      const previous = this.current();
      let next = state === undefined ? undefined : await this.openContext(previous.browser, state, signal);
      try {
        await this.routeOps.run(async () => {
          if (signal.aborted) throw callAborted(signal, 'state replacement');
          if (next === undefined) {
            await this.video.pageClosing();
            this.tabs.dropAll();
            this.shown = undefined;
            this.invalidate();
            this.binding = undefined;
            await this.release(previous).catch(() => undefined);
            next = await this.openContext(previous.browser, undefined, signal);
            await this.replayRoutes(next.network);
            if (signal.aborted) throw callAborted(signal, 'state replacement');
          } else {
            await this.replayRoutes(next.network);
            if (signal.aborted) throw callAborted(signal, 'state replacement');
            await this.video.pageClosing();
            this.tabs.dropAll();
            this.shown = undefined;
          }
          this.accept(next);
          this.firstPage = true;
          this.invalidate();
        });
      } catch (cause) {
        if (next !== undefined) await this.release(next).catch(() => undefined);
        if (state === undefined && this.binding === undefined) this.failure = cause instanceof Error ? cause : new Error(String(cause));
        throw cause;
      }
      if (state !== undefined) await this.release(previous).catch(() => undefined);
    }, translateCdpError, 'mutation');
  }

  private storageMembers(): EngineStorage {
    return {
      get: (call) => this.guard(call, 'storage read', async ({ signal }) => {
        const binding = this.current();
        this.throwIfAnyCrashed();
        const sessions = [...binding.pages.values()].filter((page) => !page.isClosed()).flatMap((page) => page.allSessions());
        const { connection } = binding.browser;
        const state = await exportStorageState(connection, binding.commandContextId, sessions, binding.origins, TargetRouter.of(connection), signal);
        return { data: serializeStorageState(state) };
      }),
      set: (storage, call) => this.mutate(call, 'storage write', async (current) => {
        const state = parseStorageState(await storage.data.text(), { allowOpfs: false });
        await this.replaceStorage(state, current);
      }),
    };
  }

  private readSettings(): ReadSettings {
    const deviceScaleFactor = this.viewport === null ? undefined : (this.settings.deviceScaleFactor ?? 1);
    return {
      testIdAttribute: this.testIdAttribute,
      site: this.worker.app.site,
      base64Transfer: true,
      ...(deviceScaleFactor === undefined ? {} : { deviceScaleFactor }),
    };
  }

  resize(size: ViewportSize, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.guard(operation, 'resize', async (current) => {
      await this.setViewport(size);
      if (current.signal.aborted) throw callAborted(current.signal, 'resize');
      if (operation.screenId !== undefined) await this.targetOf(current);
    }));
  }

  measureViewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection> {
    return this.guard(operation, 'measure viewport intersection', (current) =>
      this.readingTab(current, (tab) => measureCdpViewportIntersection(tab.page, ref, tab.refs, current)), translateCdpError, 'full');
  }

  locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    return this.guard(operation, 'locate', (current) => this.readingTab(current, async (tab) => {
      const located = await locate(tab.page, expression, {
        registry: tab.refs, settings: this.readSettings(), deadline: Date.now() + current.timeoutMs, signal: current.signal,
      });
      tab.check();
      return located.nodes;
    }), translateReadError, 'full');
  }

  private readingTab<T>(operation: EngineCall, read: (tab: ChromiumTabTarget) => Promise<T>): Promise<T> {
    return this.onTab(operation, async (tab) => {
      try {
        return await read(tab);
      } catch (cause) {
        if (tab.closed()) throw new EngineError('NODE_STALE', 'the tab closed while it was read', { retryable: true, cause });
        throw cause;
      }
    });
  }

  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.input(operation, action.kind, async (tab, current) => {
      if ((action.kind === 'swipe' || action.kind === 'scrollTo') && ref.id === 'root') tab.requireObservation();
      const uploads = this.binding?.uploads;
      try {
        await performOnNode(tab.page, tab.refs, ref, action, current, {
          remote: this.worker.remote,
          touchscreen: this.worker.settings.touchscreen,
          ...(uploads === undefined ? {} : { stageUpload: (paths) => uploads.stage(paths) }),
        });
      } catch (cause) {
        if (action.kind === 'check' || action.kind === 'uncheck') throw cause;
        if (cause instanceof EngineError && cause.code === 'ACTION_MAY_HAVE_COMMITTED' && tab.closed()) return;
        throw cause;
      }
    }));
  }

  performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    return this.acted(operation, this.input(operation, `${action.kind} at point`, async (tab, current) => {
      tab.requireObservation();
      try {
        await performAtPoint(tab.page, point, action, current, this.worker.settings.touchscreen);
      } catch (cause) {
        if (cause instanceof EngineError && cause.code === 'ACTION_MAY_HAVE_COMMITTED' && tab.closed()) return;
        throw cause;
      }
    }));
  }

  private screenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    return this.guard(operation, 'screenshot', (current) => this.onTab(current, async (target) => {
      const { page } = target;
      const check = target.checkpoint(current.signal, 'screenshot');
      const deadline = new Deadline(current.timeoutMs);
      for (;;) {
        check();
        if (deadline.expired()) throw new EngineError('OPERATION_TIMEOUT', 'screenshot timed out while the page navigated', { retryable: false });
        await page.waitForFrameWorlds(deadline.remaining(), current.signal);
        check();
        const generation = page.generation;
        try {
          const loader = page.frame(page.mainFrame)?.loaderId;
          if (!loader || this.painted.get(page.session) !== loader) {
            await page.evaluateIsolated(page.mainFrame, waitForPaint);
            check();
            if (page.generation !== generation) continue;
          }
          const image = await captureScreenshot(page, options, { ...current, timeoutMs: deadline.remaining() });
          check();
          if (generation === page.generation) return image;
        } catch (cause) {
          if (!isNavigationRaceError(cause) && !(cause instanceof EngineError && cause.code === 'NODE_STALE')) throw cause;
        }
        await page.waitForFrameWorlds(deadline.remaining(), current.signal);
        if (page.generation !== generation) await page.waitForLoadState('domcontentloaded', deadline.remaining(), current.signal);
      }
    }));
  }

  observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    return this.guard(operation, 'observe', (current) => this.readingTab(current, (tab) => tab.observeInTurn(current, async (turn) => {
      const snapshot = await observePage(tab.page, tab.refs, this.readSettings(), options, turn);
      if (turn.signal.aborted) throw callAborted(turn.signal, 'observe');
      tab.observed();
      return this.withScreens(snapshot, tab.tab);
    })));
  }

  private withScreens(snapshot: EngineSnapshot, observed: ChromiumTab): EngineSnapshot {
    const open = this.tabs.open.filter((tab) => this.isOpen(tab));
    const active = open.indexOf(observed);
    return open.length >= 2 && active >= 0 ? { ...snapshot, screens: { count: open.length, active } } : snapshot;
  }

  private async collectVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    try {
      return await withConnectionBudget(operation, 'video', async (remaining) => {
        await this.tabWork;
        return this.video.stop(remaining().signal);
      });
    } catch (cause) {
      throw translateCdpError(cause, 'video');
    }
  }
}
