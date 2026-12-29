import { types } from 'node:util';
import { DEFAULT_PASS_OPTIONS } from '@e2e-dev/core/lib/config/validate';
import { currentAttempt } from './attempt.ts';
import { currentPollScope, requireOutsideRead } from './poll-scope.ts';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { errorMessage, hasCallerCause, TestError } from '@e2e-dev/core/lib/internal/errors';
import { rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { abortError, cancelledError, withAbort } from '@e2e-dev/core/lib/internal/time';
import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import { describeIssue, requireStandardSchema } from '@e2e-dev/core/lib/internal/standard-schema';
import { runningSuiteHook } from '../internal/test-timeout.ts';
import { toTextPattern } from '@e2e-dev/core/lib/internal/text';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import type { PassOptions, StandardSchemaV1, WebResponse } from '@e2e-dev/core/lib/types';
import type { Class, NegatedPromisedValueExpectation, NegatedValueExpectation, PromisedValueExpectation, PropertyPath, ThrowExpectation, ValueExpectation, ValueMatcherName } from '../types/expect.ts';
import type { VideoAssertionOptions, VideoWindow } from '../types/video-review.ts';
import { isRuntimeSkip } from '../internal/skip.ts';
import { format, formatStrict, isError } from './format.ts';
import { isCloseTo, validDigits } from './close-to.ts';
import { withMessage } from './heading.ts';
import { anySignal, checkOptions, retry, track } from './retry.ts';
import { describeExpected, isInstance, matchesThrown } from './thrown.ts';
import { collectionEquality } from './collection-equality.ts';
import { arrayBufferEquality } from './array-buffer-equality.ts';
import { symbolSubsetEquality } from './symbol-subset-equality.ts';
import { requireVideoReview } from './video-opt-in.ts';
import { vitestExpect } from './vitest-expect.ts';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  if (Object.hasOwn(value, 'asymmetricMatch')) return false;
  return Object.getOwnPropertySymbols(value).length === 0;
}

function plainProperty(owner: object, key: PropertyKey): PropertyDescriptor | undefined {
  const property = Object.getOwnPropertyDescriptor(owner, key);
  return property?.enumerable === true && property.get === undefined && property.set === undefined ? property : undefined;
}

function isPlainArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
    && Object.getPrototypeOf(value) === Array.prototype
    && Object.getOwnPropertySymbols(value).length === 0
    && Object.getOwnPropertyNames(value).length === value.length + 1;
}

const MAX_FAST_EQUAL_STEPS = 512;

function fastPlainEquals(
  actual: unknown,
  expected: unknown,
  strict: boolean,
  stackA: unknown[] = [],
  stackB: unknown[] = [],
  budget: { remaining: number } = { remaining: MAX_FAST_EQUAL_STEPS },
): boolean | undefined {
  if (stackA.length > 32 || --budget.remaining < 0) return undefined;
  const actualPrim = actual === null || (typeof actual !== 'object' && typeof actual !== 'function');
  const expectedPrim = expected === null || (typeof expected !== 'object' && typeof expected !== 'function');
  if (actualPrim && expectedPrim) {
    if (!strict && actual === 0 && expected === 0 && !Object.is(actual, expected)) return undefined;
    return Object.is(actual, expected);
  }
  if (actualPrim || expectedPrim) {
    const obj = actualPrim ? expected : actual;
    if (typeof obj === 'object' && obj !== null && 'asymmetricMatch' in obj) return undefined;
    return false;
  }
  if (typeof actual === 'function' || typeof expected === 'function') return undefined;
  if (types.isProxy(actual) || types.isProxy(expected)) return undefined;
  if (stackA.includes(actual) || stackB.includes(expected)) return undefined;
  if (isPlainArray(actual) && isPlainArray(expected)) {
    if (actual === expected) return true;
    if (actual.length !== expected.length) return false;
    stackA.push(actual);
    stackB.push(expected);
    try {
      for (let i = 0; i < actual.length; i += 1) {
        const actualItem = plainProperty(actual, i);
        const expectedItem = plainProperty(expected, i);
        if (actualItem === undefined || expectedItem === undefined) return undefined;
        const eq = fastPlainEquals(actualItem.value, expectedItem.value, strict, stackA, stackB, budget);
        if (eq !== true) return eq;
      }
      return true;
    } finally {
      stackA.pop();
      stackB.pop();
    }
  }
  if (isPlainObject(actual) && isPlainObject(expected)) {
    if (actual === expected) return true;
    if (strict && (Object.hasOwn(actual, 'constructor') || Object.hasOwn(expected, 'constructor'))) return undefined;
    const keysA = Object.keys(actual);
    const keysB = Object.keys(expected);
    if (keysA.length !== keysB.length) return strict ? false : undefined;
    stackA.push(actual);
    stackB.push(expected);
    try {
      for (const key of keysA) {
        const actualProperty = plainProperty(actual, key);
        const expectedProperty = plainProperty(expected, key);
        if (actualProperty === undefined || expectedProperty === undefined) return undefined;
        const eq = fastPlainEquals(actualProperty.value, expectedProperty.value, strict, stackA, stackB, budget);
        if (eq !== true) return eq;
      }
      return true;
    } finally {
      stackA.pop();
      stackB.pop();
    }
  }
  return undefined;
}

