import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import {
  activeUnder,
  decodeJsonTransfer,
  encodeJsonTransfer,
  mayAffectGeometry,
  nodeOp,
  READER_INIT_SCRIPTS,
  readSemanticsFunction,
  REGISTRY_KEY,
  SECURE_FIELD_SELECTOR,
  type JsonTransfer,
  type RawObservedNode,
  type SemanticMode,
} from '@e2e-dev/dom';
import type { Connection, Session } from '@e2e-dev/dom/cdp';
import { closedWindow, stale } from './errors.ts';
import { inView } from './in-page/in-view.ts';
import { ownNodeOp, queryAll, type NodeOps, type OwnNodeOps } from './in-page/node-ops.ts';
import { thrown, WORLD_NAME, type PageTarget } from './page.ts';

const CALL = 'function (...args) { return this(...args); }';
const OWN_OPS: Record<keyof OwnNodeOps, true> = {
  checkConnected: true,
  checkEnabled: true,
  hitTest: true,
  checkStable: true,
  scrollIntoView: true,
  focus: true,
  blur: true,
  checkEditable: true,
  setValue: true,
  selectContents: true,
  followLabel: true,
  checkControlEnabled: true,
  readChecked: true,
  readCheckedAsLeft: true,
  watchChecked: true,
  checkFileInput: true,
  isNativeRadio: true,
};
const NODE_OP = `(() => {
  const readSemanticsFunction = ${readSemanticsFunction.toString()};
  const mayAffectGeometry = ${mayAffectGeometry.toString()};
  const SECURE_FIELD_SELECTOR = ${JSON.stringify(SECURE_FIELD_SELECTOR)};
  const FRAME_CHANNEL = ${JSON.stringify(`e2e:${randomUUID()}`)};
  const shared = ${nodeOp.toString()};
  const own = ${ownNodeOp.toString()};
  const ownOps = new Set(${JSON.stringify(Object.keys(OWN_OPS))});
  return (node, name, args) => (ownOps.has(name) ? own : shared)(node, name, args);
})()`;
const FRAME_OWNERS: ReadonlySet<string> = new Set(['IFRAME', 'FRAME', 'WEBVIEW']);
const IN_VIEW = inView.toString();
const ACTIVE_UNDER = activeUnder.toString();

interface FocusedElement {
  readonly nodeName: string;
  readonly backendNodeId: number;
  op<K extends 'takesText' | 'selectAll'>(name: K, args: Parameters<NodeOps[K]>): Promise<boolean>;
}

export interface PageReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
  readonly screen?: Extract<SemanticMode, { kind: 'tree' }>;
  readonly valued?: boolean;
}

export interface PageNodes {
  readonly nodes: RawObservedNode[];
  readonly ids: string[];
  readonly truncated: boolean;
}

export interface PageRead extends PageNodes {
  readonly screen?: PageNodes;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly selected: Record<string, string[]>;
  readonly invalid: Record<string, string>;
  readonly valued?: string[];
}

const PAGE_READ = `(options, selectors, screen, valued) => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const queryAll = ${queryAll.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  // No prototype: __proto__ is a selector too, and an entry like any other.
  const matched = Object.create(null);
  const invalid = Object.create(null);
  const keep = new Set();
  for (const selector of selectors) {
    try {
      matched[selector] = queryAll(selector);
      for (const element of matched[selector]) keep.add(element);
    } catch (error) {
      invalid[selector] = error instanceof Error ? error.message : String(error);
    }
  }
  if (options.mode.kind === 'all' && keep.size > options.mode.maxNodes) {
    return encodeJsonTransfer({ nodes: [], ids: [], truncated: true, title: document.title, viewport: { width: innerWidth, height: innerHeight }, selected: Object.create(null), invalid }, true);
  }
  const registry = ${JSON.stringify(REGISTRY_KEY)};
  const read = readSemantics(document.documentElement, { ...options, registry, keep });
  const listed = new Set(read.ids);
  const selected = Object.create(null);
  for (const selector in matched) selected[selector] = matched[selector].map((element) => element[REF_KEY]).filter((id) => listed.has(id));
  const part = (read) => ({ nodes: read.nodes, ids: read.ids, truncated: read.truncated });
  const data = { ...part(read), title: document.title, viewport: { width: innerWidth, height: innerHeight }, selected, invalid };
  if (screen !== null) data.screen = part(readSemantics(document.documentElement, { ...options, mode: screen, registry }));
  if (valued) {
    const refs = globalThis[Symbol.for(registry)];
    data.valued = read.ids.filter((id) => {
      const element = refs?.get(id)?.deref();
      const control = element?.namespaceURI === 'http://www.w3.org/1999/xhtml' ? element.localName : '';
      return control === 'input' ? element.type !== 'checkbox' && element.type !== 'radio' : control === 'textarea' || control === 'select';
    });
  }
  return encodeJsonTransfer(data, true);
}`;

