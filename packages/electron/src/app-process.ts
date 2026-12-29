import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import { Deadline, EngineError, OperationQueue, raceAbort, TestError, type EngineCall, type EngineEvent, type LogLocation } from '@e2e-dev/core/engine';
import { consoleText, exceptionEvent, levelOf, locationOf, type Connection, type Session } from '@e2e-dev/dom/cdp';
import { emulateTouch, followOtherRenderers, holdFirstWindows, holdNewWindows, startWindow, touchEmulationError } from './devtools.ts';
import { answerWithin, Budget } from './budget.ts';
import { HeldInput } from './cdp/input.ts';
import { nextFrame } from './in-page/node-ops.ts';
import { releaseArguments } from './console-text.ts';
import type { DialogRouter } from './dialogs.ts';
import type { ElectronMainModule } from './fixtures.ts';
import { closedWindow, invalidState, notActionable, unsupported } from './errors.ts';
import { ElectronProcess, type ProcessExit } from './launcher.ts';
import { EvaluateError } from './evaluate.ts';
import { MainProcess } from './main-process.ts';
import { REFUSED_ENV, type ElectronAppOptions, type LaunchExtra, type ResolvedElectronOptions } from './options.ts';
import { PageTarget, retryWhileCommitting } from './page.ts';
import { screenId, type AppWindow, type Windows } from './windows.ts';

const HELD_LOG_LIMIT = 500;

const HELD_LOG_CHARS = 1_048_576;

export const DISCARD_CLOSE_MS = 1_000;

export const RESTART_CLOSE_MS = 5_000;

export type AppLogEvent = Extract<EngineEvent, { readonly type: 'console' | 'pageError' | 'system' }>;

type HeldKind = 'errors' | 'errorsAndWarnings' | 'other' | 'traceOnly';

export interface AppEvents {
  log(event: AppLogEvent): void;
  navigated(url: string): void;
  versions(facts: Readonly<Record<string, string>>): void;
}

export interface LaunchSetup {
  readonly executable: string;
  readonly projectRoot: string;
  readonly app: ElectronAppOptions;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly userDataDir: string;
  readonly events: AppEvents;
  readonly extra?: LaunchExtra;
}

const ANSWER_MS = 500;

const QUIT_POLL_MS = 100;

const EXIT_WAIT_MS = 2_000;

const FAILURE_ANSWER_MS = 250;

const FAILURE_REPORT_MS = 3 * FAILURE_ANSWER_MS;

const DOWNLOADS_SETUP_MS = 2_000;

const VISIBILITY_MS = 25;

const TITLE_MS = 1_000;

const FIRST_FRAME_MS = 1_000;

const INSPECTOR_CONNECT_MS = 5_000;

const INSPECTOR_GRACE_MS = 500;

const QUOTED_STDERR_LINES = 20;

const QUOTED_LINE_CHARS = 500;

interface RunningApp {
  readonly process: ElectronProcess;
  readonly main: Promise<MainProcess | undefined>;
  readonly withoutMain: () => void;
  readonly pages: Map<string, PageTarget>;
  wakeLaunch?: () => void;
  readonly held: HeldInput;
  quitting: boolean;
}

interface AppReport {
  readonly log: (page: PageTarget | undefined, event: AppLogEvent) => void;
  navigated(url: string): void;
  current(): boolean;
}

export interface AppDownload {
  readonly filename: string;
  readonly path: string;
  readonly state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
}

export class AppProcess {
  private app: RunningApp | undefined;
  private exit: string | undefined;
  private exiting: Promise<unknown> | undefined;
  readonly lifecycle = new OperationQueue();

  constructor(
    private readonly options: ResolvedElectronOptions,
    private readonly windows: Windows,
    private readonly dialogs: DialogRouter,
  ) {}

  get running(): boolean {
    return this.app !== undefined;
  }

  async waitForPendingExit(budget: Budget): Promise<void> {
    const app = this.app;
    if (app === undefined) return;
    const main = await app.main;
    if (main === undefined) return;
    const exited = app.process.exited.then(() => 'exited' as const);
    await Promise.all(this.windows.open().map(({ page }) => closing(app, page, budget, exited)));
    while (this.app === app) {
      budget.check();
      const probe = main.evaluate(() => new Promise<boolean>((resolve) => setImmediate(() => resolve(Reflect.get(globalThis, Symbol.for('e2e.quitting')) === true))), undefined).catch((cause: unknown) => {
        if (!closedWindow(cause)) throw cause;
        return true;
      });
      const answer = await answerWithin(Promise.race([probe, exited]), Math.min(ANSWER_MS, budget.deadline.remaining()));
      if (answer === 'exited') break;
      if (answer !== undefined) app.quitting = answer;
      if (!app.quitting) break;
      if ((await answerWithin(exited, Math.min(QUIT_POLL_MS, budget.deadline.remaining()))) === 'exited') break;
    }
    budget.check();
  }

