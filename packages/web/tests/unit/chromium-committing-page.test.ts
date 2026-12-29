import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { Connection, type Transport } from '@e2e-dev/dom/cdp';
import { CdpPage } from '../../src/chromium/page.ts';
import { readDocument, type ReadSettings } from '../../src/chromium/read.ts';

type Reply = { readonly result: object } | { readonly error: { readonly code: number; readonly message: string } };

interface Command {
  readonly id: number;
  readonly sessionId?: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

const COMMITTING_ERROR = { error: { code: -32000, message: 'Not attached to an active page' } } as const;

const DEFAULT_REPLIES: Readonly<Record<string, object>> = {
  'Browser.getVersion': { userAgent: 'Chrome/145' },
  'Target.attachToTarget': { sessionId: 'S1' },
  'Page.getFrameTree': {
    frameTree: {
      frame: {
        id: 'F1',
        loaderId: 'L1',
        url: 'http://127.0.0.1/b',
        securityOrigin: 'http://127.0.0.1',
        mimeType: 'text/html',
      },
    },
  },
  'Page.addScriptToEvaluateOnNewDocument': { identifier: '1' },
  'Runtime.evaluate': { result: { value: 'complete' } },
};

async function attachScriptedPage(
  reply: (command: Command, count: number, emit: (message: object) => void) => Reply | 'defer' | undefined,
  options: { readonly remote?: boolean } = {},
) {
  let receive: (message: unknown) => void = () => undefined;
  const counts = new Map<string, number>();
  const emit = (message: object): void => receive(message);
  const transport: Transport = {
    send(message) {
      const command: Command = { id: message.id, method: message.method, ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }), params: (message.params ?? {}) as Record<string, unknown> };
      const count = (counts.get(command.method) ?? 0) + 1;
      counts.set(command.method, count);
      const custom = reply(command, count, emit);
      if (custom === 'defer') return;
      if (custom !== undefined) {
        queueMicrotask(() => emit({ id: command.id, ...custom }));
        return;
      }
      const result = DEFAULT_REPLIES[command.method] ?? {};
      queueMicrotask(() => emit({ id: command.id, result }));
    },
    onMessage(handler) {
      receive = handler;
    },
    onClose() {},
    close() {},
  };
  const connection = new Connection(transport);
  const page = await CdpPage.attach({ connection, targetId: 'T1', sessionId: 'S1', ...options });
  return { page, counts, connection };
}

