import { EngineError, isTimeoutReason, withTimeout, type EngineCall, type ScrollDirection, type ViewportSize } from '@e2e-dev/core/engine';
import type { DriverCall } from './driver.ts';
import { answered, driverFailure } from './errors.ts';
import type { MobileOptions } from './options.ts';
import type { Envelope, Point, Rect } from './wire.ts';

export type Operation = Pick<EngineCall, 'timeoutMs' | 'signal'>;

export function boundedCall({ signal, timeoutMs }: Operation): DriverCall {
  const endsAt = Date.now() + timeoutMs;
  return {
    signal,
    get timeoutMs() {
      return Math.max(1, endsAt - Date.now());
    },
  };
}

export function measuresInDp({ platform, coordinates }: MobileOptions): boolean {
  return platform === 'android' && coordinates !== 'px';
}

export function shownViewport({ width, height }: ViewportSize, platform: MobileOptions['platform']): ViewportSize {
  return platform === 'android' ? { width: Math.round(width), height: Math.round(height) } : { width, height };
}

export function contains(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

export function centreOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

export interface ScrollBox extends Rect {
  readonly hiddenAbove: boolean;
  readonly hiddenBelow: boolean;
}

const MIN_ANSWER_MS = 250;

const ANSWER_MARGIN_MS = 50;

type Dispatch<T> = (call: DriverCall) => Promise<Envelope<T>>;

function answerWithin(remainingMs: number): number {
  return Math.max(1, remainingMs - Math.min(ANSWER_MARGIN_MS, remainingMs / 4));
}

export class InputBudget {
  private readonly endsAt: number;
  private sent = false;

  constructor(
    private readonly label: string,
    timeoutMs: number,
    private readonly track: <T>(pending: Promise<T>, kind: 'read' | 'input' | 'swipe') => Promise<T>,
    private readonly signal: AbortSignal,
  ) {
    this.endsAt = Date.now() + timeoutMs;
  }

  swipe<T>(dispatch: Dispatch<T>, holdMs = 0): Promise<T> {
    return this.send(dispatch, holdMs, 'swipe');
  }

  send<T>(dispatch: Dispatch<T>, minimumMs = 0, kind: 'input' | 'swipe' = 'input'): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    const timeoutMs = answerWithin(remaining);
    if (minimumMs >= timeoutMs) {
      const left = `needs more than ${minimumMs} ms, but only ${Math.floor(timeoutMs)} ms of its timeout are left`;
      return Promise.reject(
        this.sent
          ? new EngineError('ACTION_MAY_HAVE_COMMITTED', `${this.label} sent partial input, and the next part ${left}. Raise the timeout.`, {
            retryable: false,
            cause: new EngineError('OPERATION_TIMEOUT', `${this.label} ${left}`, { retryable: false }),
          })
          : new EngineError('NOT_ACTIONABLE', `${this.label} ${left}. Raise the timeout.`, { retryable: false }),
      );
    }
    const answerMs = Math.max(remaining, MIN_ANSWER_MS);
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.signal, deadline.signal]);
    const sentBefore = this.sent;
    const pending = this.track(
      dispatch({ signal, timeoutMs }).then(answered).catch((cause: unknown) => {
        if (driverFailure(cause)?.delivered === false) this.sent = sentBefore;
        throw sentBefore ? this.afterInput(cause) : cause;
      }),
      kind,
    );
    this.sent = true;
    return withTimeout(pending, answerMs, () => {
      deadline.abort();
      return this.maybeCommitted();
    });
  }

  read<T>(dispatch: Dispatch<T>): Promise<T> {
    const remaining = this.remainingMs();
    if (remaining <= 0) return Promise.reject(this.spent());
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.signal, deadline.signal]);
    const answer = dispatch({ signal, timeoutMs: answerWithin(remaining) }).then(answered).catch((cause: unknown) => {
      throw this.sent ? this.afterInput(cause) : cause;
    });
    return withTimeout(this.track(answer, 'read'), remaining, () => {
      deadline.abort();
      return this.sent
        ? this.maybeCommitted()
        : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before the device answered`, { retryable: false });
    });
  }

  settle(cause: unknown, mutated = false): unknown {
    if (!this.signal.aborted || !isTimeoutReason(this.signal.reason)) return cause;
    if (!isCancellation(cause, this.signal.reason)) return cause;
    return this.sent || mutated
      ? this.maybeCommitted()
      : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before it was sent`, { retryable: false, cause });
  }

  get hasSent(): boolean {
    return this.sent;
  }

  remainingMs(): number {
    return this.endsAt - Date.now();
  }

  private spent(): EngineError {
    return this.sent
      ? this.maybeCommitted()
      : new EngineError('OPERATION_TIMEOUT', `${this.label} timed out before it was sent`, { retryable: false });
  }

  private afterInput(cause: unknown): unknown {
    return driverFailure(cause)?.code === 'TIMEOUT' ? this.maybeCommitted(cause) : cause;
  }

  private maybeCommitted(cause?: unknown): EngineError {
    return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${this.label} timed out before the device answered; its input may have been dispatched`, {
      retryable: false,
      cause: new EngineError('OPERATION_TIMEOUT', `${this.label} timed out`, { retryable: false, cause }),
    });
  }
}

function isCancellation(cause: unknown, reason: unknown): boolean {
  if (cause === reason) return true;
  if (cause instanceof EngineError) return cause.code === 'CANCELLED' || cause.code === 'OPERATION_TIMEOUT';
  return cause instanceof Error && cause.name === 'AbortError';
}

export function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

export function notActionable(text: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}

export function underKeyboard(what: string): string {
  return `${what} is under the soft keyboard; dismiss it first with screen.keyboard.dismiss(). Nothing was sent.`;
}

export function unsupported(text: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
}

export interface Drag {
  readonly x: number;
  readonly y: number;
  readonly dx: number;
  readonly dy: number;
}

const DRAG_START = 0.25;

const MAX_SINGLE_DRAG = 0.65;

type BoxUnit = 'points' | 'dp' | 'px';

const MIN_CENTRING_MOVE: Readonly<Record<BoxUnit, number>> = { points: 16, dp: 12, px: 32 };

export function swipeDrags(box: Rect, direction: ScrollDirection, distance: number): Drag[] {
  const count = Math.ceil(distance / MAX_SINGLE_DRAG);
  const drag = dragWithin(box, direction, distance / count);
  return Array.from({ length: count }, () => drag);
}

export function dragWithin(box: Rect, direction: ScrollDirection, distance: number): Drag {
  const vertical = direction === 'up' || direction === 'down';
  const extent = vertical ? box.height : box.width;
  const sign = direction === 'down' || direction === 'right' ? -1 : 1;
  const start = (vertical ? box.y : box.x) + extent * (sign < 0 ? 1 - DRAG_START : DRAG_START);
  const travel = sign * extent * distance;
  return vertical
    ? { x: box.x + box.width / 2, y: start, dx: 0, dy: travel }
    : { x: start, y: box.y + box.height / 2, dx: travel, dy: 0 };
}

const PX_TO_DP_ROUNDING = 0.01;

export function centringDrags(rect: Rect, container: ScrollBox, unit: BoxUnit, covered = false): Drag[] {
  const top = container.y;
  const bottom = container.y + container.height;
  const end = rect.y + rect.height;
  const cutAbove = rect.y < top - 1 || (container.hiddenAbove && rect.y <= top + PX_TO_DP_ROUNDING);
  const cutBelow = end > bottom + 1 || (container.hiddenBelow && end >= bottom - PX_TO_DP_ROUNDING);
  if (!covered && !cutAbove && !cutBelow) return [];

  const offset = rect.height > container.height
    ? Math.max(rect.y - top, 0) + Math.min(end - bottom, 0)
    : rect.y + rect.height / 2 - (top + container.height / 2);
  const direction = offset > 0 ? 'down' : 'up';
  if (Math.abs(offset) < MIN_CENTRING_MOVE[unit]) return [];
  return swipeDrags(container, direction, Math.min(Math.abs(offset) / container.height, 1));
}

export function screenLocation(app: string | undefined, title: string | undefined): string | undefined {
  const parts = [app, title]
    .map((part) => (part === undefined ? '' : part.replaceAll(/\s+/g, ' ').trim()))
    .filter((part) => part !== '');
  return parts.length === 0 ? undefined : parts.join(' / ');
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
