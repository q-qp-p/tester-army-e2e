import { describe, expect, it, vi } from 'vitest';
import type { EngineCall, PointerAction, ViewportPoint } from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, swipeWindow, type ActionContext } from '../../src/actions.ts';
import type { Box } from '../../src/actionability.ts';
import { withBudget } from '../../src/budget.ts';
import { Connection, type Session } from '@e2e-dev/dom/cdp';
import { HeldInput, Keyboard, Mouse, Touchscreen } from '../../src/cdp/input.ts';
import { followOtherRenderers, touchEmulationError, type DevTools } from '../../src/devtools.ts';
import { nextFrame, scrollTarget, viewportSize } from '../../src/in-page/node-ops.ts';
import { PageTarget } from '../../src/page.ts';
import type { AppWindow, Windows } from '../../src/windows.ts';
import { testSurface } from './helpers/surface.ts';

const VIEWPORT = { width: 400, height: 300 };

type Sent = {
  readonly method: string;
  readonly type?: string;
  readonly key?: string;
  readonly modifiers?: number;
  readonly timestamp?: number;
  readonly touchPoints?: readonly { readonly x: number; readonly y: number }[];
};

type WindowOptions = {
  readonly failAt?: string;
  readonly failWhen?: (event: Sent) => boolean;
  readonly closeAt?: string;
  readonly dropAfter?: string;
  readonly navigateAfter?: string;
  readonly crashAfter?: string;
  readonly slowAt?: string;
  readonly hangAt?: string;
  readonly onSend?: (event: Sent) => void;
  readonly stallFrame?: boolean;
  readonly box?: (backendNodeId: number) => Box;
  readonly onOpenCheck?: (check: number) => void;
  readonly onNextFrame?: () => void;
};

function windowOf(options: WindowOptions = {}): { readonly window: AppWindow; readonly sent: Sent[]; close(alone?: boolean): void; crash(): void; navigate(): void } {
  const sent: Sent[] = [];
  let closed = false;
  let destroyed = false;
  let crashed = false;
  let generation = 0;
  let hung = false;
  let openChecks = 0;
  const listeners = new Map<string, Set<() => void>>();
  const emit = (event: string): void => {
    for (const handler of listeners.get(event) ?? []) handler();
  };
  const session = {
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Runtime.evaluate') options.onOpenCheck?.((openChecks += 1));
      if (closed) throw new Error('Target closed');
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      sent.push({ method, ...params });
      options.onSend?.({ method, ...params });
      const type = params['type'] ?? 'none';
      if (type === options.failAt || options.failWhen?.({ method, ...params }) === true) throw new Error(`${method}: Internal error`);
      if (type === options.closeAt) {
        closed = true;
        destroyed = true;
        throw new Error('Target closed');
      }
      if (type === options.dropAfter) closed = true;
      if (type === options.navigateAfter) generation += 1;
      if (type === options.crashAfter) {
        crashed = true;
        generation += 1;
      }
      if (type === options.slowAt) await new Promise((resolve) => setTimeout(resolve, 500));
      if (type === options.hangAt && !hung) {
        hung = true;
        await new Promise(() => undefined);
      }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: VIEWPORT.width, clientHeight: VIEWPORT.height } };
      if (method === 'Accessibility.getPartialAXTree') return { nodes: [] };
      if (method === 'DOM.getContentQuads') {
        const { x, y, width, height } = options.box?.(params['backendNodeId'] as number) ?? { x: 0, y: 0, width: 20, height: 20 };
        return { quads: [[x, y, x + width, y, x + width, y + height, x, y + height]] };
      }
      return {};
    },
    isDetached: () => closed,
    onConnectionClose: () => () => undefined,
  } as unknown as Session;
  const target = { session };
  const held = new HeldInput();
  const keyboard = new Keyboard(target, held);
  const page = {
    session,
    keyboard,
    mouse: new Mouse(target, keyboard, held),
    touchscreen: new Touchscreen(target, keyboard),
    isClosed: () => closed,
    documentNavigations: 0,
    closedAlone: () => Promise.resolve(destroyed),
    isCrashed: () => crashed,
    on: (event: string, handler: () => void) => {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => void set.delete(handler);
    },
    get generation() {
      return generation;
    },
    evaluate: (fn: unknown, direction?: string, anchor?: ViewportPoint, start?: ViewportPoint | object | null) => {
      if (closed) return Promise.reject(new Error('Target closed'));
      if (fn === nextFrame) {
        options.onNextFrame?.();
        if (options.stallFrame) return new Promise<void>(() => undefined);
      }
      if (fn === viewportSize) return Promise.resolve(VIEWPORT);
      if (fn === scrollTarget) {
        return Promise.resolve({
          extent: direction === 'left' || direction === 'right' ? VIEWPORT.width : VIEWPORT.height,
          start: start !== null && start !== undefined && 'x' in start ? start : anchor,
          hasContainer: false,
          inFrame: false,
          blocked: false,
        });
      }
      return Promise.resolve(undefined);
    },
  };
  return {
    window: { page, serial: 1 } as unknown as AppWindow,
    sent,
    close: (alone = false) => {
      closed = true;
      destroyed = alone;
      emit('close');
    },
    crash: () => {
      crashed = true;
      generation += 1;
      emit('document');
      emit('crash');
    },
    navigate: () => {
      generation += 1;
      emit('document');
    },
  };
}

