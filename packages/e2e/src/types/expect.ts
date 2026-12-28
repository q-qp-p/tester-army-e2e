import type { ScreenScreenshotOptions, Locator, PassOptions, Role, RoleAlias, Screen, ScreenshotOptions, StandardSchemaV1, TextMatch, WebResponse, WindowScreen } from '@e2e-dev/core/lib/types';

/**
 * The locator matchers. An option a matcher does not take, or a flag that is
 * not a boolean, is `INVALID_ARGUMENT` before the first read.
 */
export interface AsyncExpectation {
  /** Inverts the matcher. A negated matcher passes on the first read that satisfies the negation. */
  readonly not: AsyncExpectation;
  /** Waits for visibility; `visible: false` waits for hidden or absent state, as `toBeHidden`. */
  toBeVisible(options?: { visible?: boolean; timeout?: number }): Promise<void>;
  /** Waits for hidden or absent state. */
  toBeHidden(options?: { timeout?: number }): Promise<void>;
  /**
   * Waits for part of the match to be inside the viewport, after clipping by
   * scrolling and overflow ancestors; `ratio` (0 to 1) sets the share of its
   * box that must be. No match is outside the viewport. It never scrolls.
   */
  toBeInViewport(options?: { ratio?: number; timeout?: number }): Promise<void>;
  /** Waits for one match to exist, visible or not; `attached: false` waits for none. */
  toBeAttached(options?: { attached?: boolean; timeout?: number }): Promise<void>;
  /** Waits for enabled state; `enabled: false` waits for disabled state. */
  toBeEnabled(options?: { enabled?: boolean; timeout?: number }): Promise<void>;
  /** Waits for disabled state. */
  toBeDisabled(options?: { timeout?: number }): Promise<void>;
  /**
   * Waits for an enabled control that is not read-only; `editable: false`
   * waits for a disabled or read-only one. Only a node the engine reports a
   * read-only state for is read (on the web, an input, textarea, select,
   * editing host, or a role that takes `aria-readonly`); any other node fails
   * either way.
   */
  toBeEditable(options?: { editable?: boolean; timeout?: number }): Promise<void>;
  /** Waits for checked state; `checked: false` waits for unchecked state. */
  toBeChecked(options?: { checked?: boolean; timeout?: number }): Promise<void>;
  /** Waits for selected state. */
  toBeSelected(options?: { timeout?: number }): Promise<void>;
  /** Waits for expanded state. */
  toBeExpanded(options?: { timeout?: number }): Promise<void>;
  /** Waits for focused state. */
  toBeFocused(options?: { timeout?: number }): Promise<void>;
  /**
   * Waits for a node the engine reports empty: on the web an input or
   * textarea with no value, or any other element whose text content trims to
   * nothing; on a device a text field with no value, or a node with no text
   * or value in its subtree. Denied on a secure field.
   */
  toBeEmpty(options?: { timeout?: number }): Promise<void>;
  /** Waits for exact normalized text; a list waits for exactly that many matches, each with its entry's text, in order. */
  toHaveText(expected: TextMatch, options?: TextMatcherOptions): Promise<void>;
  toHaveText(expected: readonly TextMatch[], options?: TextMatcherOptions): Promise<void>;
  /** Waits for contained normalized text; a list waits for each entry to be contained by a distinct match, in order, extra matches allowed. */
  toContainText(expected: TextMatch, options?: TextMatcherOptions): Promise<void>;
  toContainText(expected: readonly TextMatch[], options?: TextMatcherOptions): Promise<void>;
  /** Waits for a control's value, compared as it is. */
  toHaveValue(expected: TextMatch, options?: { timeout?: number }): Promise<void>;
  /** Waits for the attribute to be present; with `value`, for it to match. */
  toHaveAttribute(name: string, options?: { timeout?: number }): Promise<void>;
  toHaveAttribute(name: string, value: TextMatch, options?: TextMatcherOptions): Promise<void>;
  /** Waits for the element's `class` attribute to match: a string is the whole normalized class list, a RegExp is tested against it. */
  toHaveClass(expected: TextMatch, options?: { readonly timeout?: number }): Promise<void>;
  /** Waits for an exact match count. */
  toHaveCount(expected: number, options?: { timeout?: number }): Promise<void>;
  /** Waits for an accessible name. */
  toHaveAccessibleName(expected: TextMatch, options?: TextMatcherOptions): Promise<void>;
  /** Waits for the role; `img` is read as `image`, as `getByRole` reads it. */
  toHaveRole(role: Role | RoleAlias, options?: { timeout?: number }): Promise<void>;
  /**
   * Waits for the one match to look like its stored screenshot, `name` or
   * one named after the test. A missing one is written and the matcher fails;
   * `--update-snapshots` rewrites one that differs.
   */
  toHaveScreenshot(name: string, options?: ScreenshotOptions): Promise<void>;
  toHaveScreenshot(options?: ScreenshotOptions): Promise<void>;
}

