/**
 * The engine's page-side library, sent as source text with every call: the
 * semantic reader, the node operations, the screenshot masks, and the
 * selector queries, each a self-contained function in `in-page/`. A call
 * names one entry and passes its arguments as one JSON string; the entry
 * answers JSON, except `read`, whose answer also carries each iframe's
 * window, which the protocol answers as that frame's browsing context.
 *
 * It runs in the page's own realm, as the web engine's reader does: the
 * closed shadow roots the preload script records are only reachable there.
 */

import type { BidiConnection } from './protocol/connection.ts';
import { activeUnder, nextFrame, nodeOp, type NodeOps } from './in-page/node-ops.ts';
import { placeMasks, removeMasks, type MaskState } from './in-page/masks.ts';
import { readSemanticsFunction } from './in-page/read-semantics.ts';
import type { RawObservedNode, SemanticMode } from './in-page/read-types.ts';

/** Where the preload script records closed shadow roots; the reader and the masks repeat the literal. */
const CLOSED_SHADOW_ROOTS_KEY = 'e2e.closedShadowRoots';

/**
 * The preload script every page of an attempt runs before its own scripts:
 * it keeps each closed shadow root reachable for the reader and the masks,
 * in a WeakMap keyed by host that the page cannot enumerate.
 */
export const CLOSED_SHADOW_PRELOAD = `() => {
  const key = Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)});
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  const roots = new WeakMap();
  Object.defineProperty(globalThis, key, { value: roots, enumerable: false, configurable: false, writable: false });
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init);
    if (root.mode === 'closed') roots.set(this, root);
    return root;
  };
}`;

/** The library's entries, by name, with the arguments each takes and what it answers. */
export interface PageLibrary {
  /** Reads the document; with `selectors`, also the ids of the elements each one matches. */
  read(options: ReadOptions, selectors: readonly string[]): ReadAnswer;
  /** Runs one node operation on the element a read stamped with `id`. */
  op<K extends keyof NodeOps>(id: string, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]>;
  /** Runs one node operation on the focused element, through open and recorded shadow roots; null when nothing holds focus. */
  focused<K extends keyof NodeOps>(name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> | null;
  /** The window of the iframe that holds this document's focus, which answers as that frame's browsing context; null when focus is in this document. */
  focusedFrame(): Window | null;
  /**
   * Where the frame's content starts in this document's viewport, and, for a
   * point of the frame's own viewport, whether the frame is what a click at
   * that point reaches here: shown, and not covered.
   */
  frameBox(selector: string, x?: number, y?: number): { readonly x: number; readonly y: number; readonly hit: boolean } | null;
  placeMasks(selector: string): MaskState;
  removeMasks(selector: string): MaskState;
  /** The viewport, the page's size, and where it is scrolled to, in CSS pixels. */
  metrics(): PageMetrics;
  /** Resolves after the next frame renders. */
  nextFrame(): void;
  /** The document's readiness. */
  readyState(): string;
  /**
   * An HTML drag from one viewport point to another, as the drag events a
   * person's drag fires (`dragstart` through `dragend`, with one
   * `DataTransfer`): `none` when nothing draggable is at `from` and
   * `cancelled` when the app cancelled `dragstart`, so the drag is the
   * pointer's; `refused` when the element under `to` took no drop.
   */
  htmlDrag(fromX: number, fromY: number, toX: number, toY: number): 'none' | 'cancelled' | 'dropped' | 'refused';
}

export interface PageMetrics {
  readonly width: number;
  readonly height: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly devicePixelRatio: number;
}

export interface ReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
}

/** One document's read, as the page answers it. */
export interface ReadAnswer {
  readonly nodes: RawObservedNode[];
  readonly ids: string[];
  readonly truncated: boolean;
  readonly href: string;
  readonly title: string;
  readonly baseURI: string;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The ids of the elements each selector matched, by selector, in document order. */
  readonly selected: Record<string, string[]>;
  /** Selectors the page could not parse, with why. */
  readonly invalid: Record<string, string>;
  /** Each listed iframe's browsing context, by `RawObservedNode.frame`; null for a frame with no window. */
  readonly frames: (string | null)[];
}