  notRunning(): Error {
    const { exit } = this;
    return invalidState(exit === undefined ? 'the app is not running: open it with app.open()' : `the app quit on its own${exit === '' ? '' : ` ${exit}`}: open it again with app.open()`);
  }

  async quit(budget: { readonly timeoutMs: number }, graceMs: number, exitWaitMs = EXIT_WAIT_MS): Promise<void> {
    const exiting = this.exiting;
    this.exiting = undefined;
    if (exiting !== undefined) await answerWithin(exiting, EXIT_WAIT_MS);
    const app = this.app;
    this.app = undefined;
    this.exit = undefined;
    this.windows.clear();
    if (app === undefined) return;
    await stop(app, Math.min(budget.timeoutMs, graceMs), exitWaitMs);
    if (app.process.ended === undefined && exitWaitMs < EXIT_WAIT_MS) this.exiting = app.process.exited;
  }

  async launch(setup: LaunchSetup, operation: EngineCall, budget = new Budget(operation, 'app.open')): Promise<void> {
    budget.check();
    const available = budget.waits.remaining();
    const timeout = Math.max(1, available - Math.min(FAILURE_REPORT_MS, available / 2));
    const deadline = new Deadline(timeout);
    let started: ReturnType<AppProcess['start']>;
    let opened = false;
    try {
      started = this.start(setup);
    } catch (cause) {
      throw new EngineError('ENGINE_FAILURE', `could not launch ${setup.executable}: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
    }
    const { app, launched, attached } = started;
    this.app = app;
    const quitEarly = app.process.exited.then(() => {
      throw new Error('the app quit');
    });
    quitEarly.catch(() => undefined);
    const unattached = attached.then(
      () => new Promise<never>(() => undefined),
      (cause: unknown) => {
        if (closedWindow(cause)) return new Promise<never>(() => undefined);
        throw new EngineError('ENGINE_FAILURE', `could not attach to the app's windows: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
      },
    );
    unattached.catch(() => undefined);
    try {
      const open = (): PageTarget[] => this.windows.open().map((window) => window.page);
      const window = (): Promise<PageTarget> => raceAbort(() => Promise.race([loaded(app, open, deadline, operation.signal), quitEarly, unattached]), operation.signal, 'waiting for the first window to load');
      let first = await window();
      opened = true;
      const left = (): number => Math.max(1, budget.waits.remaining());
      await raceAbort(() => Promise.race([this.setUp(app, setup, left), quitEarly]), operation.signal, 'setting up the app');
      do {
        while (first.isClosed()) first = await window();
        const shown = first;
        await raceAbort(() => Promise.race([inputReady(shown, deadline, left), quitEarly]), operation.signal, 'waiting for the first window to run its scripts and draw');
      } while (first.isClosed());
      this.windows.startOn(this.windows.show(open().indexOf(first)));
    } catch (cause) {
      const exited = app.process.ended;
      const main = exited === undefined ? await answerWithin(app.main, FAILURE_ANSWER_MS) : undefined;
      const ready = main === undefined ? undefined : await answerWithin(main.evaluate(({ app: electronApp }) => electronApp.isReady(), undefined), FAILURE_ANSWER_MS);
      const stuck = [...app.pages.values()].filter((page) => !this.windows.has(page)).length;
      await this.quit({ timeoutMs: 0 }, 0, FAILURE_ANSWER_MS);
      if (cause instanceof EngineError) throw cause;
      if (exited !== undefined && !budget.waits.expired()) await answerWithin(app.process.exited, budget.waits.remaining());
      throw launchError(setup, app.process, { exited, ready, stuck, timeout, opened }, cause);
    } finally {
      launched();
    }
  }

