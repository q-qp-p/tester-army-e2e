import { types } from 'node:util';
import { TestError } from '@e2e-dev/core/engine';
import { PageScriptError, translateCdpError } from './chromium/errors.ts';
import { describe } from './support.ts';

/** A point in time: epoch milliseconds, a string `Date` parses, or a `Date`. */
export type ClockTime = number | string | Date;

/** A span of time: milliseconds, or a `'ss'`, `'mm:ss'`, or `'hh:mm:ss'` string. */
export type ClockTicks = number | string;

/**
 * Controls time in the pages of the attempt: `Date`, `performance`, timers, `requestAnimationFrame`, and
 * `requestIdleCallback` in every tab and frame, the ones the app opens
 * included, from the call on. A navigation keeps the clock; nothing outside
 * the page (the test's own timeouts, the harness's waits) follows it.
 */
export interface BrowserClock {
  /**
   * Replaces the page's time functions with fake ones that start at `time`
   * (default: now) and run on in real time until `pauseAt` or
   * `setFixedTime`. Every other method installs the clock first if needed,
   * starting at the Unix epoch.
   */
  install(options?: { time?: ClockTime }): Promise<void>;
  /** Jumps the clock ahead by `ticks`, firing each due timer at most once, as when a laptop wakes. */
  fastForward(ticks: ClockTicks): Promise<void>;
  /** Advances the clock by `ticks`, firing every timer due on the way. */
  runFor(ticks: ClockTicks): Promise<void>;
  /** Fast-forwards to `time` and pauses there: timers fire only through `runFor` and `fastForward`. */
  pauseAt(time: ClockTime): Promise<void>;
  /** Lets a paused clock run on in real time. */
  resume(): Promise<void>;
  /** Makes `Date.now()` and `new Date()` return `time` from now on, while timers keep running. */
  setFixedTime(time: ClockTime): Promise<void>;
  /** Sets the wall time to `time` without firing a timer, as when the system clock changes. */
  setSystemTime(time: ClockTime): Promise<void>;
}

export type ClockCall =
  | { readonly method: 'install' | 'pauseAt' | 'setFixedTime' | 'setSystemTime' | 'fastForward' | 'runFor'; readonly ms: number }
  | { readonly method: 'resume' };

export function clockModel(): { apply(call: ClockCall): void; now(): number | undefined } {
  let origin: number | undefined;
  let ticks = 0;
  let fixed: number | undefined;
  return {
    apply(call) {
      if (call.method === 'install' || call.method === 'setSystemTime' || call.method === 'pauseAt') {
        origin = call.ms;
        ticks = 0;
        fixed = undefined;
      } else if (call.method === 'setFixedTime') {
        origin ??= 0;
        fixed = call.ms;
      } else if (call.method !== 'resume') {
        origin ??= 0;
        ticks = Math.ceil(ticks + (call.method === 'fastForward' ? Math.trunc(call.ms) : call.ms));
      }
    },
    now: () => origin === undefined ? undefined : fixed ?? origin + ticks,
  };
}

export function pausedInThePast(label: string, cause?: unknown): TestError {
  return new TestError('INVALID_ARGUMENT', `${label}: the time is before the clock's current time`, cause === undefined ? undefined : { cause });
}

export function clockTime(api: string, time: unknown): number {
  const ms = timeValue(time);
  if (ms === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes epoch milliseconds, a date string, or a valid Date, got ${describe(time)}`);
  }
  return ms;
}

export function clockTicks(api: string, ticks: unknown): number {
  const ms = ticksValue(ticks);
  if (ms === undefined) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes milliseconds of zero or more, or 'ss', 'mm:ss', or 'hh:mm:ss', got ${describe(ticks)}`);
  }
  return ms;
}

function timeValue(time: unknown): number | undefined {
  if (typeof time === 'number') return Number.isFinite(new Date(time).getTime()) ? time : undefined;
  if (typeof time === 'string' && time.trim() === '') return undefined;
  if (typeof time !== 'string' && !types.isDate(time)) return undefined;
  const parsed = typeof time === 'string' ? Date.parse(time) : time.getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

const TICKS_PATTERN = /^(\d\d:){0,2}\d\d?$/;

function ticksValue(ticks: unknown): number | undefined {
  if (typeof ticks === 'number') return Number.isFinite(ticks) && ticks >= 0 ? ticks : undefined;
  if (typeof ticks !== 'string' || !TICKS_PATTERN.test(ticks)) return undefined;
  const fields = ticks.split(':').map(Number);
  if (fields.some((field) => field >= 60)) return undefined;
  return fields.reduce((seconds, field) => seconds * 60 + field, 0) * 1000;
}

export function clockTimeLabel(time: unknown): string {
  const ms = timeValue(time);
  return ms === undefined ? '' : new Date(ms).toISOString();
}

export function clockTicksLabel(ticks: unknown): string {
  if (ticksValue(ticks) === undefined) return '';
  return typeof ticks === 'number' ? `${ticks}ms` : String(ticks);
}

export function clockInstallLabel(options: unknown): string {
  if (typeof options !== 'object' || options === null) return '';
  return clockTimeLabel(Reflect.get(options, 'time'));
}

const RUNS_TIMERS: ReadonlySet<ClockCall['method']> = new Set(['runFor', 'fastForward', 'pauseAt']);

export function translateClockError(cause: unknown, label: string, method: ClockCall['method']): Error {
  if (!(cause instanceof PageScriptError) || !RUNS_TIMERS.has(method)) return translateCdpError(cause, label);
  const first = cause.message.split('\n', 1)[0]!;
  if (method === 'pauseAt' && first === 'Error: Cannot fast-forward to the past') return pausedInThePast(label, cause);
  return new TestError('EVALUATE_FAILED', `${label}: a page timer threw: ${first}`, { cause });
}