/** The library as one expression. */
const LIBRARY = `(() => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const nodeOp = ${nodeOp.toString()};
  const activeUnder = ${activeUnder.toString()};
  const placeMasks = ${placeMasks.toString()};
  const removeMasks = ${removeMasks.toString()};
  const nextFrame = ${nextFrame.toString()};
  const closedRoots = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  const element = (id) => {
    const registry = globalThis[Symbol.for('e2e.bidi.refs')];
    const found = registry === undefined ? undefined : registry.get(id)?.deref();
    if (found === undefined || !found.isConnected) throw new Error('Node is detached: it is no longer in the document');
    return found;
  };
  const shadowOf = (el) => el.shadowRoot ?? closedRoots?.get(el) ?? null;
  const queryAll = (selector) => {
    const xpath = selector.startsWith('xpath=') ? selector.slice(6) : selector.startsWith('/') || selector.startsWith('(') ? selector : undefined;
    if (xpath !== undefined) {
      const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const found = [];
      for (let index = 0; index < result.snapshotLength; index += 1) {
        const node = result.snapshotItem(index);
        if (node instanceof Element) found.push(node);
      }
      return found;
    }
    const css = selector.startsWith('css=') ? selector.slice(4) : selector;
    const found = [];
    const visit = (root) => {
      found.push(...root.querySelectorAll(css));
      for (const el of root.querySelectorAll('*')) {
        const shadow = shadowOf(el);
        if (shadow !== null) visit(shadow);
      }
    };
    visit(document);
    if (found.length < 2) return found;
    const ordered = new Set(found);
    return [...ordered].sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  };
  // An iframe the reader listed, by its selector: the path in the document, then the positions inside each shadow root
  // on the way, joined by ' >>> '. A separator inside an attribute value has a quote after it; the positions have none.
  const frameAt = (selector) => {
    const [outer, ...inner] = selector.split(/ >>> (?=[^"]*$)/);
    let found = document.querySelector(outer);
    for (const segment of inner) {
      let at = found === null ? null : shadowOf(found);
      for (const step of segment.split(' > ')) {
        const match = /^(.+):nth-child\\((\\d+)\\)$/.exec(step);
        const child = at === null || match === null ? undefined : at.children[Number(match[2]) - 1];
        at = child !== undefined && child.tagName.toLowerCase() === match[1] ? child : null;
      }
      found = at;
    }
    return found;
  };
  const REF_KEY = Symbol.for('e2e.observation.ref');
  return {
    read(options, selectors) {
      const read = readSemantics(document.documentElement, options);
      const selected = {};
      const invalid = {};
      for (const selector of selectors) {
        try {
          selected[selector] = queryAll(selector).map((el) => el[REF_KEY]).filter((id) => id !== undefined);
        } catch (error) {
          invalid[selector] = error instanceof Error ? error.message : String(error);
        }
      }
      const meta = {
        nodes: read.nodes,
        ids: read.ids,
        truncated: read.truncated,
        href: location.href,
        title: document.title,
        baseURI: document.baseURI,
        viewport: { width: innerWidth, height: innerHeight },
        selected,
        invalid,
      };
      return [JSON.stringify(meta), ...read.frames];
    },
    op(id, name, args) {
      return nodeOp(element(id), name, args);
    },
    focused(name, args) {
      const active = activeUnder(document, closedRoots);
      return active === null ? null : nodeOp(active, name, args);
    },
    focusedFrame() {
      const active = activeUnder(document, closedRoots);
      return active !== null && (active.localName === 'iframe' || active.localName === 'frame') ? active.contentWindow : null;
    },
    frameBox(selector, x, y) {
      const frame = frameAt(selector);
      if (frame === null) return null;
      const box = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      const left = box.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      const top = box.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
      if (typeof x !== 'number' || typeof y !== 'number') return { x: left, y: top, hit: true };
      if (!frame.checkVisibility({ visibilityProperty: true })) return { x: left, y: top, hit: false };
      let at = document.elementFromPoint(left + x, top + y);
      // Into open and closed shadow roots, where an iframe can sit inside a component.
      const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
      for (let depth = 0; at !== null && depth < 32; depth += 1) {
        const shadow = at.shadowRoot ?? closed?.get(at);
        const inner = shadow?.elementFromPoint(left + x, top + y) ?? null;
        if (inner === null || inner === at) break;
        at = inner;
      }
      return { x: left, y: top, hit: at === frame };
    },
    placeMasks,
    removeMasks,
    metrics() {
      const root = document.scrollingElement ?? document.documentElement;
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, pageWidth: Math.max(root.scrollWidth, innerWidth), pageHeight: Math.max(root.scrollHeight, innerHeight), devicePixelRatio };
    },
    nextFrame,
    readyState() {
      return document.readyState;
    },
    htmlDrag(fromX, fromY, toX, toY) {
      const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
      const deepAt = (x, y) => {
        let at = document.elementFromPoint(x, y);
        for (let depth = 0; at !== null && depth < 32; depth += 1) {
          const shadow = at.shadowRoot ?? closed?.get(at);
          const inner = shadow?.elementFromPoint(x, y) ?? null;
          if (inner === null || inner === at) break;
          at = inner;
        }
        return at;
      };
      let source = deepAt(fromX, fromY);
      // An iframe's document gets its own drag; the pointer drags into it.
      if (source?.localName === 'iframe') return 'none';
      while (source !== null && source.draggable !== true) {
        const root = source.getRootNode();
        source = source.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      if (source === null) return 'none';
      const data = new DataTransfer();
      const fire = (target, type, x, y) =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: type !== 'dragleave' && type !== 'dragend', clientX: x, clientY: y, screenX: x, screenY: y, dataTransfer: data }));
      if (!fire(source, 'dragstart', fromX, fromY)) return 'cancelled';
      fire(source, 'drag', toX, toY);
      const target = deepAt(toX, toY);
      let result = 'refused';
      if (target !== null) {
        fire(target, 'dragenter', toX, toY);
        // A drop target accepts by cancelling dragover.
        if (!fire(target, 'dragover', toX, toY)) {
          fire(target, 'drop', toX, toY);
          result = 'dropped';
        } else fire(target, 'dragleave', toX, toY);
      }
      fire(source, 'dragend', toX, toY);
      return result;
    },
  };
})()`;