/** The `expect(screen)` matchers. */
export interface ScreenExpectation {
  /** Inverts the matcher: waits for the screen to differ from its stored screenshot. */
  readonly not: ScreenExpectation;
  /**
   * Waits for the screen to look like its stored screenshot, `name` or one
   * named after the test. A missing one is written and the matcher fails;
   * `--update-snapshots` rewrites one that differs.
   */
  toHaveScreenshot(name: string, options?: ScreenshotAssertionOptions): Promise<void>;
  toHaveScreenshot(options?: ScreenshotAssertionOptions): Promise<void>;
}

/** The `expect(screen)` matchers on a windowed screen (browser tab, Electron window, or desktop window). */
export interface WindowScreenExpectation extends ScreenExpectation {
  /** Inverts the matcher. */
  readonly not: WindowScreenExpectation;
  /** Waits for the current title to match. */
  toHaveTitle(expected: TextMatch, options?: { readonly timeout?: number }): Promise<void>;
}

/** The `expect(screen)` matchers on a screen backed by a web document (browser tab or Electron window). */
export interface BrowserScreenExpectation extends WindowScreenExpectation {
  /** Inverts the matcher. */
  readonly not: BrowserScreenExpectation;
  /** Waits for the current URL to match; `ignoreCase` compares a string case-insensitively and adds the `i` flag to a RegExp, `false` removes it. */
  toHaveURL(expected: string | RegExp, options?: { readonly ignoreCase?: boolean; readonly timeout?: number }): Promise<void>;
}

/** Options of `expect(screen).toHaveScreenshot`: those of a locator's, and the part of the screen `screen.screenshot` takes. */
export interface ScreenshotAssertionOptions extends ScreenshotOptions, ScreenScreenshotOptions {}

/** Options of a locator matcher that compares text. */
export interface TextMatcherOptions {
  /** Compares a string case-insensitively; on a RegExp, `true` adds the `i` flag and `false` removes it. */
  ignoreCase?: boolean;
  /** Assertion budget in milliseconds. */
  timeout?: number;
}

/** A class, abstract or not: what `expect.any` takes. */
export type Class = abstract new (...args: never[]) => unknown;

/** A property path for `toHaveProperty`: dotted (`'user.address.city'`) or one key per element (`['user', 'address', 'city']`). */
export type PropertyPath = string | readonly (string | number)[];

/** What `toThrow` checks the thrown value against: a message substring, a message pattern, a class, or an error with the same message and `cause` chain. */
export type ThrowExpectation = string | RegExp | Class | Error | AsymmetricMatcher;

/**
 * A stand-in for a value inside `toEqual`, `toStrictEqual`, `toMatchObject`,
 * `toContain`, `toContainEqual`, and `toHaveProperty`: `expect.any(Number)` in place of a number,
 * `expect.objectContaining({ id: 1 })` in place of a record. The structural
 * matchers ask it whether a value matches instead of comparing.
 */
export interface AsymmetricMatcher {
  /** Whether `other` satisfies the matcher. */
  asymmetricMatch(other: unknown): boolean;
  /** The matcher's name, `ObjectContaining`; a failure message adds the sample. */
  toString(): string;
}

