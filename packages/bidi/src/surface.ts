/**
 * The BiDi surface: one browser per worker, launched in `init`; one user
 * context per attempt, made in `startAttempt` and removed in `endAttempt`,
 * so every test starts with no cookies, storage, or tabs of an earlier one.
 * Its tabs are the attempt's top-level browsing contexts, in the order they
 * opened; `screen` reads and acts on the one shown.
 *
 * Everything goes through the engine contract of `@e2e-dev/core/engine` and
 * WebDriver BiDi itself: the engine starts the browser and speaks the
 * protocol with no automation library between.
 */

import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  Deadline,
  EngineError,
  pollCondition,
  sleep,
  TestError,
  validateComputedStyleProperties,
  withTimeout,
  type ComputedStyleProperty,
  type ComputedStyleValues,
  type EngineAppInfo,
  type EngineAttemptContext,
  type EngineCleanupContext,
  type EngineDoctorCheck,
  type EngineDoctorInfo,
  type EngineInitInfo,
  type EngineObserveOptions,
  type EnginePrepareInfo,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type EngineState,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type OperationContext,
  type PointerAction,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, pressKey, scrollTabTo, swipeTab, typeText, type ActionContext } from './actions.ts';
import { Budget, answerWithin, withBudget } from './budget.ts';
import { screenshotFile, screenshotName, withPixels } from './capture.ts';
import { sameSiteOf } from './cookies.ts';
import { DialogRouter, type DialogHandler } from './dialogs.ts';
import type { LocalValue } from './evaluation.ts';
import { closedTab, invalidState, notActionable, stale } from './errors.ts';
import { describeBrowser, ensureBrowser, installedExecutable, pinnedVersion } from './install/index.ts';
import { launchBrowser, type LaunchedBrowser } from './launch/launch.ts';
import { CLOSED_SHADOW_PRELOAD } from './page-lib.ts';
import { BidiError } from './protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from './read.ts';
import { captureState, readState, restoreState } from './state.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { ROOT_ID, Tab, type NodeHome } from './tab.ts';

/** How long launching the browser and opening its session may take. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** How long the read that hands the trace an action's screen may take. */
const TRACE_READ_MS = 1_000;

/** The events the surface follows, for every user context. */
const EVENTS: [string, ...string[]] = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.navigationStarted',
  'browsingContext.load',
  'log.entryAdded',
];

/** The sandbox a history traversal marks the document it leaves in, where the page does not see the mark. */
const TRAVERSAL_SANDBOX = 'e2e-traversal';
/** Marks the document a traversal leaves: another document has no mark, and a traversal inside this one replaces it. */
const MARK_DOCUMENT = "(mark) => { globalThis.e2eTraversal = mark; addEventListener('popstate', () => { globalThis.e2eTraversal = 'popped'; }, { once: true }); }";
/** `here` while the marked document shows the entry it was marked on, else the readiness of the document that shows. */
const TRAVERSAL_STATE = "(mark) => (globalThis.e2eTraversal === mark ? 'here' : document.readyState)";

/** Navigation failures that mean nothing listens where the app should be, in the words the runner's hint reads. */
const UNREACHABLE: readonly [RegExp, string][] = [
  [/NS_ERROR_CONNECTION_REFUSED/, 'ERR_CONNECTION_REFUSED'],
  [/NS_ERROR_UNKNOWN_HOST/, 'ERR_NAME_NOT_RESOLVED'],
  [/NS_ERROR_NET_TIMEOUT/, 'ERR_CONNECTION_TIMED_OUT'],
];

export class BidiSurface {
  private projectRoot = process.cwd();
  private appInfo: EngineAppInfo = {};
  private browser: LaunchedBrowser | undefined;
  private attempt: EngineAttemptContext | undefined;
  private userContext: string | undefined;
  private tabList: Tab[] = [];
  private shown: Tab | undefined;
  /**
   * How many tabs the engine is creating itself. The created event can come
   * before `browsingContext.create` answers, so while one is pending the
   * events wait in `heldCreations` and are judged once it answered.
   */
  private creating = 0;
  private heldCreations: { readonly context: string; readonly url: string; readonly userContext: string | undefined }[] = [];
  /** Tabs the engine opened for itself (a restore's storage seeding): never the attempt's. */
  private readonly ownContexts = new Set<string>();
  private readonly dialogs = new DialogRouter();
  private nextId = 1;
  private artifactCounter = 0;
  private viewport: ViewportSize;
  private stopListening: (() => void)[] = [];
  /**
   * Bumped whenever the attempt's user context changes hands: an attempt's
   * start and end, and every replacement. Work that outlived its budget sees
   * a newer count and changes nothing of the surface's.
   */
  private generation = 0;
  /** User contexts asked to go that the browser has not confirmed gone: their tabs may still run, so every teardown asks again. */
  private readonly unremoved = new Set<string>();
  /** How `init` launched the browser, so an attempt can launch it again when it went away. */
  private relaunch: ((signal: AbortSignal) => Promise<LaunchedBrowser>) | undefined;

  constructor(private readonly options: ResolvedBidiOptions) {
    this.viewport = options.viewport;
  }

  // --- run and worker lifecycle ---

