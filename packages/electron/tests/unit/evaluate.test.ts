import { describe, expect, it } from 'vitest';
import { functionSource, plainData } from '../../src/evaluate.ts';

describe('functionSource', () => {
  it('keeps a function that is an expression, and puts the keyword back on a shorthand method', () => {
    const methods = {
      plain() {
        return 1;
      },
      async later() {
        return await Promise.resolve(2);
      },
      async: (value: number) => value,
    };
    expect(functionSource(() => 1, 'app.evaluate')).toBe('() => 1');
    expect(functionSource(methods.async, 'app.evaluate')).toBe('(value) => value');
    expect(functionSource(methods.plain, 'app.evaluate')).toMatch(/^function plain\(\)/);
    expect(functionSource(methods.later, 'app.evaluate')).toMatch(/^async function later\(\)/);
    expect(functionSource(function named() {}, 'app.evaluate')).toMatch(/^function named\(\)/);
  });

  it('refuses a function with no source of its own', () => {
    expect(() => functionSource(Math.max, 'app.evaluate')).toThrow(/cannot be sent as source text/);
  });
});

describe('plainData', () => {
  it('keeps plain data as it is', () => {
    const value = { name: 'ada', tags: ['a', 'b'], nested: { count: 2, on: true, none: null } };
    expect(plainData(value)).toEqual(value);
    expect(plainData('text')).toBe('text');
    expect(plainData(undefined)).toBeUndefined();
    expect(plainData(JSON.parse('{"__proto__":{"x":1},"y":2}'))).toEqual(JSON.parse('{"__proto__":{"x":1},"y":2}'));
  });

  it('leaves out functions and symbols, and keeps an array\'s positions', () => {
    expect(plainData({ run: () => 1, id: Symbol('id'), kept: 1 })).toEqual({ kept: 1 });
    expect(plainData([1, () => 2, 3])).toEqual([1, null, 3]);
    expect(plainData(() => 1)).toBeUndefined();
  });

  it('cuts a reference back to an object that holds it, and keeps one object held twice', () => {
    const timer: Record<string, unknown> = { delay: 50 };
    timer['self'] = timer;
    timer['list'] = { head: timer, size: 1 };
    expect(plainData(timer)).toEqual({ delay: 50, list: { size: 1 } });
    const shared = { x: 1 };
    expect(plainData({ a: shared, b: shared })).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it('sends a date as its ISO text, a bigint as its digits, and skips a getter that throws', () => {
    const value = {
      at: new Date('2026-01-02T03:04:05.000Z'),
      big: 12345678901234567890n,
      get broken(): never {
        throw new Error('no');
      },
    };
    expect(plainData(value)).toEqual({ at: '2026-01-02T03:04:05.000Z', big: '12345678901234567890' });
  });
});
