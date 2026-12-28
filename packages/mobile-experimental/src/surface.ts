import {
  EngineError,
  raceAbort,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineLaunchOptions,
  type EngineObserveOptions,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type EngineStorageData,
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
import type { MobileAppDeclaration } from './app.ts';
import { isApksimId, type MobileResource, type SlotBinding } from './bindings.ts';
import { closeDevice, OPEN_DEVICE_MS, openDevice, type DeviceAccess } from './connection.ts';
import type { OpenMobileDriver } from './driver.ts';
import { cancelled, isAppNotOpen, isUnreadableScreen, message, runCommand } from './errors.ts';
import { keyboardShownIn } from './keyboard.ts';
import { requireLocale } from './locale.ts';
import { resolveExpression } from './locate.ts';
import { ROOT_ID, screenRoot, screenTitle, withEmptyState } from './nodes.ts';
import type { MobileOptions } from './options.ts';
import { bindNode, readScreen, type Capture, type NodeBinding, type Screen, wasOn } from './screen.ts';
import { createLocalStorageBackend, type StateCommandRunner } from './state/index.ts';
import { isValidAppId, MobileStateLifecycle, receiptDirectory, type StorageBackend } from './state/lifecycle.ts';
import { invalidState, screenLocation, shownViewport, sleep, unsupported, type InputBudget, type Operation } from './support.ts';
import { SurfaceActions } from './surface-actions.ts';
import { SurfaceApps, type InstalledApp } from './surface-apps.ts';
import { DriverLink, tellHarness, type Run } from './surface-link.ts';
import { ScreenRest } from './surface-rest.ts';
import { rejectPartialScreenshot, SurfaceScreenshots } from './surface-screenshots.ts';
import { surfaceSettings, type SurfaceSettings } from './surface-settings.ts';
import { AttemptVideos, VideoRecorder } from './video.ts';

export type { AppLaunchOptions, InstallAppOptions, InstalledApp } from './surface-apps.ts';

const PUSH_POLL_MS = 30;

const MAX_LOCATED_REFS = 2048;

const KEYBOARD_SETTLE_BACKOFF_MS = [0, 250, 500, 1_000] as const;

const RESTORE_MS = 30_000;

interface OpenHandle {
  readonly traced: boolean;
  readonly onEvent: ((event: EngineEvent) => void) | undefined;
  readonly onTiming: EngineLaunchOptions['onTiming'];
  readonly videos: AttemptVideos;
}

function untilAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return raceAbort(promise, signal, 'cleanup').then(() => undefined, () => undefined);
}

interface BoundDevice {
  readonly session: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

interface SurfaceStart {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly resource: MobileResource;
  readonly signal: AbortSignal;
}

export class NativeMobileSurface {
  readonly options: MobileOptions;
  private readonly link = new DriverLink(() => this.handle?.onTiming);
  private readonly rest: ScreenRest;
  private readonly apps: SurfaceApps;
  private readonly actions: SurfaceActions;
  private readonly screenshots: SurfaceScreenshots;
  private handle: OpenHandle | undefined;
  private device: SlotBinding | undefined;
  private generation = new Map<string, NodeBinding>();
  private readonly located = new Map<string, NodeBinding>();
  private idCounter = 0;
  private bound: BoundDevice | undefined;
  private localeToRestore: { readonly locale: string | null } | undefined;
  private readonly localeChanges = new Set<Promise<unknown>>();
  private readonly videos = new VideoRecorder({
    start: (file, operation) => this.command('start video recording', (driver, call) => driver.startVideo({ path: file, showTouches: this.settings.showTouches }, call), operation),
    stop: (operation) => this.command('stop video recording', (driver, call) => driver.stopVideo(call), operation),
  });
  private readonly stateLifecycle = new MobileStateLifecycle(
    (pending) => this.link.track(pending),
    (signal) => this.link.settleInflight(signal),
    (signal, label, run) => this.apps.lifecycle(signal, () => run(this.requireStateAppId(label))),
    (closedApp) => this.apps.noteStopped(closedApp),
  );