  /** Installs the pinned browser build the run takes (Chromium's headless shell unless it is headed), unless `executablePath` names one. */
  async prepare(info: EnginePrepareInfo): Promise<void> {
    if (this.options.executablePath !== undefined) return;
    await ensureBrowser(this.options.browser, info.headed, { env: info.env, log: info.log, signal: info.signal });
  }

  /** For `e2e doctor`: whether a run has a browser to start. */
  doctor(info: EngineDoctorInfo): Promise<readonly EngineDoctorCheck[]> {
    if (this.options.executablePath !== undefined) {
      const executable = path.resolve(info.projectRoot, this.options.executablePath);
      if (!isExecutableFile(executable)) {
        return Promise.resolve([{ id: 'browser', status: 'fail', message: `bidi({ executablePath }) names ${executable}, which is not an executable file` }]);
      }
      return Promise.resolve([{ id: 'browser', status: 'pass', message: `${this.options.browser} at ${executable}` }]);
    }
    const found = describeBrowser(this.options.browser, info.headed, info.env);
    return Promise.resolve([{ id: 'browser', status: found.status, message: found.message }]);
  }

  /** Launches the worker's browser. */
  async init(info: EngineInitInfo): Promise<void> {
    this.projectRoot = info.projectRoot;
    this.appInfo = info.app;
    const executable =
      this.options.executablePath !== undefined
        ? path.resolve(info.projectRoot, this.options.executablePath)
        : (installedExecutable(this.options.browser, info.headed, info.env) ?? (await ensureBrowser(this.options.browser, info.headed, { env: info.env, log: info.log, signal: info.signal })));
    const launch = (signal: AbortSignal): Promise<LaunchedBrowser> =>
      launchBrowser({
        browser: this.options.browser,
        executable,
        headed: info.headed,
        args: this.options.args,
        env: info.env,
        timeoutMs: LAUNCH_TIMEOUT_MS,
        signal,
      });
    this.relaunch = launch;
    const browser = await this.start(() => launch(info.signal));
    if (this.options.executablePath === undefined && !browser.version.startsWith(pinnedVersion(this.options.browser).split('.')[0]!)) {
      info.log(`${this.options.browser} reports version ${browser.version}`);
    }
  }

  /** Launches the browser and follows its events. */
  private async start(launch: () => Promise<LaunchedBrowser>): Promise<LaunchedBrowser> {
    const browser = await launch();
    this.browser = browser;
    try {
      await this.follow(browser);
    } catch (cause) {
      await browser.close();
      this.browser = undefined;
      throw cause;
    }
    return browser;
  }

  /**
   * A browser that went away (it crashed, or its connection closed) is
   * launched again for the next attempt; the attempt it took down failed with
   * it. A relaunch that failed left no browser, and the next attempt tries
   * again.
   */
  private async ensureRunning(): Promise<void> {
    const browser = this.browser;
    if (browser?.running === true || this.relaunch === undefined) return;
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    await browser?.close();
    this.browser = undefined;
    // The user contexts of the browser that went away went with it.
    this.unremoved.clear();
    const relaunch = this.relaunch;
    // The run's init signal is spent by now; the launch has its own timeout, and this bounds it as a whole.
    await this.start(() => relaunch(AbortSignal.timeout(LAUNCH_TIMEOUT_MS * 2)));
  }

  /** Ends the attempt that is still running and closes the browser. */
  async dispose(context: EngineCleanupContext): Promise<void> {
    await this.endAttempt(context);
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close();
  }

  /** Subscribes to the events the surface follows and routes them. */
  private async follow(browser: LaunchedBrowser): Promise<void> {
    const { connection } = browser;
    await connection.send('session.subscribe', { events: EVENTS });
    // A file chooser a control opens, which `setInputFiles` waits for; a browser without the event leaves such controls unsupported.
    await connection.send('session.subscribe', { events: ['input.fileDialogOpened'] }).catch(() => undefined);
    this.stopListening.push(
      connection.on('browsingContext.contextCreated', (info) => {
        if (info.parent !== null && info.parent !== undefined) {
          this.topLevelOf(info.parent)?.addFrame(info.context);
          return;
        }
        const created = { context: info.context, url: info.url, userContext: info.userContext };
        if (this.creating > 0) this.heldCreations.push(created);
        else this.adoptPopup(created);
      }),
      connection.on('browsingContext.contextDestroyed', (info) => {
        this.heldCreations = this.heldCreations.filter((held) => held.context !== info.context);
        this.ownContexts.delete(info.context);
        const index = this.tabList.findIndex((tab) => tab.context === info.context);
        if (index < 0) {
          this.topLevelOf(info.context)?.dropFrame(info.context);
          return;
        }
        const [tab] = this.tabList.splice(index, 1);
        if (tab === undefined) return;
        tab.closed = true;
        tab.forget();
        if (this.shown === tab) this.shown = this.tabList[Math.max(0, index - 1)] ?? this.tabList[0];
      }),
      connection.on('browsingContext.userPromptOpened', (info) => {
        if (this.topLevelOf(info.context) === undefined) return;
        this.dialogs.dispatch({
          type: info.type,
          message: info.message,
          defaultValue: info.defaultValue ?? '',
          answer: async (accept, text) => {
            await connection.send('browsingContext.handleUserPrompt', { context: info.context, accept, ...(text === undefined ? {} : { userText: text }) });
          },
        });
      }),
      connection.on('browsingContext.navigationStarted', (info) => {
        this.tabList.find((tab) => tab.context === info.context)?.navigationStarted(info.navigation);
      }),
      connection.on('browsingContext.load', (info) => {
        const tab = this.tabList.find((each) => each.context === info.context);
        if (tab === undefined) {
          // A frame's load, as @e2e-dev/web tells it; a blank or data: document is no place.
          if (this.topLevelOf(info.context) !== undefined && info.url !== 'about:blank' && info.url !== 'about:srcdoc' && !info.url.startsWith('data:')) this.attempt?.navigation(`frame loaded ${info.url}`);
          return;
        }
        if (!tab.loaded(info.navigation, info.url)) return;
        this.attempt?.navigation(tab === this.shown ? `navigated to ${info.url}` : `a background tab navigated to ${info.url}`);
      }),
      connection.on('log.entryAdded', (entry) => {
        if (this.attempt === undefined || this.topLevelOf(entry.source.context ?? '') === undefined) return;
        const level = entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warning' : 'info';
        this.attempt.appLog({ source: entry.type === 'javascript' ? 'error' : 'console', level, text: entry.text ?? '' });
      }),
    );
  }