export interface ValueExpectation<T> {
  /** Inverts the matcher. */
  readonly not: NegatedValueExpectation<T>;
  /** Waits for the promise and runs the matcher on its value; a rejection fails the assertion. */
  readonly resolves: PromisedValueExpectation<Awaited<T>>;
  /** Waits for the promise and runs the matcher on its rejection; a promise that resolves fails the assertion. */
  readonly rejects: PromisedValueExpectation<unknown>;
  /** Compares with Object.is. */
  toBe(expected: T): void;
  /** Performs recursive structural equality; `undefined` properties are ignored and class types are not compared. */
  toEqual(expected: unknown): void;
  /** Performs `toEqual`'s comparison, and also tells apart class types, an `undefined` property from a missing one, and an array hole from `undefined`. Inside a `Map` or a `Set`, an `undefined` property still equals a missing one. */
  toStrictEqual(expected: unknown): void;
  /** Requires every property of `expected` to match recursively; extra properties on the value are fine, arrays must match element-wise with equal length. */
  toMatchObject(expected: object): void;
  /** Requires a truthy value. */
  toBeTruthy(): void;
  /** Requires a falsy value. */
  toBeFalsy(): void;
  /** Requires null. */
  toBeNull(): void;
  /** Requires undefined. */
  toBeUndefined(): void;
  /** Requires any value but undefined; null passes. */
  toBeDefined(): void;
  /** Requires a `length` property equal to `expected`: a string, an array, or anything array-like. */
  toHaveLength(expected: number): void;
  /** Requires the property at `path` to exist; with `expected`, to equal it by `toEqual` rules. */
  toHaveProperty(path: PropertyPath, ...expected: [] | [expected: unknown]): void;
  /** Requires string or collection containment. */
  toContain(expected: unknown): void;
  /** Requires a collection with an item equal to `expected` by `toEqual` rules. */
  toContainEqual(expected: unknown): void;
  /** Requires a string or regexp match. */
  toMatch(expected: string | RegExp): void;
  /** Requires a numeric lower bound. */
  toBeGreaterThan(expected: number): void;
  /** Requires a numeric lower bound, inclusive. */
  toBeGreaterThanOrEqual(expected: number): void;
  /** Requires a numeric upper bound. */
  toBeLessThan(expected: number): void;
  /** Requires a numeric upper bound, inclusive. */
  toBeLessThanOrEqual(expected: number): void;
  /** Requires a number within `10 ** -digits / 2` of `expected`; `digits` defaults to 2. */
  toBeCloseTo(expected: number, digits?: number): void;
  /** Requires an instance of the class, by `instanceof`. */
  toBeInstanceOf(expected: Class): void;
  /**
   * Calls the function and requires it to throw. `expected` narrows the
   * error: a string its message contains, a RegExp its message matches, a
   * class it is an instance of, or an error with the same message. After
   * `.rejects`, checks the rejection instead of calling.
   */
  toThrow(expected?: ThrowExpectation): void;
  /**
   * Requires the value to pass a synchronous Standard Schema (Zod, Valibot,
   * ArkType, ...) and returns the schema's output, typed:
   * `const users = expect(await response.json()).toMatchSchema(Users)`.
   * A schema that validates asynchronously is `INVALID_ARGUMENT`.
   */
  toMatchSchema<Schema extends StandardSchemaV1>(schema: Schema): StandardSchemaV1.InferOutput<Schema>;
  /**
   * Requires a response whose status is 2xx (200 to 299): the Fetch
   * `Response` `request` returns, or the `WebResponse` `waitForResponse` and
   * `route.fetch()` return. The failure names the status and the URL's origin
   * and path; the body is never read. A value typed `unknown`, a rejection
   * among them, is checked when the test runs.
   */
  toBeOK(...valueIsNotAResponse: [unknown] extends [T] ? [] : [T] extends [Response | WebResponse] ? [] : [never]): void;
}

/** The names of the value matchers, every key of `ValueExpectation` but `not`, `resolves`, and `rejects`. */
export type ValueMatcherName = Exclude<keyof ValueExpectation<unknown>, 'not' | 'resolves' | 'rejects'>;

/**
 * `expect(value).not`: every value matcher inverted, none returning a value;
 * `Back` is what `.not` returns to, and `Kept` is `undefined` under
 * `expect.soft`.
 */
export type NegatedValueExpectation<T, Back = ValueExpectation<T>, Kept = never> = {
  /** Inverts the matcher back. */
  readonly not: Back;
  /** Waits for the promise and runs the inverted matcher on its value. */
  readonly resolves: NegatedPromisedValueExpectation<Awaited<T>, Kept>;
  /** Waits for the promise and runs the inverted matcher on its rejection. */
  readonly rejects: NegatedPromisedValueExpectation<unknown, Kept>;
} & {
  readonly [K in ValueMatcherName]: (...args: Parameters<ValueExpectation<T>[K]>) => void;
};

