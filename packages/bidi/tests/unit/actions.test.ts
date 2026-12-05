import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { performAtPoint, performOnNode, typeText } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A tab whose browser fails every command: the checks under test run before any reaches it. */
function offlineTab(): Tab {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id } = JSON.parse(message) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'unknown error', message: 'no browser in a unit test' })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Tab(new BidiConnection(transport), 'top');
}

/** A page call's answer: what the page library returns, as its JSON string. */
type PageAnswer = { readonly value: unknown } | { readonly exception: string };

/**
 * A tab whose page answers each library call through `answer`, by the call's
 * name and arguments (a node op as `op` with the op's name first), and every
 * other script with `script`. Input goes through and is recorded in `inputs`.
 */
function scriptedTab(answer: (name: string, args: unknown[]) => PageAnswer, script: () => unknown): { tab: Tab; inputs: unknown[] } {
  let receive: (message: string) => void = () => undefined;
  const inputs: unknown[] = [];
  const reply = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { arguments?: { value: string }[] } };
      if (method === 'input.performActions') {
        inputs.push(params);
        return reply(id, {});
      }
      // A library call sends its name and its arguments as JSON; a node op's are the page id, the op, and the op's.
      const [name, json] = params.arguments ?? [];
      if (name === undefined || json === undefined) return reply(id, { type: 'success', result: script(), realm: 'r' });
      const args = JSON.parse(json.value) as unknown[];
      const got = name.value === 'op' ? answer(String(args[1]), (args[2] as unknown[] | undefined) ?? []) : answer(name.value, args);
      if ('exception' in got) return reply(id, { type: 'exception', exceptionDetails: { text: got.exception }, realm: 'r' });
      reply(id, { type: 'success', result: { type: 'string', value: JSON.stringify(got.value ?? null) }, realm: 'r' });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return { tab: new Tab(new BidiConnection(transport), 'top'), inputs };
}

/** A budget of one second for an action named `label`. */
function budgetFor(label: string): Budget {
  return new Budget({ signal: new AbortController().signal, timeoutMs: 1000, runId: 'run', attemptId: 'attempt', origin: 'test' }, label);
}

/** Runs `setInputFiles` with `paths` relative to this package. */
function setInputFiles(paths: readonly string[]): Promise<void> {
  const tab = offlineTab();
  const budget = new Budget({ signal: new AbortController().signal, timeoutMs: 1000, runId: 'run', attemptId: 'attempt', origin: 'test' }, 'setInputFiles');
  const context = { projectRoot: path.resolve(import.meta.dirname, '../..'), home: () => ({ tab, context: 'top', pageId: 'n1' }) };
  return performOnNode(context, { tab, context: 'top', pageId: 'n1' }, { kind: 'setInputFiles', paths: [...paths] }, budget);
}

describe('setInputFiles', () => {
  it('refuses a directory before the browser attaches it as a file', async () => {
    await expect(setInputFiles(['tests'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/is a directory/) });
  });

  it('refuses a path with nothing at it', async () => {
    await expect(setInputFiles(['tests/no-such-file.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
  });
});

/** The answers of a page whose node is an unchecked checkbox, ready for a click at its centre, that the click replaces. */
function replacedCheckbox(): (name: string) => PageAnswer {
  let clicked = false;
  return (name) => {
    if (clicked && name === 'readChecked') return { exception: 'Node is detached: it is no longer in the document' };
    if (name === 'readChecked') {
      clicked = true;
      return { value: false };
    }
    const answers: Record<string, unknown> = {
      isNativeRadio: false,
      checkEnabled: { ok: true },
      box: { x: 10, y: 10, width: 20, height: 20 },
      metrics: { width: 800, height: 600 },
      hitTest: { ok: true },
    };
    return { value: answers[name] ?? null };
  };
}

describe('check', () => {
  const home = (tab: Tab) => ({ tab, context: 'top', pageId: 'n1' });

  it('fails when the click replaced the box and the one that left was still unchecked', async () => {
    const { tab, inputs } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: false }));
    const context = { projectRoot: '.', home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/left the page unchecked/) });
    expect(inputs).toHaveLength(1);
  });

  it('passes when the box that left was checked, as a row removed once done is', async () => {
    const { tab } = scriptedTab(replacedCheckbox(), () => ({ type: 'boolean', value: true }));
    const context = { projectRoot: '.', home: () => home(tab) };
    await expect(performOnNode(context, home(tab), { kind: 'check' }, budgetFor('check'))).resolves.toBeUndefined();
  });
});

