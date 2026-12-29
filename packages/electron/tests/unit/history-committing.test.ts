import { describe, expect, it, vi } from 'vitest';
import { Connection } from '@e2e-dev/dom/cdp';
import { PageTarget } from '../../src/page.ts';
import { call, testSurface } from './helpers/surface.ts';

function runningSurface() {
  const surface = testSurface();
  vi.spyOn(surface['app'], 'running', 'get').mockReturnValue(true);
  return surface;
}

type Reply = { readonly result: object } | { readonly error: { readonly code: number; readonly message: string } };

function scriptedSession(reply: (method: string, count: number, params: Record<string, unknown>) => Reply) {
  let receive: (message: unknown) => void = () => undefined;
  const counts = new Map<string, number>();
  const connection = new Connection({
    send: (raw) => {
      const { id, method } = raw;
      const params = (raw.params ?? {}) as Record<string, unknown>;
      const count = (counts.get(method) ?? 0) + 1;
      counts.set(method, count);
      const response = reply(method, count, params);
      queueMicrotask(() => receive({ id, ...response }));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  return { session: connection.session('S1'), counts };
}

const COMMITTING_ERROR = { error: { code: -32000, message: 'Not attached to an active page' } } as const;

describe('Electron history and reload during RenderDocument commit', () => {
  it('retries Page.getNavigationHistory on -32000 Not attached to an active page and completes back()', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const { session, counts } = scriptedSession((method, count) => {
      if (method === 'Page.getNavigationHistory') {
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
      if (method === 'Page.navigateToHistoryEntry') {
        queueMicrotask(() => {
          page.documentChanged();
          page.markLoaded();
        });
        return { result: {} };
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/b');
    windows.add(page);

    await surface.back(call(1_000));
    expect(counts.get('Page.getNavigationHistory')).toBe(2);
    expect(counts.get('Page.navigateToHistoryEntry')).toBe(1);
  });

  it('retries Page.navigateToHistoryEntry on -32000 and withdraws the commit mark if budget expires', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    const { session, counts } = scriptedSession((method) => {
      if (method === 'Page.getNavigationHistory') {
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
      if (method === 'Page.navigateToHistoryEntry') return COMMITTING_ERROR;
      return { result: {} };
    });
    windows.add(new PageTarget('1', session, 'http://127.0.0.1/b'));

    await expect(surface.back(call(150))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(counts.get('Page.navigateToHistoryEntry')).toBeGreaterThanOrEqual(2);
  });

  it('does not retry unrelated protocol errors during back()', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    const { session, counts } = scriptedSession((method) => {
      if (method === 'Page.getNavigationHistory') return { error: { code: -32000, message: 'Internal error' } };
      return { result: {} };
    });
    windows.add(new PageTarget('1', session, 'http://127.0.0.1/b'));

    await expect(surface.back(call(500))).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(counts.get('Page.getNavigationHistory')).toBe(1);
  });

  it('retries Page.reload on -32000 Not attached to an active page and waits for load', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const { session, counts } = scriptedSession((method, count) => {
      if (method === 'Page.reload') {
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          page.documentChanged();
          page.markLoaded();
        });
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await surface.reloadWindow(window, call(1_000));
    expect(counts.get('Page.reload')).toBe(2);
  });

  it('does not let a pre-retry navigation finishing during the retry wait satisfy reload()', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    let reloadedDocCommitted = false;
    const { session } = scriptedSession((method, count) => {
      if (method === 'Page.reload') {
        if (count === 1) {
          queueMicrotask(() => {
            page.documentChanged();
            page.markLoaded();
          });
          return COMMITTING_ERROR;
        }
        setTimeout(() => {
          reloadedDocCommitted = true;
          page.documentChanged();
          page.markLoaded();
        }, 20);
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await surface.reloadWindow(window, call(1_000));
    expect(reloadedDocCommitted).toBe(true);
  });

  it('lets reload() recover a crash the engine learns of around the reload', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const { session, counts } = scriptedSession((method, count) => {
      if (method !== 'Page.reload') return { result: {} };
      if (count === 1) {
        page.crashed();
        page.emit('crash');
        queueMicrotask(() => {
          page.documentChanged();
          page.navigatedToDocument();
          page.markLoaded();
        });
      } else if (count === 2) {
        queueMicrotask(() =>
          queueMicrotask(() => {
            page.crashed();
            page.emit('crash');
          }),
        );
      } else {
        setTimeout(() => {
          page.documentChanged();
          page.navigatedToDocument();
          page.markLoaded();
        }, 0);
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await surface.reloadWindow(window, call(1_000));
    await surface.reloadWindow(window, call(1_000));
    expect(counts.get('Page.reload')).toBe(3);
    expect(page.isCrashed()).toBe(false);
  });

  it('keeps an accepted reload marked as sent when its resend after a crash is refused', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const { session, counts } = scriptedSession((method, count) => {
      if (method !== 'Page.reload') return { result: {} };
      if (count > 1) return COMMITTING_ERROR;
      queueMicrotask(() =>
        queueMicrotask(() => {
          page.crashed();
          page.emit('crash');
        }),
      );
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await expect(surface.reloadWindow(window, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(counts.get('Page.reload')).toBeGreaterThan(1);
  });

  it('ignores a crash that arrives in one turn with the reload answer and the new document', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    let receive: (message: unknown) => void = () => undefined;
    const connection = new Connection({
      send: ({ id, method }) => {
        if (method !== 'Page.reload') {
          queueMicrotask(() => receive({ id, result: {} }));
          return;
        }
        queueMicrotask(() => {
          page.crashed();
          page.emit('crash');
          receive({ id, result: {} });
          page.documentChanged();
          page.navigatedToDocument();
          page.markLoaded();
        });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    });
    page = new PageTarget('1', connection.session('S1'), 'http://127.0.0.1/a');
    const window = windows.add(page)!;

    await surface.reloadWindow(window, call(1_000));
    expect(page.isCrashed()).toBe(false);
  });

  it('fails a webview reload whose new document crashes before the main process answers', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const { session } = scriptedSession(() => ({ result: {} }));
    const page = new PageTarget('1', session, 'http://127.0.0.1/a');
    page.typed('webview');
    const window = windows.add(page)!;
    vi.spyOn(surface['app'], 'reloadGuest').mockImplementation(async () => {
      page.documentChanged();
      page.navigatedToDocument();
      page.crashed();
      page.emit('crash');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await expect(surface.reloadWindow(window, call(1_000))).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      message: expect.stringContaining('window closed'),
    });
  });

  it('re-reads history when Page.navigateToHistoryEntry is refused after a new entry committed', async () => {
    const surface = runningSurface();
    const windows = surface['windowList'];
    let page!: PageTarget;
    const requestedEntryIds: unknown[] = [];
    const { session, counts } = scriptedSession((method, count, params) => {
      if (method === 'Page.getNavigationHistory') {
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
      if (method === 'Page.navigateToHistoryEntry') {
        requestedEntryIds.push(params['entryId']);
        if (count === 1) return COMMITTING_ERROR;
        queueMicrotask(() => {
          page.documentChanged();
          page.markLoaded();
        });
        return { result: {} };
      }
      return { result: {} };
    });
    page = new PageTarget('1', session, 'http://127.0.0.1/b');
    windows.add(page);

    await surface.back(call(1_000));
    expect(counts.get('Page.getNavigationHistory')).toBe(2);
    expect(requestedEntryIds).toEqual([1, 2]);
  });
});