  private async setUp(app: RunningApp, setup: LaunchSetup, left: () => number): Promise<void> {
    setTimeout(() => {
      if (!app.process.inspectorSeen) app.withoutMain();
    }, INSPECTOR_GRACE_MS).unref();
    const main = await answerWithin(app.main, Math.min(left(), INSPECTOR_GRACE_MS + INSPECTOR_CONNECT_MS));
    const downloads = path.join(setup.userDataDir, 'Downloads');
    if (main === undefined) {
      if (app.process.ended === undefined) setup.events.log({ type: 'system', level: 'warning', text: `[engine] ${NO_INSPECTOR}` });
      await answerWithin(app.process.browser.root.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }), Math.min(left(), DOWNLOADS_SETUP_MS));
    } else {
      await placeDownloads(main, downloads, Math.min(left(), DOWNLOADS_SETUP_MS));
      await watchQuit(app, main, Math.min(left(), ANSWER_MS));
      await keepWindowsDrawing(main, Math.min(left(), ANSWER_MS));
    }
    const versions = await answerWithin(readVersions(app, main), left());
    if (versions !== undefined) setup.events.versions(versions);
  }

  private start(setup: LaunchSetup): { readonly app: RunningApp; readonly launched: () => void; readonly attached: Promise<void> } {
    const { appPath, launchArguments } = setup.app;
    const hold = appPath === undefined ? undefined : { ...holdFirstWindows(setup.userDataDir), entry: path.resolve(setup.projectRoot, appPath) };
    const args = [
      `--user-data-dir=${setup.userDataDir}`,
      ...(this.options.touchscreen ? ['--touch-events=enabled'] : []),
      ...(hold === undefined ? [] : [...hold.args, hold.entry]),
      ...(launchArguments ?? []),
      ...(setup.extra?.args ?? []),
    ];
    const process = new ElectronProcess({ executable: setup.executable, args, cwd: path.resolve(setup.projectRoot, setup.extra?.cwd ?? this.options.cwd ?? '.'), env: launchEnv(setup.env, [this.options.env, setup.extra?.env ?? {}]) });
    let withoutMain: () => void = () => undefined;
    const none = new Promise<undefined>((resolve) => {
      withoutMain = () => resolve(undefined);
    });
    void process.exited.then(withoutMain);
    const log = (type: string, text: string, location: LogLocation | undefined): void => {
      if (text.trim() !== '') watched.log(undefined, { type: 'console', level: levelOf(type), text: `[main] ${text}`, ...(location === undefined ? {} : { location }) });
    };
    const connected = process.inspector.then((address) => MainProcess.connect(address, INSPECTOR_CONNECT_MS, log)).catch(() => undefined);
    const main = Promise.race([connected, none]);
    process.onWaitingForInspector(() => void connected.then((client) => client?.release(ANSWER_MS)));
    void process.exited.then(() => connected.then((client) => client?.close()));
    const app: RunningApp = { process, main, withoutMain, pages: new Map(), held: new HeldInput(), quitting: false };
    const watched = this.watch(app, setup.events, hold?.release);
    return { app, launched: watched.launched, attached: watched.attached };
  }

  private watch(app: RunningApp, events: AppEvents, releaseFile: string | undefined): { readonly log: AppReport['log']; readonly launched: () => void; readonly attached: Promise<void> } {
    const { root } = app.process.browser;
    const current = (): boolean => this.app === app;
    const replaced = (): boolean => this.app !== undefined && this.app !== app;
    const windowOf = new WeakMap<PageTarget, AppWindow | undefined>();
    const held: { readonly page: PageTarget | undefined; readonly event: AppLogEvent; readonly kind: HeldKind; readonly chars: number }[] = [];
    let launching = true;
    const release = (): void => {
      if (launching || replaced()) return;
      const waiting: typeof held = [];
      for (const next of held.splice(0)) {
        if (next.page !== undefined && !windowOf.has(next.page)) {
          waiting.push(next);
          continue;
        }

        const window = next.page === undefined ? undefined : windowOf.get(next.page);
        const { event } = next;
        events.log(window === undefined || event.type === 'system' ? event : { ...event, screenId: screenId(window), ...(this.windows.isFirst(window) ? { firstScreen: true } : {}) });
      }

      held.push(...waiting);
    };
    const report: AppReport = {
      log: (page, event) => {
        if (replaced() || page?.url().startsWith('devtools://')) return;
        const kind = heldKind(event);
        held.push({ page, event, kind, chars: heldChars(event) });

        const same = held.filter((each) => each.kind === kind);
        let count = same.length;
        let total = same.reduce((sum, each) => sum + each.chars, 0);
        for (const oldest of same) {
          if (count === 1 || (count <= HELD_LOG_LIMIT && total <= HELD_LOG_CHARS)) break;
          held.splice(held.indexOf(oldest), 1);
          count -= 1;
          total -= oldest.chars;
        }

        release();
      },
      navigated: (url) => {
        if (current()) events.navigated(url);
      },
      current,
    };
    const adopt = async (info: Protocol.Target.TargetInfo, sessionId: string): Promise<void> => {
      const session = app.process.browser.session(sessionId);
      if (info.type !== 'page' || app.pages.has(info.targetId)) {
        session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
        return;
      }
      const page = new PageTarget(info.targetId, session, info.url, info.openerId === undefined ? undefined : app.pages.get(info.openerId), app.held, this.options.touchscreen);
      app.pages.set(info.targetId, page);
      let window: AppWindow | undefined;
      try {
        session.on('Page.domContentEventFired', () => app.wakeLaunch?.());
        await this.follow(page, report, app.process.browser);
        if (current() && !page.isClosed()) {
          window = this.windows.add(page);
          app.wakeLaunch?.();
        }
      } finally {
        windowOf.set(page, window);
        release();
      }
    };
    root.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => void adopt(targetInfo, sessionId).catch(() => undefined));
    root.on('Target.targetInfoChanged', ({ targetInfo }) => {
      const changed = app.pages.get(targetInfo.targetId);
      changed?.navigated(targetInfo.url);
      changed?.typed(targetInfo.type);
      changed?.focusKeyboardWith(targetInfo.type === 'webview' ? webviewFocus(app, changed, targetInfo.parentId) : undefined);
      if (targetInfo.url !== '') app.wakeLaunch?.();
    });
    root.on('Target.targetDestroyed', ({ targetId }) => {
      app.pages.get(targetId)?.destroyed(() => staysOpen(app));
      app.pages.delete(targetId);
    });
    void root.send('Target.setDiscoverTargets', { discover: true }).catch(() => undefined);
    const attached = holdNewWindows(root, releaseFile);
    void app.process.exited.then((exit) => {
      for (const page of app.pages.values()) page.emit('close');
      app.pages.clear();
      if (!current()) return;
      this.app = undefined;
      this.windows.clear();
      this.exit = describeExit(exit);
    });
    return {
      log: report.log,
      attached,
      launched: () => {
        launching = false;
        release();
      },
    };
  }

  private async follow(page: PageTarget, report: AppReport, browser: Connection): Promise<void> {
    const { session } = page;
    const { log } = report;
    let mainFrame: string | undefined;
    const navigatedTo = (url: string): void => {
      page.navigated(url);
      if (this.windows.isShownPage(page)) report.navigated(url);
    };
    session.on('Runtime.consoleAPICalled', (event) => {
      releaseArguments(session, event.args);
      const text = consoleText(event.args);
      const location = locationOf(event.stackTrace);
      if (text.trim() !== '') log(page, { type: 'console', level: levelOf(event.type), text, ...(location === undefined ? {} : { location }) });
    });
    session.on('Log.entryAdded', ({ entry }) => {
      releaseArguments(session, entry.args);
      if (entry.text.trim() !== '') log(page, { type: 'console', level: entry.level === 'verbose' ? 'debug' : levelOf(entry.level), text: entry.text, traceOnly: true });
    });
    session.on('Runtime.exceptionThrown', ({ exceptionDetails }) => log(page, exceptionEvent(exceptionDetails)));
    session.on('Page.javascriptDialogOpening', ({ type, message }) => {
      const answer = async (accept: boolean): Promise<void> => {
        await retryWhileCommitting(() => session.send('Page.handleJavaScriptDialog', { accept }), new Deadline(ANSWER_MS));
      };
      if ((type !== 'alert' && type !== 'confirm') || !report.current()) {
        void answer(type === 'beforeunload').catch(() => undefined);
        return;
      }
      log(page, { type: 'system', level: 'info', text: `${type} dialog opened: ${message}` });
      this.dialogs.dispatch({ type, message, answer });
    });
    session.on('Inspector.targetCrashed', () => {
      this.windows.markCrashed(page);
      page.crashed();
      log(page, { type: 'pageError', error: { name: 'Crash', message: 'a window\'s renderer crashed', stack: '' } });
      page.emit('crash');
    });
    session.on('Page.loadEventFired', () => {
      this.windows.markLoaded(page);
      page.markLoaded();
    });
    session.on('Runtime.executionContextsCleared', () => page.documentChanged());
    session.on('Page.frameNavigated', ({ frame }) => {
      if (frame.parentId !== undefined) {
        page.navigatedInChildFrame();
        return;
      }
      mainFrame = frame.id;
      page.documentChanged();
      page.navigatedToDocument(frame.unreachableUrl);
      navigatedTo(frame.url + (frame.urlFragment ?? ''));
    });
    session.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
      if (frameId !== mainFrame) {
        if (mainFrame !== undefined) page.navigatedInChildFrame();
        return;
      }
      page.navigatedWithinDocument();
      navigatedTo(url);
    });
    const { touchscreen } = this.options;
    const recordTouchFailure = (scope: 'window' | 'frame', cause: unknown): void => {
      if (closedWindow(cause) || page.isClosed()) return;
      const error = touchEmulationError(scope, cause);
      log(page, { type: 'system', level: 'error', text: error.message });
      page.failTouchEmulation(scope, error);
    };
    followOtherRenderers(page, session, browser, touchscreen, (cause, scope) => recordTouchFailure(scope, cause));
    const touch = touchscreen ? emulateTouch(session).catch((cause: unknown) => recordTouchFailure('window', cause)) : undefined;
    const enabled = startWindow(session);
    for (const start of [
      session.send('Page.getFrameTree').then(({ frameTree }) => {
        mainFrame ??= frameTree.frame.id;
      }),
      session.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]) {
      start.catch(() => undefined);
    }
    await Promise.all([enabled, touch]);
  }

  private async main(app: RunningApp): Promise<MainProcess> {
    const main = await app.main;
    if (main === undefined) throw unsupported(NO_INSPECTOR);
    return main;
  }

  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const main = await this.main(app);
    try {
      return await main.evaluate(fn, arg);
    } catch (cause) {
      const exiting = this.app === app && (closedWindow(cause) || /Execution context was destroyed/.test(String(cause)));
      if (exiting) await answerWithin(app.process.exited, ANSWER_MS);
      if (this.app !== app) throw new EngineError('INVALID_STATE', 'the app quit while app.evaluate ran', { retryable: false, cause });
      if (!(cause instanceof EvaluateError)) throw cause;
      throw new TestError('EVALUATE_FAILED', `app.evaluate: ${cause.message}`, { cause });
    }
  }

  async downloads(): Promise<readonly AppDownload[]> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    return await (await this.main(app)).evaluate(() => (globalThis as { e2eDownloads?: AppDownload[] }).e2eDownloads ?? [], undefined);
  }

  async windowVisible(page: PageTarget): Promise<boolean> {
    const visible = this.evaluate(({ BrowserWindow, webContents }, targetId) => {
      const contents = webContents.fromDevToolsTargetId(targetId);
      if (contents === undefined) return false;
      const window = BrowserWindow.fromWebContents(contents);
      return window !== null && window.isVisible() && !window.isMinimized();
    }, page.targetId);
    return (await answerWithin(visible, VISIBILITY_MS)) === true;
  }

  async windowTitle(page: PageTarget): Promise<string | undefined> {
    const main = this.app === undefined ? undefined : await answerWithin(this.app.main, TITLE_MS);
    if (main === undefined) return undefined;
    const title = await answerWithin(
      main.evaluate(osWindowTitle, page.targetId),
      TITLE_MS,
    );
    return title ?? undefined;
  }

  async answeredWindowTitle(page: PageTarget): Promise<string> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const main = await app.main;
    if (main === undefined) return '';
    return (await main.evaluate(osWindowTitle, page.targetId)) ?? '';
  }

  pid(): number {
    const pid = this.app?.process.pid;
    if (pid === undefined) throw this.notRunning();
    return pid;
  }

  async osWindowId(page: PageTarget): Promise<string | undefined> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const source = await (await this.main(app)).evaluate(mediaSourceId, page.targetId);
    return source === undefined ? undefined : /^window:(\d+):/.exec(source)?.[1];
  }

  async reloadGuest(page: PageTarget, check: () => void): Promise<void> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const main = await answerWithin(app.main, ANSWER_MS);
    check();
    if (main === undefined) {
      await page.session.send('Runtime.evaluate', { expression: 'location.reload()' });
      return;
    }
    await main.evaluate(({ webContents }, targetId) => webContents.fromDevToolsTargetId(targetId)?.reload(), page.targetId);
  }

  async closeWindow(page: PageTarget): Promise<void> {
    const app = this.app;
    if (app === undefined) throw this.notRunning();
    const gone = page.isClosed() ? Promise.resolve() : page.next('close');
    const main = await answerWithin(app.main, ANSWER_MS);
    const guest = page.isGuest();
    const closed = await main
      ?.evaluate(async ({ webContents }, { targetId, webview }) => {
        const contents = webContents.fromDevToolsTargetId(targetId);
        if (contents === undefined || contents.isDestroyed()) return webview;
        const destroyed = new Promise<void>((resolve) => contents.once('destroyed', () => resolve()));
        contents.close({ waitForBeforeUnload: false });
        if (webview) await destroyed;
        return true;
      }, { targetId: page.targetId, webview: guest })
      .catch(() => false);
    if (closed !== true) await app.process.browser.root.send('Target.closeTarget', { targetId: page.targetId });
    else if (guest) page.emit('close');
    await gone;
  }
}

