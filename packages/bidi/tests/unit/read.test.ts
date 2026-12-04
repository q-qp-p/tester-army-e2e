import type { LocatorExpression } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import type { RawObservedNode } from '../../src/in-page/read-types.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from '../../src/read.ts';
import { Tab } from '../../src/tab.ts';

function node(fields: Partial<RawObservedNode> & Pick<RawObservedNode, 'parent' | 'role'>): RawObservedNode {
  return {
    name: null,
    labels: null,
    text: null,
    value: null,
    selection: null,
    inputPurpose: 'none',
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    level: null,
    attributes: {},
    testId: null,
    rect: { x: 0, y: 0, width: 800, height: 600 },
    origin: null,
    ...fields,
  };
}

/** A page with one iframe, whose browsing context is gone by the time the read asks where it is. */
function pageWithVanishedFrame(): BidiTransport {
  let receive: (message: string) => void = () => undefined;
  const meta = {
    nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', frameSelector: 'iframe', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } })],
    ids: ['1', '2'],
    truncated: false,
    href: 'http://localhost/',
    title: '',
    baseURI: 'http://localhost/',
    viewport: { width: 800, height: 600 },
    selected: {},
    invalid: {},
  };
  return {
    send: (message) => {
      const { id, method } = JSON.parse(message) as { id: number; method: string };
      const answer =
        method === 'script.callFunction'
          ? { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, { type: 'window', value: { context: 'frame-1' } }] } } }
          : { type: 'error', id, error: 'no such frame', message: 'Context frame-1 not found' };
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
}

describe('observeTab', () => {
  it('marks the tree truncated when a frame closes before the read asks for its URL', async () => {
    const tab = new Tab(new BidiConnection(pageWithVanishedFrame()), 'top');
    let next = 1;
    const context: ReadContext = {
      testIdAttribute: 'data-testid',
      site: 'http://localhost',
      reserveIds: (count) => {
        const first = next;
        next += count;
        return first;
      },
    };
    const snapshot = await observeTab(tab, context, Date.now() + 5_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.root.children?.[0]?.role).toBe('iframe');
  });
});

/** One document a fake page answers a read of: its nodes, their ids, and what each selector matched. */
interface FakeDocument {
  readonly nodes: readonly RawObservedNode[];
  readonly ids: readonly string[];
  readonly href?: string;
  readonly truncated?: boolean;
  readonly selected?: Readonly<Record<string, readonly string[]>>;
  /** The browsing context of each iframe node, by its `frame` index. */
  readonly frames?: readonly string[];
  /** A protocol error the read of this document answers instead of its nodes. */
  readonly fails?: { readonly error: string; readonly message: string };
}

/** The selectors a `read` call asked for: its second argument is the JSON of `[options, selectors]`. */
function requested(args: readonly { value: string }[] | undefined): readonly string[] {
  const [, selectors] = JSON.parse(args?.[1]?.value ?? '[]') as [unknown, unknown];
  return Array.isArray(selectors) ? selectors.filter((each): each is string => typeof each === 'string') : [];
}

/** A page whose browsing contexts answer reads with `documents`, and `browsingContext.getTree` with `urls`. */
function fakePage(documents: Readonly<Record<string, FakeDocument>>, urls: Readonly<Record<string, string>> = {}): BidiTransport {
  let receive: (message: string) => void = () => undefined;
  return {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; root?: string; arguments?: { value: string }[] } };
      let answer: unknown;
      if (method === 'script.callFunction') {
        const document = documents[params.target!.context]!;
        if (document.fails !== undefined) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, ...document.fails })));
          return;
        }
        const meta = {
          nodes: document.nodes,
          ids: document.ids,
          truncated: document.truncated ?? false,
          href: document.href ?? 'http://localhost/',
          title: '',
          baseURI: 'http://localhost/',
          viewport: { width: 800, height: 600 },
          // Only what the read asked for: a selector the engine left out of the request answers nothing.
          selected: Object.fromEntries(Object.entries(document.selected ?? {}).filter(([selector]) => requested(params.arguments).includes(selector))),
          invalid: {},
        };
        const windows = (document.frames ?? []).map((context) => ({ type: 'window', value: { context } }));
        answer = { type: 'success', id, result: { type: 'success', realm: 'r', result: { type: 'array', value: [{ type: 'string', value: JSON.stringify(meta) }, ...windows] } } };
      } else {
        answer = { type: 'success', id, result: { contexts: [{ context: params.root, url: urls[params.root!] ?? '', children: null }] } };
      }
      queueMicrotask(() => receive(JSON.stringify(answer)));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
}

function readContext(): ReadContext {
  let next = 1;
  return {
    testIdAttribute: 'data-testid',
    site: 'localhost',
    reserveIds: (count) => {
      const first = next;
      next += count;
      return first;
    },
  };
}

const IFRAME = { frameSelector: '#f', frame: 0, frameInset: { x: 0, y: 0, width: 300, height: 150 } };

