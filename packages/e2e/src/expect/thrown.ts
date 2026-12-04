/** What `toThrow` compares: a thrown value or a rejection against the caller's expectation. */

import { types } from 'node:util';
import { equals, isAsymmetric, iterableEquality } from '@vitest/expect';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import type { ThrowExpectation } from '@e2e-dev/core/lib/types';
import { format, isError } from './format.ts';

/** A thrown value's message as Jest reads it: its `message` when that is a string, else the value as text. */
function messageOf(value: unknown): string {
  const message = (value as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') return message;
  return typeof value === 'object' && value !== null ? format(value) : String(value);
}

type Messaged = { readonly message: string; readonly cause?: unknown };

/** A value with a string `message`: an error, or what stands in for one. */
function hasMessage(value: unknown): value is Messaged {
  return typeof value === 'object' && value !== null && typeof (value as { message?: unknown }).message === 'string';
}

/**
 * Whether two errors have the same message and the same `cause` chain. A
 * cause may be any value: an error is compared the way the first one is, any
 * other value by `toEqual` rules, so `401` is not `'401'`. A `null` or
 * `undefined` cause is no cause.
 */
function sameError(wanted: Messaged, got: Messaged): boolean {
  const compared = new Map<unknown, Set<unknown>>();
  for (;;) {
    if (wanted.message !== got.message) return false;
    const [wantedCause, gotCause] = [wanted.cause, got.cause];
    if (wantedCause == null || gotCause == null) return wantedCause == null && gotCause == null;
    if (!isError(wantedCause) || !isError(gotCause)) return equals(wantedCause, gotCause, [iterableEquality]);
    // Two chains that came back to a pair already compared are the same loop.
    const against = compared.get(wantedCause) ?? new Set();
    if (against.has(gotCause)) return true;
    compared.set(wantedCause, against.add(gotCause));
    [wanted, got] = [wantedCause, gotCause];
  }
}

/** Refuses, by the matcher's name, a value `instanceof` cannot take on its right side. */
function requireClass(matcher: string, expected: unknown): asserts expected is abstract new (...args: never[]) => unknown {
  if (typeof expected === 'function') {
    // A class that answers `instanceof` itself is asked about the value only: its check may not hold for another object.
    const hook = (expected as { [Symbol.hasInstance]?: unknown })[Symbol.hasInstance];
    if (typeof hook === 'function' && hook !== Function.prototype[Symbol.hasInstance]) return;
    // Any other hook that is set makes `instanceof` throw.
    if (hook != null && typeof hook !== 'function') throw new TestError('INVALID_ARGUMENT', `${matcher} takes a class, got ${format(expected)}`);
    try {
      // A primitive on the left is false before the right side is looked at, so an object asks.
      void ({} instanceof expected);
      return;
    } catch {
      // an arrow function or a method has no prototype to test against
    }
  }
  throw new TestError('INVALID_ARGUMENT', `${matcher} takes a class, got ${format(expected)}`);
}

/** `value instanceof expected`, with a value that is not a class refused by the matcher's name. */
export function isInstance(matcher: string, value: unknown, expected: unknown): boolean {
  requireClass(matcher, expected);
  return value instanceof expected;
}

/**
 * How the expectation reads after "to throw" in a failure; empty when any
 * thrown value passes. Read before the call, so an expectation of no known
 * kind is refused whether the function throws or not.
 */
export function describeExpected(expected: ThrowExpectation | undefined): string {
  if (expected === undefined) return '';
  if (typeof expected === 'string') return ` an error with a message containing ${format(expected)}`;
  if (types.isRegExp(expected)) return ` an error with a message matching ${format(expected)}`;
  if (typeof expected === 'function') {
    requireClass('toThrow', expected);
    return ` an instance of ${expected.name || 'the class'}`;
  }
  if (isAsymmetric(expected)) return ` a value matching ${format(expected)}`;
  if (hasMessage(expected)) {
    const cause = expected.cause == null ? '' : ` and the cause ${format(expected.cause)}`;
    return ` an error with the message ${format(expected.message)}${cause}`;
  }
  throw new TestError(
    'INVALID_ARGUMENT',
    `toThrow takes a string, a RegExp, an error class, an error, or an asymmetric matcher, got ${format(expected)}`,
  );
}

/**
 * Jest's rules: a string is a substring of the message, a RegExp tests it, a
 * class is `instanceof`, and an error must have the same message and the
 * same `cause` chain. A thrown value that is not an error is read by its text.
 */
export function matchesThrown(thrown: unknown, expected: ThrowExpectation | undefined): boolean {
  if (expected === undefined) return true;
  if (typeof expected === 'string') return messageOf(thrown).includes(expected);
  // A global or sticky RegExp keeps `lastIndex`, which `testPattern` resets: the same error matches the same way every time.
  if (types.isRegExp(expected)) return testPattern(expected.source, expected.flags, messageOf(thrown));
  if (typeof expected === 'function') return isInstance('toThrow', thrown, expected);
  if (isAsymmetric(expected)) return expected.asymmetricMatch(thrown);
  return hasMessage(expected) && sameError(expected, hasMessage(thrown) ? thrown : { message: messageOf(thrown) });
}