function quotedLine(line: string): string {
  return line.length <= QUOTED_LINE_CHARS ? line : `(a line of ${line.length} characters)`;
}

const NO_INSPECTOR =
  'the app\'s main process opened no inspector, so app.evaluate and context.waitForDownload cannot run in it and windows are known by their document titles only: a packaged app built with the EnableNodeCliInspectArguments fuse off ignores --inspect';

async function stop(app: RunningApp, graceMs: number, exitWaitMs: number): Promise<void> {
  const { process } = app;
  if (process.ended !== undefined) return;
  if (graceMs > 0 && (await quitGracefully(app, graceMs))) return;
  process.killNow();
  await answerWithin(process.exited, exitWaitMs);
}

async function quitGracefully(app: RunningApp, graceMs: number): Promise<boolean> {
  const { process } = app;
  const main = await answerWithin(app.main, ANSWER_MS);
  if (main === undefined) {
    void process.browser.root.send('Browser.close').catch(() => undefined);
  } else {
    await answerWithin(
      main.evaluate(({ webContents }) => {
        for (const contents of webContents.getAllWebContents()) contents.on('will-prevent-unload', (event) => event.preventDefault());
      }, undefined),
      Math.min(graceMs, ANSWER_MS),
    );
    void main.evaluate(({ app: electronApp }) => electronApp.quit(), undefined).catch(() => undefined);
  }
  return (await answerWithin(process.exited, graceMs)) !== undefined;
}

