/**
 * The Electron surface: one app per attempt, launched by `app.open()` with
 * an empty user-data directory of the attempt's own, its windows read
 * through Chromium's accessibility tree over the DevTools protocol and
 * driven with trusted input events. Everything here goes through the engine
 * contract of `@e2e-dev/core/engine` and the DevTools protocol itself: the
 * engine starts the binary and speaks the protocol with no library between.
 *
 * The state has three lifetimes, each in a module of its own: the worker's
 * (options, executable), the attempt's (its user-data directory and
 * artifacts), and the running app's (`AppProcess` and `Windows`).
 */

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigurationError, Deadline, EngineError, pollCondition, raceAbort, sleep, TestError, validateComputedStyleProperties, withTimeout } from '@e2e-dev/core/engine';
import type {
  ComputedStyleProperty,
  ComputedStyleValues,
  ViewportIntersection,
  VideoSegment,
  EngineAppInfo,
  EngineAttemptContext,
  EngineCleanupContext,
  EngineDoctorCheck,
  EngineDoctorInfo,
  EngineInitInfo,
  EngineObserveOptions,
  EngineScreenshotOptions,
  EnginePrepareInfo,
  EngineSnapshot,
  LocatorAction,
  LocatorExpression,
  NodeRef,
  OperationContext,
  PointerAction,
  SemanticNode,
  ViewportPoint,
} from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, pressKey, swipeWindow, typeText, type ActionContext } from './actions.ts';
import { AppProcess, DISCARD_CLOSE_MS, RESTART_CLOSE_MS, type AppDownload, type LaunchExtra } from './app-process.ts';
import { answerWithin, Budget, withBudget } from './budget.ts';
import { screenshotFile, screenshotName, withPixels } from './capture.ts';
import { DevTools } from './devtools.ts';
import { DialogRouter, type DialogHandler } from './dialogs.ts';
import type { ElectronMainModule } from './fixtures.ts';
import { closedWindow, invalidState, notActionable } from './errors.ts';
import { checkJsonArgument, EvaluateError, functionSource } from './evaluate.ts';
import { ensureFfmpeg } from './ffmpeg.ts';
import { outsideApp } from './file-bound.ts';
import { appPathProblem, describeExecutable, ensureElectronBinary, resolveExecutable } from './executable.ts';
import { locateIn, projectRead, readWindow, type ProjectionContext, type RawRead } from './locate.ts';
import { checkCwd, checkLaunchArguments, type ResolvedElectronOptions } from './options.ts';
import type { WindowMatcher } from './fixtures.ts';
import { Recorder } from './video.ts';
import { ROOT_ID, Windows, type AppWindow } from './windows.ts';

/** How long a read waits for a crashed window to load again. */
const CRASH_RELOAD_WAIT_MS = 2_000;

/** How long the read that hands the trace an action's screen may take. */
const TRACE_READ_MS = 1_000;

/** How long a window gets to say its document's title. */
const TITLE_MS = 1_000;

const NO_EXTRA: LaunchExtra = { args: [], env: {} };

function crashed(): Error {
  return invalidState('the window\'s renderer crashed: reload it from the main process with electron.evaluate, or restart the app');
}

export class ElectronSurface {
  private projectRoot = process.cwd();
  private appInfo: EngineAppInfo = {};
  private runEnv: Readonly<Record<string, string | undefined>> = {};
  private executable: string | undefined;
  private attempt: EngineAttemptContext | undefined;
  private userDataDir: string | undefined;
  /** What `electron.launch()` added to this attempt's launches. */
  private launchExtra: LaunchExtra = NO_EXTRA;
  private uploadsDir: string | undefined;
  private artifactCounter = 0;
  private recorder: Recorder | undefined;
  /** Recordings started this attempt, for their file names. */
  private recordings = 0;
  private readonly devtools = new DevTools();
  private readonly windowList = new Windows();
  private readonly dialogs = new DialogRouter();
  private readonly app: AppProcess;

  constructor(private readonly options: ResolvedElectronOptions) {
    this.app = new AppProcess(options, this.windowList, this.dialogs);
    this.windowList.onShown = (window) => this.recorder?.follow(window?.page);
  }