describe('CdpPage history and reload during RenderDocument commit', () => {
  it('retries Page.getNavigationHistory and Page.navigateToHistoryEntry on -32000', async () => {
    const { page, counts, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.getNavigationHistory') {
        if (count === 1) return COMMITTING_ERROR;
        return {
          result: {
            currentIndex: 1,
            entries: [
              { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
              { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
            ],
          },
        };
      }
      if (command.method === 'Page.navigateToHistoryEntry') {
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          emit({
            sessionId: 'S1',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1/a' } },
          });
          emit({
            sessionId: 'S1',
            method: 'Page.lifecycleEvent',
            params: { frameId: 'F1', loaderId: 'L2', name: 'load', timestamp: 2 },
          });
        });
        return { result: {} };
      }
      return undefined;
    });
    try {
      await page.back({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(counts.get('Page.getNavigationHistory')).toBe(3);
      expect(counts.get('Page.navigateToHistoryEntry')).toBe(2);
    } finally {
      connection.close();
    }
  });

  it('re-reads history when Page.navigateToHistoryEntry is refused after a new entry committed', async () => {
    const requestedEntryIds: unknown[] = [];
    const { page, counts, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.getNavigationHistory') {
        if (count === 1) {
          return {
            result: {
              currentIndex: 1,
              entries: [
                { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
                { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
              ],
            },
          };
        }
        return {
          result: {
            currentIndex: 2,
            entries: [
              { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
              { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
              { id: 3, url: 'http://127.0.0.1/c', userTypedURL: 'http://127.0.0.1/c', title: 'C', transitionType: 'link' },
            ],
          },
        };
      }
      if (command.method === 'Page.navigateToHistoryEntry') {
        requestedEntryIds.push(command.params['entryId']);
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          emit({
            sessionId: 'S1',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1/b' } },
          });
          emit({
            sessionId: 'S1',
            method: 'Page.lifecycleEvent',
            params: { frameId: 'F1', loaderId: 'L2', name: 'load', timestamp: 2 },
          });
        });
        return { result: {} };
      }
      return undefined;
    });
    try {
      await page.back({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(counts.get('Page.getNavigationHistory')).toBe(2);
      expect(requestedEntryIds).toEqual([1, 2]);
    } finally {
      connection.close();
    }
  });

  it('retries Page.reload on -32000 and fails immediately on unrelated protocol errors', async () => {
    const { page, counts, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.reload') {
        if (count === 1) return COMMITTING_ERROR;
        if (count === 2) {
          queueMicrotask(() => {
            emit({
              sessionId: 'S1',
              method: 'Page.frameNavigated',
              params: { frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1/b' } },
            });
            emit({
              sessionId: 'S1',
              method: 'Page.lifecycleEvent',
              params: { frameId: 'F1', loaderId: 'L2', name: 'load', timestamp: 3 },
            });
          });
          return { result: {} };
        }
        return { error: { code: -32000, message: 'Internal error' } };
      }
      return undefined;
    });
    try {
      await page.reload({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(counts.get('Page.reload')).toBe(2);

      await expect(page.reload({ waitUntil: 'load', timeoutMs: 1_000 })).rejects.toThrow('Internal error');
      expect(counts.get('Page.reload')).toBe(3);
    } finally {
      connection.close();
    }
  });

  it('fails with OPERATION_TIMEOUT when the budget expires while the page keeps reporting -32000', async () => {
    const { page, counts, connection } = await attachScriptedPage((command) => {
      if (command.method === 'Page.getNavigationHistory') return COMMITTING_ERROR;
      return undefined;
    });
    try {
      await expect(page.back({ waitUntil: 'load', timeoutMs: 150 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      expect(counts.get('Page.getNavigationHistory')).toBeGreaterThanOrEqual(2);
    } finally {
      connection.close();
    }
  });

  it('does not let a pre-retry navigation finishing during the retry wait satisfy reload()', async () => {
    let reloadedCommitted = false;
    const { page, connection } = await attachScriptedPage((command, count, emit) => {
      if (command.method === 'Page.reload') {
        if (count === 1) {
          queueMicrotask(() => {
            emit({
              sessionId: 'S1',
              method: 'Page.frameNavigated',
              params: { frame: { id: 'F1', loaderId: 'L-prev', url: 'http://127.0.0.1/b' } },
            });
            emit({
              sessionId: 'S1',
              method: 'Page.lifecycleEvent',
              params: { frameId: 'F1', loaderId: 'L-prev', name: 'load', timestamp: 2 },
            });
          });
          return COMMITTING_ERROR;
        }
        setTimeout(() => {
          reloadedCommitted = true;
          emit({
            sessionId: 'S1',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'F1', loaderId: 'L-reload', url: 'http://127.0.0.1/b' } },
          });
          emit({
            sessionId: 'S1',
            method: 'Page.lifecycleEvent',
            params: { frameId: 'F1', loaderId: 'L-reload', name: 'load', timestamp: 3 },
          });
        }, 20);
        return { result: {} };
      }
      return undefined;
    });
    try {
      await page.reload({ waitUntil: 'load', timeoutMs: 1_000 });
      expect(reloadedCommitted).toBe(true);
    } finally {
      connection.close();
    }
  });

  it('does not send Page.navigateToHistoryEntry when Page.getNavigationHistory answers after timeout', async () => {
    let answerHistory: (() => void) | undefined;
    const { page, counts, connection } = await attachScriptedPage((command, _count, emit) => {
      if (command.method === 'Page.getNavigationHistory') {
        answerHistory = () =>
          emit({
            id: command.id,
            result: {
              currentIndex: 1,
              entries: [
                { id: 1, url: 'http://127.0.0.1/a', userTypedURL: 'http://127.0.0.1/a', title: 'A', transitionType: 'typed' },
                { id: 2, url: 'http://127.0.0.1/b', userTypedURL: 'http://127.0.0.1/b', title: 'B', transitionType: 'link' },
              ],
            },
          });
        return 'defer';
      }
      return undefined;
    });
    try {
      await expect(page.back({ waitUntil: 'load', timeoutMs: 25 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      answerHistory?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(counts.get('Page.navigateToHistoryEntry')).toBeUndefined();
    } finally {
      connection.close();
    }
  });
});

describe('readDocument CDP transfer', () => {
  it('skips Runtime.getProperties and Runtime.releaseObjectGroup on 0-iframe reads while keeping both for 1-iframe reads', async () => {
    let readSource = '';
    let readCall = 0;
    const releasedGroups: unknown[] = [];
    const callGroups: unknown[] = [];
    const emptyPayload = JSON.stringify({
      nodes: [],
      ids: [],
      truncated: false,
      href: 'http://127.0.0.1/plain',
      title: 'Plain',
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 0 },
      selected: {},
      invalid: {},
    });
    const framedPayload = JSON.stringify({
      nodes: [],
      ids: [],
      truncated: false,
      href: 'http://127.0.0.1/framed',
      title: 'Framed',
      viewport: { width: 800, height: 600 },
      scroll: { x: 0, y: 0 },
      selected: {},
      invalid: {},
    });
    const { page, counts, connection } = await attachScriptedPage((command, _count, emit) => {
      if (command.method === 'Runtime.enable') {
        queueMicrotask(() => {
          emit({
            sessionId: 'S1',
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 1, origin: 'http://127.0.0.1', name: '', auxData: { frameId: 'F1', isDefault: true } } },
          });
        });
        return { result: {} };
      }
      if (command.method === 'Runtime.evaluate' && typeof command.params['expression'] === 'string') {
        const expression = command.params['expression'];
        if (expression.includes('=> (function (')) {
          readSource = expression;
          return { result: { result: { type: 'function', objectId: 'fn-read' } } };
        }
        return { result: { result: { type: 'function', objectId: 'fn-semantics' } } };
      }
      if (command.method === 'Runtime.callFunctionOn' && command.params['objectId'] === 'fn-read') {
        readCall += 1;
        callGroups.push(command.params['objectGroup']);
        if (readCall === 1) {
          return { result: { result: { type: 'string', value: emptyPayload } } };
        }
        if (readCall === 2) {
          return { result: { result: { type: 'object', subtype: 'array', objectId: 'arr-1' } } };
        }
        return {
          result: {
            result: { type: 'object', subtype: 'error', objectId: 'err-1' },
            exceptionDetails: { text: 'Uncaught', exception: { type: 'object', subtype: 'error', objectId: 'err-1', description: 'Error: boom' } },
          },
        };
      }
      if (command.method === 'Runtime.getProperties') {
        return {
          result: {
            result: [
              { name: '0', value: { type: 'string', value: framedPayload } },
              { name: '1', value: { type: 'object', subtype: 'node', objectId: 'iframe-1' } },
              { name: 'length', value: { type: 'number', value: 2 } },
            ],
          },
        };
      }
      if (command.method === 'DOM.describeNode') {
        return { result: { node: { frameId: 'F2' } } };
      }
      if (command.method === 'Runtime.releaseObjectGroup') {
        releasedGroups.push(command.params['objectGroup']);
        return { result: {} };
      }
      return undefined;
    });
    const settings: ReadSettings = { testIdAttribute: 'data-testid', site: undefined, base64Transfer: false };
    const request = {
      mode: { kind: 'tree', maxNodes: 100, idSeed: 1, nameLimit: 80, textLimit: 200 } as const,
      selectors: [],
      enterFrames: true,
    };
    try {
      const noFrames = await readDocument(page, 'F1', settings, request);
      expect(noFrames.title).toBe('Plain');
      expect(noFrames.frameIds).toEqual([]);
      expect(counts.get('Runtime.getProperties')).toBeUndefined();
      expect(counts.get('Runtime.releaseObjectGroup')).toBeUndefined();

      const pageRead = runInNewContext(readSource, {
        Element: { prototype: {} },
        document: { documentElement: null },
        location: { href: 'about:blank' },
        innerWidth: 800,
        innerHeight: 600,
        scrollX: 0,
        scrollY: 0,
      }) as (...args: unknown[]) => unknown;
      const emptyAnswer = pageRead(() => undefined, { testIdAttribute: 'data-testid', secureFieldSelector: '', mode: request.mode }, [], false, true, [], false, [], []);
      expect(typeof emptyAnswer).toBe('string');
      expect(JSON.parse(emptyAnswer as string)).toMatchObject({ nodes: [], ids: [], href: 'about:blank' });

      const oneFrame = await readDocument(page, 'F1', settings, request);
      expect(oneFrame.title).toBe('Framed');
      expect(oneFrame.frameIds).toEqual(['F2']);
      expect(counts.get('Runtime.getProperties')).toBe(1);
      expect(counts.get('DOM.describeNode')).toBe(1);
      expect(counts.get('Runtime.releaseObjectGroup')).toBe(1);
      expect(releasedGroups).toEqual([callGroups[1]]);

      await expect(readDocument(page, 'F1', settings, request)).rejects.toThrow('Error: boom');
      expect(releasedGroups).toEqual([callGroups[1], callGroups[2]]);
    } finally {
      connection.close();
    }
  });
});

describe('CdpPage navigation the browser fails without a reason', () => {
  const url = 'http://127.0.0.1:1/';
  const failing = (command: Command) => command.method === 'Page.navigate' ? { result: { frameId: 'F1', loaderId: 'L2', errorText: 'Navigation failed' } } : undefined;

  it('asks the host why only for a local browser and a request no route aborted', async () => {
    const local = await attachScriptedPage(failing);
    const remote = await attachScriptedPage(failing, { remote: true });
    const options = { timeoutMs: 5_000, appUnreachable: true };
    await expect(local.page.navigate(url, options)).rejects.toMatchObject({ code: 'APP_UNREACHABLE', message: 'ECONNREFUSED' });
    await expect(remote.page.navigate(url, options)).rejects.toThrow(`Navigation failed at ${url}`);
    await expect(local.page.navigate(url, { ...options, checkRouteAbort: () => url })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('a route aborted') });
    local.connection.close();
    remote.connection.close();
  });
});

it('names where the page went only when its own navigation replaced navigate(), even when both share a request id', async () => {
  const origin = 'http://127.0.0.1';
  const { page, connection } = await attachScriptedPage((command, _count, emit) => {
    if (command.method !== 'Page.navigate') return undefined;
    const event = (method: string, params: object) => emit({ sessionId: 'S1', method, params: { requestId: 'R1', type: 'Document', ...params } });
    const sent = (path: string, extra: object = {}) => event('Network.requestWillBeSent', { frameId: 'F1', loaderId: 'L2', request: { url: `${origin}${path}`, method: 'GET', headers: {} }, ...extra });
    const replaced = command.params['url'] === `${origin}/asked`;
    sent(replaced ? '/asked' : '/empty');
    if (replaced) sent('/own');
    event('Network.loadingFailed', { errorText: 'net::ERR_ABORTED' });
    if (replaced) sent('/landed?code=secret', { redirectResponse: { url: `${origin}/own`, status: 302 } });
    return { result: { frameId: 'F1', loaderId: 'L2', errorText: 'net::ERR_ABORTED' } };
  });
  await expect(page.navigate(`${origin}/asked`, { timeoutMs: 5_000 })).rejects.toMatchObject({
    code: 'ACTION_FAILED',
    message: `navigation failed: net::ERR_ABORTED at ${origin}/asked: the page replaced it with its own navigation to ${origin}/landed`,
  });
  await expect(page.navigate(`${origin}/empty`, { timeoutMs: 5_000 })).rejects.toMatchObject({
    code: 'ACTION_FAILED',
    message: `navigation failed: net::ERR_ABORTED at ${origin}/empty`,
  });
  connection.close();
});