async function loaded(app: RunningApp, pages: () => PageTarget[], deadline: Deadline, signal: AbortSignal): Promise<PageTarget> {
  try {
    while (!signal.aborted && app.process.ended === undefined) {
      const changed = new Promise<void>((resolve) => {
        app.wakeLaunch = resolve;
      });
      const open = pages();
      const ready = await Promise.all(open.map((page) => parsed(page, app.process.browser.root, new Deadline(Math.min(ANSWER_MS, deadline.remaining())))));
      const first = open.find((page, index) => ready[index] === true && !page.isClosed());
      if (first !== undefined) return first;
      if (deadline.expired()) break;
      await answerWithin(changed, Math.min(100, deadline.remaining()));
    }
    throw new Error('no window loaded');
  } finally {
    delete app.wakeLaunch;
  }
}

async function parsed(page: PageTarget, root: Session, deadline: Deadline): Promise<boolean> {
  const read = await answerWithin(page.session.send('Runtime.evaluate', { expression: '[document.readyState, location.href]', returnByValue: true }), deadline.remaining());
  if (read === undefined) return false;
  const [state, address] = read.result.value as [string, string];
  if (address === 'about:blank') {
    const info = await answerWithin(root.send('Target.getTargetInfo', { targetId: page.targetId }), deadline.remaining());
    if (info === undefined) return false;
    const { url } = info.targetInfo;
    if (url !== address) return false;
  }
  return state === 'interactive' || state === 'complete';
}