function fail(message: string): never {
  throw new TestError('ASSERTION_FAILED', message);
}

function keylessEquality(actual: unknown, expected: unknown): boolean | undefined {
  const { equals, iterableEquality } = vitestExpect();
  if (types.isRegExp(expected) || expected instanceof URL) return equals(actual, expected);
  return isKeylessValue(expected) ? equals(actual, expected, [iterableEquality, arrayBufferEquality]) : undefined;
}

function isKeylessValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const builtIn = types.isDate(value) || types.isNumberObject(value) || types.isBooleanObject(value)
    || types.isArrayBuffer(value) || types.isDataView(value)
    || value instanceof URLSearchParams
    || (typeof Headers === 'function' && value instanceof Headers)
    || (typeof FormData === 'function' && value instanceof FormData);
  return builtIn && Object.keys(value).length === 0;
}

type Promised<T> = PromisedValueExpectation<T> & NegatedPromisedValueExpectation<T>;

class ValueExpectationImpl<T> implements ValueExpectation<T>, NegatedValueExpectation<T> {
  constructor(
    private readonly actual: T,
    private readonly negated: boolean,
    private readonly message: string | undefined,
    private readonly settledBy?: 'resolves' | 'rejects',
  ) {}

  get not(): ValueExpectationImpl<T> {
    return new ValueExpectationImpl(this.actual, !this.negated, this.message, this.settledBy);
  }

  get resolves(): Promised<Awaited<T>> {
    return promised(this.actual, 'resolves', this.negated, this.message);
  }

  get rejects(): Promised<unknown> {
    return promised(this.actual, 'rejects', this.negated, this.message);
  }

  toPassVideoReview(this: ValueExpectationImpl<VideoWindow>, options: VideoAssertionOptions): Promise<void> {
    const label = `expect(...).${this.negated ? 'not.' : ''}toPassVideoReview()`;
    return track(label, async (trackSignal) => {
      trackSignal?.throwIfAborted();
      requireVideoReview(label);
      requireOutsideRead(label);
      const context = currentAttempt() ?? runningSuiteHook();
      const signal = anySignal([trackSignal, context?.budget.signal]);
      rejectUnknownOptions(label, options, ['reference', 'duration', 'native']);
      if (!options?.native) throw new TestError('INVALID_ARGUMENT', `${label} requires native video review.`);
      rejectUnknownOptions(`${label} native`, options.native, ['provider', 'model', 'prompt', 'allowUnredactedUpload']);
      if (!this.actual?.videos || !options.reference?.videos) throw new TestError('INVALID_ARGUMENT', `${label} requires candidate and reference recordings.`);
      const candidate = { videos: this.actual.videos, start: this.actual.start };
      const request = { ...options, reference: { videos: options.reference.videos, start: options.reference.start }, native: { ...options.native } };
      const { defectTime, reviewVideo } = await import('./video-review.ts');
      const review = reviewVideo(candidate, request, signal).catch((error: unknown) => {
        if (trackSignal?.aborted && error instanceof AgentError && error.code !== 'CANCELLED') context?.recordSecondaryError(error);
        throw error;
      });
      currentPollScope()?.holdForCleanup(review);
      const result = await review;
      if (result.outcome === 'uncertain') throw new AgentError('ASSERTION_INCONCLUSIVE', withMessage(this.message, `${label} failed because the video review was uncertain: ${result.evidence}`));
      if (result.outcome === 'defect') {
        if (!this.negated) this.fail(`${label} found a defect ${defectTime(result)} after start: ${result.evidence}`);
      } else if (this.negated) {
        this.fail(`${label} found no defect: ${result.evidence}`);
      }
    });
  }