  /** A top-level context nothing of the engine's created: a tab the app opened (window.open, a link with a target), the attempt's, shown only when asked. */
  private adoptPopup(info: { readonly context: string; readonly url: string; readonly userContext: string | undefined }): void {
    if (info.userContext !== this.userContext || this.ownContexts.has(info.context)) return;
    if (this.tabList.some((tab) => tab.context === info.context)) return;
    const tab = new Tab(this.connection(), info.context);
    this.tabList.push(tab);
    void this.sizeTab(tab).catch(() => undefined);
    this.attempt?.navigation(`the app opened a new tab${info.url === '' || info.url === 'about:blank' ? '' : ` at ${info.url}`}`);
  }

  /** Creates a top-level context in the attempt's user context, holding the created events until it answered so it is not taken for a popup. */
  private async createContext(background: boolean): Promise<string> {
    if (this.userContext === undefined) throw invalidState('a tab is opened inside a test: no attempt is running');
    this.creating += 1;
    let context: string | undefined;
    try {
      ({ context } = await this.connection().send('browsingContext.create', { type: 'tab', userContext: this.userContext, background }));
      this.ownContexts.add(context);
      return context;
    } finally {
      this.creating -= 1;
      if (this.creating === 0) {
        const held = this.heldCreations;
        this.heldCreations = [];
        for (const info of held) this.adoptPopup(info);
      }
    }
  }

  /** The attempt's tab a browsing context belongs to, its own or a frame's. */
  private topLevelOf(context: string): Tab | undefined {
    return this.tabList.find((tab) => tab.holds(context));
  }

  private connection(): LaunchedBrowser['connection'] {
    if (this.browser === undefined) throw invalidState('the bidi engine was not initialized');
    if (!this.browser.running) throw new EngineError('INVALID_STATE', `the browser is no longer running${this.browser.lostReason === undefined ? '' : `: ${this.browser.lostReason}`}`, { retryable: false });
    return this.browser.connection;
  }

  /** Opens the attempt's user context and its first tab, launching the browser again if it went away. */
  async startAttempt(context: EngineAttemptContext): Promise<void> {
    const generation = (this.generation += 1);
    await this.ensureRunning();
    // A relaunch that outlived the launch timeout: the harness has ended this attempt, so nothing of it is installed.
    if (generation !== this.generation || context.signal.aborted) throw superseded();
    this.attempt = context;
    this.artifactCounter = 0;
    this.dialogs.reset();
    this.viewport = this.options.viewport;
    await this.openUserContext(generation);
    if (this.browser !== undefined) context.environment({ browser: `${this.browser.name} ${this.browser.version}` });
  }

  /** Removes the attempt's user context with its tabs, and asks again for every one an earlier removal left. */
  async endAttempt(context: EngineCleanupContext): Promise<void> {
    this.generation += 1;
    const userContext = this.userContext;
    this.userContext = undefined;
    for (const tab of this.tabList) {
      tab.closed = true;
      tab.forget();
    }
    this.tabList = [];
    this.shown = undefined;
    this.ownContexts.clear();
    this.attempt = undefined;
    this.dialogs.reset();
    if (userContext !== undefined) this.unremoved.add(userContext);
    if (this.unremoved.size === 0 || this.browser?.running !== true) return;
    const removals = Promise.allSettled([...this.unremoved].map((each) => this.removeUserContext(each)));
    await withTimeout(removals, Math.max(1, context.timeoutMs), () => new Error('removing the user context timed out')).catch(() => undefined);
  }

  /**
   * Removes a user context with its tabs. It stays in `unremoved` until the
   * browser confirms, so a removal that failed or timed out is asked again at
   * the next teardown instead of leaving its tabs running unseen.
   */
  private async removeUserContext(userContext: string): Promise<void> {
    this.unremoved.add(userContext);
    try {
      await this.connection().send('browser.removeUserContext', { userContext });
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such user context')) throw cause;
    }
    this.unremoved.delete(userContext);
  }

