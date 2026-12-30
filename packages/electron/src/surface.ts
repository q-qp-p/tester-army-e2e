import { mkdirSync, mkdtempSync, openAsBlob } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { callAborted, Deadline, EngineError, isTimeoutReason, parseKey, pollCondition, raceAbort, sleep, TestError, waitDeadline, withTimeout } from '@e2e-dev/core/engine';
import type {
  EngineCall,
  EngineDisposeOptions,
  EngineEvent,
  EngineObserveOptions,
  EngineScreenList,
  EngineScreenshotOptions,
  EngineSnapshot,
  LocatorAction,
  LocatorExpression,
  NodeRef,
  PointerAction,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  VideoSegment,
} from '@e2e-dev/core/engine';
import { closedAlone, performAtPoint, performOnNode, pressKey, swipeWindow, typeText, type ActionContext } from './actions.ts';
import { AppProcess, DISCARD_CLOSE_MS, RESTART_CLOSE_MS, type AppDownload, type AppEvents } from './app-process.ts';
import { answerWithin, Budget, withBudget } from './budget.ts';
import { screenshotBytes, withPixels } from './capture.ts';
import { desktopDriver, driverCall, requireAccessibility, type DesktopDriver } from './desktop-driver.ts';
import { DevTools } from './devtools.ts';
import { DialogRouter, type DialogHandler } from './dialogs.ts';
import type { ElectronMainModule, ElectronMenuItem } from './fixtures.ts';
import { closedWindow, invalidState, notActionable, tornDown } from './errors.ts';
import { checkJsonArgument, EvaluateError, functionSource } from './evaluate.ts';
import { ensureFfmpeg } from './ffmpeg.ts';
import { menuItems, pressMenuPath } from './menu.ts';
import { nativeCombo } from './native-keys.ts';
import { locateIn, readWindow, snapshotOf, type ReadContext, type WindowRead } from './locate.ts';
import { checkLaunchOptions, type ElectronAppOptions, type LaunchExtra, type ResolvedElectronOptions } from './options.ts';
import { retryWhileCommitting } from './page.ts';
import { Recorder } from './video.ts';
import { closedScreen, ROOT_ID, Windows, type AppWindow } from './windows.ts';

const FRAME_INPUT = new Set(['mouse.move', 'mouse.wheel', 'hover', 'longPress', 'dragTo', 'swipe', 'swipeTo']);

const TOUCH_FRAME_INPUT = new Set(['tap', 'doubleTap', 'multiTap', 'check', 'uncheck', 'setInputFiles', 'setInputFilePayloads']);

const KEYBOARD_INPUT = new Set(['fill', 'clear', 'press', 'keyboard.type', 'keyboard.press', 'keyboard.insertText', 'keyboard.down', 'keyboard.up']);

const CRASH_RELOAD_WAIT_MS = 2_000;
const WINDOW_POLL_MS = 50;

const TRACE_READ_MS = 1_000;

const TITLE_MS = 1_000;
const TITLE_FLOOR_MS = 100;

const UNLOCK_MS = 5_000;
const UNLOCK_RETRY_MS = 100;
const LOCKED = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);

const NO_EXTRA: LaunchExtra = { args: [], env: {} };

function nativeDriver(what: string): DesktopDriver {
  const driver = desktopDriver(what);
  requireAccessibility(driver, what);
  return driver;
}

function crashed(): Error {
  return invalidState('the window\'s renderer crashed: reload it from the main process with app.evaluate, or restart the app');
}

async function removeDirectory(directory: string, withinMs: number, check?: () => void): Promise<void> {
  if (process.platform !== 'win32') return await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const deadline = new Deadline(withinMs);
  for (;;) {
    try {
      return await rm(directory, { recursive: true, force: true });
    } catch (error) {
      if (!LOCKED.has((error as NodeJS.ErrnoException).code ?? '') || deadline.expired()) throw error;
    }
    await sleep(Math.min(UNLOCK_RETRY_MS, deadline.remaining()));
    check?.();
  }
}

export interface SurfaceSetup {
  readonly projectRoot: string;
  readonly app: ElectronAppOptions;
  readonly executable: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly traced?: boolean;
  readonly onEvent?: (event: EngineEvent) => void;
  readonly installed?: string;
  readonly released?: () => void;
}

