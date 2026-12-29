import { inspect, types } from 'node:util';
import type { AsymmetricMatcher } from '../types/expect.ts';
import { vitestExpect } from './vitest-expect.ts';

function describeMatcher(matcher: AsymmetricMatcher): string {
  const own = (matcher as { toAsymmetricMatcher?: () => string }).toAsymmetricMatcher?.();
  if (own !== undefined) return own;
  const sample = (matcher as { sample?: unknown }).sample;
  return `${matcher.toString()} ${format(sample)}`;
}

export function isError(value: unknown): value is Error {
  return value instanceof Error || types.isNativeError(value);
}

const GETTER = '[Getter]';

function dataProperty(holder: unknown, key: string, getter?: string): unknown {
  for (let current = holder; typeof current === 'object' || typeof current === 'function'; current = Object.getPrototypeOf(current)) {
    if (current === null) break;
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor !== undefined) return 'value' in descriptor ? descriptor.value : getter;
  }
  return undefined;
}

function describeError(error: Error, open: Set<Error>): string {
  if (open.has(error)) return '[Circular]';
  const text = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);
  const className = text(dataProperty(dataProperty(error, 'constructor'), 'name'), '');
  const ownName = text(dataProperty(error, 'name'), 'Error');
  const name = ownName === 'Error' && className !== '' ? className : ownName;
  const message = text(dataProperty(error, 'message', GETTER), '');
  const head = `[${message === '' ? name : `${name}: ${message}`}]`.replace(/[\r\n]/g, (ch) => (ch === '\n' ? '\\n' : '\\r'));
  const own = Object.create(null) as Record<string, unknown>;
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

const { rawJSON } = JSON as typeof JSON & { readonly rawJSON: (text: string) => unknown };

function numberForJson(value: number): unknown {
  if (Object.is(value, -0)) return rawJSON('-0');
  return Number.isFinite(value) ? value : `[${value}]`;
}

export function format(value: unknown): string {
  return value === undefined ? 'undefined' : formatWithin(value, new Set());
}

function formatWithin(value: unknown, open: Set<Error>): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (typeof value === 'symbol') return value.toString();
  if (vitestExpect().isAsymmetric(value)) return describeMatcher(value);
  if (types.isRegExp(value)) return String(value);
  if (isError(value)) return describeError(value, open);
  try {
    if (types.isMap(value) || types.isSet(value)) return inspectValue(value, open);
    const json = JSON.stringify(value, (_key, nested: unknown) => {
      if (nested === undefined) return '[undefined]';
      if (typeof nested === 'number') return numberForJson(nested);
      if (typeof nested === 'bigint') return `${nested}n`;
      if (vitestExpect().isAsymmetric(nested)) return describeMatcher(nested);
      if (types.isMap(nested) || types.isSet(nested)) return inspectValue(nested, open);
      return isError(nested) ? describeError(nested, open) : nested;
    });
    if (json !== undefined) return json;
  } catch {
  }
  try {
    return String(value);
  } catch {
    return '[object Object]';
  }
}

function inspectsAs(text: () => string): object {
  return { [inspect.custom]: text };
}

function forInspect(value: unknown, seen: Map<object, unknown>, open: Set<Error>): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (vitestExpect().isAsymmetric(value)) return inspectsAs(() => describeMatcher(value));
  if (isError(value)) return inspectsAs(() => describeError(value, open));
  const known = seen.get(value);
  if (known !== undefined) return known;
  const prototype = Reflect.getPrototypeOf(value);
  if (types.isMap(value)) {
    const copy = Object.setPrototypeOf(new Map<unknown, unknown>(), prototype) as Map<unknown, unknown>;
    seen.set(value, copy);
    Map.prototype.forEach.call(value, (nested: unknown, key: unknown) => Map.prototype.set.call(copy, forInspect(key, seen, open), forInspect(nested, seen, open)));
    return copy;
  }
  if (types.isSet(value)) {
    const copy = Object.setPrototypeOf(new Set<unknown>(), prototype) as Set<unknown>;
    seen.set(value, copy);
    Set.prototype.forEach.call(value, (nested: unknown) => Set.prototype.add.call(copy, forInspect(nested, seen, open)));
    return copy;
  }
  const copyable =
    Array.isArray(value) ||
    (Object.prototype.toString.call(value) === '[object Object]' && !types.isProxy(value) && !(inspect.custom in value));
  if (!copyable) return value;
  const copy: object = Object.setPrototypeOf(Array.isArray(value) ? [] : {}, prototype) as object;
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) continue;
    Object.defineProperty(copy, key, 'value' in descriptor ? { ...descriptor, value: forInspect(descriptor.value, seen, open) } : descriptor);
  }
  return copy;
}

function inspectValue(value: unknown, open: Set<Error>): string {
  return inspect(forInspect(value, new Map(), open), {
    depth: 8,
    compact: true,
    breakLength: Infinity,
    maxArrayLength: 50,
    maxStringLength: Infinity,
  });
}

export function formatStrict(value: unknown): string {
  try {
    return inspectValue(value, new Set());
  } catch {
    return format(value);
  }
}