/** The function every call sends: it builds the library and runs one entry. */
const CALL = `async function (name, json) {
  const lib = ${LIBRARY};
  const value = await lib[name](...JSON.parse(json));
  return name === 'read' || name === 'focusedFrame' ? value : JSON.stringify(value === undefined ? null : value);
}`;

/** A page call that threw: its message is the page's exception text. */
class PageCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageCallError';
  }
}

interface RemoteValue {
  readonly type: string;
  readonly value?: unknown;
}

/** Runs one entry of the library in a browsing context, the top-level document of a tab or a frame's. */
export async function pageCall<K extends Exclude<keyof PageLibrary, 'read' | 'focusedFrame'>>(
  connection: BidiConnection,
  context: string,
  name: K,
  ...args: Parameters<PageLibrary[K]>
): Promise<ReturnType<PageLibrary[K]>> {
  const result = await callFunction(connection, context, name, args);
  if (result.type !== 'string' || typeof result.value !== 'string') return null as ReturnType<PageLibrary[K]>;
  // oxlint-disable-next-line e2e/no-unchecked-json -- the library's own JSON answer
  return JSON.parse(result.value) as ReturnType<PageLibrary[K]>;
}

/** The browsing context of the iframe that holds a document's focus; null when focus is in the document itself. */
export async function focusedFrame(connection: BidiConnection, context: string): Promise<string | null> {
  const result = await callFunction(connection, context, 'focusedFrame', []);
  const value = result.value as { context?: unknown } | undefined;
  return result.type === 'window' && typeof value?.context === 'string' ? value.context : null;
}

/** Reads one document of a browsing context. */
export async function pageRead(connection: BidiConnection, context: string, options: ReadOptions, selectors: readonly string[]): Promise<ReadAnswer> {
  const result = await callFunction(connection, context, 'read', [options, selectors]);
  const items = result.type === 'array' && Array.isArray(result.value) ? (result.value as RemoteValue[]) : [];
  const first = items[0];
  if (first?.type !== 'string' || typeof first.value !== 'string') throw new PageCallError('the page answered the read with no data');
  // oxlint-disable-next-line e2e/no-unchecked-json -- the reader's own JSON answer; the ids and nodes alignment is checked by the caller
  const meta = JSON.parse(first.value) as Omit<ReadAnswer, 'frames'>;
  const frames = items.slice(1).map((item) => {
    const value = item.value as { context?: unknown } | undefined;
    return item.type === 'window' && typeof value?.context === 'string' ? value.context : null;
  });
  return { ...meta, frames };
}

async function callFunction(connection: BidiConnection, context: string, name: string, args: readonly unknown[]): Promise<RemoteValue> {
  const answer = await connection.send('script.callFunction', {
    functionDeclaration: CALL,
    target: { context },
    arguments: [
      { type: 'string', value: name },
      { type: 'string', value: JSON.stringify(args) },
    ],
    awaitPromise: true,
    resultOwnership: 'none',
    serializationOptions: { maxObjectDepth: 1, maxDomDepth: 0 },
  });
  if (answer.type === 'exception') throw new PageCallError(answer.exceptionDetails.text);
  return answer.result as RemoteValue;
}
