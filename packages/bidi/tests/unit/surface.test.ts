import type { EngineAttemptContext, EngineInitInfo, OperationContext } from '@e2e-dev/core/engine';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser, type LaunchedBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { BidiSurface } from '../../src/surface.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

/** A command the fake browser received. */
interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** What the fake browser answers a command with: a result, or a protocol error. */
type Answer = { readonly result: unknown } | { readonly error: string };

/** A browser that answers each command, through `answers` where a test set one for its method; `emit` sends an event. */
function fakeBrowser() {
  const sent: Sent[] = [];
  let receive: (message: string) => void = () => undefined;
  let nextContext = 0;
  const answers = new Map<string, (params: Record<string, unknown>) => Answer | Promise<Answer>>();
  const fallback = (method: string): Answer => {
    if (method === 'browser.createUserContext') return { result: { userContext: `uc${(nextContext += 1)}` } };
    if (method === 'browsingContext.create') return { result: { context: `tab${(nextContext += 1)}` } };
    if (method === 'script.addPreloadScript') return { result: { script: 'preload' } };
    return { result: {} };
  };
  const transport: BidiTransport = {
    send: (text) => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
      sent.push({ method, params });
      void Promise.resolve(answers.get(method)?.(params) ?? fallback(method)).then((answer) =>
        receive(JSON.stringify('error' in answer ? { type: 'error', id, error: answer.error, message: '' } : { type: 'success', id, result: answer.result })),
      );
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  const browser: LaunchedBrowser = { name: 'chromium', version: '1', connection: new BidiConnection(transport), lostReason: undefined, running: true, close: () => Promise.resolve() };
  return {
    browser,
    sent,
    answers,
    emit: (method: string, params: unknown) => receive(JSON.stringify({ type: 'event', method, params })),
    calls: (method: string) => sent.filter((each) => each.method === method),
  };
}

/** A promise and the function that settles it. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const signal = new AbortController().signal;
const initInfo: EngineInitInfo = { runId: 'run', targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, workerSlot: 0, signal, log: () => undefined };
const attempt: EngineAttemptContext = {
  attemptId: 'a',
  artifactsDir: process.cwd(),
  resolveSecret: () => Promise.reject(new Error('no secrets here')),
  signal,
  appLog: () => undefined,
  navigation: () => undefined,
  environment: () => undefined,
};
const operation = (timeoutMs = 5_000): OperationContext => ({ signal, timeoutMs, runId: 'run', attemptId: 'a', origin: 'test' });
const cleanup = { signal, timeoutMs: 5_000 };

async function started(fake: ReturnType<typeof fakeBrowser>): Promise<BidiSurface> {
  vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
  const surface = new BidiSurface(resolveOptions({ executablePath: process.execPath }));
  await surface.init(initInfo);
  await surface.startAttempt(attempt);
  return surface;
}

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

describe('BidiSurface attempts', () => {
  it('leaves the next attempt alone when a clear outlived its budget', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const removal = deferred<Answer>();
    fake.answers.set('browser.removeUserContext', () => removal.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.removeUserContext');
    await surface.endAttempt(cleanup);
    await surface.startAttempt(attempt);
    const shown = surface.shownTab().context;
    removal.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The clear's continuation opened nothing: the next attempt's context and tab stand.
    expect(fake.calls('browser.createUserContext')).toHaveLength(2);
    expect(surface.shownTab().context).toBe(shown);
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('removes the user context a clear created after the next attempt took over', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browser.createUserContext', () => created.promise);
    await expect(surface.reset(operation(50))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    fake.answers.delete('browser.createUserContext');
    await surface.endAttempt(cleanup);
    await surface.startAttempt(attempt);
    const shown = surface.shownTab().context;
    created.resolve({ result: { userContext: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toContain('late'));
    // The clear's context got no preload, no tab, and did not replace the running attempt's.
    expect(fake.calls('script.addPreloadScript').map((each) => each.params['userContexts'])).not.toContainEqual(['late']);
    expect(fake.calls('browsingContext.create').map((each) => each.params['userContext'])).not.toContain('late');
    expect(surface.shownTab().context).toBe(shown);
  });

  it('forgets the tabs it opened once they closed or the attempt ended', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const own = (surface as unknown as { ownContexts: Set<string> }).ownContexts;
    await surface.openTab(operation());
    fake.emit('browsingContext.contextDestroyed', { context: 'tab3', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    expect([...own]).toEqual(['tab2']);
    await surface.endAttempt(cleanup);
    expect(own.size).toBe(0);
  });

  it('asks again at the next teardown for a user context the browser did not remove', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browser.removeUserContext', () => ({ error: 'unknown error' }));
    await surface.endAttempt(cleanup);
    fake.answers.delete('browser.removeUserContext');
    await surface.startAttempt(attempt);
    await surface.endAttempt(cleanup);
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3']);
    await surface.startAttempt(attempt);
    await surface.endAttempt(cleanup);
    // Confirmed gone, it is not asked for again.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc1', 'uc1', 'uc3', 'uc5']);
  });

  it('adopts no popup that closed while the engine opened a tab', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    const opening = surface.openTab(operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.create')).toHaveLength(2));
    fake.emit('browsingContext.contextCreated', { context: 'popup', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    fake.emit('browsingContext.contextDestroyed', { context: 'popup', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    created.resolve({ result: { context: 'mine' } });
    await opening;
    expect(surface.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'mine']);
  });
});

describe('BidiSurface tabs', () => {
  /** Ends the attempt right after `newTab` made its last check, before its caller resumes. */
  function endAfterNewTab(surface: BidiSurface): Promise<void>[] {
    const endings: Promise<void>[] = [];
    const inner = surface as unknown as { newTab: (generation?: number) => Promise<unknown> };
    const original = inner.newTab.bind(surface);
    inner.newTab = async (generation) => {
      const tab = await original(generation);
      endings.push(surface.endAttempt(cleanup));
      return tab;
    };
    return endings;
  }

  it('shows no tab an attempt that ended while the tab opened would have owned', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const endings = endAfterNewTab(surface);
    await expect(surface.openTab(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await Promise.all(endings);
    expect(() => surface.shownTab()).toThrow(/no tab is open/);
  });

  it('shows no tab a restart opened for an attempt that ended meanwhile', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const endings = endAfterNewTab(surface);
    await expect(surface.restart(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await Promise.all(endings);
    expect(() => surface.shownTab()).toThrow(/no tab is open/);
  });

  it('numbers a missing tab from 1 in its message, as the web engine does', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await expect(surface.switchTab(1, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'there is no tab 2: 1 tab is open' });
    await surface.openTab(operation());
    await expect(surface.closeTab(2, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'there is no tab 3: 2 tabs are open' });
  });

  it('keeps the shown tab when the one being shown closes', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const activated = deferred<Answer>();
    fake.answers.set('browsingContext.activate', () => activated.promise);
    const switching = surface.switchTab(0, operation());
    await vi.waitFor(() => expect(fake.calls('browsingContext.activate')).toHaveLength(1));
    fake.emit('browsingContext.contextDestroyed', { context: 'tab2', parent: null, url: 'about:blank', userContext: 'uc1', children: null, clientWindow: 'w', originalOpener: null });
    activated.resolve({ error: 'no such frame' });
    await expect(switching).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(surface.shownTab().context).toBe('tab3');
  });
});

