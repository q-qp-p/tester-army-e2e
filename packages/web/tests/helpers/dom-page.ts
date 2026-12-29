import type { EngineObserveOptions, EngineSnapshot, LocatorAction, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';
import { querySelectorAllDeep, queryXPath, readSemanticsFunction, SECURE_FIELD_SELECTOR, type AllCandidateFilter, type RawObservedNode } from '@e2e-dev/dom';
import type { WebOptions } from '../../src/options.ts';
import { call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type TestPage } from './harness.ts';

export interface BorderBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DomPage extends TestPage {
  readonly handle: AnySurface;
  on<R, A = undefined>(selector: string, fn: (element: HTMLElement, arg: A) => R, arg?: A): Promise<Awaited<R>>;
  readNode(selector: string): Promise<ReturnType<typeof readSemanticsFunction<{ kind: 'node' }>>>;
  observe(options?: EngineObserveOptions): Promise<EngineSnapshot>;
  nodes(): Promise<SemanticNode[]>;
  nodesByTestId(): Promise<Map<string | undefined, SemanticNode>>;
  locate(expression: LocatorExpression): Promise<readonly SemanticNode[]>;
  testIds(expression: LocatorExpression): Promise<(string | undefined)[]>;
  act(expression: LocatorExpression, action: LocatorAction): Promise<void>;
  press(key: string): Promise<void>;
  readAll(filter?: AllCandidateFilter): Promise<RawObservedNode[]>;
  borderBox(selector: string): Promise<BorderBox | null>;
  another(): Promise<DomPage>;
  close(): Promise<void>;
}

interface AllMode {
  readonly kind: 'all';
  readonly maxNodes: number;
  readonly idSeed: number;
  readonly filter?: AllCandidateFilter;
}

const READ_OPTIONS = { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR };

export function flatten(node: SemanticNode, out: SemanticNode[] = []): SemanticNode[] {
  out.push(node);
  for (const child of node.children ?? []) flatten(child, out);
  return out;
}

export function testIdSelector(testId: string): string {
  return `[data-testid=${JSON.stringify(testId)}]`;
}

function findExpression(selector: string): string {
  return `((queryAll, queryXPath, selector) => {
    const [found] = queryAll(document, selector, queryXPath);
    if (found === undefined) throw new Error('no element matches ' + selector);
    return found;
  })(${querySelectorAllDeep.toString()}, ${queryXPath.toString()}, ${JSON.stringify(selector)})`;
}

export async function openDomPage(options: Partial<WebOptions> = {}): Promise<DomPage> {
  const { worker } = await startWorker(options);
  const disposeWorker = () => worker.dispose({ signal: AbortSignal.timeout(20_000) });
  try {
    const page = await domPageOn(worker);
    return { ...page, close: () => page.close().finally(disposeWorker) };
  } catch (cause) {
    await disposeWorker();
    throw cause;
  }
}

async function domPageOn(worker: AnyWorker): Promise<DomPage> {
  const opened = await openHandle(worker);
  const { handle } = opened;
  const page = await testPage(handle);
  const operation = () => call({ timeoutMs: 20_000 });
  const on: DomPage['on'] = (selector, fn, arg) => page.evaluate(`(${String(fn)})(${findExpression(selector)}, ${JSON.stringify(arg) ?? 'undefined'})`);
  const onEngine = async <R, A>(selector: string, fn: (element: HTMLElement, arg: A) => R, arg: A): Promise<R> => {
    const cdp = handle.target(undefined).page;
    const answer = await cdp.callFunction(cdp.mainFrame, `function (arg) { return (${String(fn)})(${findExpression(selector)}, arg); }`, [{ value: arg }]);
    return answer.value as R;
  };
  const observe = (observed: EngineObserveOptions = {}) => handle.observe(observed, operation());
  const nodes = async () => flatten((await observe()).root);
  const locate = (expression: LocatorExpression) => handle.locate(expression, operation());
  return {
    ...page,
    handle,
    on,
    readNode: (selector) => onEngine(selector, readSemanticsFunction<{ kind: 'node' }>, { ...READ_OPTIONS, mode: { kind: 'node' } }),
    observe,
    nodes,
    nodesByTestId: async () => new Map((await nodes()).map((node) => [node.testId, node])),
    locate,
    testIds: async (expression) => (await locate(expression)).map((node) => node.testId),
    act: async (expression, action) => {
      const [node, ...others] = await locate(expression);
      if (node === undefined || others.length > 0) throw new Error(`expected one element, found ${String(others.length + (node === undefined ? 0 : 1))}`);
      await handle.perform(node.ref, action, operation());
    },
    press: (key) => handle.keyboard.press({ key }, operation()),
    readAll: async (filter) => (await onEngine('html', readSemanticsFunction<AllMode>, {
      ...READ_OPTIONS,
      mode: { kind: 'all', maxNodes: 10_000, idSeed: 1, ...(filter === undefined ? {} : { filter }) },
    })).nodes,
    borderBox: async (selector) => {
      const { session } = handle.target(undefined).page;
      const { result } = await session.send('Runtime.evaluate', { expression: findExpression(selector) });
      const measured = await session.send('DOM.getBoxModel', { objectId: result.objectId! }).catch(() => undefined);
      if (measured === undefined) return null;
      const xs = measured.model.border.filter((_, index) => index % 2 === 0);
      const ys = measured.model.border.filter((_, index) => index % 2 === 1);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
    },
    another: () => domPageOn(worker),
    close: () => opened.close(),
  };
}
