import {
  EngineError,
  guardKeyboard,
  navigationLabel,
  TestError,
  type EngineCall,
  type EngineEvent,
  type EngineLaunchOptions,
  type EngineStartOptions,
  type EngineStepFactory,
} from '@e2e-dev/core/engine';
import { createScreen, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import { Connection } from '@e2e-dev/dom/cdp';
import type { WebScreenMembers, WebScreen } from '../../src/fixtures.ts';
import { web, type WebEngine } from '../../src/engine.ts';
import type { WebOptions } from '../../src/options.ts';
import type { WebResource } from '../../src/provider.ts';
import { urlResolver } from '../../src/page-members.ts';
import type { LaunchedChromium } from '../../src/chromium/launch.ts';
import { createChromiumBrowser } from '../../src/chromium/browser.ts';
import { chromiumScreenHooks } from '../../src/chromium/page-members.ts';
import { ChromiumSurface } from '../../src/chromium/surface.ts';
import { ChromiumWorker } from '../../src/chromium/worker.ts';

export type AnyWorker = ChromiumWorker;

export type AnySurface = ChromiumSurface;

function stepTimeout(timeout: number, api: string): number {
  if (!Number.isFinite(timeout) || timeout < 0) throw new TestError('INVALID_ARGUMENT', `${api} timeout must be a finite number of milliseconds, 0 or more; got ${String(timeout)}`);
  return timeout === 0 ? Number.POSITIVE_INFINITY : timeout;
}

export function call(overrides: Partial<EngineCall> = {}): EngineCall {
  return { signal: new AbortController().signal, timeoutMs: 10_000, origin: 'test', ...overrides };
}

export interface StartedWorker {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly notices: string[];
}

export async function startWorker(
  options: Partial<WebOptions> | WebEngine = {},
  start: Partial<EngineStartOptions<WebResource>> = {},
): Promise<StartedWorker> {
  const engine = 'name' in options ? options : web({ app: { url: 'http://127.0.0.1/' }, ...options });
  const notices: string[] = [];
  const worker = await engine.start!({
    projectRoot: process.cwd(),
    headed: false,
    signal: new AbortController().signal,
    onEvent: (event) => notices.push(event.message),
    ...start,
  });
  if (!(worker instanceof ChromiumWorker)) throw new Error('web() started a worker that is not a Chromium worker');
  return { engine, worker, notices };
}

export interface OpenedHandle {
  readonly handle: AnySurface;
  readonly events: EngineEvent[];
  readonly errors: unknown[];
  close(): Promise<void>;
}

export async function openHandle(worker: AnyWorker, options: Partial<EngineLaunchOptions> = {}): Promise<OpenedHandle> {
  const events: EngineEvent[] = [];
  const errors: unknown[] = [];
  const handle: AnySurface = await worker.launch({
    signal: new AbortController().signal,
    onEvent: (event) => (event.type === 'error' ? errors.push(event.error) : events.push(event)),
    ...options,
  });
  return { handle, events, errors, close: () => handle.dispose({ signal: AbortSignal.timeout(10_000) }) };
}

export interface BootedWorker {
  readonly worker: AnyWorker;
  readonly opened: OpenedHandle;
}

export async function bootWorker(url: string): Promise<BootedWorker> {
  const { worker } = await startWorker({ app: { url } });
  return { worker, opened: await openHandle(worker) };
}

export async function shutdownWorker(booted: BootedWorker | undefined): Promise<void> {
  await booted?.opened.close();
  await booted?.worker.dispose({ signal: AbortSignal.timeout(30_000) });
}

export function chromiumOf(handle: AnySurface): ChromiumSurface {
  if (handle instanceof ChromiumSurface) return handle;
  throw new Error('expected a Chromium handle');
}

export interface TestPage {
  goto(url: string): Promise<void>;
  setContent(html: string): Promise<void>;
  evaluate<R, A = undefined>(fn: string | ((arg: A) => R | Promise<R>), arg?: A): Promise<R>;
  url(): string;
}

function pageSource(fn: string | ((arg: never) => unknown)): string {
  return typeof fn === 'string' ? `(arg) => (${fn})` : String(fn);
}

export async function testPage(handle: AnySurface): Promise<TestPage> {
  const shown = () => handle.target(undefined).page;
  await handle.targetOf(call({ timeoutMs: 10_000 }), { openPage: true });
  const evaluate = async <R, A>(fn: string | ((arg: A) => R | Promise<R>), arg?: A): Promise<R> => {
    const page = shown();
    return page.evaluateMainWorld<R>(page.mainFrame, pageSource(fn as (arg: never) => unknown), [arg]);
  };
  return {
    goto: (url) => handle.navigate({ url, options: { waitUntil: 'load' } }, call({ timeoutMs: 10_000 })),
    setContent: (html) => evaluate((markup: string) => new Promise<void>((resolve) => {
      document.open();
      window.addEventListener('load', () => resolve(), { once: true });
      document.write(markup);
      document.close();
    }), html),
    evaluate,
    url: () => shown().url(),
  };
}

export interface RecordedStep {
  readonly name: string;
  readonly label: string;
  readonly kind: 'resource' | 'assertion';
  readonly timeoutMs: number;
  readonly verifies: boolean;
}

export interface StepTimeouts {
  readonly action?: number;
  readonly assertion?: number;
  readonly test?: number;
}

export function testStep(steps: RecordedStep[] = [], timeouts: StepTimeouts = {}, screenId?: string): EngineStepFactory {
  const action = timeouts.action ?? 5_000;
  const assertion = timeouts.assertion ?? 5_000;
  const test = timeouts.test ?? 10_000;
  return (options, run) => (...args) => {
    const kind = options.kind ?? 'resource';
    const label = options.label?.(...args) ?? '';
    let budget: number;
    try {
      const declared = typeof options.timeout === 'function' ? options.timeout(...args) : options.timeout;
      if (declared === undefined || declared === 'action') budget = action;
      else if (declared === 'assertion') budget = assertion;
      else if (declared === 'test' || declared === 'lifecycle' || declared === 'navigation' || declared === false) budget = test;
      else budget = stepTimeout(declared, options.name);
    } catch (cause) {
      return Promise.reject(cause);
    }
    const timeoutMs = Math.min(budget, test);
    steps.push({ name: options.name, label, kind, timeoutMs: budget, verifies: options.verifies ?? kind === 'assertion' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', `the step exceeded its ${String(timeoutMs)}ms budget`, { retryable: false })), timeoutMs);
    const stepCall: EngineCall = { signal: controller.signal, timeoutMs, origin: 'test', ...(screenId === undefined ? {} : { screenId }) };
    return Promise.resolve()
      .then(() => run(stepCall, ...args))
      .finally(() => clearTimeout(timer));
  };
}

export async function focusOpened(handle: AnySurface, trigger: () => Promise<void>): Promise<string> {
  const before = new Set((await handle.screens.list(call())).screens.map(({ id }) => id));
  await trigger();
  const deadline = Date.now() + 10_000;
  for (;;) {
    const opened = (await handle.screens.list(call())).screens.find(({ id }) => !before.has(id));
    if (opened !== undefined) {
      await handle.screens.focus({ id: opened.id }, call());
      return opened.id;
    }
    if (Date.now() > deadline) throw new Error('no tab opened');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function drive(handle: AnySurface, step: EngineStepFactory, resolveUrl = urlResolver(handle.worker.app)) {
  const { members, metadata } = createChromiumBrowser(handle, step, resolveUrl);
  const hooks = chromiumScreenHooks(handle, resolveUrl);
  // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- this harness tests the web extensions without a core locator engine
  const core = createScreen({ engine: {} } as ScreenContext);
  const extension = hooks.screen(core, step);
  const shown = Object.assign(extension, {
    keyboard: guardKeyboard(hooks.keyboard({} as typeof core.keyboard, step)),
    navigate: step<[url: string, options?: { timeout?: number }], void>({
      name: 'screen.navigate',
      label: (url) => navigationLabel(url, handle.worker.app.base?.href),
      timeout: (_url, options) => options?.timeout ?? 'navigation',
    }, (operation, url) => handle.navigate({ url, options: { waitUntil: 'load' } }, operation)),
    back: step<[options?: { timeout?: number }], void>({ name: 'screen.back', timeout: (options) => options?.timeout ?? 'navigation' }, (operation) => handle.back(operation)),
    url: step({ name: 'screen.url' }, (operation) => handle.screens.url(operation)),
    title: step({ name: 'screen.title' }, (operation) => handle.screens.title(operation)),
  }) satisfies WebScreenMembers & Pick<WebScreen, 'navigate' | 'back' | 'title'>;
  return { ...members, metadata, shown };
}

export type Driver = ReturnType<typeof drive>;

export function driverOf(handle: AnySurface, steps: RecordedStep[] = [], timeouts: StepTimeouts = {}): Driver {
  return drive(handle, testStep(steps, timeouts));
}

export function fakeChromium(defaultBrowserContextId: string): LaunchedChromium {
  let sequence = 0;
  let receive!: (message: unknown) => void;
  const connection = new Connection({
    onMessage(handler) { receive = handler; },
    onClose() {},
    close() {},
    send({ id, method, params, sessionId }) {
      const payload = (params ?? {}) as { browserContextId?: string; targetId?: string };
      let result: object = {};
      if (method === 'Browser.getVersion') result = { product: 'Chrome/123', userAgent: 'Chrome/123' };
      if (method === 'Target.getBrowserContexts') result = { browserContextIds: [], defaultBrowserContextId };
      if (method === 'Target.getTargets') result = { targetInfos: [] };
      if (method === 'Target.createBrowserContext') result = { browserContextId: `context-${++sequence}` };
      if (method === 'Target.createTarget') {
        const targetId = `page-${++sequence}`;
        const targetInfo = { type: 'page', targetId, browserContextId: payload.browserContextId ?? defaultBrowserContextId, url: 'about:blank' };
        receive({ method: 'Target.attachedToTarget', params: { sessionId: targetId, targetInfo } });
        result = { targetId };
      }
      if (method === 'Target.closeTarget') receive({ method: 'Target.detachedFromTarget', params: { sessionId: payload.targetId } });
      if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: sessionId, url: 'about:blank' } } };
      receive({ id, result });
    },
  });
  return {
    connection,
    browser: 'chromium',
    version: '123',
    isConnected: () => !connection.isClosed(),
    onDisconnect: (handler) => connection.onClose(handler),
    close: async () => connection.close(),
  };
}