  // --- run and worker lifecycle ---

  async prepare(info: EnginePrepareInfo): Promise<void> {
    await ensureElectronBinary(info.projectRoot, this.options.executablePath, info.env, info.log, info.signal);
  }

  doctor(info: EngineDoctorInfo): Promise<readonly EngineDoctorCheck[]> {
    const executable = describeExecutable(info.projectRoot, this.options.executablePath, info.env);
    const checks: EngineDoctorCheck[] = [{ id: 'electron', status: executable.status, message: executable.message }];
    const problem = info.app.appPath === undefined ? undefined : appPathProblem(info.projectRoot, info.app.appPath);
    if (problem !== undefined) checks.push({ id: 'electron-app', status: 'fail', message: problem });
    return Promise.resolve(checks);
  }

  async init(info: EngineInitInfo): Promise<void> {
    this.projectRoot = info.projectRoot;
    this.appInfo = info.app;
    this.runEnv = info.env;
    this.executable = resolveExecutable(info.projectRoot, this.options.executablePath, info.env);
    // Checked once here, so a wrong path is one error rather than every test's launch failing.
    const problem = info.app.appPath === undefined ? undefined : appPathProblem(info.projectRoot, info.app.appPath);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
    checkLaunchArguments(info.app.launchArguments);
    checkCwd('electron({ cwd })', info.projectRoot, this.options.cwd, 'INVALID_CONFIG');
  }

  startAttempt(context: EngineAttemptContext): Promise<void> {
    this.attempt = context;
    this.artifactCounter = 0;
    this.recordings = 0;
    this.dialogs.reset();
    this.launchExtra = NO_EXTRA;
    // The app's data lives here for the whole attempt: `app.restart()` keeps it, `app.clearState()` empties it.
    this.userDataDir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-'));
    return Promise.resolve();
  }

  async endAttempt(context: EngineCleanupContext): Promise<void> {
    const uncollected = this.recorder;
    this.recorder = undefined;
    await uncollected?.abandon().catch(() => undefined);
    await this.app.serialized(() => this.app.quit(context, DISCARD_CLOSE_MS));
    const { userDataDir, uploadsDir } = this;
    this.userDataDir = undefined;
    this.uploadsDir = undefined;
    this.attempt = undefined;
    // settleAttempt reported what the attempt's dialogs left; its handlers go with it.
    this.dialogs.reset();
    try {
      // Retried: Chromium's helper processes can still be closing their files in it.
      if (userDataDir !== undefined) rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } finally {
      // Removed even when the user-data directory could not be, so the next attempt never finds this one's files.
      if (uploadsDir !== undefined) rmSync(uploadsDir, { recursive: true, force: true });
    }
  }

  /** A dialog the test's last step opened has no next step to fail: the attempt fails with it, as a step would. */
  async settleAttempt(context: EngineCleanupContext): Promise<void> {
    await answerWithin(this.dialogs.settled(), context.timeoutMs);
    this.failOnDialog();
  }

  async dispose(context: EngineCleanupContext): Promise<void> {
    await this.endAttempt(context);
  }

  // --- the app ---

  /** `app.open()` and `app.restart()`: quits the app if it runs and launches it again on the attempt's app data. */
  async restart(operation: OperationContext): Promise<void> {
    // A dialog the app left unanswered is this step's failure, not one of the next app's.
    this.failOnDialog();
    // Started now: the quit, and a launch or quit ahead in the queue, spend the operation's time too.
    const budget = new Budget(operation, 'app.open');
    return await this.app.serialized(async () => {
      // A call cancelled, or out of time, while it waited for its turn does nothing to the app.
      budget.check();
      await this.app.quit(operation, RESTART_CLOSE_MS);
      await this.launch(operation, budget);
    });
  }