export interface FinishedDownload {
  readonly path: string;
  readonly suggestedFilename: string;
}

export class ElectronSurface {
  private readonly userDataDir: string;
  private scratchDir: string | undefined;
  private downloads = 0;
  private recorder: Recorder | undefined;
  private recordings = 0;
  private versions: Readonly<Record<string, string>> | undefined;
  private disposed: Promise<void> | undefined;
  private readonly devtools = new DevTools();
  private readonly windowList = new Windows();
  private readonly dialogs: DialogRouter;
  private readonly app: AppProcess;
  private readonly events: AppEvents;

  constructor(
    private readonly options: ResolvedElectronOptions,
    private readonly setup: SurfaceSetup,
  ) {
    this.dialogs = new DialogRouter((error) => this.emit({ type: 'error', error }));
    this.app = new AppProcess(options, this.windowList, this.dialogs);
    this.windowList.onShown = (window) => this.recorder?.follow(window?.page);
    this.events = {
      log: (event) => this.emit(event),
      navigated: (url) => this.emit({ type: 'navigation', line: url }),
      versions: (facts) => {
        this.versions = facts;
      },
    };
    this.userDataDir = mkdtempSync(path.resolve(tmpdir(), 'e2e-electron-'));
  }

  private emit(event: EngineEvent): void {
    try {
      this.setup.onEvent?.(event);
    } catch {
    }
  }

  private scratch(): string {
    this.scratchDir ??= mkdtempSync(path.join(tmpdir(), 'e2e-electron-artifacts-'));
    return this.scratchDir;
  }

  dispose(_options: EngineDisposeOptions): Promise<void> {
    this.disposed ??= this.end();
    return this.disposed;
  }

  private async end(): Promise<void> {
    let failure: { error: unknown } | undefined;
    try {
      const uncollected = this.recorder;
      this.recorder = undefined;
      await uncollected?.abandon().catch(() => undefined);
      await this.app.lifecycle.run(() => this.app.quit({ timeoutMs: DISCARD_CLOSE_MS }, DISCARD_CLOSE_MS));
    } catch (error) {
      failure = { error };
    }
    for (const directory of [this.userDataDir, this.scratchDir]) {
      if (directory === undefined) continue;
      try {
        await removeDirectory(directory, UNLOCK_MS);
      } catch (error) {
        failure ??= { error };
      }
    }
    this.setup.released?.();
    if (failure !== undefined) throw failure.error;
  }

  async flush(call: EngineCall): Promise<void> {
    await answerWithin(this.dialogs.settled(), call.timeoutMs);
  }

  info(): Readonly<Record<string, string>> {
    if (this.versions !== undefined) return this.versions;
    const { installed } = this.setup;
    return installed === undefined ? {} : { electron: installed };
  }

  async openApp(options: unknown, operation: EngineCall): Promise<void> {
    const { restart, extra } = checkLaunchOptions(options, this.root);
    const budget = new Budget(operation, 'app.open');
    return await this.app.lifecycle.run(async () => {
      budget.check();
      if (!restart) await budget.run(() => this.app.waitForPendingExit(budget));
      if (this.app.running && !restart) {
        if (extra !== undefined) throw new TestError('INVALID_ARGUMENT', 'the app is already running; pass { restart: true } or call app.close() first');
        return;
      }
      if (restart) await this.app.quit(operation, RESTART_CLOSE_MS);
      await this.launch(operation, budget, extra ?? NO_EXTRA);
    }, operation.signal);
  }

  async closeApp(operation: EngineCall): Promise<void> {
    const budget = new Budget(operation, 'app.close');
    return await this.app.lifecycle.run(async () => {
      budget.check();
      await this.app.quit(operation, RESTART_CLOSE_MS);
    }, operation.signal);
  }

  async reset(operation: EngineCall): Promise<void> {
    const budget = new Budget(operation, 'context.storage.clear');
    budget.check();
    return await this.app.lifecycle.run(async () => {
      budget.check();
      await this.app.quit(operation, DISCARD_CLOSE_MS);
      budget.check();
      this.checkOpen();
      await removeDirectory(this.userDataDir, Math.min(UNLOCK_MS, budget.deadline.remaining()), () => budget.check());
      mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
    }, operation.signal);
  }

  dataDirectory(): string {
    return this.userDataDir;
  }