describe('BidiSurface budgets', () => {
  /** Long enough that the first command goes out before the budget ends on a loaded machine; the stalled answer is what ends it. */
  const BUDGET_MS = 400;
  const cookie = (name: string) => ({ name, value: 'v', domain: 'localhost', path: '/' });

  it('sends no more cookies once the step timed out, and says one may have reached the browser', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.setCookie', () => stalled.promise);
    await expect(surface.setCookies([cookie('a'), cookie('b'), cookie('c')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.setCookie');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.setCookie')).toHaveLength(1);
  });

  it('deletes no more cookies once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const stalled = deferred<Answer>();
    fake.answers.set('storage.deleteCookies', () => stalled.promise);
    await expect(surface.clearCookies([cookie('a'), cookie('b')], operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('storage.deleteCookies');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('storage.deleteCookies')).toHaveLength(1);
  });

  it('shows and keeps no tab a restart opened after its step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    const shown = surface.shownTab().context;
    const created = deferred<Answer>();
    fake.answers.set('browsingContext.create', () => created.promise);
    await expect(surface.restart(operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.create');
    created.resolve({ result: { context: 'late' } });
    await vi.waitFor(() => expect(fake.calls('browsingContext.close').map((each) => each.params['context'])).toContain('late'));
    expect(surface.shownTab().context).toBe(shown);
    expect(surface.openTabs().map((tab) => tab.context)).toEqual([shown]);
  });

  it('sizes no more tabs once the step timed out', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    await surface.openTab(operation());
    const before = fake.calls('browsingContext.setViewport').length;
    const stalled = deferred<Answer>();
    fake.answers.set('browsingContext.setViewport', () => stalled.promise);
    await expect(surface.resize({ width: 800, height: 600 }, operation(BUDGET_MS))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    fake.answers.delete('browsingContext.setViewport');
    stalled.resolve({ result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls('browsingContext.setViewport')).toHaveLength(before + 1);
  });
});

describe('BidiSurface history', () => {
  it('waits until the tab shows another entry, not for the document it leaves', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    // The page answers `complete` throughout; only the sandbox's mark tells the entry moved, on the third read.
    const states = ['here', 'here', 'complete'];
    fake.answers.set('script.callFunction', (params) => {
      const target = params['target'];
      const sandbox = typeof target === 'object' && target !== null && 'sandbox' in target ? target.sandbox : undefined;
      const declaration = String(params['functionDeclaration']);
      if (sandbox === undefined) return { result: { type: 'success', result: { type: 'string', value: JSON.stringify('complete') }, realm: 'r' } };
      if (declaration.includes('popstate')) return { result: { type: 'success', result: { type: 'undefined' }, realm: 'r' } };
      return { result: { type: 'success', result: { type: 'string', value: states.shift() ?? 'complete' }, realm: 'r' } };
    });
    await surface.traverse(surface.shownTab(), -1, operation());
    expect(states).toEqual([]);
    expect(fake.calls('browsingContext.traverseHistory')).toHaveLength(1);
  });

  it('says there is no page to go back to', async () => {
    const fake = fakeBrowser();
    const surface = await started(fake);
    fake.answers.set('browsingContext.traverseHistory', () => ({ error: 'no such history entry' }));
    await expect(surface.back(operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/no page to go back to/) });
  });
});

describe('BidiSurface.doctor', () => {
  it('fails an executablePath that names no executable file', async () => {
    const missing = new BidiSurface(resolveOptions({ executablePath: '/nowhere/chrome' }));
    const [check] = await missing.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, signal, log: () => undefined });
    expect(check).toMatchObject({ id: 'browser', status: 'fail' });
    const present = new BidiSurface(resolveOptions({ executablePath: process.execPath }));
    const [found] = await present.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env: {}, headed: false, signal, log: () => undefined });
    expect(found).toMatchObject({ id: 'browser', status: 'pass' });
  });

  it.runIf(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`))('describes the build the run takes: the headless shell, or full Chrome when headed', async () => {
    const env = { E2E_BIDI_BROWSERS_PATH: path.join(tmpdir(), `e2e-bidi-doctor-${process.pid}`) };
    const surface = new BidiSurface(resolveOptions({}));
    const [headless] = await surface.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env, headed: false, signal, log: () => undefined });
    expect(headless?.message).toContain('headless shell');
    const [headed] = await surface.doctor({ targetName: 'web', projectRoot: process.cwd(), app: {}, env, headed: true, signal, log: () => undefined });
    expect(headed?.message).not.toContain('headless shell');
  });
});