  constructor(
    private readonly access: DeviceAccess,
    private readonly settings: SurfaceSettings = surfaceSettings(access.options),
    private readonly stateRunner?: StateCommandRunner,
  ) {
    this.options = access.options;
    const { options, link } = this;
    const read = (operation: Operation, input: InputBudget): Promise<Screen> => this.readScreen(operation, input);
    this.rest = new ScreenRest(options.platform, settings, link, read);
    const host = { options, settings, link, rest: this.rest, readScreen: read, checkKeyboard: (operation: Operation, input: InputBudget) => this.checkKeyboard(operation, input) };
    this.apps = new SurfaceApps({
      options,
      link,
      rest: this.rest,
      readInteractive: (operation, input) => this.snapshot(operation.signal, true, input),
      screenReplaced: () => this.screenReplaced(),
    });
    this.actions = new SurfaceActions(host, (ref) => this.resolveRef(ref));
    this.screenshots = new SurfaceScreenshots(options, link);
  }

  get supportsStorage(): boolean {
    return this.stateLifecycle.hasBackend;
  }

  get pinnedApp(): string | undefined {
    return this.apps.pinnedApp;
  }

  get appPath(): string | undefined {
    return this.apps.declared.appPath;
  }

  get linkBase(): string | undefined {
    return this.apps.declared.linkBase;
  }

  get boundDevice(): BoundDevice {
    if (this.bound === undefined) throw invalidState('the mobile engine is not started');
    return this.bound;
  }

  get drives(): readonly string[] {
    return [this.device?.deviceId, this.bound?.deviceId].filter((id) => id !== undefined);
  }

  requireDriver(): OpenMobileDriver {
    return this.link.requireDriver();
  }

  command<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    return this.link.command(label, run, operation);
  }

