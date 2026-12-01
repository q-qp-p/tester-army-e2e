/** Deadline and cancellation helpers. */

import { asEngineError, E2EError, isE2EError, TestError } from './errors.ts';

export class Deadline {
  readonly endsAt: number;

  constructor(timeoutMs: number, now: number = Date.now()) {
    this.endsAt = now + timeoutMs;
  }

  /** Remaining budget in ms, never negative. */
  remaining(now: number = Date.now()): number {
    return Math.max(0, this.endsAt - now);
  }

  expired(now: number = Date.now()): boolean {
    return now >= this.endsAt;
  }

  /** Returns a deadline capped by another deadline. */
  static min(a: Deadline, b: Deadline): Deadline {
    return a.endsAt <= b.endsAt ? a : b;
  }
}

/**
 * One step's deadline: its own timeout from `now`, ending no later than
 * `cap`. It keeps the clock read it counts from, so a wait that reports how
 * long it ran measures from where its deadline does. A second read beside
 * the deadline can land a millisecond later, and a wait that ran its whole
 * timeout then reports less than it.
 */
export class StepDeadline extends Deadline {
  readonly startedAt: number;

  constructor(timeoutMs: number, cap: Deadline, now: number = Date.now()) {
    super(Math.min(timeoutMs, cap.endsAt - now), now);
    this.startedAt = now;
  }

  /** Time since the step's timeout started, in ms. */
  elapsed(now: number = Date.now()): number {
    return now - this.startedAt;
  }
}

/**
 * Refuses a per-call step timeout that is not a finite number of
 * milliseconds, 0 or more. 0 means no step deadline: the step waits until
 * the running phase's deadline (the test timeout in the body).
 */
export function checkStepTimeout(timeout: unknown, api: string): asserts timeout is number | undefined {
  if (timeout === undefined || (typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0)) return;
  throw new TestError('INVALID_ARGUMENT', `${api} timeout must be a finite number of milliseconds, 0 or more; got ${String(timeout)}`);
}

/**
 * The budget of a call's own `timeout` option, checked by `checkStepTimeout`.
 * 0 becomes an infinite budget, so `context.operation` caps it by the running
 * phase's deadline alone; undefined stays undefined for the default.
 */
export function stepTimeout(timeout: unknown, api: string): number | undefined {
  checkStepTimeout(timeout, api);
  return timeout === 0 ? Number.POSITIVE_INFINITY : timeout;
}

/**
 * The error an aborted signal stands for: the classified error it was aborted
 * with, when its owner gave one (a session deadline aborts with its timeout),
 * else what the caller builds. An owner's bare `abort()` is a cancellation.
 */
export function abortError(signal: AbortSignal, fallback: () => Error): Error {
  return isE2EError(signal.reason) ? signal.reason : fallback();
}

/** The error a bare cancellation stands for, over what it cut short when that is known. */
export function cancelledError(cause?: unknown): E2EError {
  return new E2EError('infrastructure', 'CANCELLED', 'operation cancelled', cause === undefined ? {} : { cause });
}

