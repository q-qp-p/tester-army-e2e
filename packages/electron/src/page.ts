import { EngineError, sleep, TestError, type Deadline } from '@e2e-dev/core/engine';
import { ProtocolError, type Session } from '@e2e-dev/dom/cdp';
import { HeldInput, Keyboard, Mouse, Touchscreen, type InputTarget } from './cdp/input.ts';
import { callForPlainData } from './evaluate.ts';

const RELEASE_MS = 1_000;

export const MAX_TIMER_MS = 2 ** 31 - 1;

const SKIP_FRAMES = 2 ** 31 - 1;

export const WORLD_NAME = '__e2e_electron__';

const COMMITTING_PAGE = /Not attached to an active page/;
const COMMIT_RETRY_MS = 10;

export async function retryWhileCommitting<T>(
  send: () => Promise<T>,
  deadline: Deadline,
  signal?: AbortSignal,
  onRefused?: () => void,
): Promise<T> {
  let lastCause: unknown;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0 && deadline.remaining() <= 0) {
      throw new EngineError('OPERATION_TIMEOUT', 'timed out waiting for the page to finish committing', {
        retryable: false,
        cause: lastCause,
      });
    }
    try {
      return await send();
    } catch (cause) {
      if (!(cause instanceof ProtocolError) || cause.code !== -32000 || !COMMITTING_PAGE.test(cause.message)) throw cause;
      lastCause = cause;
      onRefused?.();
      const remaining = deadline.remaining();
      if (remaining <= 0) {
        throw new EngineError('OPERATION_TIMEOUT', 'timed out waiting for the page to finish committing', { retryable: false, cause });
      }
      await sleep(Math.min(COMMIT_RETRY_MS, remaining), signal);
    }
  }
}

type PageEvent = 'close' | 'crash' | 'load' | 'document' | 'navigate';

export function thrown(details: { readonly text: string; readonly exception?: { readonly description?: string } }): string {
  return details.exception?.description ?? details.text;
}

export class PageTarget implements InputTarget {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly touchscreen: Touchscreen;
  readonly held: HeldInput;
  private address: string;
  private guest = false;
  private closed = false;
  private staysOpen: (() => Promise<boolean>) | undefined;
  private rendererCrashed = false;
  private windowTouchFailure: EngineError | undefined;
  private frameTouchFailure: EngineError | undefined;
  private isolated: Promise<number> | undefined;
  private readonly bindings = new Map<string, Promise<void>>();
  private readonly scripts = new Map<string, { contextId: number | undefined; handle: Promise<string> }>();
  private documents = 0;
  private toDocument = 0;
  private withinDocument = 0;
  private inChildFrames = 0;
  private loaded = false;
  private failedUrl: string | undefined;
  private gestures: Promise<unknown> = Promise.resolve();
  private keyboardFocus: ((check: () => void) => Promise<void>) | undefined;
  private readonly handlers = new Map<PageEvent, Set<() => void>>();

  constructor(
    readonly targetId: string,
    readonly session: Session,
    url: string,
    readonly opener?: PageTarget,
    held: HeldInput = opener?.held ?? new HeldInput(),
    readonly emulatesTouch = false,
  ) {
    this.address = url;
    this.held = held;
    this.keyboard = new Keyboard(this, held);
    this.mouse = new Mouse(this, this.keyboard, held);
    this.touchscreen = new Touchscreen(this, this.keyboard);
  }

  url(): string {
    return this.address;
  }

  navigated(url: string): void {
    this.address = url;
  }

  focusKeyboardWith(focus: ((check: () => void) => Promise<void>) | undefined): void {
    this.keyboardFocus = focus;
  }

  async takeKeyboard(check: () => void): Promise<void> {
    await this.keyboardFocus?.(check);
  }

  typed(type: string): void {
    this.guest = type === 'webview';
  }

  isGuest(): boolean {
    return this.guest;
  }

  isClosed(): boolean {
    return this.closed;
  }

  destroyed(staysOpen: () => Promise<boolean>): void {
    if (this.closed) return;
    this.staysOpen = staysOpen;
    this.emit('close');
  }

  async closedAlone(): Promise<boolean> {
    return this.staysOpen !== undefined && (await this.staysOpen());
  }

  isCrashed(): boolean {
    return this.rendererCrashed;
  }

  get touchEmulationError(): EngineError | undefined {
    return this.windowTouchFailure ?? this.frameTouchFailure;
  }