  async toPass(options: PassOptions = {}): Promise<void> {
    const { actual: block, negated, message } = this;
    const label = `expect(...).${negated ? 'not.' : ''}toPass()`;
    if (typeof block !== 'function') {
      throw new TestError('INVALID_ARGUMENT', `${label} requires a function`);
    }

    checkOptions(label, options);
    const context = currentAttempt() ?? runningSuiteHook();
    await retry((): unknown => Reflect.apply(block, undefined, []), (result) => {
      if ('error' in result) {
        if (negated) return { value: undefined };
        return { last: errorMessage(result.error), cause: result.error };
      }
      return negated ? { last: 'the block passed' } : { value: undefined };
    }, {
      api: label,
      label,
      timeout: options.timeout ?? context?.toPass.timeout ?? DEFAULT_PASS_OPTIONS.timeout,
      intervals: options.intervals ?? context?.toPass.intervals ?? DEFAULT_PASS_OPTIONS.intervals,
      message,
      noSample: 'no try completed',
    }, context);
  }

  private check(condition: boolean, positive: () => string, negative: () => string): void {
    if (this.negated) {
      if (condition) this.fail(negative());
      return;
    }
    if (!condition) this.fail(positive());
  }

  private fail(detail: string): never {
    fail(withMessage(this.message, detail));
  }

  toBe(expected: T): void {
    this.check(
      Object.is(this.actual, expected),
      () => `expected ${format(this.actual)} to be ${format(expected)}`,
      () => `expected ${format(this.actual)} not to be ${format(expected)}`,
    );
  }

  toEqual(expected: unknown): void {
    const fast = fastPlainEquals(this.actual, expected, false);
    const passed = fast ?? (() => {
      const { equals, iterableEquality } = vitestExpect();
      return equals(this.actual, expected, [collectionEquality, iterableEquality, arrayBufferEquality]);
    })();
    this.check(
      passed,
      () => `expected ${format(this.actual)} to equal ${format(expected)}`,
      () => `expected ${format(this.actual)} not to equal ${format(expected)}`,
    );
  }

  toStrictEqual(expected: unknown): void {
    const fast = fastPlainEquals(this.actual, expected, true);
    const passed = fast ?? (() => {
      const { equals, iterableEquality, sparseArrayEquality, typeEquality } = vitestExpect();
      return equals(this.actual, expected, [collectionEquality, iterableEquality, typeEquality, sparseArrayEquality, arrayBufferEquality], true);
    })();
    this.check(
      passed,
      () => `expected ${formatStrict(this.actual)} to strictly equal ${formatStrict(expected)}`,
      () => `expected ${formatStrict(this.actual)} not to strictly equal ${formatStrict(expected)}`,
    );
  }

  toMatchObject(expected: object): void {
    const actual = this.actual as unknown;
    if (typeof actual !== 'object' || actual === null) {
      this.fail(`toMatchObject requires an object, got ${format(actual)}`);
    }
    if (typeof expected !== 'object' || expected === null) {
      this.fail(`toMatchObject takes an object to match against, got ${format(expected)}`);
    }
    const { equals, iterableEquality, subsetEquality } = vitestExpect();
    this.check(
      equals(actual, expected, [collectionEquality, iterableEquality, arrayBufferEquality, keylessEquality, symbolSubsetEquality(), subsetEquality]),
      () => `expected ${format(actual)} to match object ${format(expected)}`,
      () => `expected ${format(actual)} not to match object ${format(expected)}`,
    );
  }