function call(timeoutMs = 5_000, signal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs, origin: 'test' };
}

function context(touchscreen: boolean, devtools?: DevTools, chromiumMajor?: number): ActionContext {
  return { touchscreen, devtools, chromiumMajor } as ActionContext;
}

function nodeOps(hit: (x: number, y: number) => { readonly ok: boolean; readonly reason?: string }, shown: (backendNodeId: number) => Box | null, onCentre = () => undefined): DevTools {
  const callOn = (_page: unknown, _backendNodeId: number, name: string, ...args: number[]) => {
    if (name === 'checkEnabled' || name === 'checkStable') return Promise.resolve({ ok: true });
    if (name === 'hitTest') return Promise.resolve(hit(args[0] ?? 0, args[1] ?? 0));
    if (name === 'scrollIntoView') onCentre();
    return Promise.resolve(undefined);
  };
  return { callOn, visibleBox: (_page: unknown, id: number) => Promise.resolve(shown(id)), backendNodeOf: () => Promise.resolve(8) } as unknown as DevTools;
}

function swipeOn(window: AppWindow, devtools: DevTools, operation = call(), distance = 0.5): Promise<void> {
  return withBudget(operation, 'swipe', (budget) => performOnNode(context(true, devtools), window, 7, { kind: 'swipe', direction: 'down', distance, durationMs: 400 }, budget));
}

function dragOn(window: AppWindow, devtools: DevTools, operation = call()): Promise<void> {
  const dragContext = { touchscreen: true, devtools, windows: { bind: () => ({ node: {} }) } } as unknown as ActionContext;
  return withBudget(operation, 'dragTo', (budget) => performOnNode(dragContext, window, 7, { kind: 'dragTo', target: { id: 'drop', revision: '1' } }, budget));
}

function timed(sent: Sent[]): (event: Sent | undefined) => number {
  const times = new Map<Sent, number>();
  const push = sent.push.bind(sent);
  sent.push = (...events: Sent[]) => {
    for (const event of events) times.set(event, performance.now());
    return push(...events);
  };
  return (event) => (event === undefined ? Number.NaN : (times.get(event) ?? Number.NaN));
}

const touchesOf = (sent: readonly Sent[]): Sent[] => sent.filter((event) => event.method === 'Input.dispatchTouchEvent');

function at(window: AppWindow, action: PointerAction, touchscreen = true, operation = call()): Promise<void> {
  return withBudget(operation, action.kind, (budget) => performAtPoint(context(touchscreen), window, { x: 100, y: 150 }, action, budget));
}

type Command = { readonly id: number; readonly method: string; readonly params: Record<string, unknown>; readonly sessionId?: string };

function frameHost(touchscreen: boolean): { readonly sent: Command[]; readonly failures: unknown[]; readonly scopes: ('window' | 'frame')[]; readonly frameSent: () => string[]; receive(message: object): void } {
  const sent: Command[] = [];
  const failures: unknown[] = [];
  const scopes: ('window' | 'frame')[] = [];
  let onMessage: (message: unknown) => void = () => undefined;
  const connection = new Connection({
    send: (message) => void sent.push(message as Command),
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });
  const page = { navigatedInChildFrame: () => undefined } as unknown as PageTarget;
  followOtherRenderers(page, connection.session('P1'), connection, touchscreen, (cause, scope) => {
    failures.push(cause);
    scopes.push(scope);
  });
  return {
    sent,
    failures,
    scopes,
    frameSent: () => sent.filter((command) => command.sessionId === 'F1').map((command) => command.method),
    receive: (message) => onMessage(message),
  };
}

const ATTACHED_FRAME = {
  method: 'Target.attachedToTarget',
  sessionId: 'P1',
  params: { sessionId: 'F1', targetInfo: { targetId: 'T1', type: 'iframe', title: '', url: 'https://other.test/', attached: true, canAccessOpener: false }, waitingForDebugger: true },
};

const kinds = (sent: readonly Sent[]): string[] => sent.map((event) => `${event.method.replace('Input.dispatch', '')} ${event.type ?? ''}`.trim());

const keysAndTouches = (sent: readonly Sent[]): string[] =>
  sent.filter((event) => event.method === 'Input.dispatchKeyEvent' || event.method === 'Input.dispatchTouchEvent').map((event) => `${event.type ?? ''} ${event.key ?? ''} ${event.modifiers ?? ''}`.replace(/ +/g, ' ').trim());