  /** `app.clearState()`: quits the app, empties its data, and launches it again. */
  async reset(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const budget = new Budget(operation, 'app.clearState');
    return await this.app.serialized(async () => {
      budget.check();
      await this.app.quit(operation, DISCARD_CLOSE_MS);
      // A quit that took the rest of the time leaves the app's data as it was.
      budget.check();
      if (this.userDataDir !== undefined) {
        rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        // As private as mkdtemp made it: the app's data is no other local user's to list.
        mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
      }
      await this.launch(operation, budget);
    });
  }

  /** `electron.userDataDir`: the attempt's own directory, there before the app is launched so a test can put data in it. */
  dataDirectory(): string {
    if (this.userDataDir === undefined) throw invalidState('electron.userDataDir is read inside a test: no attempt is running');
    return this.userDataDir;
  }

  /** `electron.launch()`: a fresh launch as `app.open()` does, with `extra` added to this and every later launch of the attempt. */
  async launchWith(extra: LaunchExtra, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const budget = new Budget(operation, 'electron.launch');
    return await this.app.serialized(async () => {
      budget.check();
      // Set in turn with the launches: one already under way starts with what it was asked for.
      this.launchExtra = extra;
      await this.app.quit(operation, RESTART_CLOSE_MS);
      await this.launch(operation, budget);
    });
  }

  /** The project root, which a test's relative paths resolve against. */
  get root(): string {
    return this.projectRoot;
  }

  private async launch(operation: OperationContext, budget: Budget): Promise<void> {
    const { attempt, userDataDir, executable } = this;
    if (attempt === undefined || userDataDir === undefined) throw invalidState('app.open() runs inside a test: no attempt is running');
    if (executable === undefined) throw invalidState('the electron engine was not initialized');
    await this.app.launch({ executable, projectRoot: this.projectRoot, app: this.appInfo, env: this.runEnv, userDataDir, attempt, extra: this.launchExtra }, operation, budget);
    await this.recorder?.snap();
  }

  // --- reading ---

  private projection(): ProjectionContext {
    return { testIdAttribute: this.options.testIdAttribute, open: this.windowList.open() };
  }

  /**
   * Reads the shown window. A window can close between being picked and being
   * read, before its close event arrives: it is discarded and the window shown
   * in its place is read. A window whose renderer crashed answers nothing: the
   * read waits, until `deadline`, for the app to load it again, then says it
   * crashed. Undefined when no window is open.
   */
  private async readShown(deadline: Deadline): Promise<RawRead | undefined> {
    for (;;) {
      const window = this.windowList.current();
      if (window === undefined) return undefined;
      if (this.windowList.isCrashed(window)) {
        const { page } = window;
        let stopListening: () => void = () => undefined;
        const loadedOrClosed = new Promise<void>((resolve) => {
          const stops = [page.on('load', resolve), page.on('close', resolve)];
          stopListening = () => stops.forEach((stop) => stop());
        });
        await answerWithin(loadedOrClosed, deadline.remaining());
        stopListening();
        // A crashed window that closed leaves the one shown in its place to read.
        if (page.isClosed()) continue;
        if (this.windowList.isCrashed(window)) throw crashed();
      }
      // A read the renderer's crash leaves pending would never settle: the crash ends it, and the next pass waits.
      let stopWaiting: () => void = () => undefined;
      const crash = new Promise<'crashed'>((resolve) => {
        stopWaiting = window.page.on('crash', () => resolve('crashed'));
      });
      try {
        const raw = await Promise.race([readWindow(this.devtools, window), crash]);
        if (raw !== 'crashed') return raw;
      } catch (cause) {
        if (!this.closedUnder(window, cause)) throw cause;
      } finally {
        stopWaiting();
      }
    }
  }

  /**
   * Whether work on a window failed because the window closed, which can
   * happen before its close event arrives. It is forgotten here, so the
   * caller goes on with the window shown in its place.
   */
  private closedUnder(window: AppWindow, cause: unknown): boolean {
    if (!window.page.isClosed() && !closedWindow(cause)) return false;
    this.windowList.discard(window.page);
    return true;
  }