  get root(): string {
    return this.setup.projectRoot;
  }

  private checkOpen(): void {
    if (this.disposed !== undefined) throw invalidState('the context has closed');
  }

  private async launch(operation: EngineCall, budget: Budget, extra: LaunchExtra): Promise<void> {
    this.checkOpen();
    const { executable, projectRoot, app, env } = this.setup;
    await this.app.launch({ executable, projectRoot, app, env, userDataDir: this.userDataDir, events: this.events, extra }, operation, budget);
    await this.recorder?.snap();
  }

  private readContext(): ReadContext {
    return { testIdAttribute: this.options.testIdAttribute };
  }

  private async readTarget(screen: string | undefined, deadline: Deadline): Promise<WindowRead | undefined> {
    return await this.inTarget(screen, deadline, (window) => readWindow(this.devtools, window, 'tree', this.readContext()));
  }

  private async inTarget<T>(screen: string | undefined, deadline: Deadline, read: (window: AppWindow) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    let named: AppWindow | undefined;
    for (;;) {
      const where = this.windowList.resolve(screen);
      if (where.kind === 'none') {
        if (deadline.expired()) return undefined;
        if (!this.app.running) throw this.app.notRunning();
        named = undefined;
        await sleep(Math.min(WINDOW_POLL_MS, deadline.remaining()), signal);
        continue;
      }
      if (where.kind === 'closed') throw closedScreen(where.screen);
      const { window } = where;
      if (window.page.touchEmulationError !== undefined) throw window.page.touchEmulationError;
      if (named !== undefined && window !== named) throw new TestError('ACTION_FAILED', 'the window closed while it was read');
      if (screen !== undefined) named = window;
      if (this.windowList.isCrashed(window)) {
        const { page } = window;
        let stopListening: () => void = () => undefined;
        const loadedOrClosed = new Promise<void>((resolve) => {
          const stops = [page.on('load', resolve), page.on('close', resolve)];
          stopListening = () => stops.forEach((stop) => stop());
        });
        await answerWithin(loadedOrClosed, deadline.remaining());
        stopListening();
        if (page.isClosed()) continue;
        if (this.windowList.isCrashed(window)) throw crashed();
      }
      let stopWaiting: () => void = () => undefined;
      const crash = new Promise<'crashed'>((resolve) => {
        stopWaiting = window.page.on('crash', () => resolve('crashed'));
      });
      try {
        const raw = await Promise.race([read(window), crash]);
        if (raw !== 'crashed') return raw;
      } catch (cause) {
        if (!this.closedUnder(window, cause)) throw cause;
      } finally {
        stopWaiting();
      }
    }
  }

  private async readThroughNavigation(screen: string | undefined, budget: Budget): Promise<WindowRead | undefined> {
    for (;;) {
      try {
        return await this.readTarget(screen, new Deadline(0));
      } catch (cause) {
        const navigated = cause instanceof EngineError ? cause.code === 'NODE_STALE' : tornDown(cause);
        if (!navigated || !budget.live() || budget.waits.expired()) throw cause;
      }
    }
  }

  private closedUnder(window: AppWindow, cause: unknown): boolean {
    if (!window.page.isClosed() && !closedWindow(cause)) return false;
    this.windowList.discard(window.page);
    return true;
  }