/**
 * `expect.soft(value)`: the value matchers, with `toMatchSchema` returning
 * `undefined` when the value failed and the failure was kept for the end of
 * the body.
 */
export type SoftValueExpectation<T> = Omit<ValueExpectation<T>, 'toMatchSchema' | 'not' | 'resolves' | 'rejects'> & {
  /** Inverts the matcher; still soft, so a double negation's `toMatchSchema` may return `undefined` too. */
  readonly not: NegatedValueExpectation<T, SoftValueExpectation<T>, undefined>;
  /** Waits for the promise and runs the matcher on its value; still soft. */
  readonly resolves: PromisedValueExpectation<Awaited<T>, undefined>;
  /** Waits for the promise and runs the matcher on its rejection; still soft. */
  readonly rejects: PromisedValueExpectation<unknown, undefined>;
  /** Requires the value to pass the schema; returns its output, or `undefined` after a kept failure. */
  toMatchSchema<Schema extends StandardSchemaV1>(schema: Schema): StandardSchemaV1.InferOutput<Schema> | undefined;
};

export interface PollOptions {
  /** Deadline in milliseconds. Default `config.expect.timeout` in an e2e test or suite hook, else 5000. */
  timeout?: number;
  /**
   * Pause between reads in milliseconds.
   * @deprecated Pass `intervals: [<ms>]`.
   */
  interval?: number;
  /**
   * Pauses between reads in milliseconds. The last pause is repeated.
   * Default `config.expect.poll.intervals` in an e2e test or suite hook, else [100, 250, 500, 1000].
   */
  intervals?: readonly number[];
  /** Extra line in the timeout error, after the matcher line. */
  message?: string;
}

type PassMatcher = {
  /** Retries the block until the assertion passes or the deadline is reached. */
  toPass(options?: PassOptions): Promise<void>;
};

/** Value matchers for a function, with retries for positive and negated assertions. */
export type PassExpectation<T, Value = ValueExpectation<T>, Kept = never> = Omit<Value, 'not'> & PassMatcher & {
  readonly not: NegatedValueExpectation<T, PassExpectation<T, Value, Kept>, Kept> & PassMatcher;
};

/**
 * The asynchronous form of every `ValueExpectation<T>` matcher: the same
 * names and parameters, each resolving once the matcher passes. Derived from
 * `ValueExpectation<T>` so the two cannot drift; the one matcher that returns
 * a value, `toMatchSchema`, is spelled out to resolve to the schema's output.
 * `Kept` is `undefined` under `expect.soft`, where a kept failure resolves
 * to nothing.
 */
export type PromisedValueExpectation<T, Kept = never> = {
  readonly not: NegatedPromisedValueExpectation<T, Kept>;
} & {
  readonly [K in Exclude<ValueMatcherName, 'toMatchSchema'>]: (
    ...args: Parameters<ValueExpectation<T>[K]>
  ) => Promise<void>;
} & {
  /** Resolves to the schema's output once the value passes it. */
  toMatchSchema<Schema extends StandardSchemaV1>(schema: Schema): Promise<StandardSchemaV1.InferOutput<Schema> | Kept>;
};

/** `.not` of a promised expectation: every matcher inverted, none resolving to a value. */
export type NegatedPromisedValueExpectation<T, Kept = never> = {
  /** Inverts the matcher back. */
  readonly not: PromisedValueExpectation<T, Kept>;
} & {
  readonly [K in ValueMatcherName]: (...args: Parameters<ValueExpectation<T>[K]>) => Promise<void>;
};

/** `expect.poll(read)`: every value matcher, each resolving once a re-read value passes. */
export type PollExpectation<T> = PromisedValueExpectation<T>;

/** `expect.poll(read).not`: every poll matcher inverted, none resolving to a value. */
export type NegatedPollExpectation<T> = NegatedPromisedValueExpectation<T>;

/** `T`, or `never` when `T` is `any`, so an `any` argument skips an overload. */
type NotAny<T> = 0 extends 1 & T ? never : T;