  toBeTruthy(): void {
    this.check(
      Boolean(this.actual),
      () => `expected ${format(this.actual)} to be truthy`,
      () => `expected ${format(this.actual)} not to be truthy`,
    );
  }

  toBeFalsy(): void {
    this.check(
      !this.actual,
      () => `expected ${format(this.actual)} to be falsy`,
      () => `expected ${format(this.actual)} not to be falsy`,
    );
  }

  toBeNull(): void {
    this.check(
      this.actual === null,
      () => `expected ${format(this.actual)} to be null`,
      () => `expected value not to be null`,
    );
  }

  toBeUndefined(): void {
    this.check(
      this.actual === undefined,
      () => `expected ${format(this.actual)} to be undefined`,
      () => `expected value not to be undefined`,
    );
  }

  toBeDefined(): void {
    this.check(
      this.actual !== undefined,
      () => `expected ${format(this.actual)} to be defined`,
      () => `expected ${format(this.actual)} not to be defined`,
    );
  }

  toHaveLength(expected: number): void {
    if (!Number.isInteger(expected) || expected < 0) {
      throw new TestError('INVALID_ARGUMENT', `toHaveLength expected must be a non-negative integer, got ${format(expected)}`);
    }
    const actual: unknown = this.actual;
    if (actual === null || (typeof actual !== 'object' && typeof actual !== 'string' && typeof actual !== 'function')) {
      this.fail(`toHaveLength requires a value with a numeric length, got ${format(actual)}`);
    }
    const length = (actual as { length?: unknown }).length;
    if (typeof length !== 'number') {
      this.fail(`toHaveLength requires a value with a numeric length, got ${format(actual)}`);
    }
    this.check(
      length === expected,
      () => `expected ${format(actual)} to have length ${expected}, got ${length}`,
      () => `expected ${format(actual)} not to have length ${expected}`,
    );
  }

  toHaveProperty(path: PropertyPath, ...expected: [] | [expected: unknown]): void {
    const keys = typeof path === 'string' ? path.split('.') : [...path];
    if (keys.length === 0 || (typeof path === 'string' && keys.includes(''))) {
      this.fail(`toHaveProperty takes a dotted path or an array of keys, got ${format(path)}`);
    }
    const label = keys.map(String).join('.');
    const found = lookup(this.actual, keys);
    if (expected.length === 0) {
      this.check(
        found.present,
        () => `expected ${format(this.actual)} to have property "${label}"`,
        () => `expected ${format(this.actual)} not to have property "${label}"`,
      );
      return;
    }
    const [value] = expected;
    const { equals, iterableEquality } = vitestExpect();
    const matches = found.present && equals(found.value, value, [collectionEquality, iterableEquality, arrayBufferEquality]);
    if (found.privateCause) {
      this.check(
        matches,
        () => `expected private property "${label}" to match`,
        () => `expected private property "${label}" not to match`,
      );
      return;
    }
    this.check(
      matches,
      () =>
        found.present
          ? `expected property "${label}" of ${format(this.actual)} to equal ${format(value)}, got ${format(found.value)}`
          : `expected ${format(this.actual)} to have property "${label}" equal to ${format(value)}`,
      () => `expected property "${label}" of ${format(this.actual)} not to equal ${format(value)}`,
    );
  }

  toContain(expected: unknown): void {
    let contains: boolean;
    const actual = this.actual as unknown;
    const collection = typeof actual === 'string' ? undefined : collectionOf(actual);
    if (typeof actual === 'string') {
      if (typeof expected !== 'string') {
        this.fail(`toContain on a string requires a string, got ${format(expected)}`);
      }
      contains = actual.includes(expected);
    } else if (collection !== undefined) {
      contains = hasEqualItem(collection, expected);
    } else {
      this.fail(`toContain requires a string or collection, got ${format(actual)}`);
    }
    this.check(
      contains,
      () => `expected ${format(this.actual)} to contain ${format(expected)}`,
      () => `expected ${format(this.actual)} not to contain ${format(expected)}`,
    );
  }