  async observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    if (!this.app.running) throw this.app.notRunning();
    return await withBudget(operation, 'observe', async (budget) => {
      const raw = await this.readThroughNavigation(operation.screenId, budget);
      if (raw === undefined) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } };
      const snapshot = snapshotOf(raw, this.windowList.open());
      return options.pixels === true
        ? await withPixels(raw, snapshot, {
          fullPage: options.fullPage === true,
          ...(options.scale === undefined ? {} : { scale: options.scale }),
        })
        : snapshot;
    });
  }

  async locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    if (!this.app.running) throw this.app.notRunning();
    return await withBudget(operation, 'locate', async (budget) => {
      const traced = this.setup.traced === true;
      const located = await this.inTarget(operation.screenId, new Deadline(Math.min(CRASH_RELOAD_WAIT_MS, budget.waits.remaining())), (window) => locateIn(this.devtools, window, expression, this.readContext(), traced), operation.signal);
      if (located === undefined) throw invalidState('the app has no open window');
      if (traced && located.screen !== undefined) this.emit({ type: 'snapshot', snapshot: snapshotOf(located.screen, this.windowList.open()) });
      return located.nodes;
    });
  }

  private async traceScreen(screen: string | undefined): Promise<void> {
    if (this.setup.traced !== true) return;
    try {
      const raw = await answerWithin(this.readTarget(screen, new Deadline(0)), TRACE_READ_MS);
      if (raw !== undefined) this.emit({ type: 'snapshot', snapshot: snapshotOf(raw, this.windowList.open()) });
    } catch {
    }
  }

  private actions(operation: EngineCall): ActionContext {
    return {
      devtools: this.devtools,
      windows: this.windowList,
      projectRoot: this.setup.projectRoot,
      screen: operation.screenId,
      touchscreen: this.options.touchscreen,
      chromiumMajor: this.chromiumMajor(),
    };
  }

  private chromiumMajor(): number | undefined {
    const major = Number.parseInt(this.versions?.['chromium'] ?? '', 10);
    return Number.isNaN(major) ? undefined : major;
  }

  private requireWindow(operation: EngineCall, { crashedOk = false }: { readonly crashedOk?: boolean } = {}): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    const where = this.windowList.resolve(operation.screenId);
    if (where.kind === 'none') throw invalidState('the app has no open window');
    if (where.kind === 'closed') throw closedScreen(where.screen);
    if (where.window.page.touchEmulationError !== undefined) throw where.window.page.touchEmulationError;
    if (!crashedOk && this.windowList.isCrashed(where.window)) throw crashed();
    return where.window;
  }

  private async act(operation: EngineCall, label: string, window: AppWindow, input: (budget: Budget) => Promise<void>): Promise<void> {
    const { page } = window;
    let release: (() => void) | undefined;
    try {
      await withBudget(operation, label, (budget) => page.exclusive(async () => {
        if (page.touchEmulationError !== undefined) throw page.touchEmulationError;
        const needsFrames = FRAME_INPUT.has(label) || (this.options.touchscreen && TOUCH_FRAME_INPUT.has(label));
        const hiddenThrottled = process.platform === 'linux' || (process.platform === 'win32' && this.options.touchscreen);
        if (hiddenThrottled && needsFrames && !(await this.app.windowVisible(page))) {
          budget.check();
          release = page.keepDrawing();
        }
        if (KEYBOARD_INPUT.has(label)) {
          await page.takeKeyboard(() => budget.check());
          budget.check();
        }
        await input(budget);
      }, budget.deadline));
    } finally {
      release?.();
    }
    if (operation.origin === 'agent') await this.settle(operation);
    await this.traceScreen(operation.screenId);
  }

  private async settle(operation: EngineCall): Promise<void> {
    try {
      await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
    } catch (cause) {
      if (!isTimeoutReason(operation.signal.reason)) throw cause;
    }
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    if (ref.id === ROOT_ID) {
      const window = this.requireWindow(operation);
      if (action.kind === 'scrollIntoView') return;
      if (action.kind !== 'swipe') throw notActionable(`the window takes swipe and scrollIntoView only, not ${action.kind}; act on a node`);
      await this.act(operation, 'swipe', window, (budget) => swipeWindow(this.actions(operation), window, action, budget));
      return;
    }
    const { window, node } = this.windowList.bind(ref, operation.screenId);
    await this.act(operation, action.kind, window, async (budget) => {
      this.windowList.bind(ref, operation.screenId);
      return await performOnNode(this.actions(operation), window, await this.devtools.backendNodeOf(window.page, node), action, budget);
    });
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, action.kind, window, (budget) => performAtPoint(this.actions(operation), window, point, action, budget));
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, 'keyboard.type', window, (budget) => typeText(this.actions(operation), window, text, options.replace, budget));
  }

  async pressKey(key: string, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, 'keyboard.press', window, (budget) => pressKey(window, key, budget));
  }

  async pressNativeKey(key: string, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation, { crashedOk: true });
    nativeCombo(key);
    const driver = nativeDriver('a native key press');
    await this.act(operation, 'keyboard.press', window, async (budget) => {
      const combo = nativeCombo(key, window.page.keyboard.modifiers());
      const windowId = await this.app.osWindowId(window.page);
      if (windowId === undefined) throw notActionable('a native key goes to an OS window, and the active window is a view inside one: activate the window that holds it');
      const pid = this.app.pid();
      await driverCall(driver, budget, true, (call) => driver.press({ pid, windowId, combo, physical: false, ...call }));
      const pressed = parseKey(key)?.key;
      if (pressed !== undefined) window.page.keyboard.forget(pressed.kind === 'named' ? pressed.name : pressed.char);
    });
  }

  async menuItems(operation: EngineCall): Promise<readonly ElectronMenuItem[]> {
    const driver = nativeDriver('app.menu');
    const pid = this.app.pid();
    return await withBudget(operation, 'app.menu.items', async (budget) => menuItems(await driverCall(driver, budget, false, ({ timeoutMs }) => driver.menuBar(pid, timeoutMs))));
  }

  async clickMenu(menuPath: readonly (string | RegExp)[], operation: EngineCall): Promise<void> {
    const driver = nativeDriver('app.menu');
    const pid = this.app.pid();
    await withBudget(operation, 'app.menu.click', (budget) => pressMenuPath(driver, budget, pid, menuPath));
    await this.traceScreen(operation.screenId);
  }

  async input(label: string, send: (window: AppWindow, budget: Budget) => Promise<void>, operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation);
    await this.act(operation, label, window, (budget) => send(window, budget));
  }

  async screens(operation: EngineCall): Promise<EngineScreenList> {
    const screens = await this.windowList.screens((window) => this.windowTitle(window, operation));
    if (operation.screenId !== undefined && !this.app.running) throw this.app.notRunning();
    return screens;
  }

  screenWindow(screen: string | undefined, options: { readonly allowFailedTouch?: boolean } = {}): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    const where = this.windowList.resolve(screen);
    switch (where.kind) {
      case 'window':
        if (options.allowFailedTouch !== true && where.window.page.touchEmulationError !== undefined) throw where.window.page.touchEmulationError;
        return where.window;
      case 'closed':
        throw closedScreen(where.screen);
      case 'none':
        throw new TestError('ACTION_FAILED', 'the app has no open window; context.screens() lists the open ones');
    }
  }

  waitedScreenWindow(screen: string | undefined): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    if (this.windowList.open().length === 0) throw invalidState('the app has no open window');
    return this.screenWindow(screen);
  }

  async activateWindow(window: AppWindow, operation: EngineCall): Promise<void> {
    await withBudget(operation, 'activate window', async (budget) => {
      budget.check();
      await window.page.bringToFront().catch(() => undefined);
      budget.check();
      this.windowList.activate(window);
    });
  }

  async closeWindow(window: AppWindow, operation: EngineCall): Promise<void> {
    if (window.page.isClosed()) return;
    await withBudget(operation, 'close window', (budget) => budget.send(() => this.app.closeWindow(window.page)));
  }

  async evaluateInWindow<R, A>(window: AppWindow, fn: (arg: A) => R | Promise<R>, arg: A, operation: EngineCall): Promise<R> {
    const api = 'screen.evaluate';
    if (window.page.isClosed()) throw new TestError('ACTION_FAILED', `${api}: the window has closed`);
    checkJsonArgument(arg, api);
    const navigations = window.page.documentNavigations;
    const run = window.page.evaluateInPage(functionSource(fn, api), arg).catch((cause: unknown) => {
      throw cause instanceof EvaluateError ? new TestError('EVALUATE_FAILED', `${api}: ${cause.message}`, { cause }) : cause;
    });
    run.catch(() => undefined);
    return (await withBudget(operation, api, async (budget) => {
      try {
        return await run;
      } catch (cause) {
        if (!(cause instanceof TestError) && closedWindow(cause) && (await closedAlone(window.page, budget, navigations))) throw new TestError('ACTION_FAILED', `${api}: the window has closed`, { cause });
        throw cause;
      }
    })) as R;
  }

  async reloadWindow(window: AppWindow, operation: EngineCall): Promise<void> {
    const api = 'screen.reload';
    if (window.page.isClosed()) throw new TestError('ACTION_FAILED', `${api}: the window has closed`);
    const { page } = window;
    await withBudget(operation, api, (budget) => page.reload(budget, operation.signal, page.isGuest() ? () => this.app.reloadGuest(page, () => budget.check()) : undefined));
  }

  private async windowTitle(window: AppWindow, operation: EngineCall): Promise<string> {
    const startedMs = Date.now();
    const timeoutMs = Math.max(TITLE_FLOOR_MS, operation.timeoutMs);
    const document = this.windowList.isCrashed(window) ? undefined : await answerWithin(window.page.title(), Math.min(TITLE_MS, timeoutMs));
    if (document !== undefined && document !== '') return document;
    return (await answerWithin(this.app.windowTitle(window.page), timeoutMs - (Date.now() - startedMs))) ?? '';
  }

  async currentTitle(window: AppWindow, operation: EngineCall): Promise<string> {
    const { page } = window;
    const read = async (): Promise<string> => {
      const document = await page.title();
      return document !== '' ? document : await this.app.answeredWindowTitle(page);
    };
    return await withBudget(operation, 'window title', async (budget) => {
      for (;;) {
        if (this.windowList.isCrashed(window)) {
          let stopListening: () => void = () => undefined;
          const loadedOrClosed = new Promise<void>((resolve) => {
            const stops = [page.on('load', resolve), page.on('close', resolve)];
            stopListening = () => stops.forEach((stop) => stop());
          });
          await answerWithin(loadedOrClosed, Math.min(CRASH_RELOAD_WAIT_MS, budget.waits.remaining()));
          stopListening();
          if (page.isClosed()) throw invalidState('the window closed');
          if (this.windowList.isCrashed(window)) throw crashed();
        }
        let stopWaiting: () => void = () => undefined;
        const crash = new Promise<'crashed'>((resolve) => {
          stopWaiting = page.on('crash', () => resolve('crashed'));
        });
        try {
          const title = await Promise.race([read(), crash]);
          if (title !== 'crashed' || !this.windowList.isCrashed(window)) return title;
        } finally {
          stopWaiting();
        }
      }
    });
  }

  screenCrashed(screen: string | undefined): boolean {
    const where = this.windowList.resolve(screen);
    return where.kind === 'window' && this.windowList.isCrashed(where.window);
  }

  get appRunning(): boolean {
    return this.app.running;
  }

  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A, operation: EngineCall): Promise<R> {
    const run = this.app.evaluate(fn, arg);
    run.catch(() => undefined);
    return await withBudget(operation, 'app.evaluate', () => run);
  }

  async measureViewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection> {
    const { window, node } = this.windowList.bind(ref, operation.screenId);
    if (window.page.touchEmulationError !== undefined) throw window.page.touchEmulationError;
    return await withBudget(operation, 'measure viewport intersection', async () =>
      this.devtools.viewportIntersection(window.page, await this.devtools.backendNodeOf(window.page, node), this.chromiumMajor()),
    );
  }

  async back(operation: EngineCall): Promise<void> {
    const window = this.requireWindow(operation, { crashedOk: true });
    await this.act(operation, 'back', window, async (budget) => {
      const { page } = window;
      const { session } = page;
      const { previous, before } = await retryWhileCommitting(
        async () => {
          const { currentIndex, entries } = await session.send('Page.getNavigationHistory');
          const entry = entries[currentIndex - 1];
          if (entry === undefined) throw notActionable('the window has no page to go back to');
          const snapshot = { document: page.generation, withinDocument: page.sameDocumentNavigations, inChildFrames: page.childFrameNavigations };
          await budget.send(() => session.send('Page.navigateToHistoryEntry', { entryId: entry.id }));
          return { previous: entry, before: snapshot };
        },
        budget.waits,
        operation.signal,
        () => {
          if (budget.sent) budget.withdraw();
        },
      );
      await pollCondition({
        deadline: budget.waits,
        signal: operation.signal,
        negated: false,
        evaluate: () => {
          if (page.generation !== before.document) return Promise.resolve(page.hasLoaded);
          if (page.sameDocumentNavigations !== before.withinDocument) return Promise.resolve(true);
          return Promise.resolve(page.childFrameNavigations !== before.inChildFrames && page.url() === previous.url);
        },
        onTimeout: () => new EngineError('OPERATION_TIMEOUT', 'the window did not show its previous page in time', { retryable: false }),
      });
      const failure = page.generation === before.document ? undefined : page.loadFailure();
      if (failure !== undefined) throw failure;
    });
  }

  async waitForDownload(trigger: () => Promise<void>, operation: EngineCall): Promise<FinishedDownload> {
    const deadline = waitDeadline(operation.timeoutMs);
    const unanswered = (): TestError => new TestError('ACTION_FAILED', `no download finished within ${operation.timeoutMs}ms: the app's main process did not answer`);
    const readTimedOut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'context.waitForDownload: the app\'s main process did not answer', { retryable: false });
    const downloads = (): Promise<readonly AppDownload[]> =>
      raceAbort(() => withTimeout(this.app.downloads(), Math.max(1, deadline.remaining()), readTimedOut), operation.signal, 'context.waitForDownload');
    const blocked = (cause: unknown): unknown => (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT' ? unanswered() : cause);
    const before = (await downloads().catch((cause: unknown) => Promise.reject(blocked(cause)))).length;
    if (operation.signal.aborted) throw callAborted(operation.signal, 'context.waitForDownload');
    if (deadline.expired()) throw unanswered();
    const triggerMs = await runTrigger(trigger, deadline, 'context.waitForDownload', operation);
    const timedOut = (): TestError => new TestError('ACTION_FAILED', `no download finished within ${operation.timeoutMs}ms; the trigger resolved after ${triggerMs}ms`);
    if (deadline.expired()) throw timedOut();
    let finished: AppDownload | undefined;
    await raceAbort(() => pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: async () => {
        const next = (await downloads())[before];
        if (next === undefined || next.state === 'progressing') return false;
        finished = next;
        return true;
      },
      onTimeout: timedOut,
    }), operation.signal, 'context.waitForDownload').catch((cause: unknown) => Promise.reject(blocked(cause)));
    if (finished === undefined) throw invalidState('the download was lost');
    if (finished.state === 'interrupted') throw new TestError('ACTION_FAILED', `download failed: Electron interrupted the download of ${finished.filename} before it finished`);
    if (finished.state !== 'completed') throw new EngineError('ENGINE_FAILURE', `the download of ${finished.filename} was ${finished.state}`, { retryable: false });
    let data: Blob | undefined;
    try {
      const copies = path.join(this.scratch(), 'downloads');
      mkdirSync(copies, { recursive: true });
      this.downloads += 1;
      const copy = path.join(copies, String(this.downloads));
      await copyFile(finished.path, copy);
      data = await openAsBlob(copy);
    } catch {
    }
    if (operation.signal.aborted) throw callAborted(operation.signal, 'context.waitForDownload');
    if (deadline.expired()) throw timedOut();
    if (data !== undefined) this.emit({ type: 'download', data, suggestedFilename: finished.filename });
    return { path: finished.path, suggestedFilename: finished.filename };
  }

  async screenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    const window = this.requireWindow(operation);
    const region = options.fullPage === true || options.clip !== undefined ? options : undefined;
    const png = await withBudget(operation, 'screenshot', () => screenshotBytes(window, region));
    return new Blob([png], { type: 'image/png' });
  }

  async startVideo(operation: EngineCall): Promise<void> {
    if (this.recorder !== undefined) throw invalidState('a video is already recording');
    const ffmpeg = await withBudget(operation, 'video start', () => ensureFfmpeg(this.setup.env, operation.signal));
    this.recordings += 1;
    const recorder = new Recorder(ffmpeg, this.scratch(), path.join('video', `video-${this.recordings}.webm`));
    this.recorder = recorder;
    recorder.follow(this.windowList.current()?.page);
  }

  async stopVideo(): Promise<readonly VideoSegment[]> {
    const recorder = this.recorder;
    this.recorder = undefined;
    const recorded = (await recorder?.stop()) ?? [];
    return await Promise.all(recorded.map(async ({ file, startedAt }) => ({ data: await openAsBlob(file, { type: 'video/webm' }), startedAt })));
  }
}

async function runTrigger(trigger: () => Promise<void>, deadline: Deadline, api: string, operation: EngineCall): Promise<number> {
  const started = Date.now();
  await raceAbort(
    () => {
      const running = (async () => await trigger())();
      running.catch(() => undefined);
      return withTimeout(running, Math.max(1, deadline.remaining()), () => new TestError('ACTION_FAILED', `${api} exceeded its timeout of ${operation.timeoutMs}ms while its trigger ran`));
    },
    operation.signal,
    api,
  );
  return Date.now() - started;
}