  /** A dialog the test's last step opened has no next step to fail: the attempt fails with it, as a step would. */
  async settleAttempt(context: EngineCleanupContext): Promise<void> {
    await answerWithin(this.dialogs.settled(), context.timeoutMs);
    this.failOnDialog();
  }

  /**
   * Makes the attempt's user context, with the preload script, and its first
   * tab, for `generation`: once a newer one took over (the attempt ended, or
   * its state was cleared again), it removes what it made and changes nothing.
   */
  private async openUserContext(generation: number): Promise<void> {
    const connection = this.connection();
    if (generation !== this.generation) throw superseded();
    const { userContext } = await connection.send('browser.createUserContext', {});
    if (generation !== this.generation) {
      await this.removeUserContext(userContext).catch(() => undefined);
      throw superseded();
    }
    // From here the context is the surface's: whoever takes over removes it.
    this.userContext = userContext;
    await connection.send('script.addPreloadScript', { functionDeclaration: CLOSED_SHADOW_PRELOAD, userContexts: [userContext] });
    const tab = await this.newTab(generation);
    if (generation !== this.generation) throw superseded();
    this.shown = tab;
  }

  /** Opens a blank tab in the attempt's user context, while `generation` holds it. */
  private async newTab(generation = this.generation): Promise<Tab> {
    if (generation !== this.generation) throw superseded();
    const context = await this.createContext(false);
    if (generation !== this.generation) throw superseded();
    const tab = new Tab(this.connection(), context);
    this.tabList.push(tab);
    await this.sizeTab(tab);
    // Firefox starts a new tab's pointer where the previous attempt left it, so the first page it loads sees a hover there; a move puts it at the corner, where `Mouse` says it is.
    await tab.mouse.move(0, 0);
    // A teardown while the tab was set up closed it; a later attempt holds the surface now.
    if (generation !== this.generation) throw superseded();
    return tab;
  }

  private async sizeTab(tab: Tab): Promise<void> {
    await this.connection().send('browsingContext.setViewport', { context: tab.context, viewport: { width: this.viewport.width, height: this.viewport.height } });
  }

  // --- the app ---

  /** `app.open(url)`: the shown tab navigates there and the step ends once it loaded. */
  async open(url: string, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const tab = this.requireTab();
    await withBudget(operation, 'navigation', (budget) =>
      tab.exclusive(() =>
        tab.navigating(async () => {
          try {
            await budget.send(() => this.connection().send('browsingContext.navigate', { context: tab.context, url, wait: 'complete' }));
          } catch (cause) {
            throw unreachable(cause);
          }
          tab.keyboard.reset();
          tab.mouse.reset();
        }),
      ),
    );
  }

  /** `app.back()`: the shown tab's previous history entry, once it loaded. */
  async back(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    const tab = this.requireTab();
    await withBudget(operation, 'back', (budget) => tab.exclusive(() => tab.navigating(() => this.traverseHistory(tab, -1, budget))));
  }

  /**
   * Moves the tab `delta` entries through its history and waits until it
   * shows the entry it went to, loaded. The browser can answer the command
   * while the document being left still says `complete`, so that document is
   * marked first: the traversal happened once a document without the mark
   * shows, or a `popstate` in the marked one says it moved to an entry of its
   * own, which can have the same URL. Every read is bounded by the budget, so
   * a reply that never comes holds the tab no longer than the operation.
   */
  private async traverseHistory(tab: Tab, delta: number, budget: Budget): Promise<void> {
    const mark = randomUUID();
    const inSandbox = (functionDeclaration: string): Promise<string | undefined> =>
      this.connection()
        .send('script.callFunction', {
          functionDeclaration,
          target: { context: tab.context, sandbox: TRAVERSAL_SANDBOX },
          arguments: [{ type: 'string', value: mark }],
          awaitPromise: false,
          resultOwnership: 'none',
        })
        .then((answer) => (answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : undefined));
    await withTimeout(inSandbox(MARK_DOCUMENT), Math.max(1, budget.waits.remaining()), () => new EngineError('OPERATION_TIMEOUT', 'the tab did not answer before its history was traversed', { retryable: false }));
    await budget.send(() => this.connection().send('browsingContext.traverseHistory', { context: tab.context, delta })).catch((cause: unknown) => {
      if (cause instanceof Error && /no such history entry/i.test(cause.message)) throw notActionable(`the tab has no page to go ${delta < 0 ? 'back' : 'forward'} to`);
      throw cause;
    });
    await pollCondition({
      deadline: budget.waits,
      signal: budget.operation.signal,
      negated: false,
      evaluate: async () => (await answerWithin(inSandbox(TRAVERSAL_STATE), budget.waits.remaining())) === 'complete',
      onTimeout: () => new EngineError('OPERATION_TIMEOUT', `the tab did not show its ${delta < 0 ? 'previous' : 'next'} page in time`, { retryable: false }),
    });
  }