export interface FirstWindowsHold {
  readonly args: readonly string[];
  readonly release: string;
}

export function holdFirstWindows(directory: string): FirstWindowsHold {
  const file = path.join(directory, `e2e-start-${randomUUID()}.cjs`);
  writeFileSync(file, `
    process.argv.splice(process.argv.indexOf('--require'), 2);
    const fs = require('node:fs');
    const release = __filename + '.released';
    try { fs.unlinkSync(__filename); } catch {}
    const { app } = require('electron');
    const original = { emit: app.emit, whenReady: app.whenReady, isReady: app.isReady };
    const attached = new Promise(resolve => {
      const poll = setInterval(() => {
        if (!fs.existsSync(release)) return;
        clearInterval(poll);
        try { fs.unlinkSync(release); } catch {}
        resolve();
      }, 5);
    });
    let notify;
    let released = false;
    const opened = Promise.all([original.whenReady.call(app), attached]).then(([event]) => {
      released = true;
      // As with Electron's own ready event, a listener that throws is uncaught and whenReady() still resolves.
      try { notify?.(); } catch (error) { process.nextTick(() => { throw error; }); }
      for (const name of Object.keys(held)) {
        if (app[name] === held[name]) app[name] = original[name];
      }
      return event;
    });
    const held = {
      whenReady: () => opened,
      isReady: () => released,
      emit(event, ...args) {
        if (released || event !== 'ready') return original.emit.call(this, event, ...args);
        notify = () => original.emit.call(this, event, ...args);
        return this.listenerCount(event) > 0;
      }
    };
    Object.assign(app, held);
  `, { flag: 'wx', mode: 0o600 });
  return { args: ['--require', file], release: `${file}.released` };
}

export async function holdNewWindows(root: Session, release: string | undefined): Promise<void> {
  await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] });
  if (release !== undefined) await writeFile(release, '', { mode: 0o600 });
}

export function startWindow(session: Session): Promise<void> {
  const enabled = session.send('Page.enable');
  session.send('Runtime.enable').catch(() => undefined);
  session.send('Log.enable').catch(() => undefined);
  for (const source of READER_INIT_SCRIPTS) session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }).catch(() => undefined);
  session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
  return enabled;
}

export async function emulateTouch(session: Session): Promise<void> {
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
}

export function touchEmulationError(scope: 'window' | 'frame', cause: unknown): EngineError {
  const target = scope === 'window' ? 'this window' : 'a cross-origin frame';
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new EngineError('ENGINE_FAILURE', `touchscreen emulation failed on ${target}: ${detail}`, { retryable: false, cause });
}

export function followOtherRenderers(
  page: PageTarget,
  parent: Session,
  browser: Connection,
  touchscreen: boolean,
  touchFailed: (cause: unknown, scope: 'window' | 'frame') => void,
  isPage = true,
): void {
  parent.on('Target.targetInfoChanged', ({ targetInfo }) => {
    if (targetInfo.type === 'iframe') page.navigatedInChildFrame();
  });
  parent.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type !== 'iframe') return;
    const frame = browser.session(sessionId);
    frame.on('Page.frameNavigated', ({ frame: navigated }) => {
      if (navigated.id !== targetInfo.targetId) page.navigatedInChildFrame();
    });
    frame.on('Page.navigatedWithinDocument', ({ frameId }) => {
      if (frameId !== targetInfo.targetId) page.navigatedInChildFrame();
    });
    followOtherRenderers(page, frame, browser, touchscreen, touchFailed, false);
    frame.send('Page.enable').catch(() => undefined);
    if (touchscreen) {
      void (async () => {
        try {
          await emulateTouch(frame);
        } catch (cause) {
          if (!closedWindow(cause)) touchFailed(cause, 'frame');
        } finally {
          await frame.send('Runtime.runIfWaitingForDebugger').catch((cause: unknown) => {
            if (!closedWindow(cause)) touchFailed(cause, 'frame');
          });
        }
      })();
    }
  });
  parent.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: touchscreen, flatten: true, filter: [{ type: 'iframe' }] }).catch((cause: unknown) => {
    if (touchscreen && !closedWindow(cause)) touchFailed(cause, isPage ? 'window' : 'frame');
  });
}

let objectGroups = 0;

function newObjectGroup(): string {
  objectGroups += 1;
  return `${WORLD_NAME}${objectGroups}`;
}

