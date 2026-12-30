import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { ProtocolError } from '@e2e-dev/dom/cdp';
import { clockInstallLabel, clockTicks, clockTicksLabel, clockTime, clockTimeLabel, translateClockError } from '../../src/clock.ts';
import { pageCrashed, PageScriptError } from '../../src/chromium/errors.ts';
import { clockScript } from '../../src/chromium/page.ts';
import { clockControl } from '../../src/chromium/in-page/clock.ts';

describe('clock arguments', () => {
  it('reads ticks as milliseconds, or ss, mm:ss, hh:mm:ss with fields under 60', () => {
    expect(clockTicks('api', 0)).toBe(0);
    expect(clockTicks('api', 1.5)).toBe(1.5);
    expect(clockTicks('api', '5')).toBe(5_000);
    expect(clockTicks('api', '01:30')).toBe(90_000);
    expect(clockTicks('api', '02:00:01')).toBe(7_201_000);
    for (const refused of [-1, Number.NaN, Infinity, '', '1:30', '00:60', '60', '01:02:03:04', '1h', null, undefined]) {
      expect(() => clockTicks('api', refused)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('reads a time as epoch milliseconds, a string Date parses, or a valid Date', () => {
    const at = Date.parse('2024-02-02T08:00:00Z');
    expect(clockTime('api', at)).toBe(at);
    expect(clockTime('api', -1)).toBe(-1);
    expect(clockTime('api', '2024-02-02T08:00:00Z')).toBe(at);
    expect(clockTime('api', new Date(at))).toBe(at);
    for (const refused of ['', ' ', 'soon', new Date(Number.NaN), Number.NaN, Infinity, 1e16, {}, null]) {
      expect(() => clockTime('api', refused)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('labels a valid argument and leaves an invalid one blank instead of throwing', () => {
    expect(clockTimeLabel(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(clockTicksLabel(250)).toBe('250ms');
    expect(clockTicksLabel('01:30')).toBe('01:30');
    expect(clockInstallLabel({ time: '2024-02-02T08:00:00Z' })).toBe('2024-02-02T08:00:00.000Z');
    expect(clockInstallLabel(undefined)).toBe('');
    expect(clockTimeLabel(1e16)).toBe('');
    for (const raw of [new Date(Number.NaN), 'soon', -1, Symbol('x'), {}]) {
      expect(clockTimeLabel(raw)).toBe(typeof raw === 'number' ? '1969-12-31T23:59:59.999Z' : '');
      expect(clockTicksLabel(raw)).toBe('');
    }
  });
});

describe('clock errors', () => {
  it('blames a page timer only on a call that runs timers, and keeps the page\'s first line', () => {
    for (const thrown of ['Error: boom', 'Error: Session closed', 'Error: Target closed', 'Error: Cannot fast-forward to the past']) {
      const cause = new PageScriptError(`${thrown}\n    at ClockController._callFirstTimer`);
      expect(translateClockError(cause, 'context.clock.runFor', 'runFor')).toMatchObject({ code: 'EVALUATE_FAILED', message: `context.clock.runFor: a page timer threw: ${thrown}` });
    }
    expect(translateClockError(new PageScriptError('Error: something odd'), 'context.clock.install', 'install')).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('reads pauseAt before the current time as the test\'s argument', () => {
    expect(translateClockError(new PageScriptError('Error: Cannot fast-forward to the past'), 'context.clock.pauseAt', 'pauseAt'))
      .toMatchObject({ code: 'INVALID_ARGUMENT', message: "context.clock.pauseAt: the time is before the clock's current time" });
  });

  it('never blames the page for a closed or crashed tab', () => {
    expect(translateClockError(new ProtocolError('Runtime.callFunctionOn', 'Target closed'), 'context.clock.runFor', 'runFor')).toMatchObject({ code: 'INVALID_STATE' });
    expect(translateClockError(pageCrashed(false), 'context.clock.runFor', 'runFor')).toMatchObject({ code: 'ENGINE_FAILURE' });
  });
});

describe('clock replay script', () => {
  function replayInAdvancingClock(steps: readonly { readonly call: Parameters<typeof clockScript>[0][number]; readonly at: number }[], perfStep = 5): {
    readonly readNow: () => number;
    readonly runFor: (ms: number) => Promise<void>;
    readonly evaluate: (code: string) => unknown;
  } {
    let perfMs = 100;
    const context: Record<string, unknown> = {
      performance: Object.assign(new EventTarget(), {
        now() {
          perfMs += perfStep;
          return perfMs;
        },
      }),
      EventTarget,
      Event: class extends Event {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      MessageChannel: globalThis.MessageChannel,
    };
    context['window'] = context;
    vm.createContext(context);
    for (const step of steps) {
      vm.runInContext(clockScript([step.call], step.at), context);
    }
    return {
      readNow: () => vm.runInContext('Date.now()', context) as number,
      runFor: (ms: number) => vm.runInContext(`globalThis.__pwClock.controller.runFor(${ms})`, context) as Promise<void>,
      evaluate: (code: string) => vm.runInContext(code, context),
    };
  }

  it('keeps pauseAt paused at the exact target time even when performance.now() ticks between calls', async () => {
    const T0 = Date.parse('2024-02-02T08:00:00Z');
    const HOUR = 3_600_000;
    const { readNow, runFor } = replayInAdvancingClock([
      { call: { method: 'install', ms: T0 }, at: 1_000 },
      { call: { method: 'pauseAt', ms: T0 + HOUR }, at: 1_010 },
    ]);
    expect(readNow()).toBe(T0 + HOUR);
    expect(readNow()).toBe(T0 + HOUR);
    await runFor(500);
    expect(readNow()).toBe(T0 + HOUR + 500);
  });

  it('clears a prior fixed time when pauseAt pauses at a later time', async () => {
    const T0 = Date.parse('2024-02-02T08:00:00Z');
    const HOUR = 3_600_000;
    const { readNow, runFor } = replayInAdvancingClock([
      { call: { method: 'setFixedTime', ms: T0 }, at: 1_000 },
      { call: { method: 'pauseAt', ms: T0 + HOUR }, at: 1_010 },
    ]);
    expect(readNow()).toBe(T0 + HOUR);
    await runFor(250);
    expect(readNow()).toBe(T0 + HOUR + 250);
  });

  it('leaves a timeout past the 32-bit delay limit pending at tick zero and fires it 1 ms later, as Playwright does', async () => {
    const T0 = Date.parse('2024-02-02T08:00:00Z');
    const { evaluate, runFor } = replayInAdvancingClock([
      { call: { method: 'install', ms: T0 }, at: 1_000 },
      { call: { method: 'pauseAt', ms: T0 }, at: 1_010 },
    ]);
    evaluate(`globalThis.reminder = 'scheduled'; setTimeout(() => { reminder = 'due'; }, 50 * 86_400_000);`);
    await runFor(0);
    expect(evaluate('reminder')).toBe('scheduled');
    await runFor(1);
    expect(evaluate('reminder')).toBe('due');
  });

  it('fires a fractional interval tick whose summed delays land on the end of runFor, as Playwright does', async () => {
    const { evaluate, runFor } = replayInAdvancingClock([{ call: { method: 'pauseAt', ms: 0 }, at: 1_000 }], 0);
    evaluate('globalThis.firings = 0; globalThis.fine = setInterval(() => { firings += 1; }, 0.1);');
    await runFor(1);
    expect(evaluate('firings')).toBe(10);
    evaluate('clearInterval(fine); globalThis.frames = 0; setInterval(() => { frames += 1; }, 1000 / 60);');
    await runFor(250);
    expect(evaluate('frames')).toBe(15);
  });

  it('runs performance on with Date when a new document replays a clock that has been running', () => {
    const T0 = Date.parse('2024-02-02T08:00:00Z');
    const { evaluate } = replayInAdvancingClock([{ call: { method: 'install', ms: T0 }, at: Date.now() - 500 }]);
    const { wall, origin, monotonic } = JSON.parse(evaluate('JSON.stringify({ wall: Date.now(), origin: performance.timeOrigin, monotonic: performance.now() })') as string) as { wall: number; origin: number; monotonic: number };
    expect(origin).toBe(T0);
    expect(monotonic).toBeGreaterThanOrEqual(500);
    expect(Math.abs(wall - (origin + monotonic))).toBeLessThan(100);
  });

  it('keeps the delay of a timer an init script set between two replayed clock calls', async () => {
    const T0 = Date.parse('2024-02-02T08:00:00Z');
    const installedAt = Date.now() - 60_000;
    const { evaluate, runFor } = replayInAdvancingClock([{ call: { method: 'install', ms: T0 }, at: installedAt }]);
    evaluate(`globalThis.reminder = 'scheduled'; setTimeout(() => { reminder = 'due'; }, 10_000);`);
    evaluate(clockScript([{ method: 'pauseAt', ms: T0 + 5_000 }], installedAt + 5_000));
    await runFor(10_000);
    expect(evaluate('reminder')).toBe('due');
  });
});

describe('running clock', () => {
  it('fires every page timer due at one native alarm before the next, and leaves later ones to a fresh alarm', async () => {
    let real = 0;
    let lastAlarm = 0;
    const alarms = new Map<number, () => void>();
    const context: Record<string, unknown> = {
      performance: { now: () => real },
      setTimeout: (alarm: () => void) => {
        alarms.set(++lastAlarm, alarm);
        return lastAlarm;
      },
      clearTimeout: (id: number) => alarms.delete(id),
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
      MessageChannel: globalThis.MessageChannel,
    };
    context['window'] = context;
    vm.createContext(context);
    vm.runInContext(`(${clockControl.toString()})();`, context);
    vm.runInContext(`
      globalThis.rows = 0;
      globalThis.polls = 0;
      globalThis.indicator = 'loading';
      for (let i = 0; i < 250; i++) setTimeout(() => { rows += 1; }, 50);
      setTimeout(function poll() { polls += 1; setTimeout(poll, 0); }, 50);
      setTimeout(() => { indicator = 'shown'; }, 100);
    `, context);
    const ring = (at: number): void => {
      expect(alarms.size).toBe(1);
      const [[id, alarm]] = [...alarms] as [[number, () => void]];
      alarms.delete(id);
      real = at;
      alarm();
    };
    ring(50);
    await vi.waitFor(() => expect(alarms.size).toBe(1));
    expect(context['rows']).toBe(250);
    expect(context['polls']).toBe(1);
    expect(context['indicator']).toBe('loading');
    ring(100);
    await vi.waitFor(() => expect(context['indicator']).toBe('shown'));
    expect(context['polls']).toBe(2);
  });

  it('answers a frame request with one timer after the page replaced preventDefault, and leaves none once the request is cancelled', async () => {
    const performance = Object.assign(new EventTarget(), { now: () => 0 });
    const PageEvent = class extends Event {};
    Object.defineProperty(PageEvent.prototype, 'preventDefault', { value: Event.prototype.preventDefault, writable: true });
    const context: Record<string, unknown> = { performance, EventTarget, Event: PageEvent, MessageChannel, setTimeout, clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined };
    context['window'] = context;
    vm.createContext(context);
    vm.runInContext(`(${clockControl.toString()})(undefined, 'frames');`, context);
    const timers = (): unknown => vm.runInContext('__pwClock.controller.countTimers()', context);
    const request = (): boolean => performance.dispatchEvent(new PageEvent('frames:frame', { cancelable: true }));
    vm.runInContext('Event.prototype.preventDefault = () => {}; performance.addEventListener = () => {};', context);
    expect([request(), request(), timers()]).toEqual([false, false, 1]);
    performance.dispatchEvent(new Event('frames:cancel'));
    expect(timers()).toBe(0);
    const framed = new Promise((resolve) => EventTarget.prototype.addEventListener.call(performance, 'frames:framed', resolve, { once: true }));
    expect(request()).toBe(false);
    await vm.runInContext('__pwClock.controller.runFor(16)', context);
    await framed;
    expect(timers()).toBe(0);
  });

  it('answers a frame request when a library had replaced Event, with its own preventDefault, before the clock was installed', async () => {
    const performance = Object.assign(new EventTarget(), { now: () => 0 });
    const context: Record<string, unknown> = { performance, EventTarget, MessageChannel, setTimeout, clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined };
    context['window'] = context;
    vm.createContext(context);
    vm.runInContext('window.Event = function () {}; Event.prototype.preventDefault = function () { this.event.preventDefault(); };', context);
    vm.runInContext(`(${clockControl.toString()})(undefined, 'frames');`, context);
    const framed = new Promise((resolve) => performance.addEventListener('frames:framed', resolve, { once: true }));
    expect(performance.dispatchEvent(new Event('frames:frame', { cancelable: true }))).toBe(false);
    await vm.runInContext('__pwClock.controller.runFor(16)', context);
    await framed;
  });

  it.each([
    ['replaced performance with a plain object', 'globalThis.performance = { now: () => 0 };'],
    ['deleted EventTarget', 'delete globalThis.EventTarget;'],
  ])('installs at the asked time after the page %s', (_, pageScript) => {
    const context: Record<string, unknown> = { performance: Object.assign(new EventTarget(), { now: () => 0 }), EventTarget, Event, MessageChannel, setTimeout, clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined };
    context['window'] = context;
    vm.createContext(context);
    vm.runInContext(pageScript, context);
    vm.runInContext(`(${clockControl.toString()})({ method: 'install', ms: 1_000 }, 'frames');`, context);
    expect(vm.runInContext('Date.now()', context)).toBe(1_000);
  });

  it('keeps time and timers past page wrappers of performance.now and mark, and on the document a popup loads into the window of its first blank document', async () => {
    let real = 1_100;
    class PagePerformance extends EventTarget {
      readonly #origin: number;
      constructor(origin: number) {
        super();
        this.#origin = origin;
      }
      get timeOrigin(): number {
        return this.#origin;
      }
      now(): number {
        return real - this.#origin;
      }
      mark(name: string, options?: PerformanceMarkOptions): { name: string; startTime: number | undefined } {
        return { name, startTime: options?.startTime };
      }
    }
    let page = new PagePerformance(1_000);
    const channels: MessageChannel[] = [];
    const context: Record<string, unknown> = {
      document: {},
      get performance() {
        return page;
      },
      EventTarget,
      Event,
      MessageChannel: class extends MessageChannel {
        constructor() {
          super();
          channels.push(this);
        }
      },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => undefined,
    };
    context['window'] = context;
    vm.createContext(context);
    vm.runInContext(`
      const nativeNow = performance.now.bind(performance);
      performance.now = () => nativeNow();
      performance.mark = function (...args) { return Object.getPrototypeOf(performance).mark.apply(this, args); };
    `, context);
    vm.runInContext(`(${clockControl.toString()})({ method: 'install', ms: 5_000 });`, context);
    real = 1_150;
    const read = (): unknown => vm.runInContext('[Date.now(), performance.now()]', context);
    expect(read()).toEqual([5_050, 50]);
    expect(vm.runInContext(`performance.mark('opened').startTime`, context)).toBe(50);
    context['document'] = {};
    page = new PagePerformance(1_040);
    channels[0]!.port1.close();
    real = 1_200;
    expect(read()).toEqual([5_100, 100]);
    vm.runInContext(`globalThis.reminder = 'scheduled'; setTimeout(() => { reminder = 'due'; }, 1_000);`, context);
    await vm.runInContext('__pwClock.controller.runFor(2_000)', context);
    expect([vm.runInContext('reminder', context), read()]).toEqual(['due', [7_100, 2_100]]);
  });
});