  screenCommand<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    return this.rest.changing(() => this.command(label, run, operation));
  }

  pressOnDevice(label: string, run: Run<null>, operation: Operation): Promise<null> {
    const budget = this.inputBudget(label, operation);
    return this.rest.changing(() => this.link.input(label, operation, (driver) => budget.send((call) => run(driver, call))));
  }

  inputBudget(label: string, operation: Operation): InputBudget {
    return this.rest.inputBudget(label, operation);
  }

  whenSettled(done: () => void): void {
    this.link.whenSettled(done);
  }

  async start({ app, projectRoot, resource, signal }: SurfaceStart): Promise<void> {
    const { binding, session } = resource;
    const { platform } = this.options;
    this.apps.projectRoot = projectRoot;
    this.apps.declared = app;
    this.device = binding;
    this.link.where = `session ${session} on ${binding.device}`;
    const driver = await openDevice(this.access, binding.deviceId, { signal, timeoutMs: OPEN_DEVICE_MS });
    this.link.driver = driver;
    const { id, name } = driver.session.device;
    this.stateLifecycle.attach(this.storageBackend(driver), {
      slot: { directory: resource.receiptDir ?? receiptDirectory(), device: `${platform}:${id}` },
    });
    await this.stateLifecycle.drainAndScrub({ signal });
    this.bound = { session, deviceId: id, deviceName: name };
  }

  private storageBackend(driver: OpenMobileDriver): StorageBackend | undefined {
    const { platform } = this.options;
    const { id, kind } = driver.session.device;
    const host = this.stateRunner?.hostPlatform ?? process.platform;
    if (isApksimId(id) || (platform === 'ios' && (host !== 'darwin' || kind === 'device'))) return undefined;
    return createLocalStorageBackend({
      platform,
      deviceId: id,
      deviceKind: kind,
      hasAppPath: this.appPath !== undefined,
      onAppStopped: (appId) => this.apps.forget(appId, true),
      env: process.env,
      runner: this.stateRunner,
    });
  }

  async open(options: EngineLaunchOptions): Promise<void> {
    if (this.handle !== undefined) throw invalidState('a handle is already open on this mobile session');
    const { signal } = options;
    await this.link.settleInflight(signal);
    await this.restoreLocale(signal);
    if (this.link.driver === undefined || (this.videos.active && !(await this.videos.settle({ signal, timeoutMs: RESTORE_MS })))) {
      await this.reopen(signal);
    }
    await this.stateLifecycle.drainAndScrub(options);
    this.handle = {
      traced: options.traced === true,
      onEvent: options.onEvent,
      onTiming: options.onTiming,
      videos: new AttemptVideos(),
    };
    this.apps.openHandle();
    this.forgetNodes();
  }

  private async reopen(signal: AbortSignal): Promise<void> {
    const { driver } = this.link;
    if (driver !== undefined) await closeDevice(driver).catch(() => undefined);
    this.link.driver = undefined;
    this.videos.forget();
    this.link.driver = await openDevice(this.access, this.boundDevice.deviceId, { signal, timeoutMs: OPEN_DEVICE_MS });
    this.screenReplaced();
  }

  private screenReplaced(): void {
    this.rest.markAction(undefined);
    this.forgetNodes();
  }

  private forgetNodes(): void {
    this.generation = new Map();
    this.located.clear();
    this.rest.forgetUnchanged();
  }

  async close(options: Pick<EngineDisposeOptions, 'signal' | 'timeoutMs'>): Promise<void> {
    const { signal } = options;
    const videos = this.handle?.videos;
    this.handle = undefined;
    this.apps.closeHandle();
    this.forgetNodes();
    if (this.videos.active) {
      await this.link.settleInflight(signal).catch(() => undefined);
      await this.videos.settle({ signal, timeoutMs: options.timeoutMs ?? RESTORE_MS });
    }
    if (videos !== undefined) await untilAborted(videos.discard(), signal);
    let localeFailure: { readonly cause: unknown } | undefined;
    try {
      await this.restoreLocale(signal);
    } catch (cause) {
      localeFailure = { cause };
    }
    await this.stateLifecycle.drainAndScrub(options);
    if (localeFailure !== undefined) throw localeFailure.cause;
  }

  async setLocale(locale: unknown, operation: Operation): Promise<void> {
    const tag = requireLocale(locale);
    await this.screenCommand('context.setLocale', (driver, call) => {
      const change = driver.setLocale(tag, call).then((result) => {
        if (result.ok) this.localeToRestore ??= { locale: result.value.previous };
        return result;
      });
      this.localeChanges.add(change);
      const settled = (): void => {
        this.localeChanges.delete(change);
      };
      change.then(settled, settled);
      return change;
    }, operation);
  }

  private async restoreLocale(signal: AbortSignal): Promise<void> {
    if (this.localeChanges.size > 0) {
      await raceAbort(Promise.allSettled(this.localeChanges), signal, 'settling a device locale change');
    }
    const restore = this.localeToRestore;
    if (restore === undefined || this.link.driver === undefined) return;
    await this.command('restore the device locale', (driver, call) => driver.setLocale(restore.locale, call), { signal, timeoutMs: RESTORE_MS });
    if (this.localeToRestore === restore) this.localeToRestore = undefined;
  }

  info(): Readonly<Record<string, string>> {
    const device = this.bound?.deviceName ?? this.device?.device;
    return { platform: this.options.platform, ...(device === undefined ? {} : { device }) };
  }

  private openHandle(what: string): OpenHandle {
    if (this.handle === undefined) throw invalidState(`${what} outside an open handle`);
    return this.handle;
  }

  async startVideo(operation: EngineCall): Promise<void> {
    await this.videos.start(this.openHandle('startVideo').videos, operation);
  }

  async stopVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    this.openHandle('stopVideo');
    return this.videos.stop(operation);
  }

  async dispose({ signal, timeoutMs }: EngineDisposeOptions): Promise<void> {
    const videos = this.handle?.videos;
    this.handle = undefined;
    this.apps.closeHandle();
    const within = (ms: number): AbortSignal => (timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(ms)]));
    const whole = within(timeoutMs ?? RESTORE_MS);
    const half = timeoutMs === undefined ? RESTORE_MS : Math.max(0, Math.floor(timeoutMs / 2));
    const failures: unknown[] = [];
    const attempt = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (cause) {
        failures.push(cause);
      }
    };
    const { driver } = this.link;
    if (this.localeToRestore !== undefined || this.localeChanges.size > 0) await attempt(() => this.restoreLocale(within(half)));
    if (this.bound !== undefined && this.stateLifecycle.needsCleanup) await attempt(() => this.stateLifecycle.drainAndScrub({ signal, timeoutMs }));
    if (driver !== undefined && this.videos.active) await this.videos.settle({ signal: within(half), timeoutMs: half });
    this.link.driver = undefined;
    this.bound = undefined;
    this.device = undefined;
    this.stateLifecycle.detach();
    this.forgetNodes();
    this.apps.forgetDevice();
    this.localeToRestore = undefined;
    const closed = driver === undefined ? undefined : closeDevice(driver).catch(() => undefined).then(() => this.videos.forget());
    await untilAborted(Promise.all([videos?.discard(), closed]), whole);
    if (failures.length > 0) throw failures[0];
  }

  openApp(...args: Parameters<SurfaceApps['openApp']>): Promise<void> {
    return this.apps.openApp(...args);
  }

  openRequestedApp(...args: Parameters<SurfaceApps['openRequestedApp']>): Promise<void> {
    return this.apps.openRequestedApp(...args);
  }

  navigate(...args: Parameters<SurfaceApps['navigate']>): Promise<void> {
    return this.apps.navigate(...args);
  }

  closeApp(operation: Operation): Promise<void> {
    return this.apps.closeApp(operation);
  }

  installApp(...args: Parameters<SurfaceApps['installApp']>): Promise<InstalledApp> {
    return this.apps.installApp(...args);
  }

  uninstallApp(app: string | undefined, operation: Operation): Promise<boolean> {
    return this.apps.uninstallApp(app, operation);
  }

  isAppInstalled(app: string | undefined, operation: Operation): Promise<boolean> {
    return this.apps.isAppInstalled(app, operation);
  }

  setPermission(...args: Parameters<SurfaceApps['setPermission']>): Promise<void> {
    return this.apps.setPermission(...args);
  }

  reset(operation: Operation): Promise<void> {
    return this.apps.reset(operation);
  }

  private async snapshot(signal: AbortSignal, interactiveOnly: boolean, budget: InputBudget, forScreenshot = false): Promise<Capture> {
    const { rest } = this;
    const sameHandle = this.apps.sameHandle();
    if (signal.aborted) throw cancelled('snapshot cancelled');
    const startedAt = Date.now();
    const { action } = rest;
    const raw = await this.link.timed('snapshot', runCommand('snapshot', () => budget.read((call) => this.requireDriver().snapshot({ interactiveOnly, ...(forScreenshot ? { forScreenshot } : {}) }, call)), signal, this.link.where));
    sameHandle();
    if (!(raw.viewport.width > 0) || !(raw.viewport.height > 0)) {
      throw new EngineError('ENGINE_FAILURE', 'the device reported no screen size, so nothing on it can be placed', { retryable: false });
    }
    this.apps.noteForeground(raw);
    const readsFocus = this.options.platform === 'ios' && !interactiveOnly;
    return {
      raw,
      startedAt,
      durationMs: Date.now() - startedAt,
      action,
      ...(readsFocus ? { focusRead: rest.focusRead(startedAt, action) } : {}),
    };
  }

  private async readScreen(operation: Operation, input: InputBudget, interactiveOnly = false, forScreenshot = false): Promise<Screen> {
    return this.project(await this.snapshot(operation.signal, interactiveOnly, input, forScreenshot));
  }

  private async checkKeyboard(operation: Operation, input: InputBudget): Promise<Screen> {
    const screen = this.project(await this.snapshot(operation.signal, false, input), true);
    this.rest.forgetUnchanged();
    return screen;
  }

  private project(capture: Capture, keyboardCheck = false): Screen {
    const screen = readScreen(capture, () => {
      this.idCounter += 1;
      return `n${this.idCounter}`;
    });
    this.rest.noteScreen(screen, keyboardCheck);
    return screen;
  }

  async viewport(operation: EngineCall, budget: InputBudget): Promise<ViewportSize> {
    return shownViewport((await this.readScreen(operation, budget, this.settings.interactiveSnapshots)).viewport, this.options.platform);
  }

  private describeScreen(screen: Screen): EngineSnapshot {
    const viewport = shownViewport(screen.viewport, this.options.platform);
    const location = screenLocation(this.apps.location(screen.capture.raw), screenTitle(screen));
    return {
      root: screenRoot(screen.roots, viewport),
      viewport,
      ...(screen.capture.raw.truncated ? { truncated: true } : {}),
      ...(location === undefined ? {} : { location }),
    };
  }

  async observe(operation: EngineCall, options: EngineObserveOptions | undefined, budget: InputBudget): Promise<EngineSnapshot> {
    this.apps.requireApp();
    if (options?.pixels === true && options.fullPage === true) throw unsupported('a device observation captures the screen; there is no page beyond it to capture');
    const read = (): Promise<Screen> => this.readScreen(operation, budget, this.settings.interactiveSnapshots, options?.pixels === true);
    const first = await read();
    const pixels = options?.pixels === true ? await this.screenshots.pixels(first, read, options.comparable === true, operation, budget) : undefined;
    const screen = pixels?.screen ?? first;
    this.generation = new Map(screen.index.map((entry) => [entry.id, bindNode(entry, screen)]));
    const { state } = screen.capture.raw.keyboard;
    return {
      ...this.describeScreen(screen),
      ...(state === 'unknown' ? {} : { keyboardVisible: state === 'visible' }),
      ...(pixels?.pixels === undefined ? {} : { pixels: pixels.pixels }),
      ...(pixels === undefined ? {} : { maskedRegionCount: pixels.masked }),
    };
  }

  async locate(expression: LocatorExpression, operation: EngineCall, budget: InputBudget): Promise<readonly SemanticNode[]> {
    this.apps.requireApp();
    const startedMs = Date.now();
    let screen: Screen;
    try {
      screen = await this.readScreen(operation, budget);
      while (this.isPushedAway(expression, screen, budget)) {
        await sleep(PUSH_POLL_MS, operation.signal);
        screen = await this.readScreen(operation, budget);
      }
    } catch (cause) {
      const arriving = isUnreadableScreen(cause) || (this.apps.isLaunching && isAppNotOpen(cause));
      if (operation.signal.aborted || !arriving || budget.remainingMs() < Date.now() - startedMs) throw cause;
      throw new EngineError('NODE_STALE', message(cause), { retryable: true, cause });
    }
    const { handle } = this;
    const onEvent = handle?.traced === true ? handle.onEvent : undefined;
    if (onEvent !== undefined) tellHarness(() => onEvent({ type: 'snapshot', snapshot: this.describeScreen(screen) }));
    const matches = resolveExpression(expression, screen.index, this.options.platform);
    for (const entry of matches) this.located.set(entry.id, bindNode(entry, screen, expression));
    for (const oldest of this.located.keys()) {
      if (this.located.size <= MAX_LOCATED_REFS) break;
      this.located.delete(oldest);
    }
    return matches.map((entry) => withEmptyState(entry.node));
  }

  private isPushedAway(expression: LocatorExpression, { index, read }: Screen, budget: InputBudget): boolean {
    const before = this.rest.pushedAway(read);
    if (before === undefined || budget.remainingMs() < PUSH_POLL_MS + 2 * read.durationMs) return false;
    return resolveExpression(expression, index, this.options.platform).some((entry) => wasOn(entry, before));
  }

  async viewportIntersection(ref: NodeRef): Promise<ViewportIntersection> {
    this.apps.requireApp();
    const { node: { rect }, viewport } = this.resolveRef(ref);
    if (rect === undefined) throw unsupported(`node ${ref.id} has no bounds on the screen, so whether it is in the viewport is unknown`);
    const width = Math.min(rect.x + rect.width, viewport.width) - Math.max(rect.x, 0);
    const height = Math.min(rect.y + rect.height, viewport.height) - Math.max(rect.y, 0);
    return { intersects: width > 0 && height > 0 };
  }

  private resolveRef(ref: NodeRef): NodeBinding {
    const entry = this.located.get(ref.id) ?? this.generation.get(ref.id);
    if (entry === undefined) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is not part of the newest observation`, { retryable: true });
    }
    return entry;
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.apps.requireApp();
    await (ref.id === ROOT_ID ? this.actions.onScreen(action, operation, input) : this.actions.onNode(ref, action, operation, input));
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.apps.requireApp();
    await this.actions.atPoint(point, action, operation, input);
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall, input: InputBudget): Promise<void> {
    this.apps.requireApp();
    await this.actions.typeText(text, options, operation, input);
  }

  async pressFocusedKey(key: string, operation: EngineCall, input: InputBudget): Promise<void> {
    this.apps.requireApp();
    await this.actions.pressFocusedKey(key, operation, input);
  }

  async dismissKeyboard(operation: EngineCall, input: InputBudget): Promise<void> {
    this.apps.requireApp();
    await this.actions.dismissKeyboard(operation, input);
  }

  async back(operation: EngineCall, input: InputBudget): Promise<void> {
    this.apps.requireApp();
    await this.actions.back(operation, input);
  }

  async keyboardShown(operation: EngineCall, input: InputBudget): Promise<boolean> {
    this.apps.requireApp();
    let captureMs = 0;
    for (const backoffMs of KEYBOARD_SETTLE_BACKOFF_MS) {
      if (backoffMs > 0) {
        if (input.remainingMs() <= backoffMs + captureMs) break;
        await sleep(backoffMs, operation.signal);
      }
      const { capture } = await this.checkKeyboard(operation, input);
      captureMs = capture.durationMs;
      const shown = keyboardShownIn(capture.raw);
      if (shown !== undefined) return shown;
    }
    throw new EngineError('ENGINE_FAILURE', 'the device cannot tell whether the keyboard is shown', { retryable: false });
  }

  async captureState(operation: EngineCall): Promise<EngineStorageData> {
    return this.stateLifecycle.capture(operation);
  }

  async restoreState(state: EngineStorageData, operation: EngineCall): Promise<void> {
    await this.stateLifecycle.restore(state, operation);
  }

  private requireStateAppId(label: string): string {
    if (this.bound === undefined) throw invalidState('the mobile engine is not started');
    const app = this.pinnedApp;
    if (app === undefined) {
      throw unsupported(
        `${label} needs \`app.bundleId\` or a build installed with \`app.install()\` on this worker`,
      );
    }
    if (!isValidAppId(app)) {
      throw unsupported(
        `${label} needs a bundle id or Android package name in \`app.bundleId\` (for example, "com.example.app"), not ${JSON.stringify(app)}`,
      );
    }
    return app;
  }

  async screenshot(options: EngineScreenshotOptions, operation: EngineCall, budget: InputBudget): Promise<Blob> {
    this.apps.requireApp();
    rejectPartialScreenshot(options);
    return this.screenshots.image(() => this.readScreen(operation, budget, false, true), operation, budget);
  }
}
