import type { Locator, Screen, WindowScreen } from '@e2e-dev/core/lib/types';
import type { AsymmetricMatcher, AsyncExpectation, Class, Expect, BrowserScreenExpectation, PassExpectation, ScreenExpectation, SoftValueExpectation, ValueExpectation, WindowScreenExpectation } from '../types/expect.ts';
import type { VideoExpectation, VideoWindow } from '../types/video-review.ts';
import { locatorInternals, screenInternals } from '@e2e-dev/core/lib/locator/screen';
import { createAsyncExpectation } from './async.ts';
import { CloseTo } from './close-to.ts';
import { createBrowserScreenExpectation, createWindowScreenExpectation } from './browser-screen.ts';
import { createPollExpectation } from './poll.ts';
import { createScreenExpectation } from './screenshot.ts';
import { soften } from './soft.ts';
import { createValueExpectation } from './values.ts';
import { vitestExpect } from './vitest-expect.ts';

function dispatch(actual: Locator, message?: string): AsyncExpectation;
function dispatch(actual: WindowScreen & { url(): Promise<string> }, message?: string): BrowserScreenExpectation;
function dispatch(actual: WindowScreen, message?: string): WindowScreenExpectation;
function dispatch(actual: Screen, message?: string): ScreenExpectation;
function dispatch<F extends () => unknown>(actual: F, message?: string): PassExpectation<F>;
function dispatch<V extends VideoWindow>(actual: V, message?: string): VideoExpectation<V>;
function dispatch<T>(actual: T, message?: string): ValueExpectation<T>;
function dispatch(actual: unknown, message?: string): AsyncExpectation | ScreenExpectation | ValueExpectation<unknown> {
  const internals = locatorInternals(actual);
  if (internals !== undefined) return createAsyncExpectation(internals, message);
  const screen = screenInternals(actual);
  if (screen !== undefined && !screen.scoped) {
    const { windows } = screen.context.engine.session;
    if (windows.hasUrl) return createBrowserScreenExpectation(screen.context, message);
    if (windows.addressable) return createWindowScreenExpectation(screen.context, message);
    return createScreenExpectation(screen.context, message);
  }
  return createValueExpectation(actual, message);
}

function soft(actual: Locator, message?: string): AsyncExpectation;
function soft(actual: WindowScreen & { url(): Promise<string> }, message?: string): BrowserScreenExpectation;
function soft(actual: WindowScreen, message?: string): WindowScreenExpectation;
function soft(actual: Screen, message?: string): ScreenExpectation;
function soft<F extends () => unknown>(actual: F, message?: string): PassExpectation<F, SoftValueExpectation<F>, undefined>;
function soft<V extends VideoWindow>(actual: V, message?: string): VideoExpectation<V, SoftValueExpectation<V>, undefined>;
function soft<T>(actual: T, message?: string): SoftValueExpectation<T>;
function soft(actual: unknown, message?: string): AsyncExpectation | ScreenExpectation | SoftValueExpectation<unknown> {
  return soften(dispatch(actual, message));
}

let reusableStringMatchingCtor: (new (sample: string | RegExp) => AsymmetricMatcher) | undefined;

function reusableStringMatching(sample: string | RegExp): AsymmetricMatcher {
  if (reusableStringMatchingCtor === undefined) {
    const { StringMatching } = vitestExpect();
    reusableStringMatchingCtor = class ReusableStringMatching extends StringMatching {
      override asymmetricMatch(other: string): boolean {
        this.sample.lastIndex = 0;
        return super.asymmetricMatch(other);
      }
    };
  }
  return new reusableStringMatchingCtor(sample);
}

/**
 * Creates deterministic or async e2e expectations. `expect.poll(read)` is the
 * asynchronous form of the value matchers, for state the app writes after a
 * step has already returned; `expect.soft(actual)` keeps a failure for the
 * end of the body instead of throwing it.
 */
export const expect: Expect = Object.assign(dispatch, {
  poll: createPollExpectation,
  soft,
  any: (sample: Class | typeof BigInt | typeof Symbol): AsymmetricMatcher => new (vitestExpect().Any)(sample),
  anything: (): AsymmetricMatcher => new (vitestExpect().Anything)(),
  objectContaining: (sample: object): AsymmetricMatcher => new (vitestExpect().ObjectContaining)(sample as Record<string, unknown>),
  arrayContaining: (sample: readonly unknown[]): AsymmetricMatcher => new (vitestExpect().ArrayContaining)([...sample]),
  stringContaining: (sample: string): AsymmetricMatcher => new (vitestExpect().StringContaining)(sample),
  stringMatching: (sample: string | RegExp): AsymmetricMatcher => reusableStringMatching(sample),
  closeTo: (expected: number, digits?: number): AsymmetricMatcher => new CloseTo(expected, digits),
});