  async observe(operation: OperationContext, options?: EngineObserveOptions): Promise<EngineSnapshot> {
    return await withBudget(operation, 'observe', async () => {
      // An observation (the agent's, failure evidence) never waits on a crashed window.
      const raw = await this.readShown(new Deadline(0));
      if (raw === undefined) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } };
      // An observation goes to a model, a report, or a file: never of a local file the app's own pages are not.
      const left = this.leftApp(raw.window);
      if (left !== undefined) throw new ConfigurationError('POLICY_DENIED', left);
      const snapshot = projectRead(raw, 'tree', this.projection());
      return options?.pixels === true ? await withPixels(this.devtools, raw, snapshot, { fullPage: options.fullPage === true }) : snapshot;
    });
  }

  async locate(expression: LocatorExpression, operation: OperationContext): Promise<readonly SemanticNode[]> {
    // An app that is not running has nothing to find, ever: say so rather than let the locator wait out its timeout.
    this.failOnDialog();
    if (!this.app.running) throw this.app.notRunning();
    return await withBudget(operation, 'locate', async (budget) => {
      // A crashed window is waited on briefly, for a reload already under way; every read waiting the whole timeout
      // would make each step of a test whose app crashed take it.
      for (;;) {
        const raw = await this.readShown(new Deadline(Math.min(CRASH_RELOAD_WAIT_MS, budget.waits.remaining())));
        if (raw === undefined) return [];
        const sink = this.attempt?.screen;
        if (sink !== undefined && this.leftApp(raw.window) === undefined) {
          try {
            sink(projectRead(raw, 'tree', this.projection()));
          } catch {
            // The trace is evidence; a sink that throws never fails the step.
          }
        }
        try {
          return await locateIn(this.devtools, raw, expression, this.projection());
        } catch (cause) {
          // The window closed between its read and the query (a popup that closes itself): the window shown in its
          // place is the one to find the node in, as a read that met the closed window does.
          if (!this.closedUnder(raw.window, cause)) throw cause;
        }
      }
    });
  }

  /**
   * Hands the trace the screen an action left, as `locate` hands it the one
   * it matched against: bounded to a second, and never failing the action.
   */
  private async traceScreen(): Promise<void> {
    const sink = this.attempt?.screen;
    if (sink === undefined) return;
    try {
      const raw = await answerWithin(this.readShown(new Deadline(0)), TRACE_READ_MS);
      if (raw !== undefined && this.leftApp(raw.window) === undefined) sink(projectRead(raw, 'tree', this.projection()));
    } catch {
      // The trace is evidence; a read that fails or a sink that throws never fails the step.
    }
  }

  // --- acting ---

  private actions(): ActionContext {
    return {
      devtools: this.devtools,
      windows: this.windowList,
      projectRoot: this.projectRoot,
      uploads: () => {
        this.uploadsDir ??= mkdtempSync(path.join(tmpdir(), 'e2e-electron-uploads-'));
        return this.uploadsDir;
      },
    };
  }

  /** Why the window is not one to observe, trace, or capture: it shows a local file outside the app's directory. */
  private leftApp(window: AppWindow): string | undefined {
    return outsideApp(window.page.url(), this.app.appDirectory);
  }

  /** Fails the step that follows a dialog nothing answered, or whose handler failed. */
  failOnDialog(): void {
    const unhandled = this.dialogs.take();
    if (unhandled !== undefined) throw unhandled;
  }

  private requireWindow(): AppWindow {
    this.failOnDialog();
    if (!this.app.running) throw this.app.notRunning();
    return this.windowList.require();
  }

  /**
   * Every action goes through here: its input within the operation's budget,
   * then time for the UI to settle when an agent acts (it reads the screen
   * right after; a test's own steps verify with `expect`), then the screen
   * it left for the trace.
   */
  private async act(operation: OperationContext, label: string, window: AppWindow, input: (budget: Budget) => Promise<void>): Promise<void> {
    await withBudget(operation, label, (budget) => window.page.exclusive(() => input(budget), budget.deadline));
    if (operation.origin === 'agent') await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
    await this.traceScreen();
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: OperationContext): Promise<void> {
    if (ref.id === ROOT_ID) {
      const window = this.requireWindow();
      if (action.kind === 'scrollIntoView') return;
      if (action.kind !== 'swipe') throw notActionable(`the window takes swipe and scrollIntoView only, not ${action.kind}; act on a node`);
      await this.act(operation, 'swipe', window, (budget) => swipeWindow(this.actions(), window, action, budget));
      return;
    }
    this.failOnDialog();
    const { window, backendNodeId } = this.windowList.bind(ref);
    await this.act(operation, action.kind, window, (budget) => {
      // Bound again once its turn has come: the gesture before it may have loaded another document.
      this.windowList.bind(ref);
      return performOnNode(this.actions(), window, backendNodeId, action, budget);
    });
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: OperationContext): Promise<void> {
    const window = this.requireWindow();
    await this.act(operation, action.kind, window, (budget) => performAtPoint(this.actions(), window, point, action, budget));
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: OperationContext): Promise<void> {
    const window = this.requireWindow();
    await this.act(operation, 'keyboard.type', window, (budget) => typeText(this.actions(), window, text, options.replace, budget));
  }

  async pressKey(key: string, operation: OperationContext): Promise<void> {
    const window = this.requireWindow();
    await this.act(operation, 'keyboard.press', window, (budget) => pressKey(window, key, budget));
  }

  // --- the fixture's keyboard and mouse ---

  /**
   * `electron.keyboard.*` and `electron.mouse.*`: input to the shown window,
   * wherever its focus and pointer are, taking its turn after the gestures
   * before it as every action does.
   */
  async input(label: string, send: (window: AppWindow, budget: Budget) => Promise<void>, operation: OperationContext): Promise<void> {
    const window = this.requireWindow();
    await this.act(operation, label, window, (budget) => send(window, budget));
  }

  // --- windows as tabs ---

  async switchTab(index: number, operation: OperationContext): Promise<void> {
    const window = this.windowList.show(index);
    await withBudget(operation, 'switch window', () => window.page.bringToFront());
  }

  async closeTab(index: number, operation: OperationContext): Promise<void> {
    const window = this.windowList.closable(index);
    await withBudget(operation, 'close window', (budget) => budget.send(() => this.app.closeWindow(window.page)));
  }

  // --- what the fixture asks ---

  /** The app's open windows, in the order they were registered (see `Windows.open`). */
  openWindows(): readonly AppWindow[] {
    return this.windowList.open();
  }

  /** `electron.activeWindow()`: the window `screen` reads. */
  shownWindow(): AppWindow {
    if (!this.app.running) throw this.app.notRunning();
    return this.windowList.require();
  }

  isActiveWindow(window: AppWindow): boolean {
    return this.windowList.isShownPage(window.page);
  }

  /** `window.activate()`: reads and acts in the window from now on. */
  async activateWindow(window: AppWindow, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'activate window', async (budget) => {
      // A call cancelled meanwhile (a waitForWindow whose trigger outlasted the step) shows no other window, one cancelled
      // while the window is raised included: the window `screen` reads changes last.
      budget.check();
      await window.page.bringToFront().catch(() => undefined);
      budget.check();
      this.windowList.activate(window);
    });
  }

  /** `window.close()`: any window, the app's last one too. */
  async closeWindow(window: AppWindow, operation: OperationContext): Promise<void> {
    if (window.page.isClosed()) return;
    await withBudget(operation, 'close window', (budget) => budget.send(() => this.app.closeWindow(window.page)));
  }

  /** `window.evaluate()`: runs test code in the window's page, with the app's own globals. */
  async evaluateInWindow<R, A>(window: AppWindow, fn: (arg: A) => R | Promise<R>, arg: A, operation: OperationContext): Promise<R> {
    this.failOnDialog();
    if (window.page.isClosed()) throw new TestError('ACTION_FAILED', 'window.evaluate: the window has closed');
    checkJsonArgument(arg, 'window.evaluate');
    // Its message is the test's, never read for a pattern.
    const run = window.page.evaluateInPage(functionSource(fn, 'window.evaluate'), arg).catch((cause: unknown) => {
      throw cause instanceof EvaluateError ? new TestError('EVALUATE_FAILED', `window.evaluate: ${cause.message}`, { cause }) : cause;
    });
    // A cancelled step never awaits it.
    run.catch(() => undefined);
    // Not input: a timeout is the function's, and nothing the engine sent may have committed.
    return (await withBudget(operation, 'window.evaluate', () => run)) as R;
  }

  /** `window.reload()`: the window's document loaded again. */
  async reloadWindow(window: AppWindow, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    if (window.page.isClosed()) throw new TestError('ACTION_FAILED', 'window.reload: the window has closed');
    await withBudget(operation, 'window.reload', (budget) => budget.send(() => window.page.reload()));
  }

  /** `electron.window()`: the first open window `which` matches, waited for until the operation's deadline. */
  async findWindow(which: WindowMatcher, operation: OperationContext): Promise<AppWindow> {
    this.failOnDialog();
    if (!this.app.running) throw this.app.notRunning();
    return await this.windowList.find(which, (page) => this.app.windowTitle(page), operation);
  }

  /**
   * `electron.waitForWindow()`: runs `trigger`, waits for a window that was
   * not open before it, and makes that window the active one. The trigger is
   * test code: its error is reported as it is.
   */
  async waitForWindow(trigger: () => Promise<void>, operation: OperationContext): Promise<AppWindow> {
    this.failOnDialog();
    if (!this.app.running) throw this.app.notRunning();
    const before = new Set(this.windowList.open());
    const deadline = new Deadline(operation.timeoutMs);
    const triggerMs = await runTrigger(trigger, deadline, 'electron.waitForWindow', operation);
    const timedOut = (): TestError => new TestError('ACTION_FAILED', `no window opened within ${operation.timeoutMs}ms; the trigger resolved after ${triggerMs}ms`);
    // The wait includes the trigger's own time: a window it opened after that ran out is not taken.
    if (deadline.expired()) throw timedOut();
    let opened: AppWindow | undefined;
    await pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: () => {
        opened = this.windowList.open().find((window) => !before.has(window));
        return Promise.resolve(opened !== undefined);
      },
      onTimeout: timedOut,
    });
    if (opened === undefined) throw invalidState('the window was lost');
    await this.activateWindow(opened, operation);
    return opened;
  }

  /**
   * `window.title()`: the document's title, else the OS window's for a
   * document with none, or one that does not answer as a crashed renderer's
   * does not. Either is a title `electron.window({ title })` matches.
   */
  async windowTitle(window: AppWindow, operation: OperationContext): Promise<string> {
    const document = await answerWithin(window.page.title(), Math.min(TITLE_MS, operation.timeoutMs));
    if (document !== undefined && document !== '') return document;
    return (await this.app.windowTitle(window.page)) ?? '';
  }

  /**
   * The title `expect(electron).toHaveTitle` polls: the document's, read
   * within the operation so a read the deadline cuts off is a timeout and
   * never another title, else the OS window's for a document with none. A
   * window whose renderer crashed is waited on as `readShown` waits on it:
   * briefly, for the app to load it again, and then said to have crashed.
   */
  async currentTitle(window: AppWindow, operation: OperationContext): Promise<string> {
    const { page } = window;
    const read = async (): Promise<string> => {
      const document = await page.title();
      // The OS title is read within the operation too: a main process that answers late has said nothing, not ''.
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
        // A read the renderer's crash leaves pending would never settle: the crash ends it, and the next pass waits.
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

  /** Whether the shown window's renderer crashed: a wait on the window ends with that, where a closing window is waited through. */
  get shownCrashed(): boolean {
    const window = this.windowList.current();
    return window !== undefined && this.windowList.isCrashed(window);
  }

  /** Whether the app is running: a wait on its window goes on through a window closing or loading, and ends when the app is gone. */
  get appRunning(): boolean {
    return this.app.running;
  }

  /** `electron.onDialog()`: answers the app's dialogs from now on, until what it returns is called. */
  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  /** Runs a function in the app's main process. */
  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A, operation: OperationContext): Promise<R> {
    this.failOnDialog();
    // Started outside the bound, so a failure of the function's own is reported as it is.
    const run = this.app.evaluate(fn, arg);
    // A cancelled step never awaits it.
    run.catch(() => undefined);
    // Not input: a timeout is the function's, and nothing the engine sent may have committed.
    return await withBudget(operation, 'electron.evaluate', () => run);
  }

  // --- reads of one node ---

  async readStyle(ref: NodeRef, properties: readonly ComputedStyleProperty[], operation: OperationContext): Promise<ComputedStyleValues> {
    const requested = validateComputedStyleProperties(properties);
    const { window, backendNodeId } = this.windowList.bind(ref);
    return await withBudget(operation, 'read computed style', () => this.devtools.callOn(window.page, backendNodeId, 'readStyle', requested));
  }

  async viewportIntersection(ref: NodeRef, operation: OperationContext): Promise<ViewportIntersection> {
    const { window, backendNodeId } = this.windowList.bind(ref);
    return await withBudget(operation, 'measure viewport intersection', () => this.devtools.callOn(window.page, backendNodeId, 'viewportIntersection'));
  }

  // --- history ---

  /** `app.back()`: the shown window's previous history entry, when it has one. */
  async back(operation: OperationContext): Promise<void> {
    const window = this.requireWindow();
    await this.act(operation, 'back', window, async (budget) => {
      const { session } = window.page;
      const { currentIndex, entries } = await session.send('Page.getNavigationHistory');
      const previous = entries[currentIndex - 1];
      if (previous === undefined) throw notActionable('the window has no page to go back to');
      const { page } = window;
      const before = { document: page.generation, withinDocument: page.sameDocumentNavigations, inChildFrames: page.childFrameNavigations };
      await budget.send(() => session.send('Page.navigateToHistoryEntry', { entryId: previous.id }));
      // The command answers as the navigation starts: the step ends once the window shows the entry, a document that
      // loaded or, for an entry of the same document (a fragment, pushState, at the same URL too), the navigation to it,
      // as web()'s back waits for load. An entry only a frame inside the page made moves no part of the page's own
      // document, and is at the URL the window shows: a frame's navigation ends the step only while the window shows
      // the entry's URL, so a frame of the page being left that navigates on its own does not end a back to another
      // URL. The history's current entry cannot tell: it names the pending entry as soon as the command answers. Out of
      // time, the window may already be on its way to the entry (a document that committed and is still loading): a
      // timeout, which the budget reports as a back that may have happened, so the next step checks the window first.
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
    });
  }

  // --- downloads ---

  /**
   * Runs `trigger` and waits for the next download the app starts to finish,
   * then copies the file into the attempt's artifacts. The trigger is test
   * code: its error is reported as it is.
   */
  async waitForDownload(trigger: () => Promise<void>, operation: OperationContext): Promise<{ readonly path: string; readonly absolutePath: string; readonly suggestedFilename: string }> {
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a download is waited for inside a test');
    this.failOnDialog();
    const deadline = new Deadline(operation.timeoutMs);
    const unanswered = (): TestError => new TestError('ACTION_FAILED', `no download finished within ${operation.timeoutMs}ms: the app's main process did not answer`);
    // Read in the main process, which a busy app keeps from answering: each read ends with the wait. Its timeout is an
    // operation timeout, which the poll takes for a read the deadline cut off when it started with under a tick left.
    const readTimedOut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'electron.waitForDownload: the app\'s main process did not answer', { retryable: false });
    // A step cancelled while the app was asked ends then, as cancelled.
    const downloads = (): Promise<readonly AppDownload[]> =>
      raceAbort(() => withTimeout(this.app.downloads(), Math.max(1, deadline.remaining()), readTimedOut), operation.signal, 'electron.waitForDownload');
    // Any other read that timed out had time to answer in: the main process did not.
    const blocked = (cause: unknown): unknown => (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT' ? unanswered() : cause);
    const before = (await downloads().catch((cause: unknown) => Promise.reject(blocked(cause)))).length;
    // A trigger never runs once the wait is out of time, or its step was cancelled while the app was asked.
    // Worded as raceAbort words the same cancel.
    if (operation.signal.aborted) throw new EngineError('CANCELLED', 'electron.waitForDownload cancelled', { retryable: false });
    if (deadline.expired()) throw unanswered();
    const triggerMs = await runTrigger(trigger, deadline, 'electron.waitForDownload', operation);
    const timedOut = (): TestError => new TestError('ACTION_FAILED', `no download finished within ${operation.timeoutMs}ms; the trigger resolved after ${triggerMs}ms`);
    // The wait includes the trigger's own time, as the window wait's does.
    if (deadline.expired()) throw timedOut();
    let finished: AppDownload | undefined;
    // The last read starts at the deadline with almost no time: the poll ends that one with the ordinary timeout.
    await pollCondition({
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
    }).catch((cause: unknown) => Promise.reject(blocked(cause)));
    if (finished === undefined) throw invalidState('the download was lost');
    if (finished.state !== 'completed') throw new EngineError('ENGINE_FAILURE', `the download of ${finished.filename} was ${finished.state}`, { retryable: false });
    this.artifactCounter += 1;
    const relative = path.posix.join('downloads', `${String(this.artifactCounter).padStart(3, '0')}-${path.basename(finished.filename).replace(/[^A-Za-z0-9._-]+/g, '-') || 'download'}`);
    const absolute = path.join(attempt.artifactsDir, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    copyFileSync(finished.path, absolute);
    return { path: relative, absolutePath: absolute, suggestedFilename: finished.filename };
  }

  // --- pixels ---

  /** The window's viewport, or with `options` its whole page, cut to their clip. */
  async screenshot(label: string | undefined, operation: OperationContext, options?: EngineScreenshotOptions): Promise<string> {
    const window = this.requireWindow();
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a screenshot is taken inside a test');
    return await withBudget(operation, 'screenshot', async () => {
      this.artifactCounter += 1;
      return await screenshotFile(this.devtools, window, attempt.artifactsDir, screenshotName(this.artifactCounter, label), () => this.leftApp(window), options);
    });
  }

  // --- video ---

  /** Starts a recording: of the shown window now, and of each one shown after it, through a relaunch too. */
  async startVideo(operation: OperationContext): Promise<void> {
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a video is recorded inside a test');
    if (this.recorder !== undefined) throw invalidState('a video is already recording');
    const ffmpeg = await withBudget(operation, 'video start', () => ensureFfmpeg(this.runEnv, operation.signal));
    this.recordings += 1;
    const name = this.recordings === 1 ? 'video' : `video-part${this.recordings}`;
    // Never pixels of a local file outside the app's directory, as no screenshot is.
    const recorder = new Recorder(ffmpeg, attempt.artifactsDir, path.posix.join('video', `${name}.webm`), (page) => outsideApp(page.url(), this.app.appDirectory) === undefined);
    this.recorder = recorder;
    recorder.follow(this.windowList.current()?.page);
  }

  async stopVideo(): Promise<readonly VideoSegment[]> {
    const recorder = this.recorder;
    this.recorder = undefined;
    return (await recorder?.stop()) ?? [];
  }
}

/**
 * Runs a wait's trigger, test code, within the wait's deadline, and returns
 * how long it took. A trigger still running at the deadline fails the wait
 * and is left to finish on its own; its error, before then, is its own.
 */
async function runTrigger(trigger: () => Promise<void>, deadline: Deadline, api: string, operation: OperationContext): Promise<number> {
  const started = Date.now();
  // A step cancelled before its trigger runs never runs it; one cancelled while it runs ends then, as cancelled, not at
  // its timeout.
  await raceAbort(
    () => {
      // Test code: a trigger written in JavaScript, or one that does not return its promise, returns none.
      const running = (async () => await trigger())();
      running.catch(() => undefined);
      return withTimeout(running, Math.max(1, deadline.remaining()), () => new TestError('ACTION_FAILED', `${api} exceeded its timeout of ${operation.timeoutMs}ms while its trigger ran`));
    },
    operation.signal,
    api,
  );
  return Date.now() - started;
}