  toContainEqual(expected: unknown): void {
    const actual = this.actual as unknown;
    const collection = collectionOf(actual);
    if (collection === undefined) this.fail(`toContainEqual requires a collection, got ${format(actual)}`);
    this.check(
      hasEqualItem(collection, expected),
      () => `expected ${format(actual)} to contain an item equal to ${format(expected)}`,
      () => `expected ${format(actual)} not to contain an item equal to ${format(expected)}`,
    );
  }

  toBeInstanceOf(expected: Class): void {
    const actual = this.actual as unknown;
    const name = (expected as { name?: unknown } | null | undefined)?.name;
    const label = typeof name === 'string' && name !== '' ? name : 'the class';
    this.check(
      isInstance('toBeInstanceOf', actual, expected),
      () => `expected ${formatStrict(actual)} to be an instance of ${label}`,
      () => `expected ${formatStrict(actual)} not to be an instance of ${label}`,
    );
  }

  toThrow(expected?: ThrowExpectation): void {
    const wanted = describeExpected(expected);
    const actual = this.actual as unknown;
    const settledBy = typeof actual === 'function' && this.settledBy === 'resolves' ? undefined : this.settledBy;
    let outcome: { readonly thrown: unknown } | { readonly returned: unknown };
    if (settledBy === 'rejects' || (settledBy === 'resolves' && isError(actual))) {
      outcome = { thrown: actual };
    } else if (settledBy === 'resolves') {
      outcome = { returned: actual };
    } else {
      if (typeof actual !== 'function') this.fail(`toThrow requires a function, got ${format(actual)}`);
      try {
        outcome = { returned: (actual as () => unknown)() };
      } catch (thrown) {
        if (isRuntimeSkip(thrown)) throw thrown;
        outcome = { thrown };
      }
    }
    if ('returned' in outcome && types.isPromise(outcome.returned)) outcome.returned.catch(() => undefined);
    const not = this.negated ? 'not ' : '';
    const claims = {
      rejects: `expected the promise ${not}to reject${wanted === '' ? '' : ' with'}${wanted}`,
      resolves: `expected the promise ${not}to resolve with${wanted === '' ? ' an error' : wanted}`,
      call: `expected the function ${not}to throw${wanted}`,
    };
    const got = (): string => {
      if (settledBy === 'rejects') return `it rejected with ${format(actual)}`;
      if (settledBy === 'resolves') return `it resolved with ${format(actual)}`;
      if ('thrown' in outcome) return `it threw ${format(outcome.thrown)}`;
      if (!types.isPromise(outcome.returned)) return 'it did not throw';
      return 'it returned a promise; for an async function use `await expect(promise).rejects.toThrow()`';
    };
    const failure = (): string => `${claims[settledBy ?? 'call']}, but ${got()}`;
    this.check('thrown' in outcome && matchesThrown(outcome.thrown, expected), failure, failure);
  }

  toMatch(expected: string | RegExp): void {
    const actual = this.actual as unknown;
    if (typeof actual !== 'string') {
      this.fail(`toMatch requires a string, got ${format(actual)}`);
    }
    const pattern = toTextPattern(expected);
    const matches =
      pattern.kind === 'string'
        ? actual.includes(pattern.value)
        : testPattern(pattern.source, pattern.flags, actual);
    this.check(
      matches,
      () => `expected ${format(actual)} to match ${format(expected)}`,
      () => `expected ${format(actual)} not to match ${format(expected)}`,
    );
  }

  toBeGreaterThan(expected: number): void {
    this.compareNumber('toBeGreaterThan', expected, (actual) => actual > expected, 'greater than');
  }

  toBeGreaterThanOrEqual(expected: number): void {
    this.compareNumber('toBeGreaterThanOrEqual', expected, (actual) => actual >= expected, 'greater than or equal to');
  }

  toBeLessThan(expected: number): void {
    this.compareNumber('toBeLessThan', expected, (actual) => actual < expected, 'less than');
  }