async function inputReady(page: PageTarget, deadline: Deadline, left: () => number): Promise<void> {
  await answerWithin(page.evaluate(scriptsRan), deadline.remaining());
  await answerWithin(page.evaluate(nextFrame), Math.min(left(), FIRST_FRAME_MS));
}

function scriptsRan(): Promise<void> | undefined {
  const [entry] = performance.getEntriesByType('navigation');
  if (document.readyState === 'complete' || (entry instanceof PerformanceNavigationTiming && entry.domContentLoadedEventEnd > 0)) return undefined;
  return new Promise((resolve) => addEventListener('DOMContentLoaded', () => setTimeout(resolve, 0), { once: true }));
}

function launchError(
  setup: LaunchSetup,
  process: ElectronProcess,
  seen: { readonly exited: ProcessExit | undefined; readonly ready: boolean | undefined; readonly stuck: number; readonly timeout: number; readonly opened: boolean },
  cause: unknown,
): EngineError {
  const { appPath } = setup.app;
  const output = stderrQuote(process);
  if (process.spawnError !== undefined) {
    return new EngineError('ENGINE_FAILURE', `could not launch ${setup.executable}${appPath === undefined ? '' : ` with ${appPath}`}: ${process.spawnError.message}`, { retryable: false, cause: process.spawnError });
  }
  if (seen.exited !== undefined) {
    const how = describeExit(seen.exited);
    return new EngineError('INVALID_STATE', `the app quit ${seen.opened ? 'right after it opened its first window' : 'before it opened a window'}${how === '' ? '' : ` (${how})`}${noDisplayHint(output)}${output}`, { retryable: false, cause });
  }
  const timeout = (message: string) => new EngineError('INVALID_STATE', `${message}${keychainHint()}${output}`, { retryable: false, cause });
  if (seen.ready === false) {
    return timeout(`Electron did not become ready within ${seen.timeout}ms (its ready event never fired), so the app opened no window`);
  }
  if (seen.stuck > 0) {
    return timeout(`the app opened no window that loaded a page within ${seen.timeout}ms: ${seen.stuck} window${seen.stuck === 1 ? ' has' : 's have'} loaded nothing yet`);
  }
  return timeout(`the app opened no window within ${seen.timeout}ms`);
}

function stderrQuote(process: ElectronProcess): string {
  const lines = process.stderrTail(QUOTED_STDERR_LINES).map(quotedLine);
  return lines.length === 0 ? '' : `. The app wrote to stderr:\n${lines.join('\n')}`;
}

function noDisplayHint(output: string): string {
  return /Missing X server|Unable to open X display|cannot open display/i.test(output) ? ': there is no display, and Electron has no headless mode; run under a virtual display such as xvfb-run' : '';
}

function keychainHint(): string {
  return process.platform === 'darwin' ? ' (an app that waits on a keychain prompt opens none: add \'--use-mock-keychain\' to app.launchArguments)' : '';
}

function describeExit({ code, signal }: ProcessExit): string {
  if (signal !== null) return `on ${signal}`;
  return code !== null ? `with exit code ${code}` : '';
}

function osWindowTitle({ BrowserWindow, webContents }: ElectronMainModule, targetId: string): string | undefined {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (contents === undefined) return undefined;
  const window = BrowserWindow.fromWebContents(contents);
  return window instanceof BrowserWindow && window.webContents.id === contents.id ? window.getTitle() : undefined;
}

function webviewFocus(app: RunningApp, guest: PageTarget, embedderId: string | undefined): (check: () => void) => Promise<void> {
  let contentsId: Promise<number | undefined> | undefined;
  return async (check) => {
    const embedder = embedderId === undefined ? undefined : app.pages.get(embedderId);
    if (embedder === undefined || embedder.isClosed()) throw notActionable(WEBVIEW_UNFOCUSED);
    await embedder.takeKeyboard(check);
    contentsId ??= app.main.then((main) => main?.evaluate(({ webContents }, targetId) => webContents.fromDevToolsTargetId(targetId)?.id, guest.targetId)).catch(() => undefined);
    const id = (await contentsId) ?? null;
    check();
    const { result } = await embedder.session.send('Runtime.evaluate', { expression: `(${FOCUS_WEBVIEW})(${JSON.stringify({ contentsId: id, url: guest.url() })})`, returnByValue: true });
    if (result.value !== true) throw notActionable(WEBVIEW_UNFOCUSED);
  };
}