  /** `app.restart()`: closes every tab of the attempt and opens a blank one, keeping cookies and storage. */
  async restart(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'app.restart', async (budget) => {
      const { generation } = this;
      const old = [...this.tabList];
      // Each command goes through the budget: once the step ended, nothing more reaches the browser.
      const tab = await budget.send(() => this.newTab(generation));
      // A teardown can land between the tab's last check and here: then a later attempt holds the surface.
      if (generation !== this.generation) throw superseded();
      try {
        // The step may have ended while the tab opened: then it shows nothing and keeps no tab the step did not finish.
        budget.check();
      } catch (cause) {
        await this.closeContext(tab).catch(() => undefined);
        throw cause;
      }
      this.shown = tab;
      for (const each of old) await budget.send(() => this.closeContext(each));
    });
  }

  /** `app.clearState()`: a fresh user context, with nothing of the attempt's cookies, storage, or tabs. */
  async reset(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'app.clearState', () => this.replaceUserContext());
  }

  /** Removes the attempt's user context with its tabs and opens a fresh one in its place. */
  private async replaceUserContext(): Promise<void> {
    const generation = (this.generation += 1);
    const old = this.userContext;
    for (const tab of this.tabList) {
      tab.closed = true;
      tab.forget();
    }
    this.tabList = [];
    this.shown = undefined;
    this.ownContexts.clear();
    this.userContext = undefined;
    // A removal that fails stays in `unremoved`, which the attempt's teardown asks again.
    if (old !== undefined) await this.removeUserContext(old).catch(() => undefined);
    await this.openUserContext(generation);
  }

  /** `resize`: the viewport of the shown tab and of every tab opened after it. */
  async resize(size: ViewportSize, operation: OperationContext): Promise<void> {
    this.viewport = size;
    await withBudget(operation, 'resize', async (budget) => {
      for (const tab of this.tabList) await budget.send(() => this.sizeTab(tab));
    });
  }

  private async closeContext(tab: Tab): Promise<void> {
    tab.closed = true;
    tab.forget();
    this.tabList = this.tabList.filter((each) => each !== tab);
    await this.connection()
      .send('browsingContext.close', { context: tab.context, promptUnload: false })
      .catch((cause: unknown) => {
        if (!closedTab(cause)) throw cause;
      });
  }

  // --- saved sessions ---

  /** `session.save`: the attempt's cookies and the storage of the origins its tabs show. */
  async captureState(operation: OperationContext): Promise<EngineState> {
    const userContext = this.requireUserContext();
    return await withBudget(operation, 'state capture', () => captureState(this.connection(), userContext, this.tabList.filter((tab) => !tab.closed).map((tab) => tab.context)));
  }

  /** A restored session: a fresh user context with the snapshot's cookies and storage, replacing everything of the attempt's. */
  async restoreState(state: EngineState, operation: OperationContext): Promise<void> {
    const data = readState(state);
    await withBudget(operation, 'state restore', async () => {
      await this.replaceUserContext();
      const generation = this.generation;
      const userContext = this.requireUserContext();
      await restoreState(this.connection(), userContext, data, {
        // A restore that outlived its budget opens no seed tab in a later attempt's context.
        open: async () => {
          if (generation !== this.generation) throw superseded();
          return await this.createContext(true);
        },
        close: async (context) => {
          await this.connection()
            .send('browsingContext.close', { context, promptUnload: false })
            .catch(() => undefined);
          this.ownContexts.delete(context);
        },
      });
    });
  }

  // --- reading ---

  private readContext(): ReadContext {
    return {
      testIdAttribute: this.options.testIdAttribute,
      site: this.appInfo.site,
      reserveIds: (count) => {
        const first = this.nextId;
        this.nextId += count;
        return first;
      },
    };
  }

  private tabsFact(tab: Tab): EngineSnapshot['tabs'] {
    const active = this.tabList.indexOf(tab);
    return this.tabList.length > 1 && active >= 0 ? { count: this.tabList.length, active } : undefined;
  }

  /** Reads the shown tab's screen, with its pixels when asked. */
  async observe(operation: OperationContext, options?: EngineObserveOptions): Promise<EngineSnapshot> {
    return await withBudget(operation, 'observe', async (budget) => {
      const tab = this.shown;
      if (tab === undefined || tab.closed) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: this.viewport };
      const snapshot = await observeTab(tab, this.readContext(), Date.now() + budget.deadline.remaining(), this.tabsFact(tab));
      return options?.pixels === true ? await withPixels(tab, snapshot, options.fullPage === true) : snapshot;
    });
  }

  /** Finds the nodes a locator matches in the shown tab, handing the trace the screen it read. */
  async locate(expression: LocatorExpression, operation: OperationContext): Promise<readonly SemanticNode[]> {
    this.failOnDialog();
    return await withBudget(operation, 'locate', async (budget) => {
      const tab = this.shown;
      if (tab === undefined || tab.closed) return [];
      const { nodes, screen } = await locateInTab(tab, this.readContext(), expression, Date.now() + budget.deadline.remaining());
      const sink = this.attempt?.screen;
      if (sink !== undefined) {
        try {
          sink(screen);
        } catch {
          // The trace is evidence; a sink that throws never fails the step.
        }
      }
      return nodes;
    });
  }

  /** Hands the trace the screen an action left: bounded to a second, and never failing the action. */
  private async traceScreen(tab: Tab): Promise<void> {
    const sink = this.attempt?.screen;
    if (sink === undefined || tab.closed) return;
    try {
      const snapshot = await answerWithin(observeTab(tab, this.readContext(), Date.now() + TRACE_READ_MS), TRACE_READ_MS);
      if (snapshot !== undefined) sink(snapshot);
    } catch {
      // The trace is evidence; a read that fails or a sink that throws never fails the step.
    }
  }

  // --- acting ---

  private actions(): ActionContext {
    return { projectRoot: this.projectRoot, home: (ref) => this.home(ref) };
  }

  /** Where a node of the attempt lives; stale when no tab of the attempt has it. */
  private home(ref: { readonly id: string }): NodeHome {
    if (ref.id === ROOT_ID) return this.requireTab().home(ROOT_ID);
    const tab = this.tabList.find((each) => each.owns(ref.id));
    if (tab === undefined) throw stale(`node ${ref.id} is in no open tab`);
    return tab.home(ref.id);
  }

  /** Fails the step that follows a dialog nothing answered, or whose handler failed. */
  failOnDialog(): void {
    const unhandled = this.dialogs.take();
    if (unhandled !== undefined) throw unhandled;
  }

  private requireTab(): Tab {
    this.failOnDialog();
    const tab = this.shown;
    if (tab === undefined || tab.closed) throw invalidState('no tab is open');
    return tab;
  }

  /**
   * Every action goes through here: its input within the operation's budget,
   * one gesture at a time per tab, then time for the UI to settle when an
   * agent acts, then the screen it left for the trace.
   */
  private async act(operation: OperationContext, label: string, tab: Tab, input: (budget: Budget) => Promise<void>): Promise<void> {
    await withBudget(operation, label, (budget) => tab.exclusive(() => input(budget)));
    if (operation.origin === 'agent' && this.options.settleMs > 0) await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
    await this.traceScreen(tab);
  }

  /** Runs one action on a node, or on the page for its root. */
  async perform(ref: NodeRef, action: LocatorAction, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    if (ref.id === ROOT_ID) {
      const tab = this.requireTab();
      if (action.kind === 'scrollIntoView') return;
      if (action.kind === 'swipe') return await this.act(operation, 'swipe', tab, (budget) => swipeTab(tab, action, budget));
      if (action.kind === 'scrollTo') return await this.act(operation, 'scrollTo', tab, (budget) => scrollTabTo(tab, action.edge, budget));
      throw notActionable(`the page takes swipe, scrollTo, and scrollIntoView only, not ${action.kind}; act on a node`);
    }
    const home = this.home(ref);
    await this.act(operation, action.kind, home.tab, (budget) => performOnNode(this.actions(), home, action, budget));
  }

  /** Runs one pointer action at a point of the shown tab's viewport. */
  async performAt(point: ViewportPoint, action: PointerAction, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, action.kind, tab, (budget) => performAtPoint(tab, point, action, budget));
  }

  /** Types text into the shown tab's focused element. */
  async typeText(text: string, options: { readonly replace: boolean }, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, 'keyboard.type', tab, (budget) => typeText(tab, text, options.replace, budget));
  }

  /** Presses one key chord in the shown tab. */
  async pressKey(key: string, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, 'keyboard.press', tab, (budget) => pressKey(tab, key, budget));
  }

  /** The fixture's keyboard and mouse: input to the shown tab, taking its turn after the gestures before it. */
  async input(label: string, send: (tab: Tab, budget: Budget) => Promise<void>, operation: OperationContext): Promise<void> {
    const tab = this.requireTab();
    await this.act(operation, label, tab, (budget) => send(tab, budget));
  }

  // --- reads of one node ---

  /** Reads computed style properties of a node. */
  async readStyle(ref: NodeRef, properties: readonly ComputedStyleProperty[], operation: OperationContext): Promise<ComputedStyleValues> {
    const requested = validateComputedStyleProperties(properties);
    const home = this.home(ref);
    return await withBudget(operation, 'read computed style', () => home.tab.op(home, 'readStyle', requested) as Promise<ComputedStyleValues>);
  }

  /** Measures how much of a node is inside its tab's viewport. */
  async viewportIntersection(ref: NodeRef, operation: OperationContext): Promise<ViewportIntersection> {
    const home = this.home(ref);
    return await withBudget(operation, 'measure viewport intersection', () => home.tab.op(home, 'viewportIntersection'));
  }

  // --- tabs ---

  /** Shows the tab at `index`. */
  async switchTab(index: number, operation: OperationContext): Promise<void> {
    const tab = this.tabList[index];
    if (tab === undefined) throw noTab(index, this.tabList.length);
    await withBudget(operation, 'switch tab', async () => {
      // The engine acts on a tab by its context, so one the browser could not bring to the front can still be shown; one that closed cannot.
      await this.connection().send('browsingContext.activate', { context: tab.context }).catch(() => undefined);
      if (tab.closed) throw new TestError('ACTION_FAILED', `tab ${String(index + 1)} closed while it was being shown`);
      this.shown = tab;
    });
  }

  /** Closes the tab at `index`; the one before it is shown next. */
  async closeTab(index: number, operation: OperationContext): Promise<void> {
    const tab = this.tabList[index];
    if (tab === undefined) throw noTab(index, this.tabList.length);
    if (this.tabList.length === 1) throw new TestError('ACTION_FAILED', 'the last open tab cannot be closed');
    await withBudget(operation, 'close tab', async () => {
      const position = this.tabList.indexOf(tab);
      await this.closeContext(tab);
      if (this.shown === tab) this.shown = this.tabList[Math.max(0, position - 1)];
    });
  }

  /** The attempt's open tabs, in the order they opened. */
  openTabs(): readonly Tab[] {
    return this.tabList;
  }

  /** The tab `screen` reads. */
  shownTab(): Tab {
    return this.requireTab();
  }

  /** Shows one of the attempt's tabs. */
  async showTab(tab: Tab, operation: OperationContext): Promise<void> {
    const index = this.tabList.indexOf(tab);
    if (index < 0) throw new TestError('ACTION_FAILED', 'the tab has closed');
    await this.switchTab(index, operation);
  }

  /** Opens a blank tab and shows it. */
  async openTab(operation: OperationContext): Promise<Tab> {
    return await withBudget(operation, 'new tab', async () => {
      const { generation } = this;
      const tab = await this.newTab(generation);
      // As in `restart`: a teardown after the tab's last check leaves nothing to show.
      if (generation !== this.generation) throw superseded();
      this.shown = tab;
      return tab;
    });
  }

  /** Closes one tab, any one: the shown one next is the one before it. */
  async closeOne(tab: Tab, operation: OperationContext): Promise<void> {
    if (tab.closed) return;
    const position = this.tabList.indexOf(tab);
    await withBudget(operation, 'close tab', async () => {
      await this.closeContext(tab);
      if (this.shown === tab) this.shown = this.tabList[Math.max(0, position - 1)] ?? this.tabList[0];
    });
  }

  /** Runs `trigger` and waits for a tab the app opens, then shows it. */
  async waitForPopup(trigger: () => Promise<void>, operation: OperationContext): Promise<Tab> {
    const before = new Set(this.tabList);
    const deadline = new Deadline(operation.timeoutMs);
    await trigger();
    let opened: Tab | undefined;
    await pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: () => {
        opened = this.tabList.find((tab) => !before.has(tab));
        return Promise.resolve(opened !== undefined);
      },
      onTimeout: () => new TestError('ACTION_FAILED', `no tab opened within ${operation.timeoutMs}ms`),
    });
    if (opened === undefined) throw invalidState('the tab was lost');
    this.shown = opened;
    return opened;
  }

  // --- what the fixture asks ---

  /** The browser's name and version. */
  identity(): { readonly name: string; readonly version: string } {
    if (this.browser === undefined) throw invalidState('the bidi engine was not initialized');
    return { name: this.browser.name, version: this.browser.version };
  }

  /** The URL a tab shows, as the browser reports it. */
  async urlOf(tab: Tab): Promise<string> {
    const { contexts } = await this.connection().send('browsingContext.getTree', { root: tab.context, maxDepth: 0 });
    return contexts[0]?.url ?? '';
  }

  /** `browser.goto()`: the tab navigates to `url` and the step ends once the page loaded (`complete`) or its DOM is parsed (`interactive`). */
  async navigate(tab: Tab, url: string, wait: 'complete' | 'interactive', operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'browser.goto', (budget) =>
      tab.exclusive(() =>
        tab.navigating(async () => {
          try {
            await budget.send(() => this.connection().send('browsingContext.navigate', { context: tab.context, url, wait }));
          } catch (cause) {
            throw unreachable(cause);
          }
          tab.keyboard.reset();
          tab.mouse.reset();
        }),
      ),
    );
  }

  /** The title of the tab's document. */
  async titleOf(tab: Tab, operation: OperationContext): Promise<string> {
    return await withBudget(operation, 'title', async (budget) => {
      const answer = await budget.send(() =>
        this.connection().send('script.evaluate', { expression: 'document.title', target: { context: tab.context }, awaitPromise: false, resultOwnership: 'none' }),
      );
      return answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : '';
    });
  }

  /** The URL the tab shows, within the operation's budget. */
  async currentUrl(tab: Tab, operation: OperationContext): Promise<string> {
    return await withBudget(operation, 'url', () => this.urlOf(tab));
  }

  /** `browser.reload()`: the tab's document loaded again. */
  async reload(tab: Tab, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'browser.reload', (budget) => tab.exclusive(() => tab.navigating(() => budget.send(() => this.connection().send('browsingContext.reload', { context: tab.context, wait: 'complete' })))));
  }

  /** `browser.back()` and `browser.forward()`: the tab's history entry `delta` away, once it loaded. */
  async traverse(tab: Tab, delta: number, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, delta < 0 ? 'browser.back' : 'browser.forward', (budget) => tab.exclusive(() => tab.navigating(() => this.traverseHistory(tab, delta, budget))));
  }

  /**
   * Runs test code in the tab's page behind the boundary of
   * `evaluationDeclaration` and answers the JSON text it resolved to, which
   * `decodeEvaluation` reads.
   */
  async evaluate(tab: Tab, declaration: string, arg: LocalValue, operation: OperationContext): Promise<string> {
    this.failOnDialog();
    return await withBudget(operation, 'browser.evaluate', async (budget) => {
      const answer = await budget.send(() =>
        this.connection().send('script.callFunction', {
          functionDeclaration: declaration,
          target: { context: tab.context },
          arguments: [arg],
          awaitPromise: true,
          resultOwnership: 'none',
          userActivation: true,
        }),
      );
      if (answer.type === 'exception') throw new TestError('EVALUATE_FAILED', `browser.evaluate: ${answer.exceptionDetails.text}`);
      const { result } = answer;
      if (result.type !== 'string') throw new TestError('EVALUATE_FAILED', 'page evaluation returned an unreadable result');
      return result.value;
    });
  }

  /** The attempt's cookies, as the browser stores them for its user context. */
  async cookies(operation: OperationContext): Promise<readonly BrowserCookie[]> {
    const userContext = this.requireUserContext();
    return await withBudget(operation, 'browser.cookies', async () => {
      const { cookies } = await this.connection().send('storage.getCookies', { partition: { type: 'storageKey', userContext } });
      return cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value.type === 'string' ? cookie.value.value : Buffer.from(cookie.value.value, 'base64').toString('utf8'),
        domain: cookie.domain,
        path: cookie.path,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        ...sameSiteOf(cookie.sameSite, this.options.browser),
        ...(cookie.expiry === undefined ? {} : { expires: cookie.expiry }),
      }));
    });
  }

  /** Sets cookies in the attempt's user context. */
  async setCookies(cookies: readonly BrowserCookie[], operation: OperationContext): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(operation, 'browser.setCookies', async (budget) => {
      for (const cookie of cookies) {
        await budget.send(() => this.connection().send('storage.setCookie', {
          partition: { type: 'storageKey', userContext },
          cookie: {
            name: cookie.name,
            value: { type: 'string', value: cookie.value },
            domain: cookie.domain,
            ...(cookie.path === undefined ? {} : { path: cookie.path }),
            ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
            ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
            ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite === 'Strict' ? 'strict' : cookie.sameSite === 'Lax' ? 'lax' : 'none' }),
            ...(cookie.expires === undefined ? {} : { expiry: Math.round(cookie.expires) }),
          },
        }));
      }
    });
  }

  /** Deletes cookies of the attempt's user context: every one, or those listed. */
  async clearCookies(only: readonly BrowserCookie[] | undefined, operation: OperationContext): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(operation, 'browser.clearCookies', async (budget) => {
      const partition = { type: 'storageKey', userContext } as const;
      if (only === undefined) {
        await budget.send(() => this.connection().send('storage.deleteCookies', { partition }));
        return;
      }
      for (const cookie of only) {
        await budget.send(() => this.connection().send('storage.deleteCookies', { partition, filter: { name: cookie.name, domain: cookie.domain, ...(cookie.path === undefined ? {} : { path: cookie.path }) } }));
      }
    });
  }

  private requireUserContext(): string {
    if (this.userContext === undefined) throw invalidState('the browser is used inside a test: no attempt is running');
    return this.userContext;
  }

  /** `browser.onDialog()`: answers the page's dialogs from now on, until what it returns is called. */
  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  // --- pixels ---

  /** Writes the shown tab's screenshot into the attempt's artifacts. */
  async screenshot(label: string | undefined, operation: OperationContext, options?: EngineScreenshotOptions): Promise<string> {
    const tab = this.requireTab();
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a screenshot is taken inside a test');
    return await withBudget(operation, 'screenshot', async () => {
      this.artifactCounter += 1;
      return await screenshotFile(tab, attempt.artifactsDir, screenshotName(this.artifactCounter, label), options);
    });
  }
}

