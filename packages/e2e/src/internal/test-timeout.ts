import { currentAttempt, insideAttempt, isOutsideAttempt, type PublishedAttempt } from '../expect/attempt.ts';
import { readRunningCondition } from './condition.ts';
import type { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { leftRunning } from '@e2e-dev/core/lib/run/operation-scope';
import { markAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import type { PassOptions } from '@e2e-dev/core/lib/types';
import { CollectionError, TestError, type E2EError } from '@e2e-dev/core/lib/internal/errors';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { MAX_TIMER_MS } from '@e2e-dev/core/lib/internal/time';

type TimeoutApi = 'test.setTimeout()' | 'test.slow()';

export type TimeoutUpdate = (currentMs: number) => number;

export type TimeoutChange = 'set' | 'ended' | 'teardown';

export interface RunningSuiteHook {
  readonly name: string;
  readonly budget: AttemptBudget;
  readonly assertionTimeout: number;
  readonly toPass: Readonly<Required<PassOptions>>;
  readonly pollIntervals: readonly number[];
  readonly recordSecondaryError: (error: E2EError) => void;
  readonly setTimeout?: (update: TimeoutUpdate) => TimeoutChange;
}

const suiteHookSlot = realmSlot<RunningSuiteHook>('e2e.suiteHook.v1');

export function runningSuiteHook(): RunningSuiteHook | undefined {
  if (isOutsideAttempt()) return undefined;
  return suiteHookSlot.get(globalThis);
}

export function processSuiteHook(): RunningSuiteHook | undefined {
  return suiteHookSlot.get(globalThis);
}

export async function inSuiteHook<T>(hook: RunningSuiteHook, run: () => Promise<T>): Promise<T> {
  suiteHookSlot.set(globalThis, hook);
  try {
    return await insideAttempt(run);
  } finally {
    if (suiteHookSlot.get(globalThis) === hook) suiteHookSlot.delete(globalThis);
  }
}

type RunningCode = { readonly hook: RunningSuiteHook; readonly attempt?: undefined } | { readonly hook?: undefined; readonly attempt: PublishedAttempt };

function runningCode(outside: string, api: TimeoutApi): RunningCode {
  if (leftRunning()) throw endedError(api);
  const hook = runningSuiteHook();
  if (hook !== undefined) return { hook };
  const attempt = currentAttempt();
  if (attempt === undefined) throw new CollectionError(outside);
  return { attempt };
}

function changeTimeout(code: RunningCode, update: TimeoutUpdate, api: TimeoutApi): void {
  const set = code.hook === undefined ? code.attempt.setTimeout : code.hook.setTimeout;
  const change = set?.(update) ?? 'teardown';
  if (change === 'set') return;
  if (change === 'ended') throw endedError(api);
  const from = code.hook?.name ?? 'an afterEach hook or a fixture teardown';
  throw new TestError('INVALID_ARGUMENT', `${api} cannot change the timeout from ${from}: teardown runs on cleanupTimeout, not the test timeout`);
}

function endedError(api: TimeoutApi): TestError {
  const error = new TestError(
    'INVALID_ARGUMENT',
    `${api} cannot change the timeout from code left running after its test or hook ended: await the work the test or hook starts`,
  );
  markAbandonedRejection(error);
  return error;
}

export function setRunningTestTimeout(timeout: unknown): void {
  const code = runningCode(
    'test.setTimeout(timeout) must be called inside a test body or a beforeEach or beforeAll hook; to set a test\'s timeout ahead of time, pass { timeout } as the test or describe option',
    'test.setTimeout()',
  );
  if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new TestError('INVALID_ARGUMENT', `test.setTimeout() timeout must be a positive safe integer of milliseconds, got ${String(timeout)}`);
  }
  if (timeout > MAX_TIMER_MS) {
    throw new TestError('INVALID_ARGUMENT', `test.setTimeout() timeout must be at most ${MAX_TIMER_MS} milliseconds, got ${timeout}`);
  }
  changeTimeout(code, () => timeout, 'test.setTimeout()');
}

const SLOW_FACTOR = 3;

const slowedSlot = realmSlot<WeakSet<object>>('e2e.slowed.v1');

function slowed(): WeakSet<object> {
  let set = slowedSlot.get(globalThis);
  if (set === undefined) {
    set = new WeakSet();
    slowedSlot.set(globalThis, set);
  }
  return set;
}

export function slowRunningTest(condition: unknown): void {
  const code = runningCode(
    'test.slow() triples the running test\'s timeout and must be called inside a test body or a beforeEach or beforeAll hook; to give every test in a group more time, call test.slow() in a beforeEach hook, or pass { timeout } as the test or describe option',
    'test.slow()',
  );
  if (!readRunningCondition('test.slow()', condition)) return;
  const owner = code.hook ?? code.attempt;
  const done = slowed();
  if (done.has(owner)) {
    changeTimeout(code, (currentMs) => currentMs, 'test.slow()');
    return;
  }
  changeTimeout(code, (currentMs) => Math.min(currentMs * SLOW_FACTOR, MAX_TIMER_MS), 'test.slow()');
  done.add(owner);
}