export class DevTools {
  private async inWorld<T>(page: PageTarget, work: (session: Session, contextId: number, group: string) => Promise<T>): Promise<T> {
    const { session } = page;
    const contextId = await page.world();
    const group = newObjectGroup();
    try {
      return await work(session, contextId, group);
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
  }

  private callScript<T>(page: PageTarget, backendNodeId: number, source: string, args: readonly unknown[] = []): Promise<T> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
      if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the window`);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(source, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: object.objectId }, ...args.map((value) => ({ value }))],
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      return result.value as T;
    });
  }

  unwatchChecked(page: PageTarget, watches: string, id: string, generation: number): void {
    if (page.isClosed() || page.generation !== generation) return;
    const world = page.currentWorld();
    if (world === undefined) return;
    void world
      .then((contextId) => {
        if (page.isClosed() || page.generation !== generation) return;
        return page.session.send('Runtime.evaluate', {
          expression: `globalThis[Symbol.for(${JSON.stringify(watches)})]?.get(${JSON.stringify(id)})?.()`,
          contextId,
        });
      })
      .catch(() => undefined);
  }

  callOn<K extends keyof NodeOps>(page: PageTarget, backendNodeId: number, name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
    return this.callScript(page, backendNodeId, NODE_OP, [name, args]);
  }

  async viewportIntersection(page: PageTarget, backendNodeId: number, chromiumMajor: number | undefined): Promise<{ readonly intersects: boolean; readonly ratio: number }> {
    const { box, shown } = await this.callScript<ReturnType<typeof inView>>(page, backendNodeId, IN_VIEW, [chromiumMajor]);
    if (shown === null) return { intersects: false, ratio: 0 };
    return { intersects: true, ratio: Math.min(1, (shown.width * shown.height) / (box.width * box.height)) };
  }

  async visibleBox(page: PageTarget, backendNodeId: number): Promise<ReturnType<typeof inView>['shown']> {
    const { shown } = await this.callScript<ReturnType<typeof inView>>(page, backendNodeId, IN_VIEW, [undefined, true]);
    return shown;
  }

  followLabel(page: PageTarget, backendNodeId: number): Promise<number> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
      if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the window`);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: object.objectId }, { value: 'followLabel' satisfies keyof NodeOps }, { value: [] }],
      });
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      if (result.objectId === undefined) return backendNodeId;
      return (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
    });
  }

  focusedTextField(page: PageTarget, replacing: boolean): Promise<number | undefined> {
    return this.onFocused(page, undefined, async (focused) => ((await focused.op('takesText', [replacing])) ? focused.backendNodeId : undefined));
  }

  selectFocused(page: PageTarget, field: number, send: (select: () => Promise<boolean>) => Promise<boolean>): Promise<boolean> {
    return this.onFocused(page, false, (focused) => {
      if (focused.backendNodeId !== field) return Promise.resolve(false);
      return FRAME_OWNERS.has(focused.nodeName) ? Promise.resolve(true) : send(() => focused.op('selectAll', []));
    });
  }

  private onFocused<T>(page: PageTarget, unfocused: T, run: (focused: FocusedElement) => Promise<T>): Promise<T> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const focusedUnder = async (objectId: string): Promise<string | undefined> =>
        (await session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: ACTIVE_UNDER, arguments: [{ objectId }], objectGroup })).result.objectId;
      const { result: document } = await session.send('Runtime.evaluate', { expression: 'document', contextId: executionContextId, objectGroup });
      const first = document.objectId === undefined ? undefined : await focusedUnder(document.objectId);
      if (first === undefined) return unfocused;
      let active: string = first;
      let described: { readonly nodeName: string; readonly backendNodeId: number };
      for (;;) {
        const { node } = await session.send('DOM.describeNode', { objectId: active, depth: 1, pierce: true });
        described = node;
        const closed = node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
        if (closed === undefined) break;
        const { object: root } = await session.send('DOM.resolveNode', { backendNodeId: closed.backendNodeId, executionContextId, objectGroup });
        const inner: string | undefined = root.objectId === undefined ? undefined : await focusedUnder(root.objectId);
        if (inner === undefined) break;
        active = inner;
      }
      return run({
        nodeName: described.nodeName,
        backendNodeId: described.backendNodeId,
        op: async (name, args) => {
          const { result } = await session.send('Runtime.callFunctionOn', {
            objectId: await page.script(NODE_OP, executionContextId),
            functionDeclaration: CALL,
            objectGroup,
            arguments: [{ objectId: active }, { value: name }, { value: args }],
            returnByValue: true,
          });
          return result.value === true;
        },
      });
    });
  }

  async read(page: PageTarget, options: PageReadOptions, selectors: readonly string[]): Promise<PageRead> {
    const { screen, valued, ...read } = options;
    const { result, exceptionDetails } = await page.session.send('Runtime.callFunctionOn', {
      objectId: await page.script(PAGE_READ),
      functionDeclaration: CALL,
      arguments: [{ value: read }, { value: selectors }, { value: screen ?? null }, { value: valued === true }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
    return decodeJsonTransfer(result.value as JsonTransfer<PageRead>);
  }

  async backendNodeOf(page: PageTarget, id: string): Promise<number> {
    const { session } = page;
    const objectGroup = newObjectGroup();
    try {
      const { result } = await session.send('Runtime.evaluate', { expression: `globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(id)})?.deref()`, objectGroup });
      if (result.objectId === undefined) throw stale(`node ${id} is no longer in the window`);
      return (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }
}
