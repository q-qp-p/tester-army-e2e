/** How a value reads in a value matcher's failure message. */

import { inspect, types } from 'node:util';
import { isAsymmetric } from '@vitest/expect';
import type { AsymmetricMatcher } from '@e2e-dev/core/lib/types';

/**
 * An asymmetric matcher as it reads in a failure: `Any<Number>` and
 * `Anything` describe themselves; the rest print their name and sample,
 * `ObjectContaining {"id":1}`.
 */
function describeMatcher(matcher: AsymmetricMatcher): string {
  const own = (matcher as { toAsymmetricMatcher?: () => string }).toAsymmetricMatcher?.();
  if (own !== undefined) return own;
  const sample = (matcher as { sample?: unknown }).sample;
  return `${matcher.toString()} ${format(sample)}`;
}

/** An error of this realm or another: `instanceof` misses one made in a `node:vm` context. */
export function isError(value: unknown): value is Error {
  return value instanceof Error || types.isNativeError(value);
}

const GETTER = '[Getter]';

/** `holder[key]` read down the prototype chain without calling a getter, which reads as `getter`. */
function dataProperty(holder: unknown, key: string, getter?: string): unknown {
  for (let current = holder; typeof current === 'object' || typeof current === 'function'; current = Object.getPrototypeOf(current)) {
    if (current === null) break;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor !== undefined) return 'value' in descriptor ? descriptor.value : getter;
  }
  return undefined;
}

/**
 * `[TypeError: boom]`, the way an uncaught error opens; a subclass that kept
 * the name `Error` reads by its class. Own properties follow, since equality
 * compares them, and the `cause`, which `toThrow` compares:
 * `[HttpError: failed] {"status":404}`. A getter is not called, on the error
 * or its class: it may throw, and the failure to report is the matcher's.
 */
function describeError(error: Error, open: Set<Error>): string {
  // Each level is formatted apart from the one above, so no JSON pass sees an error that holds itself.
  if (open.has(error)) return '[Circular]';
  const text = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);
  const className = text(dataProperty(dataProperty(error, 'constructor'), 'name'), '');
  const ownName = text(dataProperty(error, 'name'), 'Error');
  const name = ownName === 'Error' && className !== '' ? className : ownName;
  const message = text(dataProperty(error, 'message', GETTER), '');
  // On one line, a line break as JSON spells it: text added after a raw one (a soft failure's indentation) would cut a secret that spans it in two.
  const head = `[${message === '' ? name : `${name}: ${message}`}]`.replace(/[\r\n]/g, (ch) => (ch === '\n' ? '\\n' : '\\r'));
  // No prototype: an own property named `__proto__` is kept as one.
  const own = Object.create(null) as Record<string, unknown>;
  // `cause` is an own property that is not enumerable.
  for (const key of new Set([...Object.keys(error), ...(Object.hasOwn(error, 'cause') ? ['cause'] : [])])) {
    if (key === 'name' || key === 'message') continue;
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    own[key] = descriptor !== undefined && 'value' in descriptor ? descriptor.value : GETTER;
  }
  if (Object.keys(own).length === 0) return head;
  open.add(error);
  try {
    return `${head} ${formatWithin(own, open)}`;
  } finally {
    open.delete(error);
  }
}

export function format(value: unknown): string {
  return formatWithin(value, new Set());
}

/** `format`, inside the errors in `open`: one of them met again reads `[Circular]`. */
function formatWithin(value: unknown, open: Set<Error>): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value === 'symbol') return value.toString();
  if (isAsymmetric(value)) return describeMatcher(value);
  if (types.isRegExp(value)) return String(value);
  if (isError(value)) return describeError(value, open);
  try {
    const json = JSON.stringify(value, (_key, nested: unknown) => {
      if (typeof nested === 'bigint') return `${nested}n`;
      if (isAsymmetric(nested)) return describeMatcher(nested);
      // An Error has no enumerable properties, so it would print as {}.
      return isError(nested) ? describeError(nested, open) : nested;
    });
    if (json !== undefined) return json;
  } catch {
    // fall through
  }
  try {
    return String(value);
  } catch {
    // no conversion to text: an object without a prototype, or one whose `toString` throws
    return '[object Object]';
  }
}

/** An object that inspects as `text`. */
function inspectsAs(text: () => string): object {
  return { [inspect.custom]: text };
}

/**
 * A copy of `value` in which an asymmetric matcher inspects as its
 * description and an error as `format` prints it, without its stack. Arrays,
 * plain objects, class instances, maps, and sets are copied, with their
 * holes, `undefined` properties, symbol keys, and getters; any other object
 * stays as it is.
 */
function forInspect(value: unknown, seen: Map<object, unknown>): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (isAsymmetric(value)) return inspectsAs(() => describeMatcher(value));
  if (isError(value)) return inspectsAs(() => format(value));
  const known = seen.get(value);
  if (known !== undefined) return known;
  const prototype: unknown = Object.getPrototypeOf(value);
  // A subclass or a map of another realm too, under its own prototype, so it reads by its class.
  if (types.isMap(value)) {
    const copy = Object.setPrototypeOf(new Map<unknown, unknown>(), prototype as object | null) as Map<unknown, unknown>;
    seen.set(value, copy);
    // The built-in walk: an iterator the value overrides may throw, and the failure to report is the matcher's.
    Map.prototype.forEach.call(value, (nested: unknown, key: unknown) => Map.prototype.set.call(copy, forInspect(key, seen), forInspect(nested, seen)));
    return copy;
  }
  if (types.isSet(value)) {
    const copy = Object.setPrototypeOf(new Set<unknown>(), prototype as object | null) as Set<unknown>;
    seen.set(value, copy);
    Set.prototype.forEach.call(value, (nested: unknown) => Set.prototype.add.call(copy, forInspect(nested, seen)));
    return copy;
  }
  // A copy made from the prototype has no internal slots and no private fields, so only an object without them is copied.
  const copyable =
    Array.isArray(value) ||
    (Object.prototype.toString.call(value) === '[object Object]' && !types.isProxy(value) && !(inspect.custom in value));
  if (!copyable) return value;
  const copy: object = Object.setPrototypeOf(Array.isArray(value) ? [] : {}, prototype as object | null) as object;
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) continue;
    // Defining the length leaves holes, so an index that is not an own key stays a hole.
    Object.defineProperty(copy, key, 'value' in descriptor ? { ...descriptor, value: forInspect(descriptor.value, seen) } : descriptor);
  }
  return copy;
}

/**
 * A value with what `toStrictEqual` compares and JSON drops: class names,
 * `undefined` properties, and array holes. `Order { id: 1, note: undefined }`.
 * No string is cut: the runner redacts the message after this, and half a
 * secret is no longer a match. A string reads as `util.inspect` escapes it,
 * which the secret ledger knows as a spelling.
 */
export function formatStrict(value: unknown): string {
  try {
    return inspect(forInspect(value, new Map()), {
      depth: 8,
      compact: true,
      breakLength: Infinity,
      maxArrayLength: 50,
      maxStringLength: Infinity,
    });
  } catch {
    // `inspect` reads `Symbol.toStringTag` and the like, and a getter there may throw: the failure to report is the matcher's.
    return format(value);
  }
}
