import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { performOnNode, pressKey, type ActionContext } from '../../src/actions.ts';
import { Budget, withBudget } from '../../src/budget.ts';
import { Connection } from '@e2e-dev/dom/cdp';
import { DevTools } from '../../src/devtools.ts';
import type { NodeOps } from '../../src/in-page/node-ops.ts';
import { PageTarget } from '../../src/page.ts';
import { Windows, type AppWindow } from '../../src/windows.ts';
import { answeringSession } from './helpers/session.ts';

const made: string[] = [];

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function upload(paths: readonly string[]): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-electron-actions-'));
  made.push(projectRoot);
  const budget = { operation: {}, waits: {} } as unknown as Budget;
  return performOnNode({ projectRoot } as ActionContext, {} as AppWindow, 1, { kind: 'setInputFiles', paths }, budget);
}

describe('setInputFiles', () => {
  it('refuses a path the file system cannot read as the test\'s argument, as a missing file', async () => {
    await expect(upload(['missing.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
    await expect(upload(['x'.repeat(300)])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

async function attachCalls(files: number): Promise<unknown[][]> {
  const calls: unknown[][] = [];
  const answers: Record<string, unknown> = { fileInputState: { kind: 'ready' }, checkFileInput: { ok: true }, fileInputKind: { directory: false, multiple: false } };
  const devtools = { callOn: async (_page: unknown, _id: number, op: string, ...args: unknown[]) => {
    if (op === 'setFiles' || op === 'clearFiles') calls.push([op, ...args.slice(op === 'setFiles' ? 1 : 0)]);
    return answers[op];
  } } as unknown as DevTools;
  const window = { page: { session: { send: async () => ({ nodes: [] }) } } } as unknown as AppWindow;
  const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal } as unknown as ConstructorParameters<typeof Budget>[0], 'setInputFiles');
  const payloads = Array.from({ length: files }, (_, at) => ({ name: `f${at}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
  await performOnNode({ devtools, projectRoot: '/' } as unknown as ActionContext, window, 1, { kind: 'setInputFilePayloads', files: payloads }, budget);
  return calls;
}

describe('setInputFilePayloads', () => {
  it('asks the input the test named to still be in the document when it sets or clears its files', async () => {
    expect(await attachCalls(1)).toEqual([['setFiles', true]]);
    expect(await attachCalls(0)).toEqual([['clearFiles', true]]);
  });
});

describe('fill', () => {
  it('checks and writes only the control that a label names when fill starts, not a control that the label later names', async () => {
    const calls: [number, keyof NodeOps][] = [];
    const answers: { readonly [K in keyof NodeOps]?: ReturnType<NodeOps[K]> } = { checkEditable: { ok: true }, setValue: null, selectContents: 'selected' };
    let named = 5;
    const devtools = new (class extends DevTools {
      override async followLabel(): Promise<number> {
        const answer = named;
        named = 9;

        return answer;
      }

      override async callOn<K extends keyof NodeOps>(_page: PageTarget, backendNodeId: number, name: K, ..._args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
        calls.push([backendNodeId, name]);
        const answer = answers[name];

        if (answer === undefined) {
          throw new Error(`the test has no answer for ${name}`);
        }

        return answer;
      }
    })();

    const sent: string[] = [];
    const session = answeringSession((method) => {
      sent.push(method);

      return { nodes: [] };
    });
    const window = { page: new PageTarget('1', session, 'file:///1.html'), serial: 1 };
    const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal, origin: 'test' }, 'fill');

    await performOnNode({ devtools, windows: new Windows(), projectRoot: '/', screen: undefined, touchscreen: false, chromiumMajor: undefined }, window, 1, { kind: 'fill', value: 'Ada', sensitive: false }, budget);

    expect(calls).toEqual([[5, 'checkEditable'], [5, 'setValue'], [5, 'selectContents']]);
    expect(sent).toContain('Input.insertText');
  });
});

describe('selectOption', () => {
  it('says why an option could not be selected when the call ends during a later check', async () => {
    const ending = new AbortController();
    const called: (keyof NodeOps)[] = [];
    const devtools = new (class extends DevTools {
      override callOn<K extends keyof NodeOps>(_page: PageTarget, _backendNodeId: number, name: K, ..._args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
        called.push(name);
        if (called.length === 1) return Promise.resolve({ ok: false, reason: 'the option is not enabled' } as ReturnType<NodeOps[K]>);

        ending.abort(new EngineError('OPERATION_TIMEOUT', 'the call ran out of time', { retryable: false }));

        return new Promise(() => undefined);
      }
    })();
    const window = { page: new PageTarget('1', answeringSession(), 'file:///1.html'), serial: 1 };
    const context: ActionContext = { devtools, windows: new Windows(), projectRoot: '/', screen: undefined, touchscreen: false, chromiumMajor: undefined };

    const selected = withBudget({ timeoutMs: 10_000, signal: ending.signal, origin: 'test' }, 'selectOption', (budget) =>
      performOnNode(context, window, 1, { kind: 'selectOption', value: 'Rush' }, budget));

    await expect(selected).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('the option is not enabled') });
    expect(called).not.toContain('selectOption');
  });
});

describe('pressKey', () => {
  it('fails at once when the browser connection drops after a navigation while the key is sent, not at its deadline', async () => {
    let receive: (message: unknown) => void = () => undefined;
    let drop: () => void = () => undefined;
    let page: PageTarget | undefined;
    const connection = new Connection({
      send: (message) => {
        const { id, method }: { readonly id: number; readonly method: string } = message;
        if (method === 'Runtime.evaluate') queueMicrotask(() => receive({ id, result: { result: { value: true } } }));
        if (method === 'Input.dispatchKeyEvent') queueMicrotask(() => {
          page?.navigatedToDocument();
          drop();
        });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: (handler) => {
        drop = handler;
      },
      close: () => undefined,
    });
    page = new PageTarget('T1', connection.session('S1'), 'file:///popup.html');
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 2000, origin: 'test' }, 'keyboard.press');
    await expect(budget.run(() => pressKey({ page, serial: 1 } as AppWindow, 'Escape', budget))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(budget.deadline.remaining()).toBeGreaterThan(1000);
  });

  it('fails at once when the browser connection drops after the key\'s session detached, not at its deadline', async () => {
    let receive: (message: unknown) => void = () => undefined;
    let drop: () => void = () => undefined;
    let page: PageTarget | undefined;
    const connection = new Connection({
      send: (message) => {
        const { id, method }: { readonly id: number; readonly method: string } = message;
        if (method === 'Runtime.evaluate') queueMicrotask(() => receive({ id, result: { result: { value: true } } }));
        if (method === 'Input.dispatchKeyEvent') queueMicrotask(() => {
          page?.navigatedToDocument();
          receive({ method: 'Target.detachedFromTarget', params: { sessionId: 'S1' } });
          setImmediate(drop);
        });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: (handler) => {
        drop = handler;
      },
      close: () => undefined,
    });
    page = new PageTarget('T1', connection.session('S1'), 'file:///popup.html');
    const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 2000, origin: 'test' }, 'keyboard.press');
    await expect(budget.run(() => pressKey({ page, serial: 1 } as AppWindow, 'Escape', budget))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(budget.deadline.remaining()).toBeGreaterThan(1000);
  });
});