describe('dragTo', () => {
  it('refuses a drop target in another tab before any input', async () => {
    const source = scriptedTab(() => ({ value: null }), () => ({ type: 'null' }));
    const other = offlineTab();
    const context = { projectRoot: '.', home: () => ({ tab: other, context: 'top', pageId: 'n2' }) };
    await expect(performOnNode(context, { tab: source.tab, context: 'top', pageId: 'n1' }, { kind: 'dragTo', target: { id: 'n2', revision: 'r1' } }, budgetFor('dragTo'))).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringMatching(/another tab/),
    });
    expect(source.inputs).toEqual([]);
  });

  /** What the pointer did during a drag, in order: each button press and release, and each move with where it went. */
  const pointer = (inputs: unknown[]): string[] =>
    (inputs as { actions: { actions: { type: string; x?: number; y?: number }[] }[] }[])
      .flatMap((input) => input.actions.flatMap((source) => source.actions))
      .filter((each) => each.type.startsWith('pointer'))
      .map((each) => (each.type === 'pointerMove' ? `move ${each.x},${each.y}` : each.type));
  const buttons = (inputs: unknown[]): string[] => pointer(inputs).filter((each) => !each.startsWith('move'));

  it.each(['none', 'cancelled'] as const)('drags with the pointer when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'));
    expect(pointer(inputs)).toEqual(['move 10,10', 'pointerDown', 'move 30,30', 'move 50,50', 'move 50,50', 'pointerUp']);
  });

  it.each(['dropped', 'refused'] as const)('presses no button when the HTML drag answers %s', async (answer) => {
    const { tab, inputs } = scriptedTab((name) => ({ value: name === 'htmlDrag' ? answer : null }), () => ({ type: 'null' }));
    await performAtPoint(tab, { x: 10, y: 10 }, { kind: 'dragTo', target: { x: 50, y: 50 } }, budgetFor('dragTo'));
    expect(buttons(inputs)).toEqual([]);
  });
});

describe('type', () => {
  it('asks the frame that holds focus whether it takes text', async () => {
    let receive: (message: string) => void = () => undefined;
    const inputs: unknown[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, method, params } = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
        const reply = (result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
        if (method === 'input.performActions') {
          inputs.push(params);
          return reply({});
        }
        const inFrame = params.target?.context === 'frame';
        // The document of the tab holds focus in an iframe, and only the frame's own document has a field.
        const result = params.arguments?.[0]?.value !== 'focusedFrame' ? { type: 'string', value: String(inFrame) } : inFrame ? { type: 'null' } : { type: 'window', value: { context: 'frame' } };
        reply({ type: 'success', result, realm: 'r' });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    tab.addFrame('frame');
    await typeText(tab, 'a', false, budgetFor('type'));
    expect(inputs).toHaveLength(1);
  });
});

describe('type with replace', () => {
  const focusedOp = (selected: boolean) => (name: string, args: unknown[]) => ({ value: name !== 'focused' ? null : args[0] === 'takesText' ? true : selected ? true : null });

  it('sends no key when focus left before the content was selected', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(false), () => ({ type: 'null' }));
    await expect(typeText(tab, 'new', true, budgetFor('type'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not keep keyboard focus/) });
    expect(inputs).toEqual([]);
  });

  it('deletes the selection, then types', async () => {
    const { tab, inputs } = scriptedTab(focusedOp(true), () => ({ type: 'null' }));
    await typeText(tab, 'new', true, budgetFor('type'));
    const keys = (inputs as { actions: { actions: { type: string; value: string }[] }[] }[]).map((input) => input.actions.flatMap((source) => source.actions.map((each) => `${each.type} ${each.value}`)));
    // U+E017 is the protocol's Delete key.
    expect(keys).toEqual([
      ['keyDown \uE017', 'keyUp \uE017'],
      ['keyDown n', 'keyUp n', 'keyDown e', 'keyUp e', 'keyDown w', 'keyUp w'],
    ]);
  });
});
