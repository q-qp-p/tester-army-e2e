import { types } from 'node:util';
import type { Tester } from '@vitest/expect';
import { vitestExpect } from './vitest-expect.ts';

function isObjectWithKeys(value: unknown): value is Record<symbol, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return !vitestExpect().isError(value) && !types.isDate(value) && !types.isSet(value) && !types.isMap(value);
}

function hasPropertyInObject(owner: unknown, key: symbol): boolean {
  for (let current = owner; typeof current === 'object' && current !== null && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
    if (Object.hasOwn(current, key)) return true;
  }
  return false;
}

export function symbolSubsetEquality(): Tester {
  const active: [actual: unknown, expected: object][] = [];
  return (actual: unknown, expected: unknown, testers: Tester[]): boolean | undefined => {
    if (!isObjectWithKeys(expected)) return undefined;
    const keys = Object.getOwnPropertySymbols(expected).filter((key) => Object.getOwnPropertyDescriptor(expected, key)?.enumerable === true);
    if (keys.length === 0) return undefined;
    if (active.some(([left, right]) => left === actual && right === expected)) return true;
    const { equals } = vitestExpect();
    active.push([actual, expected]);
    try {
      return keys.every((key) => hasPropertyInObject(actual, key) && equals((actual as Record<symbol, unknown>)[key], expected[key], testers))
        ? undefined
        : false;
    } finally {
      active.pop();
    }
  };
}