const WEBVIEW_UNFOCUSED = 'keyboard input to this screen goes through its <webview> element, and that element did not take focus in the window that holds it, so the keys would reach another element';

const FOCUS_WEBVIEW = String(({ contentsId, url }: { readonly contentsId: number | null; readonly url: string }): boolean => {
  type Webview = HTMLElement & { getWebContentsId(): number; getURL(): string };
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const shadowOf = (element: Element): ShadowRoot | null => element.shadowRoot ?? closed?.get(element) ?? null;
  const webviews: Webview[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of root.querySelectorAll('*')) {
      if (element.localName === 'webview' && element instanceof HTMLElement) webviews.push(element as Webview);
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  const shows = (webview: Webview): boolean => {
    try {
      return contentsId === null ? webview.getURL() === url : webview.getWebContentsId() === contentsId;
    } catch {
      return false;
    }
  };
  const matches = webviews.filter(shows);
  const webview = matches.length === 1 ? matches[0] : undefined;
  if (webview === undefined) return false;
  const focused = (): Element | null => {
    let active = document.activeElement;
    while (active !== null && active.localName !== 'webview') {
      const inner = shadowOf(active)?.activeElement ?? null;
      if (inner === null) break;
      active = inner;
    }
    return active;
  };
  const before = focused();
  if (before !== webview && before instanceof HTMLElement) before.blur();
  webview.focus();
  return focused() === webview;
});

function mediaSourceId({ BrowserWindow, webContents }: ElectronMainModule, targetId: string): string | undefined {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (contents === undefined) return undefined;
  const window = BrowserWindow.fromWebContents(contents);
  return window?.webContents.id === contents.id ? window.getMediaSourceId() : undefined;
}

async function readVersions(app: RunningApp, main: MainProcess | undefined): Promise<{ electron: string; chromium: string }> {
  if (main !== undefined) return await main.evaluate(() => ({ electron: process.versions.electron ?? '', chromium: process.versions.chrome ?? '' }), undefined);
  const { product, userAgent } = await app.process.browser.root.send('Browser.getVersion');
  return { electron: /Electron\/(\S+)/.exec(userAgent)?.[1] ?? '', chromium: product.replace(/^[^/]*\//, '') };
}

async function placeDownloads(main: MainProcess, directory: string, withinMs: number): Promise<void> {
  mkdirSync(directory, { recursive: true });
  const saved = readdirSync(directory);
  await answerWithin(
    main.evaluate(({ app: electronApp, session, webContents }, { downloads, saved: earlier }) => {
      electronApp.setPath('downloads', downloads);
      const taken = new Set(earlier.map((name) => name.toLowerCase()));
      const files = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:fs') as { existsSync(file: string): boolean } | undefined;
      const folderOf = (file: string): string => file.replace(/[\\/][^\\/]*$/, '').replaceAll('\\', '/').toLowerCase();
      const unique = (name: string): string => {
        const dot = name.lastIndexOf('.');
        const [stem, extension] = dot > 0 && new TextEncoder().encode(name.slice(dot)).length < 240 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
        const fit = (tail: string): string => {
          const characters = Array.from(stem);
          while (characters.length > 1 && new TextEncoder().encode(characters.join('') + tail).length > 255) characters.pop();
          return characters.join('') + tail;
        };
        let candidate = fit(extension);
        for (let count = 1; taken.has(candidate.toLowerCase()) || files?.existsSync(`${downloads}/${candidate}`) === true; count += 1) candidate = fit(` (${count})${extension}`);
        taken.add(candidate.toLowerCase());
        return candidate;
      };
      const placed = new Set<Electron.Session>();
      const place = (target: Electron.Session): void => {
        if (placed.has(target)) return;
        placed.add(target);
        target.on('will-download', (_event, item) => {
          const chosen = item.getSavePath();
          if (chosen === '') item.setSavePath(`${downloads}/${unique(item.getFilename())}`);
          else if (folderOf(chosen) === folderOf(`${downloads}/-`)) taken.add((chosen.split(/[\\/]/).pop() ?? '').toLowerCase());
          const entry = { filename: item.getFilename(), path: item.getSavePath(), state: item.getState() === 'cancelled' ? 'cancelled' : 'progressing' };
          const log = ((globalThis as { e2eDownloads?: (typeof entry)[] }).e2eDownloads ??= []);
          log.push(entry);
          item.on('updated', () => {
            const state = item.getState();
            if (state === 'progressing' || state === 'interrupted') entry.state = state;
          });
          item.once('done', (_done, state) => {
            entry.path = item.getSavePath();
            entry.state = state;
          });
        });
      };
      place(session.defaultSession);
      for (const contents of webContents.getAllWebContents()) place(contents.session);
      electronApp.on('session-created', place);
      electronApp.on('web-contents-created', (_event, contents) => place(contents.session));
    }, { downloads: directory, saved }),
    withinMs,
  );
}

const QUITTING_BINDING = '__e2eQuitting';

async function watchQuit(app: RunningApp, main: MainProcess, withinMs: number): Promise<void> {
  await answerWithin(
    (async () => {
      await main.bind(QUITTING_BINDING, (payload) => {
        app.quitting = payload === 'true';
      }).catch(() => undefined);
      await main.evaluate(({ app: electronApp, BrowserWindow }, binding) => {
        const quitting = Symbol.for('e2e.quitting');
        const state = globalThis as { [quitting]?: boolean };
        const report = Reflect.get(globalThis, binding) as ((payload: string) => void) | undefined;
        const set = (value: boolean): void => {
          if (state[quitting] === value) return;
          state[quitting] = value;
          report?.(String(value));
        };
        state[quitting] = false;
        const veto = (event: { readonly defaultPrevented: boolean }): void => {
          queueMicrotask(() => { if (event.defaultPrevented) set(false); });
        };
        electronApp.prependListener('before-quit', (event: Electron.Event) => {
          set(true);
          veto(event);
        });
        electronApp.on('will-quit', veto);
        const watch = (window: Electron.BrowserWindow): void => {
          window.on('close', veto);
          window.webContents.on('will-prevent-unload', (event) => {
            queueMicrotask(() => { if (!event.defaultPrevented) set(false); });
          });
        };
        for (const window of BrowserWindow.getAllWindows()) watch(window);
        electronApp.on('browser-window-created', (_event, window) => watch(window));
      }, QUITTING_BINDING);
    })(),
    withinMs,
  );
}

async function staysOpen(app: RunningApp): Promise<boolean> {
  if (app.quitting) return false;
  const main = await app.main;
  if (main === undefined) return false;
  return await main.evaluate(() => Reflect.get(globalThis, Symbol.for('e2e.quitting')) === false, undefined).catch(() => false);
}

async function closing(app: RunningApp, page: PageTarget, budget: Budget, exited: Promise<unknown>): Promise<void> {
  const closed = page.session.send('Runtime.evaluate', { expression: 'window.closed', returnByValue: true }).then(
    ({ result }) => result.value === true,
    (cause: unknown) => closedWindow(cause),
  );
  if ((await answerWithin(closed, Math.min(ANSWER_MS, budget.deadline.remaining()))) !== true || page.isClosed()) return;
  const guest = app.process.browser.root.send('Target.getTargetInfo', { targetId: page.targetId }).then(
    ({ targetInfo }) => targetInfo.type === 'webview',
    () => false,
  );
  if ((await answerWithin(guest, Math.min(ANSWER_MS, budget.deadline.remaining()))) !== false || page.isClosed()) return;
  await answerWithin(Promise.race([page.next('close'), exited]), budget.deadline.remaining());
}

async function keepWindowsDrawing(main: MainProcess, withinMs: number): Promise<void> {
  await answerWithin(
    main.evaluate(({ app: electronApp, webContents }) => {
      for (const contents of webContents.getAllWebContents()) contents.setBackgroundThrottling(false);
      electronApp.on('browser-window-created', (_event, window) => window.webContents.setBackgroundThrottling(false));
    }, undefined),
    withinMs,
  );
}

export function launchEnv(runEnv: Readonly<Record<string, string | undefined>>, layers: readonly Readonly<Record<string, string>>[], platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  const set = (key: string, value: string): void => {
    if (platform === 'win32') for (const known of Object.keys(env)) if (known !== key && known.toUpperCase() === key.toUpperCase()) delete env[known];
    env[key] = value;
  };
  for (const [key, value] of Object.entries(runEnv)) {
    const name = key.toUpperCase();
    if (value !== undefined && validEnvName(key) && (INHERITED_ENV.has(name) || name.startsWith('LC_'))) set(key, value);
  }
  for (const layer of layers) for (const [key, value] of Object.entries(layer)) if (validEnvName(key) && !REFUSED_ENV.has(key.toUpperCase())) set(key, value);
  return env;
}

function heldChars(event: AppLogEvent): number {
  const text = event.text?.length ?? 0;
  if (event.type === 'console') return text + (event.location?.url.length ?? 0);
  if (event.type !== 'pageError' || event.error === undefined) return text;
  const { name, message, stack } = event.error;
  return text + name.length + message.length + stack.length;
}

function heldKind(event: AppLogEvent): HeldKind {
  if (event.type === 'system' || (event.type === 'console' && event.traceOnly === true)) {
    return 'traceOnly';
  }

  if (event.type === 'pageError') {
    return 'errors';
  }

  return event.type === 'console' && (event.level === 'error' || event.level === 'warning') ? 'errorsAndWarnings' : 'other';
}

function validEnvName(key: string): boolean {
  return key !== '' && !key.includes('=');
}

const INHERITED_ENV: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP', '__CF_USER_TEXT_ENCODING',
  'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
]);