  failTouchEmulation(scope: 'window' | 'frame', error: EngineError): void {
    if (scope === 'window') this.windowTouchFailure ??= error;
    else this.frameTouchFailure ??= error;
  }

  on(event: PageEvent, handler: () => void): () => void {
    let handlers = this.handlers.get(event);
    if (handlers === undefined) {
      handlers = new Set();
      this.handlers.set(event, handlers);
    }
    handlers.add(handler);
    return () => void handlers.delete(handler);
  }

  next(event: PageEvent): Promise<void> {
    return new Promise((resolve) => {
      const stop = this.on(event, () => {
        stop();
        resolve();
      });
    });
  }

  emit(event: PageEvent): void {
    if (event === 'close') {
      if (this.closed) return;
      this.closed = true;
      this.keyboard.reset();
      this.mouse.reset();
    }
    for (const handler of this.handlers.get(event) ?? []) handler();
  }

  async title(): Promise<string> {
    const { result } = await this.session.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    return typeof result.value === 'string' ? result.value : '';
  }

  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
  }

  get generation(): number {
    return this.documents;
  }

  private nextNodeId = 1;

  reserveIds(count: number): number {
    const first = this.nextNodeId;
    this.nextNodeId += count;
    return first;
  }

  get documentNavigations(): number {
    return this.toDocument;
  }

  loadFailure(): TestError | undefined {
    return this.failedUrl === undefined ? undefined : new TestError('ACTION_FAILED', `navigation failed: the window could not load ${this.failedUrl}`);
  }

  navigatedToDocument(unreachableUrl?: string): void {
    this.failedUrl = unreachableUrl;
    this.toDocument += 1;
    this.emit('navigate');
  }

  get sameDocumentNavigations(): number {
    return this.withinDocument;
  }

  navigatedWithinDocument(): void {
    this.withinDocument += 1;
  }

  get childFrameNavigations(): number {
    return this.inChildFrames;
  }

  navigatedInChildFrame(): void {
    this.inChildFrames += 1;
  }

  get hasLoaded(): boolean {
    return this.loaded;
  }

  markLoaded(): void {
    this.loaded = true;
    this.emit('load');
  }

  documentChanged(): void {
    this.isolated = undefined;
    this.scripts.clear();
    this.frameTouchFailure = undefined;
    this.rendererCrashed = false;
    this.documents += 1;
    this.loaded = false;
    this.emit('document');
  }

  crashed(): void {
    this.documentChanged();
    this.bindings.clear();
    this.rendererCrashed = true;
    this.gestures = Promise.resolve();
    this.keyboard.reset();
    this.mouse.reset();
  }

  exclusive<T>(gesture: () => Promise<T>, deadline: Deadline): Promise<T> {
    const before = this.gestures;
    const run = before.then(gesture);
    const settled = run.then(() => undefined, () => undefined);
    this.gestures = before.then(
      () =>
        new Promise<void>((resolve) => {
          const lapsed = setTimeout(resolve, Math.min(Math.max(0, deadline.remaining()) + RELEASE_MS, MAX_TIMER_MS));
          lapsed.unref();
          void settled.then(() => {
            clearTimeout(lapsed);
            resolve();
          });
        }),
    );
    return run;
  }

  private recording = false;
  private captures = 0;

  setRecording(active: boolean): void {
    this.recording = active;
    if (this.captures > 0) this.drawForCapture(!active);
  }

  private drawForCapture(active: boolean): void {
    const command = active
      ? this.session.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: SKIP_FRAMES })
      : this.session.send('Page.stopScreencast');
    void command.catch(() => undefined);
  }

  keepDrawing(): () => void {
    this.captures += 1;
    if (!this.recording && this.captures === 1) this.drawForCapture(true);
    return () => {
      this.captures -= 1;
      if (!this.recording && this.captures === 0) this.drawForCapture(false);
    };
  }

  async captured<T>(capture: () => Promise<T>): Promise<T> {
    const release = this.keepDrawing();
    try {
      return await capture();
    } finally {
      release();
    }
  }

  world(): Promise<number> {
    if (this.isolated === undefined) {
      const session = this.session;
      const world = (async () => {
        const { frameTree } = await session.send('Page.getFrameTree');
        const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: WORLD_NAME, grantUniveralAccess: false });
        return executionContextId;
      })();
      this.isolated = world;
      world.catch(() => {
        if (this.isolated === world) this.isolated = undefined;
      });
    }
    return this.isolated;
  }

  currentWorld(): Promise<number> | undefined {
    return this.isolated;
  }

  ensureBinding(name: string): Promise<void> {
    let pending = this.bindings.get(name);
    if (pending === undefined) {
      pending = this.session.send('Runtime.addBinding', { name, executionContextName: WORLD_NAME }).then(() => undefined);
      this.bindings.set(name, pending);
      pending.catch(() => {
        if (this.bindings.get(name) === pending) this.bindings.delete(name);
      });
    }
    return pending;
  }

  script(source: string, contextId?: number): Promise<string> {
    const cached = this.scripts.get(source);
    if (cached !== undefined && cached.contextId === contextId) return cached.handle;
    const installed = this.session.send('Runtime.evaluate', {
      expression: `(${source})`,
      ...(contextId === undefined ? {} : { contextId }),
    }).then(({ result, exceptionDetails }) => {
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      if (result.objectId === undefined) throw new Error('the window could not install the page function');
      return result.objectId;
    });
    this.scripts.set(source, { contextId, handle: installed });
    installed.catch(() => {
      if (this.scripts.get(source)?.handle === installed) this.scripts.delete(source);
    });
    return installed;
  }

  async evaluateInPage(source: string, arg: unknown): Promise<unknown> {
    const { session } = this;
    const { result: scope } = await session.send('Runtime.evaluate', { expression: 'globalThis' });
    if (scope.objectId === undefined) throw new Error('the page has no global object to run code on');
    try {
      return await callForPlainData(session, { objectId: scope.objectId, source, arg, userGesture: true });
    } finally {
      void session.send('Runtime.releaseObject', { objectId: scope.objectId }).catch(() => undefined);
    }
  }

  async reload(
    budget: { readonly send: <T>(input: () => Promise<T>) => Promise<T>; readonly withdraw: () => void; readonly waits: Deadline },
    signal?: AbortSignal,
    send: () => Promise<unknown> = () => this.session.send('Page.reload'),
  ): Promise<void> {
    let before = this.documents;
    let navigations = this.toDocument;
    let sent = false;
    let resent = false;
    let lose: () => void = () => undefined;
    const stopRetry = new AbortController();
    const onSignalAbort = (): void => stopRetry.abort(signal?.reason);
    if (signal?.aborted) stopRetry.abort(signal.reason);
    else signal?.addEventListener('abort', onSignalAbort, { once: true });
    let stop: () => void = () => undefined;
    const ended = new Promise<never>((_resolve, reject) => {
      const gone = (): void => {
        stopRetry.abort();
        reject(new Error('the window closed or its renderer crashed while it reloaded (Target closed)'));
      };
      const crashed = (): void => {
        const committed = this.toDocument !== navigations;
        queueMicrotask(() => {
          if (resent || committed) gone();
          else if (sent) lose();
        });
      };
      const stops = [this.on('close', gone), this.on('crash', crashed)];
      stop = () => stops.forEach((off) => off());
    });
    ended.catch(() => undefined);
    try {
      const sendReload = (): Promise<unknown> => {
        before = this.documents;
        navigations = this.toDocument;
        return send().then((value) => {
          sent = true;
          return value;
        });
      };
      for (;;) {
        sent = false;
        const lost = new Promise<'lost'>((resolve) => {
          lose = () => resolve('lost');
        });
        const reload = retryWhileCommitting(() => budget.send(sendReload), budget.waits, stopRetry.signal, () => {
          if (!resent) budget.withdraw();
        });
        reload.catch(() => undefined);
        await Promise.race([reload, ended]);
        const loaded = (async (): Promise<void> => {
          while (this.documents === before) await Promise.race([this.next('document'), ended]);
          if (!this.loaded) await Promise.race([this.next('load'), ended]);
        })();
        loaded.catch(() => undefined);
        if ((await Promise.race([loaded, lost, ended])) !== 'lost') break;
        resent = true;
      }
      const failure = this.loadFailure();
      if (failure !== undefined) throw failure;
    } finally {
      stop();
      stopRetry.abort();
      signal?.removeEventListener('abort', onSignalAbort);
    }
  }

  async evaluate<A extends readonly unknown[], R>(fn: (...args: A) => R | Promise<R>, ...args: A): Promise<R> {
    const session = this.session;
    const contextId = await this.world();
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
    if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
    return result.value as R;
  }
}