/** A cookie, as the fixture reads and writes it. */
export interface BrowserCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path?: string;
  /** Seconds since the epoch; absent for a session cookie. */
  readonly expires?: number;
  readonly httpOnly?: boolean;
  readonly secure?: boolean;
  readonly sameSite?: 'Strict' | 'Lax' | 'None';
}

/** A navigation failure with the browser's words for nothing listening said the way the runner's hint reads them. */
function unreachable(cause: unknown): unknown {
  if (!(cause instanceof Error)) return cause;
  for (const [pattern, word] of UNREACHABLE) {
    if (pattern.test(cause.message)) return new EngineError('ENGINE_FAILURE', `navigation failed: ${word} (${cause.message.split('\n')[0]})`, { retryable: false, cause });
  }
  return cause;
}

/** The failure of work that outlived its operation: a newer attempt, or a newer clear of its state, holds the browser now. */
/** A tab the step named by its 0-based index is not open; the message counts from 1, as the web engine's does, so the model reads one numbering. */
function noTab(index: number, open: number): TestError {
  return new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(open)} tab${open === 1 ? ' is' : 's are'} open`);
}

function superseded(): EngineError {
  return invalidState("the attempt's browser context was replaced while a fresh one opened");
}

/**
 * Whether a path names a file this process may run: on Windows, a file that
 * opens with the `MZ` signature of an executable, which a shortcut or a
 * script does not, as `@e2e-dev/electron` checks it.
 */
function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') {
      accessSync(file, constants.X_OK);
      return true;
    }
    const handle = openSync(file, 'r');
    try {
      const signature = Buffer.alloc(2);
      return readSync(handle, signature, 0, 2, 0) === 2 && signature.toString('latin1') === 'MZ';
    } finally {
      closeSync(handle);
    }
  } catch {
    return false;
  }
}
