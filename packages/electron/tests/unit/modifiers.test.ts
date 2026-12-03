import { describe, expect, it } from 'vitest';
import { Deadline, type OperationContext } from '@e2e-dev/core/engine';
import { performAtPoint, withModifiers, type ActionContext } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import type { Session } from '../../src/cdp/connection.ts';
import { HeldInput, Keyboard } from '../../src/cdp/input.ts';
import { PageTarget } from '../../src/page.ts';
import type { AppWindow } from '../../src/windows.ts';

/** A window whose page answers each key event when the test lets it. */
function slowWindow(): { readonly window: AppWindow; readonly events: string[]; answer(): void } {
  const events: string[] = [];
  const waiting: (() => void)[] = [];
  const session = {
    send: (_method: string, params: { readonly type: string; readonly key: string }) => {
      events.push(`${params.type} ${params.key}`);
      return new Promise<object>((resolve) => void waiting.push(() => resolve({})));
    },
  } as unknown as Session;
  const window = { page: { keyboard: new Keyboard({ session }, new HeldInput()) } } as unknown as AppWindow;
  return { window, events, answer: () => waiting.shift()?.() };
}

function operation(signal: AbortSignal): OperationContext {
  return { signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
}

describe('withModifiers', () => {
  it('holds the modifiers around the input and releases them in reverse', async () => {
    const { window, events, answer } = slowWindow();
    const answering = setInterval(answer, 1);
    await withModifiers(new Budget(operation(new AbortController().signal), 'press'), window, ['Control', 'Shift'], () => window.page.keyboard.press('Enter'));
    clearInterval(answering);
    expect(events).toEqual(['rawKeyDown Control', 'rawKeyDown Shift', 'rawKeyDown Enter', 'keyUp Enter', 'keyUp Shift', 'keyUp Control']);
  });

  it('leaves a modifier the test already holds held, and releases only its own', async () => {
    const { window, events, answer } = slowWindow();
    const answering = setInterval(answer, 1);
    await window.page.keyboard.down('Shift');
    await withModifiers(new Budget(operation(new AbortController().signal), 'press'), window, ['Shift', 'Control'], () => window.page.keyboard.press('Enter'));
    expect(window.page.keyboard.holds('Shift')).toBe(true);
    await window.page.keyboard.up('Shift');
    clearInterval(answering);
    expect(events).toEqual(['rawKeyDown Shift', 'rawKeyDown Control', 'rawKeyDown Enter', 'keyUp Enter', 'keyUp Control', 'keyUp Shift']);
  });

  it('sends no key after a modifier the app took too long to answer, and releases the modifier', async () => {
    const { window, events, answer } = slowWindow();
    const cancel = new AbortController();
    const pressed = withModifiers(new Budget(operation(cancel.signal), 'press'), window, ['Meta'], () => window.page.keyboard.press('Enter')).then(() => undefined, (error: unknown) => error);
    // The caller stops waiting while the modifier is unanswered; its answer arrives afterwards.
    cancel.abort();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 5));
    answer();
    expect(await pressed).toMatchObject({ code: 'CANCELLED' });
    expect(events).toEqual(['rawKeyDown Meta', 'keyUp Meta']);
  });

  it('starts the next gesture only once a cancelled one has released its modifier', async () => {
    const events: string[] = [];
    const waiting: (() => void)[] = [];
    const session = {
      send: (_method: string, params: { readonly type: string; readonly key?: string; readonly modifiers: number }) => {
        events.push(`${params.type} ${params.key ?? ''} ${params.modifiers}`);
        return new Promise<object>((resolve) => void waiting.push(() => resolve({})));
      },
    } as unknown as Session;
    const page = new PageTarget('target', session, 'about:blank');
    const window = { page } as unknown as AppWindow;
    const cancel = new AbortController();
    const chord = page.exclusive(() => withModifiers(new Budget(operation(cancel.signal), 'press'), window, ['Meta'], () => page.keyboard.press('Enter')), new Deadline(50)).catch(() => undefined);
    // The modifier is out, unanswered, when the caller stops waiting.
    await new Promise((resolve) => setTimeout(resolve, 1));
    cancel.abort();
    const tap = page.exclusive(() => page.mouse.move(1, 1), new Deadline(50));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(['rawKeyDown Meta 4']);
    const answering = setInterval(() => waiting.shift()?.(), 1);
    await Promise.all([chord, tap]);
    clearInterval(answering);
    expect(events).toEqual(['rawKeyDown Meta 4', 'keyUp Meta 0', 'mouseMoved  0']);
  });

  it('lets the next gesture through, with nothing held, once the renderer that owed an answer crashed', async () => {
    const events: string[] = [];
    const waiting: (() => void)[] = [];
    const session = {
      send: (_method: string, params: { readonly type: string; readonly modifiers: number }) => {
        events.push(`${params.type} ${params.modifiers}`);
        return new Promise<object>((resolve) => void waiting.push(() => resolve({})));
      },
    } as unknown as Session;
    const page = new PageTarget('target', session, 'about:blank');
    // Never answered: the renderer is gone.
    void page.exclusive(() => page.keyboard.down('Meta'), new Deadline(50));
    await new Promise((resolve) => setTimeout(resolve, 1));
    page.crashed();
    const moved = page.exclusive(() => page.mouse.move(1, 1), new Deadline(50));
    await new Promise((resolve) => setTimeout(resolve, 1));
    waiting.at(-1)?.();
    await moved;
    expect(events).toEqual(['rawKeyDown 4', 'mouseMoved 0']);
    expect(page.generation).toBe(1);
  });

  it('gives up its turn a moment after its operation ended, when the page never answers it', async () => {
    const session = { send: () => new Promise<object>(() => undefined) } as unknown as Session;
    const page = new PageTarget('target', session, 'about:blank');
    void page.exclusive(() => page.keyboard.down('Shift'), new Deadline(1));
    let ran = false;
    const next = page.exclusive(() => {
      ran = true;
      return Promise.resolve();
    }, new Deadline(5000));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ran).toBe(false);
    await next;
    expect(ran).toBe(true);
  }, 5000);

  it('lets no gesture past one still holding input, however soon a gesture queued behind it gives up', async () => {
    const session = { send: () => new Promise<object>(() => undefined) } as unknown as Session;
    const page = new PageTarget('target', session, 'about:blank');
    let release: () => void = () => undefined;
    const order: string[] = [];
    const holding = page.exclusive(() => new Promise<void>((resolve) => void (release = resolve)).then(() => void order.push('first')), new Deadline(5000));
    const impatient = page.exclusive(() => Promise.resolve(void order.push('second')), new Deadline(1));
    const third = page.exclusive(() => Promise.resolve(void order.push('third')), new Deadline(5000));
    // Long past the second gesture's own deadline and grace: the first still holds its turn.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(order).toEqual([]);
    release();
    await Promise.all([holding, impatient, third]);
    expect(order).toEqual(['first', 'second', 'third']);
  }, 5000);
});