/**
 * The `expect(actual)` call: a locator, `screen`, a context, or a
 * value, told apart by the argument. The locator and screen overloads are
 * generic so a return-only generic such as `response.json<T>()` infers
 * nothing from them, and refuse `any` (a DOM `Response.json()`), so both
 * land on the value overload.
 */
export interface ExpectCall {
  /** `message` opens each assertion failure and an ambiguous locator's error, before the matcher and the locator it names. */
  <L extends Locator>(actual: NotAny<L>, message?: string): AsyncExpectation;
  /** `message` opens each assertion failure, before the matcher. */
  <S extends WindowScreen & { url(): Promise<string> }>(actual: NotAny<S>, message?: string): BrowserScreenExpectation;
  /** `message` opens each assertion failure, before the matcher. */
  <S extends WindowScreen>(actual: NotAny<S>, message?: string): WindowScreenExpectation;
  /** `message` opens each assertion failure, before the matcher. */
  <S extends Screen>(actual: NotAny<S>, message?: string): ScreenExpectation;
  <F extends () => unknown>(actual: NotAny<F>, message?: string): PassExpectation<F>;
  /** `message` opens the failure text, so a bare `expected false to be true` says which check it was. */
  <T>(actual: T, message?: string): ValueExpectation<T>;
}

/** The `expect.soft(actual)` call: `expect(actual)` whose failures are kept instead of thrown. */
export interface SoftExpectCall {
  /** `message` opens each assertion failure and an ambiguous locator's error, before the matcher and the locator it names. */
  <L extends Locator>(actual: NotAny<L>, message?: string): AsyncExpectation;
  /** `message` opens each assertion failure, before the matcher. */
  <S extends WindowScreen & { url(): Promise<string> }>(actual: NotAny<S>, message?: string): BrowserScreenExpectation;
  /** `message` opens each assertion failure, before the matcher. */
  <S extends WindowScreen>(actual: NotAny<S>, message?: string): WindowScreenExpectation;
  /** `message` opens each assertion failure, before the matcher. */
  <S extends Screen>(actual: NotAny<S>, message?: string): ScreenExpectation;
  <F extends () => unknown>(actual: NotAny<F>, message?: string): PassExpectation<F, SoftValueExpectation<F>, undefined>;
  /** `message` opens the failure text, so a bare `expected false to be true` says which check it was. */
  <T>(actual: T, message?: string): SoftValueExpectation<T>;
}

/** The `expect` entry: the call, `expect.poll`, `expect.soft`, and the asymmetric matchers. */
export interface Expect extends ExpectCall {
  /** Re-reads a value until the chosen matcher holds or `timeout` passes. */
  poll<T>(read: () => T | Promise<T>, options?: PollOptions): PollExpectation<T>;
  /**
   * The same matchers, but a failure is kept on the running attempt instead
   * of thrown, and the body runs on. Once the body has settled the attempt
   * fails with `ASSERTION_FAILED` listing every kept failure. Outside a test
   * body (a standalone script, an `afterEach` hook) a failure throws at once.
   */
  readonly soft: SoftExpectCall;
  /** Matches an instance of the class; for `String`, `Number`, `Boolean`, `BigInt`, `Symbol`, and `Function`, the primitive too; for `Object`, anything `typeof` calls an object, `null` included. */
  any(sample: Class | typeof BigInt | typeof Symbol): AsymmetricMatcher;
  /** Matches anything but `null` and `undefined`. */
  anything(): AsymmetricMatcher;
  /** Matches an object whose properties include every property of `sample`, each compared with `toEqual` rules. */
  objectContaining(sample: object): AsymmetricMatcher;
  /** Matches an array holding every element of `sample`, each compared with `toEqual` rules, in any order. */
  arrayContaining(sample: readonly unknown[]): AsymmetricMatcher;
  /** Matches a string with `sample` as a substring. */
  stringContaining(sample: string): AsymmetricMatcher;
  /** Matches a string the RegExp tests true on; a string sample is compiled to a RegExp. */
  stringMatching(sample: string | RegExp): AsymmetricMatcher;
  /** Matches a number within `10 ** -digits / 2` of `expected`, as `toBeCloseTo` does; `digits` defaults to 2. */
  closeTo(expected: number, digits?: number): AsymmetricMatcher;
}