describe('observeTab and frames', () => {
  it('leaves out a frame document that turned off-site between the URL check and the read', async () => {
    const page = fakePage(
      {
        top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'] },
        'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Pay' })], ids: ['3', '4'], href: 'https://elsewhere.example/' },
      },
      { 'frame-1': 'http://localhost/pay' },
    );
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.truncated).toBeUndefined();
    expect(snapshot.root.children?.[0]?.role).toBe('iframe');
    expect(snapshot.root.children?.[0]?.children).toBeUndefined();
  });

  /** A page whose frame holds a frame whose read answers `fails`. */
  function nestedFramePage(fails: { error: string; message: string }): BidiTransport {
    return fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'] },
      'frame-1': { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['3', '4'], frames: ['frame-2'] },
      'frame-2': { nodes: [], ids: [], fails },
    });
  }

  it('marks the tree truncated when a nested frame closes under the read', async () => {
    const page = nestedFramePage({ error: 'no such frame', message: 'Context frame-2 not found' });
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.root.children?.[0]?.children?.[0]?.children?.[0]?.role).toBe('iframe');
  });

  it('fails the read when a nested frame answers another protocol error', async () => {
    const page = nestedFramePage({ error: 'unknown error', message: 'the script module crashed' });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000)).rejects.toThrow(/the script module crashed/);
  });

  it('fails the read when a nested frame answers that the session is gone', async () => {
    const page = nestedFramePage({ error: 'unknown error', message: 'Session with given id not found' });
    await expect(observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000)).rejects.toThrow(/Session with given id not found/);
  });

  it('keeps siblings in document order', async () => {
    const page = fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'list' }), node({ parent: 1, role: 'listitem', name: 'a' }), node({ parent: 1, role: 'listitem', name: 'b' }), node({ parent: 0, role: 'button', name: 'c' })], ids: ['1', '2', '3', '4', '5'] },
    });
    const snapshot = await observeTab(new Tab(new BidiConnection(page), 'top'), readContext(), Date.now() + 5_000);
    expect(snapshot.root.children?.map((child) => child.role)).toEqual(['list', 'button']);
    expect(snapshot.root.children?.[0]?.children?.map((child) => child.name)).toEqual(['a', 'b']);
  });
});

describe('locateInTab', () => {
  const button: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } };

  /** A page with one iframe `#f`, whose document holds a form with a button and a button outside it. */
  function framedPage(): BidiTransport {
    return fakePage({
      top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'iframe', ...IFRAME })], ids: ['1', '2'], frames: ['frame-1'], selected: { '#f': ['2'], form: [] } },
      'frame-1': {
        nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'form' }), node({ parent: 1, role: 'button', name: 'Pay' }), node({ parent: 0, role: 'button', name: 'Cancel' })],
        ids: ['3', '4', '5', '6'],
        selected: { '#f': [], form: ['4'] },
      },
    });
  }

  it('answers a query scoped to a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { ...button, scope: { kind: 'frame', selector: '#f', source: { kind: 'selector', selector: 'form' } } };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Pay']);
  });

  it('refuses a query chained from or() of locators in two documents', async () => {
    const union: LocatorExpression = { kind: 'union', left: { kind: 'frame', selector: '#f', source: { kind: 'selector', selector: 'form' } }, right: { kind: 'selector', selector: 'form' } };
    const expression: LocatorExpression = { ...button, scope: union };
    await expect(locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('refuses or() of locators through different frames before it reads the page', async () => {
    let sent = 0;
    const page = framedPage();
    const counting: BidiTransport = {
      ...page,
      send: (message) => {
        sent += 1;
        page.send(message);
      },
    };
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'frame', selector: '#f', source: { kind: 'selector', selector: 'div' } },
      right: { kind: 'frame', selector: '#missing', source: { kind: 'selector', selector: 'span' } },
    };
    await expect(locateInTab(new Tab(new BidiConnection(counting), 'top'), readContext(), union, Date.now() + 5_000)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false, message: /same document/ });
    expect(sent).toBe(0);
  });

  it('answers or() of locators through the same frame with the matches of both sides', async () => {
    const union: LocatorExpression = {
      kind: 'union',
      left: { kind: 'frame', selector: '#f', source: { kind: 'selector', selector: 'form' } },
      right: { kind: 'frame', selector: '#f', source: button },
    };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), union, Date.now() + 5_000);
    expect(nodes.map((found) => found.name ?? found.role)).toEqual(['form', 'Pay', 'Cancel']);
  });

  it('answers a filter of a frame locator in the frame document', async () => {
    const expression: LocatorExpression = { kind: 'filter', source: { kind: 'frame', selector: '#f', source: { kind: 'selector', selector: 'form' } }, has: button };
    const { nodes } = await locateInTab(new Tab(new BidiConnection(framedPage()), 'top'), readContext(), expression, Date.now() + 5_000);
    expect(nodes.map((found) => found.role)).toEqual(['form']);
  });

  it('reads again when a truncated read found no match', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' })], ids: ['1'], truncated: true, selected: { '#late': [] } } });
    const locate = locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), { kind: 'selector', selector: '#late' }, Date.now() + 5_000);
    await expect(locate).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('answers with the matches a truncated read found', async () => {
    const page = fakePage({ top: { nodes: [node({ parent: -1, role: 'document' }), node({ parent: 0, role: 'button', name: 'Go' })], ids: ['1', '2'], truncated: true } });
    const { nodes, screen } = await locateInTab(new Tab(new BidiConnection(page), 'top'), readContext(), button, Date.now() + 5_000);
    expect(nodes.map((found) => found.name)).toEqual(['Go']);
    expect(screen.truncated).toBe(true);
  });
});