describe('withModifiers across windows', () => {
  it('preserves a modifier across windows and through mid-chord closes while isolating overlapping and hung gestures', async () => {
    const events: string[] = [];
    let hangTwo = false;
    const waitingOne: (() => void)[] = [];
    const waitingTwo: (() => void)[] = [];
    let gateTwo = false;
    const session = (label: 'one' | 'two', gated = false): Session =>
      ({
        send: (_method: string, params: { readonly type: string; readonly key?: string; readonly text?: string; readonly modifiers: number; readonly buttons?: number }) => {
          events.push(`${label}:${params.type}:${params.key ?? ''}:${params.text ?? ''}:${params.modifiers}:${params.buttons ?? '-'}`);
          if (label === 'two' && hangTwo) return new Promise<object>(() => undefined);
          if (label === 'two' && gateTwo) return new Promise<object>((resolve) => void waitingTwo.push(() => resolve({})));
          if (gated) return new Promise<object>((resolve) => void waitingOne.push(() => resolve({})));
          return Promise.resolve({});
        },
      }) as unknown as Session;
    const one = new PageTarget('one', session('one', true), 'file:///one.html');
    const two = new PageTarget('two', session('two'), 'file:///two.html', one);
    const winOne = { page: one } as unknown as AppWindow;
    const winTwo = { page: two } as unknown as AppWindow;

    // A Shift held on `one` is already held for a chord on `two`, which keeps it held afterwards.
    const flushOne = setInterval(() => waitingOne.shift()?.(), 1);
    await one.keyboard.down('Shift');
    await withModifiers(new Budget(operation(new AbortController().signal), 'press'), winTwo, ['Shift', 'Control'], () => two.keyboard.press('Enter'));
    expect(two.keyboard.holds('Shift')).toBe(true);
    await two.keyboard.up('Shift');
    clearInterval(flushOne);

    // If `third` holds Shift and closes while `two` is mid-chord on Shift+Control+ArrowLeft, `two` still sends Shift+Control.
    const third = new PageTarget('three', session('two'), 'file:///three.html', one);
    await third.keyboard.down('Shift');
    events.length = 0;
    gateTwo = true;
    const midCloseChord = withModifiers(new Budget(operation(new AbortController().signal), 'press'), winTwo, ['Shift', 'Control'], () => two.keyboard.press('ArrowLeft'));
    await new Promise((resolve) => setTimeout(resolve, 2));
    // `two` pinned Shift and is awaiting Control keyDown when `third` closes.
    third.emit('close');
    gateTwo = false;
    while (waitingTwo.length > 0) waitingTwo.shift()?.();
    await midCloseChord;
    expect(events).toContain('two:rawKeyDown:ArrowLeft::10:-');
    await two.mouse.move(1, 1);
    expect(events.at(-1)).toBe('two:mouseMoved:::0:0');

    // Overlapping Shift chords on `one` and `two` do not release each other's Shift.
    events.length = 0;
    const chordOne = withModifiers(new Budget(operation(new AbortController().signal), 'press'), winOne, ['Shift'], () => one.keyboard.press('ArrowLeft'));
    await new Promise((resolve) => setTimeout(resolve, 2));
    let releaseTwoBody: () => void = () => undefined;
    const chordTwo = withModifiers(new Budget(operation(new AbortController().signal), 'press'), winTwo, ['Shift'], async () => {
      await new Promise<void>((resolve) => void (releaseTwoBody = resolve));
      await two.keyboard.press('ArrowLeft');
    });
    while (waitingOne.length > 0) {
      waitingOne.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await chordOne;
    releaseTwoBody();
    await chordTwo;
    expect(events).toContain('two:rawKeyDown:ArrowLeft::8:-');

    // Overlapping Shift chords on `one` and `two` while `holder` holds Shift pin it and leave the hold in place.
    const holder = new PageTarget('holder', session('two'), 'file:///holder.html', one);
    await holder.keyboard.down('Shift');
    events.length = 0;
    const pinnedOne = withModifiers(new Budget(operation(new AbortController().signal), 'press'), winOne, ['Shift'], () => one.keyboard.press('ArrowRight'));
    await new Promise((resolve) => setTimeout(resolve, 2));
    let releasePinnedTwo: () => void = () => undefined;
    const pinnedTwo = withModifiers(new Budget(operation(new AbortController().signal), 'press'), winTwo, ['Shift'], async () => {
      await new Promise<void>((resolve) => void (releasePinnedTwo = resolve));
      await two.keyboard.press('ArrowRight');
    });
    while (waitingOne.length > 0) {
      waitingOne.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await pinnedOne;
    releasePinnedTwo();
    await pinnedTwo;
    expect(events).toContain('one:rawKeyDown:ArrowRight::8:-');
    expect(events).toContain('two:rawKeyDown:ArrowRight::8:-');
    expect(events.filter((event) => event.includes(':keyUp:Shift:'))).toEqual([]);
    expect(holder.keyboard.holds('Shift')).toBe(true);
    await holder.keyboard.up('Shift');

    // Hung chords, key presses, long presses, and drags on `two` never leak modifiers or buttons into `one`.
    events.length = 0;
    const actionCtx = {} as unknown as ActionContext;
    const pressTarget = new PageTarget('press', session('two'), 'file:///press.html', one);
    // Let move() answer on drag and longPress, then hang on mousePressed.
    let hangOnPress = false;
    const hangOnMouseDown = (): Session =>
      ({
        send: (_method: string, params: { readonly type: string }) => {
          if (hangOnPress && params.type === 'mousePressed') return new Promise<object>(() => undefined);
          return Promise.resolve({});
        },
      }) as unknown as Session;
    const dragPage = new PageTarget('drag2', hangOnMouseDown(), 'file:///drag2.html', one);
    const longPage = new PageTarget('long2', hangOnMouseDown(), 'file:///long2.html', one);
    hangTwo = true;
    hangOnPress = true;
    const cancel = new AbortController();
    void withModifiers(new Budget(operation(cancel.signal), 'press'), winTwo, ['Control'], () => two.keyboard.press('A')).catch(() => undefined);
    void pressTarget.keyboard.press('Shift').catch(() => undefined);
    void performAtPoint(actionCtx, { page: longPage } as unknown as AppWindow, { x: 5, y: 5 }, { kind: 'longPress', durationMs: 200 }, new Budget(operation(cancel.signal), 'longPress')).catch(() => undefined);
    void performAtPoint(actionCtx, { page: dragPage } as unknown as AppWindow, { x: 5, y: 5 }, { kind: 'dragTo', target: { x: 15, y: 15 } }, new Budget(operation(cancel.signal), 'dragTo')).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    cancel.abort();

    const flushAgain = setInterval(() => waitingOne.shift()?.(), 1);
    await one.keyboard.press('x');
    await one.mouse.move(5, 5);
    clearInterval(flushAgain);
    expect(events).toContain('one:keyDown:x:x:0:-');
    expect(events).toContain('one:mouseMoved:::0:0');
  });
});