describe('a touchscreen', () => {
  it('taps with a finger, and never moves the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
    expect(sent[0]?.touchPoints).toEqual([{ x: 100, y: 150 }]);
  });

  it('cancels a slow touchStart before the step ends and never cancels a later gesture', async () => {
    let releaseFirst: () => void = () => undefined;
    let starts = 0;
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        if (params['type'] === 'touchStart') {
          starts += 1;
          if (starts === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
        }
        return method === 'Runtime.evaluate' ? { result: { value: true } } : {};
      },
      isDetached: () => false,
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank');
    const window = { page, serial: 1 } as unknown as AppWindow;
    const inputKinds = (): string[] => kinds(sent.filter((event) => event.method.startsWith('Input.')));
    await expect(at(window, { kind: 'tap' }, true, call(200))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(inputKinds()).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
    await at(window, { kind: 'tap' });
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inputKinds()).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('never cancels a later touch when the lift of an earlier one fails late', async () => {
    let failFirstEnd: () => void = () => undefined;
    let answerSecondStart: () => void = () => undefined;
    let starts = 0;
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        if (params['type'] === 'touchStart') {
          starts += 1;
          if (starts === 2) await new Promise<void>((resolve) => { answerSecondStart = resolve; });
        }
        if (params['type'] === 'touchEnd' && starts === 1) {
          await new Promise<void>((_, reject) => { failFirstEnd = () => reject(new Error('Input.dispatchTouchEvent: Internal error')); });
        }
        return method === 'Runtime.evaluate' ? { result: { value: true } } : {};
      },
      isDetached: () => false,
    } as unknown as Session;
    const window = { page: new PageTarget('T1', session, 'about:blank'), serial: 1 } as unknown as AppWindow;
    await expect(at(window, { kind: 'tap' }, true, call(200))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const second = at(window, { kind: 'tap' });
    await expect.poll(() => starts).toBe(2);
    failFirstEnd();
    await new Promise((resolve) => setTimeout(resolve, 20));
    answerSecondStart();
    await second;
    expect(kinds(sent.filter((event) => event.method.startsWith('Input.')))).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('releases the modifier a timed-out tap pressed before the next tap, and keeps the keys the test holds', async () => {
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const { window, sent } = windowOf({ hangAt: 'touchStart', box: () => box });
    await window.page.keyboard.down('Control');
    const node = nodeOps(() => ({ ok: true }), () => box);
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, node), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await at(window, { kind: 'tap' });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Control 2', 'rawKeyDown Shift 10', 'touchStart 10', 'touchCancel 10', 'keyUp Shift 2', 'touchStart 2', 'touchEnd 2']);
    expect(window.page.keyboard.holds('Control')).toBe(true);
  });

  it('releases the modifier when point resolution hangs past the step timeout, before the next tap', async () => {
    const { window, sent } = windowOf();
    const hanging = { callOn: () => new Promise(() => undefined) } as unknown as DevTools;
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, hanging), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await at(window, { kind: 'tap' });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Shift 8', 'keyUp Shift 0', 'touchStart 0', 'touchEnd 0']);
  });

  it('releases a modifier whose keydown hangs past the step timeout, before the next tap', async () => {
    const { window, sent } = windowOf({ hangAt: 'rawKeyDown' });
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, nodeOps(() => ({ ok: true }), () => null)), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await at(window, { kind: 'tap' });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Shift 8', 'keyUp Shift 0', 'touchStart 0', 'touchEnd 0']);
  });

  it('never sends an unmodified touch when point resolution finishes after early modifier release', async () => {
    let released: () => void = () => undefined;
    const releasedShift = new Promise<void>((resolve) => {
      released = resolve;
    });
    const { window, sent } = windowOf({
      onSend: (event) => {
        if (event.type === 'keyUp' && event.key === 'Shift') released();
      },
    });
    const slowPoint = {
      callOn: async (_page: unknown, _node: number, name: string) => {
        if (name === 'hitTest') await releasedShift;
        return { ok: true };
      },
    } as unknown as DevTools;
    const tapWithShift = withBudget(call(200), 'tap', (budget) => performOnNode(context(true, slowPoint), window, 7, { kind: 'tap', modifiers: ['Shift'] }, budget));
    await expect(tapWithShift).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('cancelled before it ended') }),
    });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Shift 8', 'keyUp Shift 0']);
  });

  it('fails closed when touchscreen emulation failed on a live window', async () => {
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        return {};
      },
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank', undefined, undefined, true);
    page.failTouchEmulation('window', touchEmulationError('window', new Error('Emulation.setTouchEmulationEnabled: Method not found')));
    await expect(at({ page, serial: 1 } as unknown as AppWindow, { kind: 'tap' })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('touchscreen emulation failed') });
    expect(sent).toEqual([]);
  });

  it('fails every action on a node of a window that refused touchscreen emulation, a mouse click as a touch tap', async () => {
    const surface = testSurface({}, { touchscreen: true });
    Object.defineProperty(Reflect.get(surface, 'app'), 'running', { value: true });
    const sent: Sent[] = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, ...params });
        return {};
      },
    } as unknown as Session;
    const page = new PageTarget('T1', session, 'about:blank', undefined, undefined, true);
    const window = (Reflect.get(surface, 'windowList') as Windows).add(page);
    page.failTouchEmulation('window', touchEmulationError('window', new Error('Emulation.setTouchEmulationEnabled: Internal error')));
    const ref = { id: `${window?.serial ?? 0}.${page.generation}.n1`, revision: '' };
    await expect(surface.perform(ref, { kind: 'tap', pointer: 'mouse' }, call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(surface.perform(ref, { kind: 'tap' }, call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(surface.measureViewportIntersection(ref, call())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(sent).toEqual([]);
  });

  it('double-taps as two finger taps', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'doubleTap' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd', 'TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('clicks with the mouse when the test asked for a click', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap', pointer: 'mouse' });
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('keeps hover and secondary taps on the mouse', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'hover' });
    await at(window, { kind: 'secondaryTap' });
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('sends mouse input for every tap when the target emulates no touchscreen', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'tap' }, false);
    await at(window, { kind: 'doubleTap' }, false);
    expect(kinds(sent)).toEqual(['MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased', 'MouseEvent mouseMoved', 'MouseEvent mousePressed', 'MouseEvent mouseReleased', 'MouseEvent mousePressed', 'MouseEvent mouseReleased']);
  });

  it('holds a long press with the finger and lifts it at the end', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'longPress', durationMs: 50 });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it('cancels a long press the step timeout cuts short, so the app reads no tap', async () => {
    const { window, sent } = windowOf();
    await expect(at(window, { kind: 'longPress', durationMs: 5_000 }, true, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('cancels a long press that wakes up past the step timeout, so the app reads no tap', async () => {
    const { window, sent } = windowOf();
    setTimeout(() => {
      const until = performance.now() + 400;
      while (performance.now() < until);
    }, 20);
    await expect(at(window, { kind: 'longPress', durationMs: 100 }, true, call(300))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('cancels a long press the test stops waiting for', async () => {
    const { window, sent } = windowOf();
    const cancel = new AbortController();
    const pressing = at(window, { kind: 'longPress', durationMs: 5_000 }, true, call(5_000, cancel.signal));
    setTimeout(() => cancel.abort(), 50);
    await expect(pressing).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect.poll(() => kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchCancel']);
  });

  it('holds a drag on its source, then moves the finger to the target and lifts it there', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'dragTo', target: { x: 200, y: 150 } });
    const [start, move] = touchesOf(sent);
    expect(start?.type).toBe('touchStart');
    expect(move?.type).toBe('touchMove');
    expect(time(move) - time(start)).toBeGreaterThanOrEqual(45);
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchEnd');
    expect(sent.at(-2)?.touchPoints).toEqual([{ x: 200, y: 150 }]);
    expect(sent.some((event) => event.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('fails a drag onto a target out of view naming the drop target, before the finger goes down', async () => {
    const source = { x: 10, y: 10, width: 100, height: 40 };
    const { window, sent } = windowOf({ box: (id) => (id === 8 ? { x: 10, y: 500, width: 100, height: 40 } : source) });
    const devtools = nodeOps(() => ({ ok: true }), (id) => (id === 8 ? null : source));
    await expect(dragOn(window, devtools, call(300))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/^the drop target .*outside the window.*does not scroll to its target/) });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('drops a drag where its target moved to while the finger held the source', async () => {
    const source = { x: 10, y: 10, width: 100, height: 40 };
    let target = { x: 200, y: 100, width: 40, height: 40 };
    const { window, sent } = windowOf({
      box: (id) => (id === 8 ? target : source),
      onSend: (event) => {
        if (event.type === 'touchStart') target = { x: 200, y: 200, width: 40, height: 40 };
      },
    });
    const devtools = nodeOps(() => ({ ok: true }), (id) => (id === 8 ? target : source));
    await dragOn(window, devtools);
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints).toEqual([{ x: 60, y: 30 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 220, y: 220 }]);
    expect(touches.at(-1)?.type).toBe('touchEnd');
  });

  it('cancels a drag the window failed under, and reports that the drag may have landed', async () => {
    const { window, sent } = windowOf({ failAt: 'touchMove' });
    await expect(at(window, { kind: 'dragTo', target: { x: 200, y: 150 } })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(kinds(sent).at(0)).toBe('TouchEvent touchStart');
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchCancel');
    expect(kinds(sent)).not.toContain('TouchEvent touchEnd');
  });

  it('swipes the content down by moving the finger up, and lifts it at the end of the path', async () => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'swipe', direction: 'down', distance: 0.4, durationMs: 400 });
    const touches = sent.filter((event) => event.method === 'Input.dispatchTouchEvent');
    const [start] = touches;
    const last = touches.at(-2);
    expect(start?.touchPoints?.[0]).toEqual({ x: 100, y: 150 });
    expect(touches[1]?.touchPoints?.[0]).toEqual({ x: 100, y: 134 });
    expect(last?.touchPoints?.[0]).toEqual({ x: 100, y: 14 });
    expect(touches.at(-1)?.type).toBe('touchEnd');
  });

  it('lifts a swipe while the finger still moves, so the page coasts on', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 });
    const touches = touchesOf(sent);
    expect(touches.at(-1)?.type).toBe('touchEnd');
    expect(touches.at(-2)?.touchPoints?.[0]).toEqual({ x: 316, y: 150 });
    expect(touches.at(-3)?.touchPoints).not.toEqual(touches.at(-2)?.touchPoints);
    expect(time(touches.at(-1)) - time(touches.at(-2))).toBeLessThan(50);
  });

  it.each([
    ['for a pan', 395],
    ['to split the swipe into drags', 370],
  ])('refuses a swipe with too little room on screen %s before the finger goes down', async (_name, x) => {
    const { window, sent } = windowOf();
    await expect(
      withBudget(call(), 'swipe', (budget) => performAtPoint(context(true), window, { x, y: 150 }, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, budget)),
    ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('cancels a drag whose last move fails, and never lifts the finger', async () => {
    const { window, sent } = windowOf({ failWhen: (event) => event.type === 'touchMove' && event.touchPoints?.[0]?.x === 200 });
    await expect(at(window, { kind: 'dragTo', target: { x: 200, y: 150 } })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchCancel');
    expect(kinds(sent)).not.toContain('TouchEvent touchEnd');
  });

  it('swipes between two points with a finger, paced over its whole duration', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 64 });
    const touches = touchesOf(sent);
    expect(touches.map((event) => event.type)).toEqual(['touchStart', 'touchMove', 'touchMove', 'touchMove', 'touchMove', 'touchEnd']);
    expect(touches[0]?.touchPoints).toEqual([{ x: 100, y: 150 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 100, y: 50 }]);
    expect(time(touches.at(-2)) - time(touches[0])).toBeGreaterThanOrEqual(50);
  });

  it('sends touch times with a timed swipe only from Chromium 151, as older versions read them against a stale clock', async () => {
    const timesOn = async (chromiumMajor?: number): Promise<boolean[]> => {
      const { window, sent } = windowOf();
      const action = { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 64 } as const;
      await withBudget(call(), 'swipeTo', (budget) => performAtPoint(context(true, undefined, chromiumMajor), window, { x: 100, y: 150 }, action, budget));
      return [...new Set(touchesOf(sent).map((event) => event.timestamp !== undefined))];
    };

    expect(await timesOn(151)).toEqual([true]);
    expect(await timesOn(150)).toEqual([false]);
    expect(await timesOn()).toEqual([false]);
  });

  it('refuses a touch swipe between two points too close for a pan before the finger goes down', async () => {
    const { window, sent } = windowOf();
    await expect(at(window, { kind: 'swipeTo', target: { x: 100, y: 136 } })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('too short') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('waits out an overlay over where a node swipe starts, and swipes from where the node is once it clears', async () => {
    let box: Box = { x: 0, y: 0, width: 400, height: 200 };
    let covered = true;
    const tested: { x: number; y: number }[] = [];
    const devtools = nodeOps(
      (x, y) => {
        tested.push({ x, y });
        if (!covered) return { ok: true };
        covered = false;
        box = { x: 0, y: 100, width: 400, height: 200 };
        return { ok: false, reason: 'another element (div#toast) would receive the click' };
      },
      () => box,
    );
    const { window, sent } = windowOf({ box: () => box });
    await swipeOn(window, devtools);
    expect(tested).toEqual([
      { x: 200, y: 158 },
      { x: 200, y: 258 },
    ]);
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints).toEqual([{ x: 200, y: 258 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 200, y: 142 }]);
  });

  it('scrolls a node whose start a fixed footer covers to the window centre, and swipes from where it lands', async () => {
    let box: Box = { x: 0, y: 100, width: 400, height: 200 };
    const devtools = nodeOps(
      (_x, y) => (y > 220 ? { ok: false, reason: 'another element (footer) would receive the click' } : { ok: true }),
      () => box,
      () => {
        box = { x: 0, y: 50, width: 400, height: 200 };
      },
    );
    const { window, sent } = windowOf({ box: () => box });
    await swipeOn(window, devtools);
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints).toEqual([{ x: 200, y: 208 }]);
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 200, y: 92 }]);
  });

  it('starts a node swipe on the part of the node its clipping ancestors leave in view, and splits it into equal drags as far as a wheel swipe of the whole node', async () => {
    const devtools = nodeOps(
      () => ({ ok: true }),
      () => ({ x: 0, y: 100, width: 400, height: 100 }),
    );
    const { window, sent } = windowOf({ box: () => ({ x: 0, y: 100, width: 400, height: 600 }) });
    await swipeOn(window, devtools);
    const drags = touchesOf(sent).filter((event) => event.type !== 'touchMove' || event.touchPoints?.[0]?.y === 33);
    expect(drags.map((event) => [event.type, event.touchPoints?.[0]?.y])).toEqual([
      ['touchStart', 199],
      ['touchMove', 33],
      ['touchEnd', undefined],
      ['touchStart', 199],
      ['touchMove', 33],
      ['touchEnd', undefined],
    ]);
  });

  it.each([
    ['scrolls it out of view', { hit: true, shown: false }],
    ['covers it', { hit: false, shown: true }],
  ])('ends a node swipe of two drags as done once its first drag %s', async (_name, after) => {
    const box = { x: 0, y: 0, width: 400, height: 200 };
    const { window, sent } = windowOf({ box: () => box });
    const lifted = (): boolean => sent.some((event) => event.type === 'touchEnd');
    const devtools = nodeOps(
      () => (lifted() && !after.hit ? { ok: false, reason: 'another element (div#sheet) would receive the click' } : { ok: true }),
      () => (lifted() && !after.shown ? null : box),
    );
    await expect(swipeOn(window, devtools, call(), 1)).resolves.toBeUndefined();
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it('fails a node swipe whose start stays covered, and never puts the finger down', async () => {
    const devtools = nodeOps(
      () => ({ ok: false, reason: 'another element (div#toast) would receive the click' }),
      () => ({ x: 0, y: 0, width: 400, height: 200 }),
    );
    const { window, sent } = windowOf({ box: () => ({ x: 0, y: 0, width: 400, height: 200 }) });
    await expect(swipeOn(window, devtools, call(300))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('div#toast') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('swipes the window from the start the page picks, its share of the window and the slop', async () => {
    const { window, sent } = windowOf();
    await withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'right', distance: 0.4, durationMs: 400 }, budget));
    const touches = touchesOf(sent);
    expect(touches[0]?.touchPoints?.[0]).toEqual({ x: 200, y: 150 });
    expect(touches.at(-2)?.touchPoints?.[0]).toEqual({ x: 24, y: 150 });
  });

  it.each([
    [0.65, 1],
    [0.6501, 2],
  ])('splits a touch swipe of %s of the window into %s drags of at most 0.65 of it', async (distance, drags) => {
    const { window, sent } = windowOf();
    await at(window, { kind: 'swipe', direction: 'left', distance, durationMs: 100 });
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(drags);
  });

  it('reports a split swipe whose renderer crashes between drags as possibly committed instead of navigated', async () => {
    const { window, sent } = windowOf({ crashAfter: 'touchEnd' });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 100 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it('stops a split swipe without a second drag when navigation commits during route revalidation', async () => {
    const { window, sent, navigate } = windowOf();
    let reads = 0;
    const origEvaluate = window.page.evaluate.bind(window.page);
    window.page.evaluate = ((fn: unknown, ...args: unknown[]) => {
      if (fn === scrollTarget) {
        reads += 1;
        if (reads === 2) navigate();
      }
      return (origEvaluate as (...values: unknown[]) => Promise<unknown>)(fn, ...args);
    }) as typeof window.page.evaluate;
    await expect(withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 100 }, budget))).resolves.toBeUndefined();
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it('reports a tap whose connection to the app dropped as the finger went down as one that may have landed', async () => {
    let dropped = (): void => undefined;
    const connection = new Connection({
      send: (message) => {
        if ((message.params as { readonly type?: string }).type === 'touchStart') queueMicrotask(dropped);
      },
      onMessage: () => undefined,
      onClose: (handler) => {
        dropped = handler;
      },
      close: () => undefined,
    });
    const page = new PageTarget('T1', connection.session('S1'), 'about:blank');
    await expect(at({ page, serial: 1 }, { kind: 'tap' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('reports a double tap whose connection to the app dropped between its taps as one that may have landed', async () => {
    const { window, sent } = windowOf({ dropAfter: 'touchEnd' });
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(sent)).toEqual(['TouchEvent touchStart', 'TouchEvent touchEnd']);
  });

  it.each([
    ['tap', { kind: 'tap' }, 'touchStart'],
    ['doubleTap', { kind: 'doubleTap' }, 'touchEnd'],
    ['longPress', { kind: 'longPress', durationMs: 50 }, 'touchStart'],
    ['dragTo', { kind: 'dragTo', target: { x: 200, y: 150 } }, 'touchMove'],
    ['swipe', { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, 'touchMove'],
    ['swipe of two drags', { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 }, 'touchEnd'],
  ] satisfies [string, PointerAction, string][])('succeeds at a %s whose window closes once the finger went down', async (_name, action, closeAt) => {
    const { window, sent } = windowOf({ closeAt });
    await expect(at(window, action)).resolves.toBeUndefined();
    expect(kinds(touchesOf(sent))[0]).toBe('TouchEvent touchStart');
  });

  it('releases every modifier a tap pressed, and fails the tap when one does not come up', async () => {
    const { window, sent } = windowOf({ failWhen: (event) => event.type === 'keyUp' && event.key === 'Alt' });
    const tap = withBudget(call(), 'tap', (budget) => performOnNode(context(true, nodeOps(() => ({ ok: true }), () => null)), window, 7, { kind: 'tap', modifiers: ['Control', 'Alt', 'Shift'] }, budget));
    await expect(tap).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(keysAndTouches(sent)).toEqual(['rawKeyDown Control 2', 'rawKeyDown Alt 3', 'rawKeyDown Shift 11', 'touchStart 11', 'touchEnd 11', 'keyUp Shift 3', 'keyUp Alt 2', 'keyUp Control 0']);
  });

  it('reports a swipe whose connection to the app dropped once the finger lifted as one that may have landed', async () => {
    const { window } = windowOf({ dropAfter: 'touchEnd' });
    await expect(withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'up', distance: 0.5, durationMs: 400 }, budget))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
  });

  it('reports a swipe of two drags whose app quit between its drags as one that may have landed, and sends no second drag', async () => {
    const { window, sent } = windowOf({ dropAfter: 'touchEnd' });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(touchesOf(sent)).filter((kind) => kind === 'TouchEvent touchStart')).toHaveLength(1);
  });

  it('stops a swipe of two drags whose first drag took its window to another document, as done', async () => {
    const { window, sent } = windowOf({ navigateAfter: 'touchEnd' });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 400 })).resolves.toBeUndefined();
    expect(kinds(touchesOf(sent)).filter((kind) => kind === 'TouchEvent touchStart')).toHaveLength(1);
  });

  it('sends no later drag of a swipe whose window went to another document while the drag checked it was open, as done', async () => {
    const { window, sent, navigate } = windowOf({ onOpenCheck: (check) => check === 2 && navigate() });
    await expect(at(window, { kind: 'swipe', direction: 'left', distance: 1, durationMs: 100 })).resolves.toBeUndefined();
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it('succeeds at a swipe whose window closed alone while its next drag checked it was open', async () => {
    const { window, sent, close } = windowOf({ onOpenCheck: (check) => check === 2 && close(true) });
    await expect(at(window, { kind: 'swipe', direction: 'left', distance: 1, durationMs: 100 })).resolves.toBeUndefined();
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it.each([
    ['while its app stays open', true, { code: 'ACTION_FAILED', message: expect.stringMatching(/has closed/) }],
    ['as its app quit', false, { code: 'INVALID_STATE' }],
  ])('fails a tap whose window closed %s before the finger went down, and sends nothing', async (_name, alone, failure) => {
    const { window, sent, close } = windowOf();
    close(alone);
    await expect(at(window, { kind: 'doubleTap' })).rejects.toMatchObject(failure);
    expect(sent).toEqual([]);
  });

  it('stops a paced swipe at the first move the window fails, and cancels the finger', async () => {
    const { window, sent } = windowOf({ failAt: 'touchMove' });
    await expect(at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 300 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(kinds(touchesOf(sent))).toEqual(['TouchEvent touchStart', 'TouchEvent touchMove', 'TouchEvent touchCancel']);
  });

  it('refuses a drag whose source an overlay covers while the source comes to rest after its target was waited on', async () => {
    const box = { x: 10, y: 10, width: 100, height: 40 };
    const { window, sent } = windowOf({ box: () => box });
    let rests = 0;
    const callOn = (_page: unknown, backendNodeId: number, name: string) => {
      if (name === 'checkStable' && backendNodeId === 7) rests += 1;
      if (name === 'checkEnabled' || name === 'checkStable') return Promise.resolve({ ok: true });
      if (name === 'hitTest') return Promise.resolve(backendNodeId === 7 && rests > 1 ? { ok: false, reason: 'it is covered by an overlay' } : { ok: true });
      return Promise.resolve(undefined);
    };
    const devtools = { callOn, visibleBox: () => Promise.resolve(box), backendNodeOf: () => Promise.resolve(8) } as unknown as DevTools;
    await expect(dragOn(window, devtools, call(500))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('covered by an overlay') });
    expect(touchesOf(sent)).toEqual([]);
  });

  it('sends a paced swipe on its pace without waiting for each move to be answered', async () => {
    const { window, sent } = windowOf({ slowAt: 'touchMove' });
    const started = performance.now();
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 300 });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(kinds(sent).at(-1)).toBe('TouchEvent touchEnd');
  });

  it('bounds the final frame wait of a touch swipe when the page never paints a frame', async () => {
    const { window, sent } = windowOf({ stallFrame: true });
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 100 }, true, call(400))).resolves.toBeUndefined();
    expect(kinds(touchesOf(sent)).at(-1)).toBe('TouchEvent touchEnd');
  });

  it('paces touch swipeTo over its 300ms default when durationMs is omitted', async () => {
    const { window, sent } = windowOf();
    const time = timed(sent);
    await at(window, { kind: 'swipeTo', target: { x: 100, y: 50 } });
    const touches = touchesOf(sent);
    expect(touches.at(-1)?.type).toBe('touchEnd');
    expect(touches.at(-2)?.touchPoints).toEqual([{ x: 100, y: 50 }]);
    expect(time(touches.at(-2)) - time(touches[0])).toBeGreaterThanOrEqual(250);
  });

  it('stops a split swipe as done when route revalidation rejects during an in-flight navigation', async () => {
    const { window, sent, navigate } = windowOf();
    let reads = 0;
    const origEvaluate = window.page.evaluate.bind(window.page);
    window.page.evaluate = ((fn: unknown, ...args: unknown[]) => {
      if (fn === scrollTarget) {
        reads += 1;
        if (reads === 2) {
          setTimeout(() => navigate(), 20);
          return Promise.reject(new Error('Execution context was destroyed'));
        }
      }
      return (origEvaluate as (...values: unknown[]) => Promise<unknown>)(fn, ...args);
    }) as typeof window.page.evaluate;
    await expect(withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 100 }, budget))).resolves.toBeUndefined();
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it('keeps a split viewport swipe on the viewport and ends cleanly when a nested scroller covers the center', async () => {
    const { window, sent } = windowOf();
    const calls: unknown[] = [];
    const origEvaluate = window.page.evaluate.bind(window.page);
    window.page.evaluate = ((fn: unknown, ...args: unknown[]) => {
      if (fn === scrollTarget) {
        calls.push(args[3]);
        if (calls.length === 2) return Promise.resolve({ extent: 120, start: null, hasContainer: false, inFrame: false, blocked: false });
      }
      return (origEvaluate as (...values: unknown[]) => Promise<unknown>)(fn, ...args);
    }) as typeof window.page.evaluate;
    await expect(withBudget(call(), 'swipe', (budget) => swipeWindow(context(true), window, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 100 }, budget))).resolves.toBeUndefined();
    expect(calls).toEqual([undefined, true]);
    expect(touchesOf(sent).filter((event) => event.type === 'touchStart')).toHaveLength(1);
  });

  it('fails immediately when the renderer crashes during a swipe post-lift frame wait', async () => {
    let triggerCrash: () => void = () => undefined;
    const { window, crash } = windowOf({ stallFrame: true, onNextFrame: () => queueMicrotask(triggerCrash) });
    triggerCrash = crash;
    const started = performance.now();
    await expect(at(window, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 100 }, true, call(4_000))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it('stops sending queued moves of a touch drag once cancelled by abort', async () => {
    const { window, sent } = windowOf();
    const cancel = new AbortController();
    const dragging = at(window, { kind: 'swipeTo', target: { x: 100, y: 50 }, durationMs: 1_000 }, true, call(5_000, cancel.signal));
    setTimeout(() => cancel.abort(), 50);
    await expect(dragging).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const afterCancel = kinds(touchesOf(sent));
    const cancelIndex = afterCancel.indexOf('TouchEvent touchCancel');
    expect(cancelIndex).toBeGreaterThanOrEqual(1);
    expect(afterCancel.slice(cancelIndex + 1)).toEqual([]);
  });
});

describe('a mouse click', () => {
  it('succeeds at a click whose window closed under it when the browser reports the close only after a second', async () => {
    vi.useFakeTimers();
    try {
      let gone = false;
      const closing = windowOf({
        onOpenCheck: () => {
          if (gone) throw new Error('Target closed');
        },
        onSend: (event) => {
          if (event.type !== 'mousePressed') return;
          gone = true;
          setTimeout(() => closing.close(true), 1_200);
          throw new Error('Target closed');
        },
      });
      const clicked = expect(at(closing.window, { kind: 'tap' }, false)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_200);
      await clicked;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a frame of its still open window goes away', false],
    ['its renderer crashes', true],
  ])('fails at once, not at the end of its budget, a click whose send fails as %s', async (_name, crashes) => {
    vi.useFakeTimers();
    try {
      let crashed = false;
      const { window, crash } = windowOf({
        onOpenCheck: () => {
          if (crashed) throw new Error('Target crashed');
        },
        onSend: (event) => {
          if (event.type !== 'mousePressed') return;
          if (crashes) {
            crashed = true;
            crash();
          }
          throw new Error('Target closed');
        },
      });
      let failure: unknown;
      const clicked = at(window, { kind: 'tap' }, false, call(60_000)).catch((error: unknown) => {
        failure = error;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(failure).toBeDefined();
      await clicked;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a touchscreen in a frame of another site', () => {
  it('holds the frame until it reads as a touchscreen, then lets it run', async () => {
    const { sent, frameSent, receive } = frameHost(true);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', sessionId: 'P1', params: { waitForDebuggerOnStart: true } });
    receive(ATTACHED_FRAME);
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled']);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, result: {} });
    await expect.poll(frameSent).toEqual(['Target.setAutoAttach', 'Page.enable', 'Emulation.setTouchEmulationEnabled', 'Runtime.runIfWaitingForDebugger']);
  });

  it('lets a frame that closed run, and reports nothing', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32000, message: 'Target closed' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([]);
  });

  it('lets the frame run when it fails to read as a touchscreen, and reports the failure', async () => {
    const { sent, failures, frameSent, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, error: { code: -32601, message: 'Method not found' } });
    await expect.poll(frameSent).toContain('Runtime.runIfWaitingForDebugger');
    expect(failures).toEqual([expect.objectContaining({ message: 'Emulation.setTouchEmulationEnabled: Method not found' })]);
  });

  it('reports a live frame that fails to run once it reads as a touchscreen', async () => {
    const { sent, failures, receive } = frameHost(true);
    receive(ATTACHED_FRAME);
    const emulation = sent.find((command) => command.method === 'Emulation.setTouchEmulationEnabled');
    receive({ id: emulation?.id, result: {} });
    await expect.poll(() => sent.find((command) => command.method === 'Runtime.runIfWaitingForDebugger')).toBeDefined();
    const run = sent.find((command) => command.method === 'Runtime.runIfWaitingForDebugger');
    receive({ id: run?.id, error: { code: -32000, message: 'Internal error' } });
    await expect.poll(() => failures).toEqual([expect.objectContaining({ message: 'Runtime.runIfWaitingForDebugger: Internal error' })]);
  });

  it('reports a frame that fails to follow the frames of other sites inside it, and tags a page auto-attach failure as window scope', async () => {
    const { sent, failures, scopes, receive } = frameHost(true);
    const pageFollow = sent.find((command) => command.sessionId === 'P1' && command.method === 'Target.setAutoAttach');
    receive({ id: pageFollow?.id, sessionId: 'P1', error: { code: -32601, message: 'Method not found' } });
    await expect.poll(() => scopes).toEqual(['window']);
    receive(ATTACHED_FRAME);
    const follow = sent.find((command) => command.sessionId === 'F1' && command.method === 'Target.setAutoAttach');
    receive({ id: follow?.id, sessionId: 'F1', error: { code: -32601, message: 'Method not found' } });
    await expect.poll(() => failures).toHaveLength(2);
    expect(scopes).toEqual(['window', 'frame']);
  });

  it('holds no frame when the target emulates no touchscreen', () => {
    const { sent, frameSent, receive } = frameHost(false);
    expect(sent[0]).toMatchObject({ method: 'Target.setAutoAttach', params: { waitForDebuggerOnStart: false } });
    receive({ ...ATTACHED_FRAME, params: { ...ATTACHED_FRAME.params, waitingForDebugger: false } });
    expect(frameSent()).toEqual(['Target.setAutoAttach', 'Page.enable']);
  });
});