  toBeLessThanOrEqual(expected: number): void {
    this.compareNumber('toBeLessThanOrEqual', expected, (actual) => actual <= expected, 'less than or equal to');
  }

  toBeCloseTo(expected: number, digits = 2): void {
    requireNumber('toBeCloseTo', expected);
    const actual = this.actual as unknown;
    if (typeof actual !== 'number') this.fail(`toBeCloseTo requires a number, got ${format(actual)}`);
    if (!validDigits(digits)) this.fail(`toBeCloseTo digits must be a non-negative integer, got ${format(digits)}`);
    this.check(
      isCloseTo(actual, expected, digits),
      () => `expected ${actual} to be close to ${expected} (${digits} digits)`,
      () => `expected ${actual} not to be close to ${expected} (${digits} digits)`,
    );
  }

  toMatchSchema<Schema extends StandardSchemaV1>(schema: Schema): StandardSchemaV1.InferOutput<Schema> {
    requireStandardSchema(schema, 'toMatchSchema schema');
    const result = schema['~standard'].validate(this.actual);
    if (types.isPromise(result)) {
      result.catch(() => undefined);
      throw new TestError(
        'INVALID_ARGUMENT',
        'toMatchSchema takes a synchronous schema, and this one validates asynchronously (an async refinement or transform); await schema["~standard"].validate(value) yourself instead',
      );
    }
    this.check(
      result.issues === undefined,
      () => `expected ${format(this.actual)} to match the schema:\n${(result.issues ?? []).map((issue) => `- ${describeIssue(issue)}`).join('\n')}`,
      () => `expected ${format(this.actual)} not to match the schema`,
    );
    return this.negated || result.issues !== undefined ? undefined : result.value;
  }

  toBeOK(): void {
    const fields = responseFields(this.actual);
    if (fields === undefined) this.fail(`toBeOK requires a response, got ${kindOf(this.actual)}`);
    const { status, url } = fields;
    this.check(
      status >= 200 && status <= 299,
      () => `expected a 2xx status, got ${status}${responseSource(url)}`,
      () => `expected a status outside 2xx, got ${status}${responseSource(url)}`,
    );
  }

  private compareNumber(name: string, expected: number, holds: (actual: number | bigint) => boolean, phrase: string): void {
    if (typeof expected !== 'bigint') requireNumber(name, expected);
    const actual = this.actual as unknown;
    if (typeof actual !== 'number' && typeof actual !== 'bigint') this.fail(`${name} requires a number, got ${format(actual)}`);
    this.check(
      holds(actual),
      () => `expected ${actual} to be ${phrase} ${expected}`,
      () => `expected ${actual} not to be ${phrase} ${expected}`,
    );
  }
}

function requireNumber(name: string, expected: unknown): void {
  if (typeof expected !== 'number') {
    throw new TestError('INVALID_ARGUMENT', `${name} expected must be a number, got ${format(expected)}`);
  }
}

function responseFields(value: unknown): Pick<WebResponse, 'status' | 'url'> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { status } = value as { status?: unknown };
  if (typeof status !== 'number') return undefined;
  const { url } = value as { url?: unknown };
  return typeof url === 'string' ? { status, url } : undefined;
}

function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'object') return 'an object without a numeric status and a string url';
  return `a ${typeof value}`;
}

function responseSource(url: string): string {
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol === 'http:' || protocol === 'https:' ? ` from ${printableUrl(url)}` : '';
}

function lookup(value: unknown, keys: readonly (string | number)[]): { present: boolean; value: unknown; privateCause: boolean } {
  let current: unknown = value;
  let privateCause = false;
  for (const key of keys) {
    if (current === null || current === undefined) return { present: false, value: undefined, privateCause };
    const holder = Object(current) as object;
    if (!(key in holder)) return { present: false, value: undefined, privateCause };
    if (key === 'cause' && hasCallerCause(holder)) privateCause = true;
    current = (holder as Record<string | number, unknown>)[key];
  }
  return { present: true, value: current, privateCause };
}

