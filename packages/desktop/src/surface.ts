import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ConfigurationError,
  EngineError,
  FIRST_SCREEN,
  OperationQueue,
  resolveExpression,
  TestError,
  type EngineCall,
  type EngineDoctorCheck,
  type EngineDoctorOptions,
  type EngineEvent,
  type EngineObserveOptions,
  type EngineNoticeEvent,
  type EngineLaunchOptions,
  type EngineScreenList,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type ObservationPixels,
  type PointerAction,
  type SelectOption,
  type SemanticNode,
  type SwipeAction,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { abortError, call, DriverFailure, loadNativeDriver, translate, type ActOptions, type DesktopDriver, type DriverCall, type Envelope, type Launched, type MouseMoveOptions, type PointerTarget, type PressOptions, type RawWindow, type Reopened, type RunningCopy } from './driver.ts';
import type { DesktopMouseButton } from './fixtures.ts';
import { toCombo } from './keys.ts';
import { checkAppPath, inheritedEnv, sleep, sweepStateDirectories } from './launch-ownership.ts';
import { launchArgumentList, type DesktopApp } from './app.ts';
import type { WindowsRead } from './launch-report.ts';
import { QUIT, STATUS_ITEMS_UNREAD, windowReadable } from './launch-wait.ts';
import { ancestors, bounded, holds, pressable, sameNode, sameRects, wholeInReadWithItemsOutOfView } from './node-checks.ts';
import { ROOT_ID, projectSnapshot, withStatusItems, type NodeBinding, type ProjectOptions, type ProjectedScreen, type RawSnapshot, type Rect } from './nodes.ts';
import type { DesktopPlatform, ResolvedDesktopOptions } from './options.ts';
import { describeCapture, windowPng } from './png.ts';
import { AppProcess, NOT_SENT, type LaunchTarget } from './app-process.ts';
import { OpenWindows, PointWindows, UNKNOWN_SHEET, UNREADABLE, byPreference, closedWindow, lockedScreen, pointIn, sheetChange, sheetKey, type CallWindow, type WindowListing } from './windows.ts';

const UNMASKED = new Error('the secure fields of the screenshot could not be placed');

const MAX_SNAPSHOT_NODES = '8,000';

const READ_ANSWER_MARGIN_MS = 200;

const MAX_BINDINGS = 4096;

const STATUS_ITEMS = 'status-items';

const NO_WINDOW_CODES = new Set(['APP_NOT_FOUND', 'WINDOW_NOT_FOUND']);

const QUIT_CEILING_MS = 30_000;

interface OpenHandle {
  readonly traced: boolean;
  readonly onEvent?: (event: EngineEvent) => void;
}

export interface SurfaceStartOptions {
  readonly app: DesktopApp;
  readonly projectRoot: string;
  readonly headed: boolean;
  readonly signal: AbortSignal;
  readonly onEvent: (event: EngineNoticeEvent) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function partialRead(what: string, timedOut: boolean): EngineError {
  return new EngineError('NODE_STALE', `the window was read only in part${timedOut ? ', as the read ran out of time' : ''}, so ${what} cannot be told`, { retryable: true, cause: UNREADABLE });
}

function notActionable(text: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}

const FULL_PAGE_REFUSAL = 'a desktop window has no page beyond what it shows, so a full-page screenshot is not supported; take the window';

function unsupported(text: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
}

function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

function withDeadline(operation: EngineCall): EngineCall {
  const deadline = Date.now() + operation.timeoutMs;
  return {
    ...operation,
    get timeoutMs() {
      return Math.max(0, deadline - Date.now());
    },
  };
}

function queryKinds(expression: LocatorExpression, kinds = new Set<string>()): Set<string> {
  switch (expression.kind) {
    case 'query':
      kinds.add(expression.query.kind);
      if (expression.scope !== undefined) queryKinds(expression.scope, kinds);
      break;
    case 'filter':
      queryKinds(expression.source, kinds);
      if (expression.has !== undefined) queryKinds(expression.has, kinds);
      if (expression.hasNot !== undefined) queryKinds(expression.hasNot, kinds);
      break;
    case 'index':
      queryKinds(expression.source, kinds);
      break;
    case 'union':
      queryKinds(expression.left, kinds);
      queryKinds(expression.right, kinds);
      break;
    case 'custom':
      if (expression.source !== undefined) queryKinds(expression.source, kinds);
      if (expression.scope !== undefined) queryKinds(expression.scope, kinds);
      break;
  }
  return kinds;
}

function optionLabel(option: SelectOption): string {
  if (typeof option === 'string') return option;
  if (option.label !== undefined) return option.label;
  if (option.value !== undefined) return option.value;
  throw unsupported('a desktop list selects an option by its label; select by { index } is not supported');
}

function nthNamedKey(childKey: string): string | undefined {
  if (!childKey.startsWith('["nth",')) return undefined;
  try {
    const parsed: unknown = JSON.parse(childKey);
    return Array.isArray(parsed) && parsed[0] === 'nth' && typeof parsed[1] === 'string' ? parsed[1] : undefined;
  } catch {
    return undefined;
  }
}

function isDisambiguatedKey(childKey: string): boolean {
  return (
    childKey.startsWith('["nth",') ||
    childKey.startsWith('["content",') ||
    childKey.startsWith('["text",') ||
    childKey.startsWith('["landmarks",') ||
    childKey.startsWith('["content-sig",')
  );
}

export class DesktopSurface {
  private driver: DesktopDriver | undefined;
  private app: DesktopApp = {};
  private projectRoot = process.cwd();
  private launchTarget: LaunchTarget | undefined;
  private foreground = false;
  private opened = false;
  private readonly appProcess = new AppProcess({ driver: () => this.driver, requireDriver: () => this.requireDriver(), onGone: () => this.forget() });
  private handle: OpenHandle | undefined;
  private closing = 0;
  private copied: string | undefined;
  private chosenWindow: string | undefined;
  private readonly points = new PointWindows();
  private readonly openWindows = new OpenWindows({ locked: () => this.requireDriver().screenLocked() === true, appName: () => this.appProcess.appName });
  private readonly bindings = new Map<string, NodeBinding>();
  private readonly ids = new Map<string, string>();
  private sequence = 0;
  private loadedDriverVersion = 'unknown';
  private appEnv: Readonly<Record<string, string>> = {};
  private notice: (line: string) => void = () => undefined;
  private clipboardHolder: number | undefined;
  private readonly pointerQueue = new OperationQueue();
  private closingApp = 0;
  private pointerHolder: number | undefined;
  private pointerUsed = false;
  private readonly pendingHeldHolders = new Set<number>();
  private readonly pendingIdleHolders = new Set<number>();
  private pointerPosition: { readonly windowId: string; readonly x: number; readonly y: number; readonly screenX: number; readonly screenY: number; readonly sheet: string | undefined } | undefined;
  private readonly heldButtons = new Map<DesktopMouseButton, { readonly pressedWindowId: string; readonly pressedFirstScreen: boolean; readonly currentWindowId: string; readonly currentFirstScreen: boolean }>();
  private readonly uncertainButtons = new Map<DesktopMouseButton, { readonly pressedWindowId: string; readonly pressedFirstScreen: boolean; readonly currentWindowId: string; readonly currentFirstScreen: boolean }>();

  get driverVersion(): string {
    return this.loadedDriverVersion;
  }

  constructor(
    readonly options: ResolvedDesktopOptions,
    readonly platform: DesktopPlatform,
    private readonly loadDriver: () => DesktopDriver = loadNativeDriver,
  ) {}