/** Sleeps for ms, rejecting early if the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal, cancelledError));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal === undefined ? cancelledError() : abortError(signal, cancelledError));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Longest delay `setTimeout` honors; a longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A budget as a message names it, exactly, in the largest unit that divides it: `5m`, `30s`, `1500ms`. */
export function budgetText(ms: number): string {
  if (ms > 0 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms > 0 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

/** Canonical polling cadence for locator and assertion loops, and the longest pause between two reads of a wait. */
export const POLL_INTERVAL_MS = 100;

/**
 * When a wait reads again after its first read, in ms from its start, before
 * it settles on every `POLL_INTERVAL_MS`. Most waits end within a frame or
 * two of their first miss (a render, a state update, a request settling), so
 * these come sooner.
 */
const EARLY_READS_MS: readonly number[] = [20, 50];

/** The least pause between two reads of one wait. */
const MIN_POLL_GAP_MS = 10;

/**
 * The pause before a wait's next read, `elapsedMs` after the wait started:
 * until the next time on the wait's timeline (20 ms, 50 ms, then every
 * multiple of `POLL_INTERVAL_MS`) at least `MIN_POLL_GAP_MS` away, and never
 * longer than `POLL_INTERVAL_MS`. The timeline holds every multiple of the
 * interval, so a state that arrives late is seen no later than a wait reading
 * every `POLL_INTERVAL_MS` would see it; an engine whose reads outlast the
 * early times reads as one did.
 */
export function pollDelay(elapsedMs: number): number {
  const earliest = elapsedMs + MIN_POLL_GAP_MS;
  const next = EARLY_READS_MS.find((at) => at >= earliest) ?? Math.ceil(earliest / POLL_INTERVAL_MS) * POLL_INTERVAL_MS;
  return Math.min(next - elapsedMs, POLL_INTERVAL_MS);
}

/**
 * The reads of one wait. Each engine read runs until the wait's deadline
 * plus the longest read the wait has finished, capped by `cap` (the running
 * phase's deadline), so a slow last read still finishes. Reads past the
 * deadline share that extra time instead of each getting it again. Without
 * a cap, reads end at the deadline.
 */
export class ReadWindow {
  readonly deadline: Deadline;
  private readonly cap: Deadline;
  private slowestMs = 0;
  private lastStartedWithMs = Number.POSITIVE_INFINITY;

  constructor(deadline: Deadline, cap: Deadline = deadline) {
    this.deadline = deadline;
    this.cap = cap;
  }

  /** The budget for an engine read starting now, never under 1 ms. */
  timeoutMs(): number {
    const now = Date.now();
    return Math.max(1, Math.min(this.cap.remaining(now), this.deadline.endsAt + this.slowestMs - now));
  }

  /** Marks a read starting now: the one `cutOff` judges until the next starts. */
  starting(now: number = Date.now()): void {
    this.lastStartedWithMs = this.deadline.remaining(now);
  }

  /** Runs one engine read on `timeoutMs()`, timing it when it answers. */
  async read<T>(call: (timeoutMs: number) => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    this.starting(startedAt);
    const value = await call(this.timeoutMs());
    this.slowestMs = Math.max(this.slowestMs, Date.now() - startedAt);
    return value;
  }

  /**
   * Whether `cause` is a read the deadline cut off: an operation timeout of
   * this window's latest read when it started with less than one poll tick,
   * or the longest read this wait finished, of the deadline left, so it timed out because the wait
   * did, not because the app stopped answering. A read that started with
   * more and still timed out hung, and its timeout is the failure. Reads the
   * engine error a locator failure wraps as well as a bare one.
   */
  cutOff(cause: unknown): boolean {
    return this.lastStartedWithMs < Math.max(POLL_INTERVAL_MS, this.slowestMs) && isOperationTimeout(cause);
  }
}

/** Whether `cause` is the engine's `OPERATION_TIMEOUT`, bare or wrapped by the locator failure it was translated into. */
export function isOperationTimeout(cause: unknown): boolean {
  const engineError = asEngineError(cause) ?? asEngineError(cause instanceof Error ? cause.cause : undefined);
  return engineError?.code === 'OPERATION_TIMEOUT';
}

export interface PollConditionOptions {
  readonly deadline: Deadline;
  readonly signal: AbortSignal;
  readonly negated: boolean;
  /**
   * Evaluates the positive condition once, every read bounded by
   * `deadline`: a read on a longer budget outlasts the poll. Returns
   * undefined when the condition cannot be evaluated yet: the poll keeps
   * waiting, negated or not.
   */
  evaluate(): Promise<boolean | undefined>;
  /** Builds the poll's failure; `cause` is the read the deadline cut off, when one did. */
  onTimeout(cause?: unknown): Error | Promise<Error>;
}

/** `pollCondition` options whose reads run in a `ReadWindow` over the deadline. */
export interface PollReadsOptions extends Omit<PollConditionOptions, 'evaluate'> {
  readonly reads: ReadWindow;
  /** Evaluates the positive condition once, every read run through `reads`. */
  evaluate(reads: ReadWindow): Promise<boolean | undefined>;
}

/**
 * Polls a condition until a read sees it hold (or, when negated, until a read
 * sees it not hold), throwing the caller's error at the deadline. No sleep
 * runs past the deadline, so the last read starts at it and never sees a
 * state that arrived later.
 *
 * A read the deadline cut off (an `OPERATION_TIMEOUT` on a read that started
 * with under one poll tick left) after an earlier one completed saw nothing:
 * the poll ends there with the caller's error.
 */
export function pollCondition(options: PollConditionOptions): Promise<void> {
  return pollReads({ ...options, reads: new ReadWindow(options.deadline) });
}

/**
 * `pollCondition` with its reads run through `options.reads`: a window with a
 * cap lets the last read run past the deadline by the longest read the poll
 * has finished, and a read cut off (see `ReadWindow.cutOff`) is one that
 * started with under one poll tick, or that longest read, left.
 */
export async function pollReads(options: PollReadsOptions): Promise<void> {
  const { deadline, negated, reads } = options;
  const startedAt = Date.now();
  let sampled = false;
  for (;;) {
    let value: boolean | undefined;
    reads.starting();
    try {
      value = await options.evaluate(reads);
      sampled = true;
    } catch (cause) {
      if (!sampled || !reads.cutOff(cause)) throw cause;
      throw await options.onTimeout(cause);
    }
    if (value === !negated) return;
    const now = Date.now();
    if (deadline.expired(now)) throw await options.onTimeout();
    await sleep(Math.min(pollDelay(now - startedAt), deadline.remaining(now)), options.signal);
  }
}

/**
 * Races a promise against a timeout; on timeout invokes onTimeout to build the
 * error. An infinite timeout, `stepTimeout`'s 0, sets no timer.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  if (timeoutMs === Number.POSITIVE_INFINITY) return promise;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Signal for operations that only end when they finish, such as cleanup. */
export const NEVER_ABORTS = new AbortController().signal;

/**
 * Runs one lifecycle hook under a budget: the signal handed to `run` follows
 * `parent` and is aborted the moment the call fails, timeout included, so a
 * hook that outlived its budget is told to stop instead of running on.
 * Synchronous throws are caught. Callers translate the failure themselves.
 */
export async function withScopedBudget<T>(
  timeoutMs: number,
  parent: AbortSignal,
  onTimeout: () => Error,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const scope = new AbortController();
  try {
    return await withTimeout(
      Promise.resolve().then(() => run(AbortSignal.any([parent, scope.signal]))),
      timeoutMs,
      onTimeout,
    );
  } catch (cause) {
    scope.abort();
    throw cause;
  }
}

/**
 * Races a promise against an abort signal; on abort fails with the signal's
 * own classified error, else the one `fallback` builds. The promise is left
 * running: the caller is abandoning it.
 */
export async function withAbort<T>(
  work: Promise<T> | (() => Promise<T>),
  signal: AbortSignal,
  fallback: () => Error,
): Promise<T> {
  if (signal.aborted) {
    if (typeof work !== 'function') void work.catch(() => undefined);
    throw abortError(signal, fallback);
  }
  const promise = typeof work === 'function' ? work() : work;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    throw abortError(signal, fallback);
  }
  let listener: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        listener = () => reject(abortError(signal, fallback));
        signal.addEventListener('abort', listener, { once: true });
      }),
    ]);
  } finally {
    if (listener !== undefined) signal.removeEventListener('abort', listener);
  }
}

/** Best-effort cleanup: abandon the wait at cancellation or timeout, absorbing late failures. */
export function withinCleanupBudget(
  promise: Promise<unknown>,
  budget: { readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<void> {
  return new Promise<void>((resolve) => {
    const settle = (): void => {
      clearTimeout(timer);
      budget.signal.removeEventListener('abort', settle);
      resolve();
    };
    const timer = setTimeout(settle, Math.max(0, budget.timeoutMs));
    budget.signal.addEventListener('abort', settle, { once: true });
    promise.then(settle, settle);
    if (budget.signal.aborted) settle();
  });
}