function collectionOf(value: unknown): Iterable<unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const iterate: unknown = (value as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (typeof iterate !== 'function') return undefined;
  return { [Symbol.iterator]: () => Reflect.apply(iterate, value, []) as Iterator<unknown> };
}

function hasEqualItem(collection: Iterable<unknown>, expected: unknown): boolean {
  const { equals, iterableEquality } = vitestExpect();
  for (const item of collection) {
    if (equals(item, expected, [collectionEquality, iterableEquality, arrayBufferEquality])) return true;
  }
  return false;
}

const VALUE_MATCHERS = {
  toBe: true,
  toEqual: true,
  toStrictEqual: true,
  toMatchObject: true,
  toBeTruthy: true,
  toBeFalsy: true,
  toBeNull: true,
  toBeUndefined: true,
  toBeDefined: true,
  toHaveLength: true,
  toHaveProperty: true,
  toContain: true,
  toContainEqual: true,
  toMatch: true,
  toBeGreaterThan: true,
  toBeGreaterThanOrEqual: true,
  toBeLessThan: true,
  toBeLessThanOrEqual: true,
  toBeCloseTo: true,
  toBeInstanceOf: true,
  toThrow: true,
  toMatchSchema: true,
  toBeOK: true,
} satisfies Record<ValueMatcherName, true>;

export const VALUE_MATCHER_NAMES = Object.keys(VALUE_MATCHERS) as ValueMatcherName[];

export type ValueMatcher = (this: unknown, ...args: unknown[]) => unknown;

async function settled(
  actual: unknown,
  kind: 'resolves' | 'rejects',
  message: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ readonly settledWith: unknown }> {
  if (signal?.aborted === true) {
    if (types.isPromise(actual)) {
      try {
        void Promise.prototype.then.call(actual, undefined, () => undefined);
      } catch {
      }
    }
    throw abortError(signal, cancelledError);
  }
  const then: unknown = (actual as { then?: unknown } | null | undefined)?.then;
  if (typeof then !== 'function') {
    throw new TestError('INVALID_ARGUMENT', `expect(...).${kind} requires a promise, got ${format(actual)}`);
  }
  const adopted = new Promise<unknown>((resolve, reject) => void Reflect.apply(then, actual, [resolve, reject]));
  const settling = adopted.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  const outcome = await (signal === undefined ? settling : withAbort(settling, signal, cancelledError));
  // oxlint-disable-next-line typescript/only-throw-error -- the attempt runner must receive the original skip verdict
  if ('error' in outcome && isRuntimeSkip(outcome.error)) throw outcome.error;
  if (kind === 'resolves') {
    if ('value' in outcome) return { settledWith: outcome.value };
    fail(withMessage(message, `expected the promise to resolve, but it rejected with ${format(outcome.error)}`));
  }
  if ('error' in outcome) return { settledWith: outcome.error };
  fail(withMessage(message, `expected the promise to reject, but it resolved with ${format(outcome.value)}`));
}

function promised<T>(
  actual: unknown,
  kind: 'resolves' | 'rejects',
  negated: boolean,
  message: string | undefined,
): Promised<T> {
  const matchers = Object.fromEntries(
    VALUE_MATCHER_NAMES.map((name) => [
      name,
      (...args: unknown[]) =>
        track(`expect(...).${kind}.${negated ? 'not.' : ''}${name}(...)`, async (trackSignal) => {
          const signal = anySignal([trackSignal, (currentAttempt() ?? runningSuiteHook())?.budget.signal]);
          const { settledWith } = await settled(actual, kind, message, signal);
          if (signal?.aborted === true) throw abortError(signal, cancelledError);
          const expectation = new ValueExpectationImpl(settledWith, negated, message, kind);
          return (expectation[name] as ValueMatcher).apply(expectation, args);
        }),
    ]),
  );
  return {
    ...matchers,
    get not() {
      return promised<T>(actual, kind, !negated, message);
    },
  } as Promised<T>;
}

export function createValueExpectation<T>(actual: T, message?: string): ValueExpectation<T> {
  return new ValueExpectationImpl(actual, false, message);
}