  async start(options: SurfaceStartOptions): Promise<void> {
    if (this.options.attach && this.platform !== 'macos') {
      throw new ConfigurationError('INVALID_CONFIG', 'desktop({ attach: true }) attaches on macOS only; on Windows the session launches its own copy. Remove attach from the config');
    }
    this.projectRoot = options.projectRoot;
    this.app = options.app;
    this.notice = (message) => options.onEvent({ type: 'notice', message });
    this.appProcess.clearLaunch();
    this.forget();
    this.foreground = this.options.physicalInput || options.headed;
    const driver = (this.driver = this.loadDriver());
    this.clipboardHolder = driver.inputId();
    this.pointerHolder = driver.inputId();
    this.appEnv = inheritedEnv(options.env, this.platform);
    await sweepStateDirectories(driver);
    await this.appProcess.open(driver);
    const status = driver.status();
    this.loadedDriverVersion = driver.version;
    if (!status.accessibility) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'the desktop engine has no Accessibility permission. In System Settings > Privacy & Security > Accessibility, allow the app that starts e2e (your terminal, IDE, or CI agent), then run again',
        { retryable: false },
      );
    }
    this.launchTarget = await this.resolveLaunchTarget(options.signal);
    this.notice(`desktop driver ${this.loadedDriverVersion} on ${this.platform === 'windows' ? 'Windows' : 'macOS'}`);
  }

  private async resolveLaunchTarget(signal: AbortSignal): Promise<LaunchTarget | undefined> {
    if (this.app.appPath === undefined) return this.app.bundleId === undefined ? undefined : { bundleId: this.app.bundleId, label: this.app.bundleId };
    const bundle = path.resolve(this.projectRoot, this.app.appPath);
    const checked = await checkAppPath(bundle, this.app.bundleId, this.platform, signal);
    if ('problem' in checked) throw new EngineError('ENGINE_FAILURE', checked.problem, { retryable: false });
    return { path: await realpath(bundle), label: checked.bundleId };
  }

  open(options: Pick<EngineLaunchOptions, 'traced' | 'onEvent'>): void {
    if (this.handle !== undefined) {
      throw unsupported('the desktop runtime supports one context at a time on this screen. Close the open one first');
    }
    if (this.closing > 0) {
      throw unsupported('the desktop runtime supports one context at a time on this screen, and the last one is still closing. Wait for its close to finish first');
    }
    this.handle = { traced: options.traced === true, ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }) };
    this.copied = undefined;
    this.forget();
  }

  info(): Readonly<Record<string, string>> {
    return { platform: this.platform, 'desktop-driver': this.loadedDriverVersion };
  }

  async close(signal: AbortSignal, timeoutMs = QUIT_CEILING_MS): Promise<void> {
    this.handle = undefined;
    this.copied = undefined;
    this.forget();
    this.closing += 1;
    try {
      await this.releasePointer(signal, timeoutMs);
      await this.releaseClipboard(signal, timeoutMs);
      await this.appProcess.quit(signal, timeoutMs);
    } finally {
      this.closing -= 1;
    }
  }

  async dispose(signal: AbortSignal, timeoutMs = QUIT_CEILING_MS): Promise<void> {
    let quit = false;
    try {
      await this.releasePointer(signal, timeoutMs);
      await this.releaseClipboard(signal, timeoutMs);
      await this.appProcess.quit(signal, timeoutMs);
      quit = true;
    } finally {
      await this.appProcess.close(quit);
      this.driver = undefined;
      this.handle = undefined;
      this.copied = undefined;
      this.pendingHeldHolders.clear();
      this.pendingIdleHolders.clear();
      this.forget();
    }
  }

  private runPointer<T>(body: () => Promise<T>, signal: AbortSignal, label: string): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError(signal, label));
    return new Promise<T>((resolve, reject) => {
      let started = false;
      let skipped = false;
      const onAbort = (): void => {
        if (started) return;
        skipped = true;
        reject(abortError(signal, label));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void this.pointerQueue
        .run(async () => {
          signal.removeEventListener('abort', onAbort);
          if (skipped) return;
          if (signal.aborted) throw abortError(signal, label);
          started = true;
          resolve(await body());
        })
        .catch((cause: unknown) => {
          signal.removeEventListener('abort', onAbort);
          if (!skipped) reject(cause);
        });
    });
  }

  private async drainPendingHeld(signal: AbortSignal, timeoutMs: number): Promise<void> {
    if (this.pendingHeldHolders.size === 0) return;
    const driver = this.driver;
    if (driver === undefined) return;
    if (signal.aborted) throw abortError(signal, 'release held mouse buttons');
    if (timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', 'release held mouse buttons timed out', { retryable: false });
    const deadline = Date.now() + Math.min(timeoutMs, 5_000);
    for (const id of Array.from(this.pendingHeldHolders)) {
      if (signal.aborted) throw abortError(signal, 'release held mouse buttons');
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        await call(() => driver.releasePointer(id), { label: 'release held mouse buttons', input: false, signal, timeoutMs: remaining });
        this.pendingHeldHolders.delete(id);
      } catch (cause) {
        if (cause instanceof EngineError && (cause.code === 'CANCELLED' || cause.code === 'OPERATION_TIMEOUT')) throw cause;
      }
    }
    if (signal.aborted) throw abortError(signal, 'release held mouse buttons');
    if (this.pendingHeldHolders.size > 0) {
      throw notActionable('a previously held mouse button could not be released yet; retry screen.mouse.up() or check desktop input permissions');
    }
  }

  private async releasePointer(signal: AbortSignal, timeoutMs: number): Promise<void> {
    try {
      await this.runPointer(async () => {
        const driver = this.driver;
        const holder = this.pointerHolder;
        const hasHeld = this.heldButtons.size > 0 || this.uncertainButtons.size > 0;
        const hasIdle = !hasHeld && this.pointerUsed;
        this.pointerPosition = undefined;
        this.heldButtons.clear();
        this.uncertainButtons.clear();
        this.pointerUsed = false;
        if (driver === undefined) {
          this.pendingHeldHolders.clear();
          this.pendingIdleHolders.clear();
          return;
        }
        if (holder !== undefined && (hasHeld || hasIdle)) {
          (hasHeld ? this.pendingHeldHolders : this.pendingIdleHolders).add(holder);
          this.pointerHolder = driver.inputId();
        }
        if (this.pendingHeldHolders.size === 0 && this.pendingIdleHolders.size === 0) return;
        const deadline = Date.now() + Math.min(timeoutMs / 2, 5_000);
        const drain = async (queue: Set<number>, maxAttempts: number): Promise<void> => {
          for (const id of Array.from(queue)) {
            let lastError: unknown;
            for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
              const remaining = deadline - Date.now();
              if (remaining <= 0 || signal.aborted) break;
              try {
                await call(() => driver.releasePointer(id), { label: 'release held mouse buttons', input: false, signal, timeoutMs: remaining });
                queue.delete(id);
                lastError = undefined;
                break;
              } catch (cause) {
                lastError = cause;
                if (attempt + 1 < maxAttempts && deadline - Date.now() > 50 && !signal.aborted) {
                  await sleep(50, signal).catch(() => undefined);
                }
              }
            }
            if (lastError !== undefined) {
              this.notice(`held mouse buttons could not be released: ${(lastError as Error).message}`);
            }
          }
        };
        await drain(this.pendingHeldHolders, 3);
        await drain(this.pendingIdleHolders, 1);
      }, signal, 'release held mouse buttons');
    } catch (cause) {
      this.notice(`held mouse buttons could not be released: ${(cause as Error).message}`);
    }
  }
  private async releaseClipboard(signal: AbortSignal, timeoutMs: number): Promise<void> {
    const driver = this.driver;
    const holder = this.clipboardHolder;
    if (driver === undefined || holder === undefined) return;
    try {
      await call(() => driver.releaseClipboard(holder), { label: 'restore the clipboard', input: false, signal, timeoutMs: timeoutMs / 2 });
    } catch (cause) {
      this.notice(`the clipboard from before the session's Copy or Cut could not be put back: ${(cause as Error).message}`);
    } finally {
      this.clipboardHolder = driver.inputId();
    }
  }

  async doctor(info: Pick<EngineDoctorOptions, 'projectRoot' | 'signal'> & { readonly app: DesktopApp }): Promise<readonly EngineDoctorCheck[]> {
    const checks: EngineDoctorCheck[] = [];
    let driver: DesktopDriver | undefined;
    try {
      driver = this.loadDriver();
    } catch (cause) {
      checks.push({ id: 'desktop-driver', status: 'fail', message: (cause as Error).message });
    }
    if (driver !== undefined) {
      const status = driver.status();
      checks.push({ id: 'desktop-driver', status: 'pass', message: `desktop driver ${driver.version}` });
      if (this.platform === 'macos') {checks.push(
        status.accessibility
          ? { id: 'accessibility', status: 'pass', message: 'Accessibility permission granted' }
          : { id: 'accessibility', status: 'fail', message: 'Allow the app that starts e2e (your terminal or IDE) in System Settings > Privacy & Security > Accessibility, then restart it and re-run e2e doctor' },
        status.screenRecording
          ? { id: 'screen-recording', status: 'pass', message: 'Screen Recording permission granted' }
          : { id: 'screen-recording', status: 'warn', message: 'Screenshots need Screen Recording: allow your terminal or IDE in System Settings > Privacy & Security > Screen Recording, then restart it' },
      );}
    }
    const app = info.app;
    if (app.appPath !== undefined) {
      const bundle = path.resolve(info.projectRoot, app.appPath);
      const checked = existsSync(bundle) ? await checkAppPath(bundle, app.bundleId, this.platform, info.signal) : { problem: `app.appPath ${bundle} does not exist; build the app or fix the path` };
      checks.push('problem' in checked ? { id: 'app-path', status: 'fail', message: checked.problem } : { id: 'app-path', status: 'pass', message: bundle });
    }
    return checks;
  }

  async openApp(context: EngineCall, restart = false): Promise<void> {
    const { screenId: _named, ...appWide } = context;
    const operation = withDeadline(appWide);
    await this.appProcess.lifecycle.run(async () => {
      const pid = this.appProcess.pid;
      if (!restart && this.opened && pid !== undefined && await this.appProcess.running(pid)) return;
      await this.launchFresh(operation);
      this.opened = true;
    }, operation.signal);
  }

  private async launchFresh(operation: EngineCall): Promise<void> {
    const target = this.launchTarget;
    if (target === undefined) throw unsupported("launching the app needs the engine's app.bundleId or app.appPath");
    this.closingApp += 1;
    let launched: Launched | undefined;
    try {
      await this.releasePointer(operation.signal, operation.timeoutMs);
      if (this.options.attach) {
        const copy = await this.appProcess.attach(target, operation);
        this.forget();
        if (copy !== undefined) {
          if (launchArgumentList(this.app, this.platform).length > 0) {
            this.appProcess.drop();
            throw invalidState(`${copy.app || target.label} is already running (process ${copy.pid}), and desktop({ attach: true }) cannot give a running copy the target's launchArguments; quit the app, or remove launchArguments`);
          }
          this.notice(`attached to the copy of ${this.appProcess.appName ?? target.label} the user already runs (process ${copy.pid}), with the user's own documents and accounts; closing the session leaves it open`);
          await this.reopenAttached(copy, operation);
          await this.waitReadable(operation, target.label, { attached: true, runningBefore: [] });
          return;
        }
      }
      launched = await this.appProcess.launch(target, { arguments: launchArgumentList(this.app, this.platform), macos: this.platform === 'macos', environment: this.appEnv, activate: this.foreground }, operation);
      this.forget();
    } finally {
      this.closingApp -= 1;
    }
    await this.waitReadable(operation, target.label, { attached: false, runningBefore: launched.running_before ?? [] });
  }

  private async reopenAttached(copy: RunningCopy, operation: EngineCall): Promise<void> {
    if (this.requireDriver().screenLocked() === true) return;
    const app = this.appProcess.appName ?? 'the app';
    let reopened: Reopened;
    try {
      reopened = await this.input(`reopen ${app}`, operation, (driver, inputId, timeoutMs) => driver.reopen(copy.pid, copy.started ?? null, inputId, timeoutMs));
    } catch (cause) {
      if (!(cause instanceof DriverFailure)) throw cause;
      this.notice(
        cause.notDelivered
          ? `${app} shows no window, and the session could not send it the reopen event that opens one (${cause.message}); it opens with no window`
          : `${app} shows no window, and the reopen event the session sent may or may not have reached it (${cause.message}); it opens on the screen it shows now`,
      );
      return;
    }
    if (!reopened.sent) return;
    this.notice(
      reopened.window
        ? `${app} showed no window, so the session sent it the reopen event a click on its Dock icon sends, and it opened one in the background`
        : `${app} showed no window and opened none on the reopen event a click on its Dock icon sends; the session opens with no window`,
    );
  }

  private async waitReadable(operation: EngineCall, label: string, opened: { readonly attached: boolean; readonly runningBefore: readonly number[] }): Promise<void> {
    let shown: string | undefined;
    await windowReadable(operation, {
      ...opened,
      app: this.appProcess.appName ?? label,
      foreground: this.foreground,
      read: async (timeoutMs) => {
        const read = await this.readWindows(withDeadline({ ...operation, timeoutMs }));
        shown = read.screen?.windowId;
        return read;
      },
      readable: (read) => this.readable(read),
      inDock: () => this.inDock(),
      exited: async () => {
        if (this.appProcess.pid === undefined || (await this.appProcess.running(this.appProcess.pid))) return false;
        this.forget();
        this.appProcess.exited();
        return true;
      },
      screenLocked: () => this.requireDriver().screenLocked(),
    });
    if (shown !== undefined) this.openWindows.launched(shown);
  }

  async activateWindow(id: string, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>): Promise<void> {
    const windows = await this.ownWindows(operation);
    if (!windows.some((window) => window.id === id)) throw notActionable('the window has closed; context.screens() lists the open ones');
    this.chosenWindow = id;
    this.points.forgetActive();
  }

  async closeWindow(id: string, operation: EngineCall): Promise<void> {
    const { pid } = this.appProcess;
    if (pid === undefined) return;
    await this.input('close window', operation, (driver, inputId, timeoutMs) => driver.closeWindow(pid, id, inputId, timeoutMs)).catch((cause: unknown) => {
      if (cause instanceof DriverFailure && cause.notDelivered && cause.code === 'WINDOW_NOT_FOUND' && cause.details.kind === undefined) return;
      if (cause instanceof DriverFailure && cause.notDelivered && (cause.code === 'WINDOW_NOT_FOUND' || cause.code === 'ACTION_NOT_SUPPORTED')) throw notActionable(`close window: ${cause.message}`);
      throw translate(cause, 'close window', true);
    });
  }

  async screens(operation: Pick<EngineCall, 'signal' | 'timeoutMs' | 'screenId'>): Promise<EngineScreenList> {
    if (operation.screenId !== undefined) this.requireApp();
    const windows = await this.ownWindows(operation, operation.screenId === undefined ? 'whileRunning' : 'appMustRun');
    const listed = this.openWindows.inOrder(windows);
    const { pid } = this.appProcess;
    if (listed.length === 0 && pid !== undefined && (await this.appProcess.running(pid))) this.unlessLocked();
    const active = this.activeWindow(windows)?.id;
    const screens = listed.map((window) => ({ id: window.id, title: window.title ?? '' }));
    return { screens, primaryId: this.openWindows.firstId, activeId: active };
  }

  async activateScreen(screen: string, operation: EngineCall): Promise<void> {
    await this.activateWindow(await this.openScreen(screen, operation), operation);
  }

  async closeScreen(screen: string, operation: EngineCall): Promise<void> {
    await this.closeWindow(await this.openScreen(screen, operation), operation);
  }

  private async openScreen(screen: string, operation: EngineCall): Promise<string> {
    this.requireApp();
    const where = this.named({ screenId: screen }, await this.ownWindows(operation, 'appMustRun'));
    if (where.kind !== 'window') throw closedWindow(screen);
    return where.id;
  }

  private named({ screenId }: Pick<EngineCall, 'screenId'>, windows: readonly RawWindow[]): CallWindow {
    return this.openWindows.resolve(screenId, windows);
  }

  private activeChoice(windows: readonly RawWindow[]): string | undefined {
    const chosen = this.chosenWindow;
    if (chosen === undefined || windows.some((window) => window.id === chosen)) return chosen;
    this.unlessLocked();
    this.chosenWindow = undefined;
    this.points.forgetActive();
    return undefined;
  }

  private activeWindow(windows: readonly RawWindow[]): RawWindow | undefined {
    const chosen = this.activeChoice(windows);
    return chosen === undefined ? byPreference(windows)[0] : windows.find((window) => window.id === chosen);
  }

  async closeApp(signal: AbortSignal, timeoutMs: number): Promise<void> {
    await this.appProcess.quitLaunched(
      signal,
      timeoutMs,
      () => unsupported(`${this.appProcess.appName ?? 'the app'} is a copy the user started, which the session attached to; the engine never quits it. Ask the user to quit it`),
      async () => {
        this.closingApp += 1;
        try {
          await this.releasePointer(signal, timeoutMs);
        } catch (cause) {
          this.closingApp -= 1;
          throw cause;
        }
        return () => {
          this.closingApp -= 1;
        };
      },
    );
  }

  private forget(): void {
    this.opened = false;
    this.points.clear();
    this.pointerPosition = undefined;
    this.chosenWindow = undefined;
    this.openWindows.reset();
    this.bindings.clear();
    this.ids.clear();
  }

  private idFor(identity: string | undefined): string {
    let id = identity === undefined ? undefined : this.ids.get(identity);
    if (id === undefined) {
      id = `n${(this.sequence += 1)}`;
      if (identity !== undefined) this.ids.set(identity, id);
    }
    return id;
  }

  private project(raw: RawSnapshot, scope: string, options: Pick<ProjectOptions, 'minimized' | 'origin' | 'offscreenItems'> & { readonly interactive: boolean }): ProjectedScreen {
    const prefix = `${scope}|${options.interactive ? 'i' : 'w'}|`;
    const used = new Set<string>();
    const present = new Set<string>();
    const shared = new Set<string>();
    const sharedNthGroups = new Set<string>();
    const completeParents = new Set<string>();
    const completeDisambiguatedParents = new Set<string>();
    const screen = projectSnapshot(
      raw,
      (identity) => {
        if (identity === undefined) return this.idFor(undefined);
        const scoped = `${prefix}${identity}`;
        used.add(scoped);
        present.add(scoped);
        return this.idFor(scoped);
      },
      {
        ...options,
        onLookAlike: (identity, nthGroup) => {
          shared.add(`${prefix}${identity}`);
          if (nthGroup !== undefined) sharedNthGroups.add(nthGroup);
        },
        onCompleteParent: (prior, disambiguated) => {
          completeParents.add(prior);
          if (disambiguated) completeDisambiguatedParents.add(prior);
        },
        onPriorSeen: (identity) => {
          present.add(`${prefix}${identity}`);
        },
        priorIdOf: (identity) => this.ids.get(`${prefix}${identity}`),
      },
    );
    const partial = raw.complete === false || raw.truncated === true;
    const retired = (identity: string): boolean => {
      if (shared.has(identity)) return true;
      const slash = identity.indexOf('/', prefix.length);
      if (slash === -1) return false;
      const parentId = identity.slice(prefix.length, slash);
      if (completeDisambiguatedParents.has(parentId)) return true;
      const childKey = identity.slice(slash + 1);
      if (!isDisambiguatedKey(childKey)) return false;
      if (completeParents.has(parentId)) return true;
      if (sharedNthGroups.size === 0 || !childKey.startsWith('["nth",')) return false;
      const groupKey = nthNamedKey(childKey);
      return groupKey !== undefined && sharedNthGroups.has(`${parentId}/${groupKey}`);
    };
    const retiredIds: string[] = [];
    for (const [identity, mintedId] of this.ids) {
      if (!identity.startsWith(prefix)) continue;
      if (partial ? !present.has(identity) && retired(identity) : !used.has(identity)) {
        this.ids.delete(identity);
        if (partial) retiredIds.push(mintedId);
      }
    }
    if (partial && retiredIds.length > 0) {
      const byParent = new Map<string, string[]>();
      for (const identity of this.ids.keys()) {
        if (!identity.startsWith(prefix)) continue;
        const slash = identity.indexOf('/', prefix.length);
        if (slash === -1) continue;
        const parent = identity.slice(prefix.length, slash);
        const list = byParent.get(parent);
        if (list === undefined) byParent.set(parent, [identity]);
        else list.push(identity);
      }
      while (retiredIds.length > 0) {
        const gone = retiredIds.pop()!;
        const orphans = byParent.get(gone);
        if (orphans === undefined) continue;
        byParent.delete(gone);
        for (const orphan of orphans) {
          const orphanId = this.ids.get(orphan);
          this.ids.delete(orphan);
          if (orphanId !== undefined) retiredIds.push(orphanId);
        }
      }
    }
    return screen;
  }

  private async capture(operation: EngineCall, windowId?: string, forMask = false, whole = false, offscreenItems = whole): Promise<ProjectedScreen | undefined> {
    return this.readable(await this.readWindows(operation, windowId, forMask, whole, offscreenItems));
  }

  private readable({ windows, candidates, screen }: WindowsRead): ProjectedScreen | undefined {
    if (screen !== undefined) return screen;
    if (candidates === 0 && windows.some((window) => window.system === true)) {
      throw new EngineError('NODE_STALE', `only a system dialog is over ${this.appProcess.appName ?? 'the app'}; reading again`, { retryable: true, cause: UNREADABLE });
    }
    if (candidates === 0) return undefined;
    this.unlessLocked();
    throw new EngineError('NODE_STALE', `no window of ${this.appProcess.appName ?? 'the app'} could be read through accessibility, or each closed while it was read`, { retryable: true, cause: UNREADABLE });
  }

  private readTarget(where: CallWindow, windows: readonly RawWindow[]): string | undefined {
    if (where.kind === 'pendingFirst') return undefined;
    return where.kind === 'window' ? where.id : this.activeChoice(windows);
  }

  private async readWindows(operation: EngineCall, windowId?: string, forMask = false, whole = false, offscreenItems = whole): Promise<WindowsRead & { readonly where: CallWindow; readonly fellBack: boolean }> {
    const windows = await this.ownWindows(operation, 'appMustRun');
    const where: CallWindow = windowId === undefined ? this.named(operation, windows) : { kind: 'window', id: windowId };
    const target = this.readTarget(where, windows);
    if (windows.length === 0 && this.appProcess.pid !== undefined) this.unlessLocked();
    const open = new Set(windows.map((window) => window.id));
    for (const identity of this.ids.keys()) {
      const scope = identity.slice(0, identity.indexOf('|'));
      if (scope !== STATUS_ITEMS && !open.has(scope)) this.ids.delete(identity);
    }
    this.points.keep(open);
    const candidates = target === undefined ? byPreference(windows) : windows.filter((window) => window.id === target);
    const read = { windows, candidates: candidates.length, where };
    const failures: DriverFailure[] = [];
    const { pid } = this.appProcess;
    if (pid === undefined) return { ...read, failures, fellBack: false };
    const interactive = this.options.interactiveOnly && !forMask && !whole;
    let screen: ProjectedScreen | undefined;
    let fellBack = false;
    for (const [index, window] of candidates.entries()) {
      if (window.accessible === false) continue;
      const offscreen = offscreenItems && !forMask;
      try {
        const raw = await this.read('snapshot', operation, (driver, timeoutMs) => driver.snapshot({ pid, windowId: window.id, maxDepth: this.options.maxDepth, interactive, offscreenItems: offscreen, timeoutMs }));
        if (forMask) {
          let scratch = 0;
          return { ...read, failures, fellBack: index > 0, screen: projectSnapshot(raw, () => `mask${(scratch += 1)}`) };
        }
        const projected = this.project(raw, raw.window?.id ?? window.id, { minimized: window.minimized === true, interactive, offscreenItems: offscreen });
        const sheet = sheetKey(window);
        screen = sheet === undefined ? projected : { ...projected, sheet };
        fellBack = index > 0;
        break;
      } catch (cause) {
        if (cause instanceof DriverFailure && NO_WINDOW_CODES.has(cause.code)) {
          failures.push(cause);
          continue;
        }
        throw translate(cause, 'snapshot', false);
      }
    }
    const alone = screen === undefined && candidates.length === 0 && (!windows.some((window) => window.system === true) || !this.inDock());
    if (windowId === undefined && !forMask && (screen !== undefined || alone)) {
      const label = 'status items';
      const raw = await this.read(label, operation, (driver, timeoutMs) => driver.statusItems({ pid, maxDepth: this.options.maxDepth, interactive, offscreenItems, timeoutMs })).catch((cause: unknown) => {
        const error = translate(cause, label, false);
        throw screen === undefined && error instanceof EngineError && error.code === 'NODE_STALE' ? new EngineError('NODE_STALE', error.message, { retryable: true, cause: STATUS_ITEMS_UNREAD }) : error;
      });
      if (raw === null) for (const identity of this.ids.keys()) if (identity.startsWith(`${STATUS_ITEMS}|`)) this.ids.delete(identity);
      const items = raw === null ? undefined : this.project(raw, STATUS_ITEMS, { interactive, offscreenItems, ...(screen === undefined ? {} : { origin: screen.window }) });
      screen = screen === undefined || items === undefined ? (screen ?? items) : withStatusItems(screen, items);
    }
    return { ...read, failures, fellBack, ...(screen === undefined ? {} : { screen }) };
  }

  private inDock(): boolean {
    const { pid } = this.appProcess;
    return pid === undefined || this.requireDriver().inDock(pid) !== false;
  }

  private unlessLocked(): void {
    if (this.requireDriver().screenLocked() === true) throw lockedScreen(this.appProcess.appName);
  }

  private requireApp(): void {
    if (this.appProcess.pid === undefined) throw invalidState('the app is not running; open it with app.open()');
  }

  private async requireRunning(): Promise<void> {
    const { pid } = this.appProcess;
    if (pid === undefined || (await this.appProcess.running(pid))) return;
    throw new EngineError('INVALID_STATE', `${this.appProcess.appName ?? 'the app'} quit (process ${pid}); open it again with app.open()`, { retryable: false, cause: QUIT });
  }

  private async ownWindows(operation: Pick<EngineCall, 'signal' | 'timeoutMs'>, listing: WindowListing = 'lenient'): Promise<readonly RawWindow[]> {
    const { pid } = this.appProcess;
    if (pid === undefined) return [];
    if (!(await this.appProcess.running(pid))) {
      if (listing === 'appMustRun') await this.requireRunning();
      return [];
    }
    try {
      const windows = await this.read('list windows', operation, (driver) => driver.listWindows(pid));
      const own = windows.filter((window) => window.pid === undefined || window.pid === pid);
      this.openWindows.see(own);
      return own;
    } catch (cause) {
      if (!(cause instanceof DriverFailure && NO_WINDOW_CODES.has(cause.code))) throw translate(cause, 'list windows', false);
      switch (listing) {
        case 'lenient':
          return [];
        case 'appMustRun':
          await this.requireRunning();
          break;
        case 'whileRunning':
          if (!(await this.appProcess.running(pid))) return [];
      }
      throw new EngineError('NODE_STALE', `the windows of ${this.appProcess.appName ?? 'the app'} could not be listed while it runs; reading again`, { retryable: true, cause });
    }
  }

  private async ownWindow(operation: EngineCall): Promise<RawWindow | undefined> {
    return this.activeWindow(await this.ownWindows(operation));
  }

  async observe(context: EngineCall, options: EngineObserveOptions | undefined): Promise<EngineSnapshot> {
    this.requireApp();
    if (options?.pixels === true && options.fullPage === true) throw unsupported(FULL_PAGE_REFUSAL);
    const operation = withDeadline(context);
    const read = await this.readWindows(operation);
    const screen = this.readable(read);
    if (screen === undefined) {
      return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'window' }, viewport: { width: 0, height: 0 } };
    }
    this.remember(screen.bindings.values());
    const listed = this.openWindows.inOrder(read.windows);
    const active = listed.findIndex((window) => window.id === screen.windowId);
    let withheld = false;
    const pixels = options?.pixels === true ? await this.pixelsFor(screen, operation).catch((cause: unknown) => {
      if (cause instanceof EngineError && (cause.code === 'OPERATION_TIMEOUT' || cause.code === 'CANCELLED')) throw cause;
      withheld = cause instanceof Error && cause.cause === UNMASKED;
      return undefined;
    }) : undefined;
    this.points.taken(read.where, pointIn(screen));
    return {
      ...this.snapshotOf(screen),
      ...(listed.length >= 2 && active >= 0 ? { screens: { count: listed.length, active } } : {}),
      ...(withheld ? { maskedRegionCount: 0 } : {}),
      ...(pixels === undefined ? {} : { pixels: pixels.pixels, maskedRegionCount: pixels.masked }),
    };
  }

  private snapshotOf(screen: ProjectedScreen): EngineSnapshot {
    const location = this.locationOf(screen.title);
    return {
      root: bounded(screen.root),
      viewport: screen.viewport,
      ...(screen.truncated ? { truncated: true } : {}),
      ...(location === undefined ? {} : { location }),
    };
  }

  private locationOf(title: string | undefined): string | undefined {
    const app = this.appProcess.appName;
    if (app === undefined) return title;
    return title === undefined ? app : `${app} › ${title}`;
  }

  async locate(expression: LocatorExpression, context: EngineCall): Promise<readonly SemanticNode[]> {
    if (queryKinds(expression).has('placeholder')) {
      throw unsupported("the desktop engine names a field with no label by its placeholder, so find it with getByRole('textbox', name) or getByLabel(name)");
    }
    this.requireApp();
    const operation = withDeadline(context);
    const read = await this.readWindows(operation, undefined, false, true);
    const screen = this.readable(read);
    if (screen === undefined) return [];
    const handle = this.handle;
    if (handle?.traced === true && handle.onEvent !== undefined) {
      try {
        handle.onEvent({ type: 'snapshot', snapshot: this.snapshotOf(screen) });
      } catch {
      }
    }
    if (screen.timedOut) throw new EngineError('OPERATION_TIMEOUT', 'the window could not be read whole before the deadline', { retryable: false });
    if (screen.truncated) {
      throw new EngineError(
        'NODE_STALE',
        `the window was read only in part (the app did not answer for part of it, it is deeper than the ${this.options.maxDepth} levels a snapshot reads, which desktop({ maxDepth }) raises, or it holds more than the ${MAX_SNAPSHOT_NODES} elements it reads), so the matches cannot be counted`,
        { retryable: true },
      );
    }
    const matches = resolveExpression(expression, [screen.root]);
    if (screen.elided && !wholeInReadWithItemsOutOfView(expression, screen.root)) {
      throw new EngineError(
        'NODE_STALE',
        `the window holds a list too long to read whole (more than the ${MAX_SNAPSHOT_NODES} elements a snapshot reads), and the locator can match items of it out of view, so its matches cannot be counted; find the item with getByRole, narrow the list with the app's search field, a filter, or a sort, or scroll it into view`,
        { retryable: true },
      );
    }
    this.points.taken(read.where, pointIn(screen));
    this.remember(matches.flatMap((match) => screen.bindings.get(match.ref.id) ?? []));
    return matches;
  }

  private binding(ref: NodeRef, where: CallWindow): NodeBinding {
    const binding = this.bindings.get(ref.id);
    if (binding === undefined) throw new EngineError('NODE_STALE', `node ${ref.id} is not on the screen`, { retryable: true });
    if (binding.windowId !== undefined && (where.kind === 'pendingFirst' || (where.kind === 'window' && binding.windowId !== where.id))) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is in another window than the one the call names`, { retryable: true });
    }
    if (where.kind === 'active' && this.chosenWindow !== undefined && binding.windowId !== undefined && binding.windowId !== this.chosenWindow) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is in another window than the active one`, { retryable: true });
    }
    return binding;
  }

  private async raise(pid: number, window: string, operation: EngineCall): Promise<void> {
    await this.input('focus window', operation, (driver, inputId, timeoutMs) => driver.focusWindow(pid, window, inputId, timeoutMs)).catch((cause: unknown) => Promise.reject(translate(cause, 'focus window', true)));
  }

  private async makeKey(window: string, windows: readonly RawWindow[], label: string, operation: EngineCall): Promise<void> {
    if (windows.find((candidate) => candidate.id === window)?.is_focused === true) return;
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    await this.raise(pid, window, operation);
    const forward = (await this.ownWindows(operation, 'appMustRun')).find((candidate) => candidate.id === window);
    if (forward === undefined) throw notActionable(`${label}: the window closed as it was brought forward; nothing was sent`);
    if (forward.is_focused !== true) {
      throw notActionable(`${label}: the window was brought forward but did not become the app's key window (another window, a sheet or a panel of the app, kept the keyboard), so a key would land elsewhere; nothing was sent`);
    }
  }

  private remember(bindings: Iterable<NodeBinding>): void {
    const fresh = new Set<string>();
    for (const binding of bindings) {
      this.bindings.delete(binding.id);
      this.bindings.set(binding.id, binding);
      fresh.add(binding.id);
    }
    for (const oldest of this.bindings.keys()) {
      if (this.bindings.size <= MAX_BINDINGS) break;
      if (!fresh.has(oldest)) this.bindings.delete(oldest);
    }
  }

  private refOf(binding: NodeBinding, action: string): string {
    if (binding.ref === undefined) throw notActionable(`node ${binding.id} (${binding.role ?? 'unknown'}) is not a control the engine can ${action}`);
    return binding.ref;
  }

  async perform(ref: NodeRef, action: LocatorAction, context: EngineCall): Promise<void> {
    this.requireApp();
    const operation = withDeadline(context);
    const owner = this.handle;
    const listed = operation.screenId === undefined ? undefined : await this.ownWindows(operation, 'appMustRun');
    const where: CallWindow = listed === undefined ? { kind: 'active' } : this.named(operation, listed);
    if (ref.id === ROOT_ID) {
      if (action.kind === 'scrollIntoView') {
        const shown = await this.capture(operation);
        if (shown === undefined || shown.root.states?.hidden === true) throw notActionable('the window is not on screen (minimized, or closed), so it cannot be brought into view');
        return;
      }
      if (action.kind !== 'swipe') throw notActionable(`the window takes swipe and scrollIntoView only, not ${action.kind}; act on a node`);
      const screen = await this.capture(operation);
      if (screen !== undefined) this.remember(screen.bindings.values());
      const axis = action.direction === 'left' || action.direction === 'right' ? 'horizontal' : 'vertical';
      const target = screen?.scrollTargets?.[axis];
      if (target === undefined && screen?.cutShort === true) throw partialRead(`what in it scrolls ${axis === 'vertical' ? 'up and down' : 'sideways'}`, screen.timedOut);
      if (target === undefined) throw notActionable(`the window has nothing that scrolls ${axis === 'vertical' ? 'up and down' : 'sideways'}`);
      await this.scroll(this.binding({ id: target, revision: '' }, where), action, operation);
      return this.settle(operation);
    }
    const binding = this.binding(ref, where);
    switch (action.kind) {
      case 'tap': {
        const scrolled = await this.shown(binding, 'tap', operation);
        const click = (): Promise<void> => this.refCommand('click', binding, operation);
        if (scrolled) await afterChange('click', click);
        else await click();
        break;
      }
      case 'secondaryTap':
        await this.runPointer(async () => {
          await this.drainPendingHeld(operation.signal, operation.timeoutMs);
          this.ensureNoHeldButtons('secondaryTap');
          await this.refCommand('rightClick', binding, operation);
        }, operation.signal, 'secondaryTap');
        break;
      case 'doubleTap':
        if (binding.ref === undefined) return await this.pointAtNode(binding, 'doubleTap', where, operation);
        await this.runPointer(async () => {
          await this.drainPendingHeld(operation.signal, operation.timeoutMs);
          this.ensureNoHeldButtons('doubleTap');
          this.invalidatePointerPosition();
          await this.refCommand('doubleClick', binding, operation);
        }, operation.signal, 'doubleTap');
        break;
      case 'focus':
        await this.refCommand('focus', binding, operation);
        break;
      case 'clear':
        await this.refCommand('clear', binding, operation);
        break;
      case 'check':
      case 'uncheck':
        await this.refCommand(action.kind, binding, operation);
        break;
      case 'scrollIntoView':
        if (binding.states?.hidden !== true && (binding.ref === undefined || !binding.actions.includes('ScrollTo'))) break;
        await this.refCommand('scrollTo', binding, operation);
        break;
      case 'hover':
        if (binding.ref === undefined) return await this.pointAtNode(binding, 'hover', where, operation);
        await this.runPointer(async () => {
          await this.drainPendingHeld(operation.signal, operation.timeoutMs);
          this.ensureNoHeldButtons('hover');
          this.invalidatePointerPosition();
          await this.refCommand('hover', binding, operation);
        }, operation.signal, 'hover');
        break;
      case 'fill':
        await this.refCommand('setValue', binding, operation, { value: action.value });
        break;
      case 'press': {
        const combo = toCombo(action.key, this.platform);
        const window = binding.windowId;
        if (window === undefined) throw notActionable(`node ${binding.id} belongs to a status item, in no window, and a key goes through a window; fill() sets a field's text there`);
        await this.read('press', operation, (driver) => driver.checkCombo(combo)).catch((cause: unknown) => Promise.reject(translate(cause, 'press', false)));
        if (this.options.physicalInput && this.appProcess.pid !== undefined) await this.raise(this.appProcess.pid, window, operation);
        else if (listed !== undefined) await this.makeKey(window, listed, `press ${action.key}`, operation);
        await this.refCommand('focus', binding, operation);
        try {
          const windows = await this.ownWindows(operation);
          const home = windows.find((candidate) => candidate.id === window);
          if (home === undefined) throw notActionable(`the window node ${binding.id} was read in is gone`);
          if (home.minimized === true) throw notActionable(`the window node ${binding.id} was read in is minimized, so no key reaches it`);
          const rivals = windows.filter((candidate) => candidate.id !== window && candidate.visible !== false && candidate.minimized !== true);
          if (rivals.length > 0 && home.is_focused !== true) {
            throw notActionable(`node ${binding.id} is in a window that cannot be shown to be the app's key window, so the key could land in another window`);
          }
          await this.sendKey(combo, window, `press ${action.key}`, operation, owner, binding.ref);
        } catch (cause) {
          if (cause instanceof EngineError && cause.retryable) {
            throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `press ${action.key}: ${cause.message} (the control was already focused)`, { retryable: false, cause });
          }
          throw cause;
        }
        break;
      }
      case 'selectOption':
        await this.select(binding, optionLabel(action.value), operation);
        break;
      case 'swipe':
        await this.scroll(binding, action, operation);
        break;
      case 'blur':
      case 'multiTap':
      case 'scrollTo':
      case 'longPress':
      case 'setInputFiles':
      case 'setInputFilePayloads':
      case 'dragTo':
        throw unsupported(`the desktop engine cannot perform ${action.kind}`);
    }
    await this.settle(operation);
  }

  private async settle(operation: EngineCall): Promise<void> {
    if (operation.origin === 'agent') await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
  }

  private async shown(binding: NodeBinding, what: string, operation: EngineCall): Promise<boolean> {
    if (binding.states?.hidden !== true) return false;
    if (binding.scrolledOut === true && binding.ref !== undefined && binding.actions.includes('ScrollTo')) {
      await this.refCommand('scrollTo', binding, operation);
      return true;
    }
    throw notActionable(`node ${binding.id} is not on screen, so a ${what} would reach a control the user cannot; scroll it into view first`);
  }

  private async refCommand(action: string, binding: NodeBinding, operation: EngineCall, extra: { value?: string; direction?: string; pages?: number; physical?: boolean } = {}): Promise<void> {
    try {
      await this.tryRef(action, binding, operation, extra);
    } catch (cause) {
      throw translate(cause, action, true);
    }
  }

  private async tryRef(action: string, binding: NodeBinding, operation: EngineCall, extra: Pick<ActOptions, 'value' | 'direction' | 'pages' | 'physical'> = {}): Promise<unknown> {
    const ref = this.refOf(binding, action);
    return await this.input(action, operation, (driver, inputId, timeoutMs) => driver.act({ ref, action, inputId, timeoutMs, ...extra }));
  }

  private async select(binding: NodeBinding, label: string, operation: EngineCall): Promise<void> {
    if (binding.role === 'combobox' && binding.actions.includes('SetValue')) {
      throw unsupported(`this combo box is editable and takes any text, so a select of "${label}" could not tell a missing option from a chosen one; fill() it and check its value`);
    }
    try {
      await this.tryRef('select', binding, operation, { value: label });
    } catch (cause) {
      if (cause instanceof DriverFailure && cause.notDelivered && cause.code === 'ELEMENT_NOT_FOUND') throw notActionable(`the list has no option "${label}"`);
      if (cause instanceof DriverFailure && !cause.notDelivered && cause.details.menu === 'open') {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `select "${label}": ${cause.message}. The list's menu is still open`, { retryable: false, cause });
      }
      throw translate(cause, `select "${label}"`, true);
    }
  }

  private async scroll(binding: NodeBinding, action: SwipeAction, operation: EngineCall): Promise<void> {
    await this.refCommand('scroll', binding, operation, { direction: action.direction, pages: action.distance });
  }

  private async pointAtNode(binding: NodeBinding, kind: 'hover' | 'doubleTap', where: CallWindow, operation: EngineCall): Promise<void> {
    const what = kind === 'hover' ? 'hover' : 'double-click';
    if (binding.windowId === undefined) throw notActionable(`node ${binding.id} (${binding.role ?? 'unknown'}) has no box on screen to ${what}`);
    if (binding.states?.hidden === true) throw notActionable(`node ${binding.id} is not on screen; scroll it into view first`);
    const now = await this.capture(operation, binding.windowId, false, !binding.interactive, binding.offscreenItems);
    if (now?.cutShort === true) throw partialRead(`whether node ${binding.id} is still on screen`, now.timedOut);
    if (kind === 'doubleTap' && now?.truncated === true) {
      throw new EngineError('NODE_STALE', `the window was read only in part (it is deeper than the ${this.options.maxDepth} levels a snapshot reads, which desktop({ maxDepth }) raises, or holds more than the ${MAX_SNAPSHOT_NODES} elements it reads), so what is at the center of node ${binding.id} cannot be told`, { retryable: true });
    }
    const fresh = [...(now?.bindings.values() ?? [])].find((candidate) => sameNode(candidate, binding));
    if (fresh === undefined) throw new EngineError('NODE_STALE', `node ${binding.id} (${binding.role ?? 'unknown'}) is no longer on screen; observe again`, { retryable: true });
    if (fresh.states?.hidden === true) throw notActionable(`node ${binding.id} is not on screen; scroll it into view first`);
    const rect = fresh.rect;
    if (rect === undefined || rect.width <= 0 || rect.height <= 0) throw notActionable(`node ${binding.id} (${binding.role ?? 'unknown'}) has no box on screen to ${what}`);
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    if (kind === 'doubleTap') {
      const around = new Set(now === undefined ? [] : ancestors(now.root, fresh.id));
      const other = [...(now?.bindings.values() ?? [])].find(
        (candidate) =>
          candidate.id !== fresh.id &&
          (!around.has(candidate.id) || pressable(candidate)) &&
          candidate.ref !== undefined &&
          candidate.states?.hidden !== true &&
          candidate.rect !== undefined &&
          holds(candidate.rect, center),
      );
      if (other !== undefined) throw notActionable(`a ${other.role ?? 'control'} is at the center of node ${binding.id}, so a double-click there would press it; act on that control instead`);
    }
    this.points.taken(where, { id: binding.windowId, sheet: now?.sheet });
    await this.pointerAt(center, { kind }, operation, kind === 'doubleTap');
  }

  async performAt(point: ViewportPoint, action: PointerAction, context: EngineCall): Promise<void> {
    this.requireApp();
    await this.pointerAt(point, action, context, false);
  }

  private async pointerAt(point: ViewportPoint, action: PointerAction, context: EngineCall, content: boolean): Promise<void> {
    const operation = withDeadline(context);
    if (action.kind !== 'hover' && action.kind !== 'tap' && action.kind !== 'doubleTap' && action.kind !== 'secondaryTap') {
      throw unsupported(`the desktop engine cannot perform ${action.kind} at a point`);
    }
    await this.runPointer(async () => {
      await this.drainPendingHeld(operation.signal, operation.timeoutMs);
      this.ensureNoHeldButtons(action.kind);
      const windows = await this.ownWindows(operation, operation.screenId === undefined ? 'lenient' : 'appMustRun');
      const where = this.named(operation, windows);
      const observed = this.points.observed(where);
      const measured = where.kind === 'window' ? where.id : observed?.id;
      const target = where.kind === 'active' && measured === undefined ? this.activeWindow(windows) : windows.find((candidate) => candidate.id === measured);
      const window = target?.bounds;
      if (target === undefined || window === undefined) throw notActionable('the window the point was taken from is no longer on screen; observe again');
      if (point.x < 0 || point.y < 0 || point.x >= window.width || point.y >= window.height) {
        throw notActionable(`(${point.x}, ${point.y}) is outside the ${window.width}x${window.height} window; a click there would land on another app`);
      }
      const pid = this.appProcess.pid;
      if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
      await this.raise(pid, target.id, operation);
      const forward = (await this.ownWindows(operation)).find((candidate) => candidate.id === target.id);
      const focused = forward?.bounds;
      if (forward === undefined || focused === undefined) throw notActionable('the window the point was taken from closed as it was brought forward; observe again');
      if (forward.is_focused !== true) throw notActionable('another window took focus as the window the point was taken from was brought forward, and could be under the point; observe again');
      const sheetThen = observed === undefined ? sheetKey(target) : observed.sheet;
      const sheetNow = sheetKey(forward);
      const change = sheetChange(sheetThen, sheetNow);
      if (change !== undefined) throw notActionable(`${change} since the point was taken, and the click could land on something else; observe again`);
      if (point.x >= focused.width || point.y >= focused.height) {
        throw notActionable(`(${point.x}, ${point.y}) is outside the ${focused.width}x${focused.height} window; a click there would land on another app`);
      }
      const kind = action.kind;
      const takes = {
        pid,
        windowId: target.id,
        sheet: sheetNow !== undefined,
        ...((sheetNow === undefined || sheetNow === UNKNOWN_SHEET ? {} : { sheetId: sheetNow }) satisfies Partial<PointerTarget>),
        ...((content ? { content } : {}) satisfies Partial<PointerTarget>),
      };
      this.invalidatePointerPosition();
      await this.input(kind, operation, (driver, inputId, timeoutMs) => driver.pointer(focused.x + point.x, focused.y + point.y, kind, inputId, timeoutMs, takes)).catch((cause: unknown) => Promise.reject(translate(cause, kind, true)));
      await this.settle(operation);
    }, operation.signal, action.kind);
  }

  private invalidatePointerPosition(): void {
    this.pointerPosition = undefined;
    if (this.pointerUsed && this.pointerHolder !== undefined && this.driver !== undefined) {
      this.pendingIdleHolders.add(this.pointerHolder);
      this.pointerHolder = this.driver.inputId();
      this.pointerUsed = false;
    }
  }

  private requirePhysicalMouse(method: 'move' | 'down' | 'up'): void {
    if (!this.options.physicalInput) {
      throw unsupported(`screen.mouse.${method}() requires desktop({ physicalInput: true }), which brings the app forward and uses the real pointer`);
    }
  }

  private ensureNoHeldButtons(what: string): void {
    if (this.heldButtons.size > 0 || this.uncertainButtons.size > 0) {
      throw notActionable(`cannot ${what} while a mouse button is held down; release it with screen.mouse.up() first`);
    }
  }

  private requirePointerHolder(): number {
    const driver = this.requireDriver();
    return (this.pointerHolder ??= driver.inputId());
  }

  private ownsHeldButton(
    owner: { readonly pressedWindowId: string; readonly pressedFirstScreen: boolean; readonly currentWindowId: string; readonly currentFirstScreen: boolean } | undefined,
    screenId: string | undefined,
  ): boolean {
    if (owner === undefined) return false;
    if (screenId === undefined) return true;
    if (screenId === FIRST_SCREEN) {
      const firstId = this.openWindows.firstId;
      return (
        owner.pressedFirstScreen ||
        owner.currentFirstScreen ||
        (firstId !== undefined && (firstId === owner.pressedWindowId || firstId === owner.currentWindowId))
      );
    }
    return screenId === owner.pressedWindowId || screenId === owner.currentWindowId;
  }

  private async prepareMouseTarget(
    point: ViewportPoint | ((target: RawWindow) => { readonly point: ViewportPoint; readonly expectedSheet: { readonly sheet: string | undefined } }),
    dragging: boolean,
    operation: EngineCall,
    what: string,
  ): Promise<{ readonly windowId: string; readonly point: ViewportPoint; readonly screenX: number; readonly screenY: number; readonly sheet: string | undefined; readonly takes: PointerTarget }> {
    const windows = await this.ownWindows(operation, 'appMustRun');
    const where = this.named(operation, windows);
    const observed = this.points.observed(where);
    const measured = where.kind === 'window' ? where.id : observed?.id;
    const target = where.kind === 'active' && measured === undefined ? this.activeWindow(windows) : windows.find((candidate) => candidate.id === measured);
    const window = target?.bounds;
    if (target === undefined || window === undefined) throw notActionable('the window is no longer on screen; observe again');
    const resolved = typeof point === 'function' ? point(target) : { point, expectedSheet: undefined };
    const { x, y } = resolved.point;
    if (x < 0 || y < 0 || x >= window.width || y >= window.height) {
      throw notActionable(`(${x}, ${y}) is outside the ${window.width}x${window.height} window; ${what} there would land on another app`);
    }
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    let bounds = window;
    let sheetNow = sheetKey(target);
    if (!dragging) {
      await this.raise(pid, target.id, operation);
      const forward = (await this.ownWindows(operation, 'appMustRun')).find((candidate) => candidate.id === target.id);
      const focused = forward?.bounds;
      if (forward === undefined || focused === undefined) throw notActionable('the window closed as it was brought forward; observe again');
      if (forward.is_focused !== true) throw notActionable('another window took focus as the window was brought forward; observe again');
      const observedSheet = observed === undefined ? sheetKey(target) : observed.sheet;
      const sheetThen = resolved.expectedSheet === undefined ? observedSheet : resolved.expectedSheet.sheet;
      sheetNow = sheetKey(forward);
      const change = sheetChange(sheetThen, sheetNow);
      if (change !== undefined) throw notActionable(`${change} since the point was taken; observe again`);
      if (x >= focused.width || y >= focused.height) {
        throw notActionable(`(${x}, ${y}) is outside the ${focused.width}x${focused.height} window; ${what} there would land on another app`);
      }
      bounds = focused;
    } else if (resolved.expectedSheet !== undefined) {
      const change = sheetChange(resolved.expectedSheet.sheet, sheetNow);
      if (change !== undefined) throw notActionable(`${change} since the point was taken; observe again`);
    }
    const takes: PointerTarget = {
      pid,
      windowId: target.id,
      sheet: sheetNow !== undefined,
      ...((sheetNow === undefined || sheetNow === UNKNOWN_SHEET ? {} : { sheetId: sheetNow }) satisfies Partial<PointerTarget>),
    };
    return { windowId: target.id, point: resolved.point, screenX: bounds.x + x, screenY: bounds.y + y, sheet: sheetNow, takes };
  }

  async mouseMove(x: number, y: number, steps: number | undefined, context: EngineCall): Promise<void> {
    this.requirePhysicalMouse('move');
    const operation = withDeadline(context);
    await this.runPointer(async () => {
      if (this.closingApp > 0) throw invalidState('the app is closing or restarting; wait for app.open() or app.close() to finish');
      this.requireApp();
      await this.drainPendingHeld(operation.signal, operation.timeoutMs);
      const dragging = this.heldButtons.size > 0 || this.uncertainButtons.size > 0;
      const { windowId, screenX, screenY, sheet, takes } = await this.prepareMouseTarget({ x, y }, dragging, operation, 'moving the pointer');
      if (!dragging && this.pointerPosition?.windowId !== windowId) {
        this.invalidatePointerPosition();
      }
      const holder = this.requirePointerHolder();
      let sent = false;
      try {
        await this.input('mouse.move', operation, (driver, inputId, timeoutMs) => {
          sent = true;
          return driver.mouseMove({
            x: screenX,
            y: screenY,
            ...((steps === undefined ? {} : { steps }) satisfies Partial<MouseMoveOptions>),
            pointerHolder: holder,
            inputId,
            timeoutMs,
            target: takes,
          });
        });
      } catch (cause) {
        if (sent && !(cause instanceof DriverFailure && cause.notDelivered)) {
          this.pointerUsed = true;
          this.pointerPosition = undefined;
        }
        throw translate(cause, 'mouse.move', true);
      }
      this.pointerUsed = true;
      this.pointerPosition = { windowId, x, y, screenX, screenY, sheet };
      if (dragging) {
        const currentFirstScreen = operation.screenId === FIRST_SCREEN;
        for (const [held, owner] of this.heldButtons) {
          this.heldButtons.set(held, { ...owner, currentWindowId: windowId, currentFirstScreen });
        }
        for (const [uncertain, owner] of this.uncertainButtons) {
          this.uncertainButtons.set(uncertain, { ...owner, currentWindowId: windowId, currentFirstScreen });
        }
      }
    }, operation.signal, 'mouse.move');
  }

  async mouseDown(button: DesktopMouseButton, context: EngineCall): Promise<void> {
    this.requirePhysicalMouse('down');
    const operation = withDeadline(context);
    await this.runPointer(async () => {
      if (this.closingApp > 0) throw invalidState('the app is closing or restarting; wait for app.open() or app.close() to finish');
      this.requireApp();
      await this.drainPendingHeld(operation.signal, operation.timeoutMs);
      if (this.heldButtons.has(button)) {
        throw notActionable(`the ${button} mouse button is already held down; release it with screen.mouse.up() first`);
      }
      const dragging = this.heldButtons.size > 0 || this.uncertainButtons.size > 0;
      const expectedPosition = this.pointerPosition;
      const { windowId, point: pos, screenX, screenY, sheet, takes } = await this.prepareMouseTarget(
        (target) => {
          if (expectedPosition === undefined || expectedPosition.windowId !== target.id) {
            throw notActionable('screen.mouse.down() needs a pointer position in this window first; call screen.mouse.move(x, y) before screen.mouse.down()');
          }
          if (target.bounds !== undefined && (target.bounds.x + expectedPosition.x !== expectedPosition.screenX || target.bounds.y + expectedPosition.y !== expectedPosition.screenY)) {
            this.pointerPosition = undefined;
            throw notActionable('the window moved since screen.mouse.move(); call screen.mouse.move(x, y) again before screen.mouse.down()');
          }
          return { point: { x: expectedPosition.x, y: expectedPosition.y }, expectedSheet: { sheet: expectedPosition.sheet } };
        },
        dragging,
        operation,
        'pressing the mouse button',
      );
      if (expectedPosition !== undefined && (screenX !== expectedPosition.screenX || screenY !== expectedPosition.screenY)) {
        this.pointerPosition = undefined;
        throw notActionable('the window moved since screen.mouse.move(); call screen.mouse.move(x, y) again before screen.mouse.down()');
      }
      const firstScreen = operation.screenId === FIRST_SCREEN;
      const owner = { pressedWindowId: windowId, pressedFirstScreen: firstScreen, currentWindowId: windowId, currentFirstScreen: firstScreen };
      const holder = this.requirePointerHolder();
      let sent = false;
      try {
        await this.input('mouse.down', operation, (driver, inputId, timeoutMs) => {
          sent = true;
          return driver.mouseDown({
            x: screenX,
            y: screenY,
            button,
            pointerHolder: holder,
            inputId,
            timeoutMs,
            target: takes,
          });
        });
      } catch (cause) {
        if (sent && !(cause instanceof DriverFailure && cause.notDelivered)) {
          this.pointerUsed = true;
          this.pointerPosition = undefined;
          this.uncertainButtons.set(button, owner);
        }
        throw translate(cause, 'mouse.down', true);
      }
      this.pointerUsed = true;
      this.heldButtons.set(button, owner);
      this.uncertainButtons.delete(button);
      this.pointerPosition = { windowId, x: pos.x, y: pos.y, screenX, screenY, sheet };
    }, operation.signal, 'mouse.down');
  }

  async mouseUp(button: DesktopMouseButton, context: EngineCall): Promise<void> {
    this.requirePhysicalMouse('up');
    const operation = withDeadline(context);
    await this.runPointer(async () => {
      const recoveredPending = this.pendingHeldHolders.size > 0;
      await this.drainPendingHeld(operation.signal, operation.timeoutMs);
      const heldOwner = this.heldButtons.get(button) ?? this.uncertainButtons.get(button);
      if (!this.ownsHeldButton(heldOwner, operation.screenId)) {
        if (recoveredPending && this.appProcess.pid === undefined) return;
        this.requireApp();
        const windows = await this.ownWindows(operation, 'appMustRun');
        this.named(operation, windows);
        return;
      }
      const holder = this.requirePointerHolder();
      try {
        await this.input('mouse.up', operation, (driver, inputId, timeoutMs) =>
          driver.mouseUp({
            button,
            pointerHolder: holder,
            inputId,
            timeoutMs,
          }),
        );
      } catch (cause) {
        if (!(cause instanceof DriverFailure && cause.notDelivered)) {
          this.heldButtons.delete(button);
          if (heldOwner !== undefined) this.uncertainButtons.set(button, heldOwner);
        }
        throw translate(cause, 'mouse.up', true);
      }
      this.heldButtons.delete(button);
      this.uncertainButtons.delete(button);
    }, operation.signal, 'mouse.up');
  }

  async typeText(text: string, options: { readonly replace: boolean }, context: EngineCall): Promise<void> {
    this.requireApp();
    if (text.includes('\0')) throw notActionable('a NUL character cannot be typed');
    const operation = withDeadline(context);
    const owner = this.handle;
    const where = await this.keyWindow('type', operation);
    const read = await this.readWindows(operation);
    const screen = this.readable(read);
    if (screen === undefined) {
      if (this.appProcess.pid === undefined) throw invalidState('the app is not running; open it with app.open()');
      return await this.noWindowForKey();
    }
    if (read.fellBack) {
      throw notActionable('type: the active window closed or could not be read; nothing was typed');
    }
    const focusedBindings = [...screen.bindings.values()].filter((binding) => binding.states?.focused === true);
    const focused = focusedBindings.find((binding) => binding.ref !== undefined) ?? focusedBindings[0];
    if (focused === undefined && screen.focusedDisabled !== undefined) {
      throw notActionable(`the ${screen.focusedDisabled.role ?? 'control'} that has keyboard focus is disabled; nothing was typed`);
    }
    if (focused === undefined && screen.cutShort) throw partialRead('which field has keyboard focus', screen.timedOut);
    if (focused !== undefined) {
      if (focused.states?.disabled === true) {
        throw notActionable(`the ${focused.role ?? 'control'}${focused.name === undefined ? '' : ` "${focused.name}"`} that has keyboard focus is disabled; nothing was typed`);
      }
      const window = focused.windowId;
      if (window === undefined) {
        throw notActionable('the field that has keyboard focus belongs to a status item, in no window, and typing goes through a window; fill() sets its text');
      }
      if (options.replace) {
        if (focused.ref === undefined || !focused.actions.includes('TypeText')) {
          throw notActionable(`the ${focused.role ?? 'control'}${focused.name === undefined ? '' : ` "${focused.name}"`} that has keyboard focus takes no text; tap or focus a text field first`);
        }
        if (this.handle !== owner) throw invalidState('type: the context that asked to type closed before the keys went to the driver; nothing was sent');
        const type = (): Promise<unknown> => this.tryRef('type', focused, operation, { value: text, physical: this.options.physicalInput });
        await this.selectAll(focused, window, operation, owner);
        await afterChange('delete the selection', () => this.sendKey('backspace', window, 'delete the selection', operation, owner, focused.ref));
        await afterChange('type', type);
      } else if (focused.ref !== undefined) {
        if (this.handle !== owner) throw invalidState('type: the context that asked to type closed before the keys went to the driver; nothing was sent');
        await this.tryRef('type', focused, operation, { value: text, physical: this.options.physicalInput }).catch((cause: unknown) => Promise.reject(translate(cause, 'type', true)));
      } else {
        await this.sendText(text, window, operation, owner);
      }
    } else if (options.replace) {
      throw notActionable('no field has keyboard focus; tap or focus the field first');
    } else {
      const window = where.kind === 'window' ? where.id : screen.windowId;
      if (window === undefined) return await this.noWindowForKey();
      await this.sendText(text, window, operation, owner);
    }
    await this.settle(operation);
  }

  private async sendText(text: string, window: string, operation: EngineCall, owner: OpenHandle | undefined): Promise<void> {
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    const physical = this.options.physicalInput;
    if (this.handle !== owner) throw invalidState('type: the context that asked to type closed before the keys went to the driver; nothing was sent');
    try {
      await this.input('type', operation, (driver, inputId, timeoutMs) => driver.typeText({ pid, windowId: window, text, physical, inputId, timeoutMs }));
    } catch (cause) {
      if (cause instanceof DriverFailure && cause.notDelivered && cause.details.cause === 'exact_window_focus_unconfirmed') {
        throw notActionable("type: the window is not the app's key window, so keys sent to the app would land in another; nothing was sent");
      }
      throw translate(cause, 'type', true);
    }
  }

  private async selectAll(focused: NodeBinding, window: string, operation: EngineCall, owner: OpenHandle | undefined): Promise<void> {
    try {
      await this.tryRef('selectAll', focused, operation);
    } catch (cause) {
      if (!(cause instanceof DriverFailure && cause.notDelivered && cause.code === 'ACTION_NOT_SUPPORTED')) throw translate(cause, 'select all', true);
      if (!this.options.physicalInput) {
        throw notActionable("the focused field's text cannot be selected through accessibility, and Select All sent to an app in the background selects nothing; use fill(), or set desktop({ physicalInput: true })");
      }
      await this.sendKey(toCombo('ControlOrMeta+a', this.platform), window, 'select all', operation, owner, focused.ref);
    }
  }

  async pressKey(key: string, context: EngineCall): Promise<void> {
    this.requireApp();
    const operation = withDeadline(context);
    const owner = this.handle;
    const combo = toCombo(key, this.platform);
    const where = await this.keyWindow(`press ${key}`, operation);
    const window = where.kind === 'window' ? where.id : (await this.ownWindow(operation))?.id;
    if (window === undefined) return this.noWindowForKey();
    await this.sendKey(combo, window, `press ${key}`, operation, owner);
    await this.settle(operation);
  }

  private async keyWindow(label: string, operation: EngineCall): Promise<Exclude<CallWindow, { kind: 'pendingFirst' }>> {
    if (operation.screenId === undefined) return { kind: 'active' };
    const windows = await this.ownWindows(operation, 'appMustRun');
    const where = this.named(operation, windows);
    if (where.kind === 'pendingFirst') return this.noWindowForKey();
    if (where.kind === 'window') await this.makeKey(where.id, windows, label, operation);
    return where;
  }

  private async noWindowForKey(): Promise<never> {
    if (this.appProcess.pid === undefined || !(await this.appProcess.running(this.appProcess.pid))) throw invalidState('the app is not running; open it with app.open()');
    this.unlessLocked();
    throw notActionable(`${this.appProcess.appName ?? 'the app'} runs but has no window, so no key can reach it; nothing was sent`);
  }

  private async sendKey(combo: string, window: string, label: string, operation: EngineCall, owner: OpenHandle | undefined, focusedRef?: string): Promise<void> {
    const pid = this.appProcess.pid;
    if (pid === undefined) throw invalidState('the app is not running; open it with app.open()');
    const physical = this.options.physicalInput;
    if (this.handle !== owner) throw invalidState(`${label}: the context that asked for the key closed before the key went to the driver; nothing was sent`);
    const paste = this.copied;
    try {
      const optional = {
        ...(focusedRef === undefined ? {} : { focusedRef }),
        ...(this.clipboardHolder === undefined ? {} : { clipboardHolder: this.clipboardHolder }),
        ...(paste === undefined ? {} : { paste }),
      } satisfies Partial<PressOptions>;
      const pressed = await this.input(label, operation, (driver, inputId, timeoutMs) => driver.press({ pid, windowId: window, combo, physical, backgroundEdits: true, inputId, timeoutMs, ...optional }));
      if (pressed.copied !== undefined && this.handle === owner) this.copied = pressed.copied;
    } catch (cause) {
      if (cause instanceof DriverFailure && cause.notDelivered && cause.details.cause === 'exact_window_focus_unconfirmed') {
        throw notActionable(`${label}: the window is not the app's key window, so a key sent to the app would land in another; nothing was sent`);
      }
      throw translate(cause, label, true);
    }
  }

  async screenshot(options: EngineScreenshotOptions, context: EngineCall): Promise<Uint8Array<ArrayBuffer>> {
    this.requireApp();
    if (options.fullPage === true) throw unsupported(FULL_PAGE_REFUSAL);
    const operation = withDeadline(context);
    const screen = await this.capture(operation);
    if (screen === undefined) {
      throw this.appProcess.pid === undefined ? invalidState('the app has no window to capture; open it with app.open()') : notActionable(`${this.appProcess.appName ?? 'the app'} runs but has no window to capture`);
    }
    const { pixels } = await this.pixelsFor(screen, operation, options.clip);
    return pixels.data;
  }

  private async pixelsFor(observed: ProjectedScreen, operation: EngineCall, clip?: EngineScreenshotOptions['clip']): Promise<{ pixels: ObservationPixels & { readonly data: Uint8Array<ArrayBuffer> }; masked: number }> {
    if (observed.windowId === undefined) throw notActionable(`${this.appProcess.appName ?? 'the app'} has no window to capture: a screenshot is of a window, and its status items are in none`);
    const unmasked = (reason: string): ConfigurationError => new ConfigurationError('POLICY_DENIED', `${reason}, so the screenshot is withheld`, { cause: UNMASKED });
    const screen = this.options.interactiveOnly ? await this.capture(operation, observed.windowId, true) : (observed.windowRead ?? observed);
    if (screen?.windowId === undefined) throw new EngineError('ENGINE_FAILURE', 'the window closed before it could be captured', { retryable: false });
    const windowId = screen.windowId;
    if (screen.viewport.width !== observed.viewport.width || screen.viewport.height !== observed.viewport.height) {
      throw new EngineError('ENGINE_FAILURE', 'the window changed size between the read and the capture', { retryable: false });
    }
    const secure = screen.secureRects;
    if (secure === undefined) throw unmasked('a secure field on screen has no bounds to mask');
    if (screen.truncated) {
      if (screen.cutShort && secure.length === 0) throw new EngineError('ENGINE_FAILURE', `the window was read only in part${screen.timedOut ? ', as the read ran out of time' : ''}, so it cannot be shown to hold no secure field`, { retryable: false });
      throw unmasked(
        screen.cutShort
          ? 'the snapshot did not read the whole window, so a secure field may be missing from it'
          : `the window is deeper than desktop({ maxDepth }) reads (${this.options.maxDepth} levels), or holds more than the ${MAX_SNAPSHOT_NODES} elements a snapshot reads, so a secure field may be missing from the read`,
      );
    }
    const directory = await mkdtemp(path.join(this.appProcess.home ?? tmpdir(), 'shot-'));
    try {
      const file = path.join(directory, 'window.png');
      const shot = await this.read('screenshot', operation, (driver, timeoutMs) => driver.screenshot({ windowId, path: file, timeoutMs })).catch((cause: unknown) =>
        Promise.reject(translate(cause, 'screenshot', false)),
      );
      const after = await this.capture(operation, windowId, true).catch((cause: unknown) => {
        if (cause instanceof EngineError && (cause.code === 'OPERATION_TIMEOUT' || cause.code === 'CANCELLED')) throw cause;
        if (secure.length > 0) throw unmasked('the window could not be read again after the capture, so its secure fields cannot be placed');
        throw cause;
      });
      const sameWindow = after !== undefined && after.windowId === windowId && !after.truncated;
      const sameSize = after?.viewport.width === screen.viewport.width && after.viewport.height === screen.viewport.height;
      if (!sameWindow || !sameSize || !sameRects(after.secureRects, secure)) {
        const afterHasUnmaskedRisk =
          after !== undefined && ((after.truncated && !after.cutShort) || after.secureRects?.length !== 0);
        if (secure.length > 0 || afterHasUnmaskedRisk) {
          throw unmasked('the window changed while it was captured, so its secure fields cannot be placed');
        }
        throw new EngineError('ENGINE_FAILURE', 'the window closed or changed size while it was captured', { retryable: false });
      }
      const scale = typeof shot.scale_factor === 'number' && shot.scale_factor > 0 ? shot.scale_factor : 1;
      const raw = new Uint8Array(await readFile(file));
      const expected = { width: Math.round(screen.viewport.width * scale), height: Math.round(screen.viewport.height * scale) };
      const rects: Rect[] = secure.map((rect) => ({ x: rect.x * scale, y: rect.y * scale, width: rect.width * scale, height: rect.height * scale }));
      const scaledClip = clip === undefined ? undefined : { x: clip.x * scale, y: clip.y * scale, width: clip.width * scale, height: clip.height * scale };
      const result = await windowPng(raw, expected, rects, scaledClip);
      if (result.kind === 'mismatch') {
        const mismatch = `the window capture (${await describeCapture(raw)}) does not match the window's ${expected.width}x${expected.height} pixels`;
        if (rects.length > 0) throw unmasked(`${mismatch}, so its secure fields cannot be placed`);
        throw new EngineError('ENGINE_FAILURE', mismatch, { retryable: false });
      }
      if (result.kind === 'outside') {
        throw new TestError('INVALID_ARGUMENT', `the clip (${clip?.width}x${clip?.height} at ${clip?.x}, ${clip?.y}) is outside the ${screen.viewport.width}x${screen.viewport.height} window`);
      }
      if (operation.signal.aborted) throw abortError(operation.signal, 'screenshot');
      return { pixels: { data: result.data, mediaType: 'image/png', scale }, masked: rects.length };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private requireDriver(): DesktopDriver {
    if (this.driver === undefined) throw invalidState('the desktop engine is not initialized');
    return this.driver;
  }

  private read<T>(label: string, operation: Pick<EngineCall, 'signal' | 'timeoutMs'>, start: (driver: DesktopDriver, timeoutMs: number) => Promise<Envelope<T>>): Promise<T> {
    return this.driverCall(start, { label, input: false, signal: operation.signal, timeoutMs: operation.timeoutMs });
  }

  private input<T>(label: string, operation: EngineCall, start: (driver: DesktopDriver, inputId: number, timeoutMs: number) => Promise<Envelope<T>>): Promise<T> {
    const inputId = this.requireDriver().inputId();
    return this.driverCall((driver, timeoutMs) => start(driver, inputId, timeoutMs), {
      label,
      input: true,
      signal: operation.signal,
      timeoutMs: operation.timeoutMs,
      onCutOff: () => this.driver?.cancelInput(inputId),
    });
  }

  private async driverCall<T>(start: (driver: DesktopDriver, timeoutMs: number) => Promise<Envelope<T>>, options: DriverCall): Promise<T> {
    const driver = this.requireDriver();
    if (options.timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', `${options.label}: the operation's budget ran out before it was sent`, { retryable: false, cause: NOT_SENT });
    const driverMs = options.input ? options.timeoutMs : Math.max(options.timeoutMs - READ_ANSWER_MARGIN_MS, options.timeoutMs / 2);
    return await call(() => start(driver, driverMs), options);
  }
}

async function afterChange(label: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (cause) {
    const message = cause instanceof DriverFailure ? `${label}: ${cause.message}` : (cause as Error).message;
    throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${message} (an earlier command of this step changed the app)`, { retryable: false, cause });
  }
}
