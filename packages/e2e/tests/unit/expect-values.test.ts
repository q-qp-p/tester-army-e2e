import { assert, describe, expect as vexpect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { expect as e2eExpect } from '../../src/expect/index.ts';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import type { WebResponse } from '@e2e-dev/core/lib/types';

function response(status: number, url = 'https://api.test/orders'): WebResponse {
  return {
    url,
    status,
    ok: status >= 200 && status <= 299,
    statusText: '',
    headers: {},
    body: async () => Buffer.from(''),
    json: async <T>() => ({}) as T,
    text: async () => '',
  };
}

function failsWith(fn: () => void, pattern: RegExp): void {
  let error: unknown;
  try {
    fn();
  } catch (cause) {
    error = cause;
  }
  assert(error instanceof TestError, 'expected a TestError');
  vexpect(error.code).toBe('ASSERTION_FAILED');
  vexpect(error.message).toMatch(pattern);
}

function refuses(fn: () => void, message: string): void {
  vexpect(fn).toThrow(vexpect.objectContaining({ code: 'INVALID_ARGUMENT', message }));
}

function bytes(...values: number[]): ArrayBuffer {
  return new Uint8Array(values).buffer;
}

function view(values: number[], offset = 0, length = values.length): DataView {
  return new DataView(new Uint8Array(values).buffer, offset, length);
}

describe('value matchers', () => {
  it('toBe uses Object.is, and a message opens the failure text, negated too', () => {
    e2eExpect(Number.NaN).toBe(Number.NaN);
    failsWith(() => e2eExpect<unknown>({}).toBe({}), /to be/);
    failsWith(() => e2eExpect(0).toBe(-0 as never), /^expected 0 to be -0$/);
    failsWith(() => e2eExpect(false, 'the user exists through the API').toBe(true), /^the user exists through the API: expected false to be true$/);
    failsWith(() => e2eExpect(1, 'count').not.toBe(1), /^count: expected 1 not to be 1$/);
  });

  it('toEqual compares Map and Set entries, not only own keys', () => {
    e2eExpect({ a: [1, { b: 2 }] }).toEqual({ a: [1, { b: 2 }] });
    failsWith(() => e2eExpect({ a: 1 }).toEqual({ a: 2 }), /to equal/);
    failsWith(() => e2eExpect({ box: [-0, Number.NaN] }).toEqual({ box: [0, 'NaN'] }), /^expected \{"box":\[-0,"\[NaN\]"\]\} to equal \{"box":\[0,"NaN"\]\}$/);
    failsWith(() => e2eExpect({ id: undefined, ids: [undefined] }).toEqual({ id: null, ids: [null] }), /^expected \{"id":"\[undefined\]","ids":\["\[undefined\]"\]\} to equal \{"id":null,"ids":\[null\]\}$/);
    failsWith(() => e2eExpect(new Map([['k', 1]])).toEqual(new Map([['k', 2]])), /'k' => 1.*to equal.*'k' => 2/);
    failsWith(() => e2eExpect(new Set([1])).toEqual(new Set([2])), /Set\(1\) \{ 1 \}.*to equal.*Set\(1\) \{ 2 \}/);
  });

  it('toEqual compares ArrayBuffer contents and DataView bytes', () => {
    e2eExpect({ body: bytes(1, 2) }).toEqual({ body: bytes(1, 2) });
    e2eExpect({ body: view([9, 1, 2], 1, 2) }).toEqual({ body: view([1, 2]) });
    e2eExpect(bytes(1, 2)).not.toEqual(bytes(1, 3));
    e2eExpect(bytes(1, 2)).not.toEqual(bytes(1, 2, 3));
    e2eExpect(view([1, 2])).not.toEqual(view([1, 3]));
    e2eExpect(bytes(1, 2)).not.toEqual(view([1, 2]));
    e2eExpect(runInNewContext('new Uint8Array([1, 2]).buffer') as ArrayBuffer).toEqual(bytes(1, 2));
    e2eExpect(runInNewContext('new Uint8Array([1, 2]).buffer') as ArrayBuffer).not.toEqual(bytes(1, 3));
    e2eExpect(runInNewContext('new DataView(new Uint8Array([1, 2]).buffer)') as DataView).not.toEqual(view([1, 3]));
    failsWith(() => e2eExpect(bytes(1, 2)).toEqual(bytes(1, 3)), /to equal/);
    failsWith(() => e2eExpect(bytes(1, 2)).toEqual(bytes(1, 2, 3)), /to equal/);
    failsWith(() => e2eExpect(view([1, 2])).toEqual(view([1, 3])), /to equal/);
    failsWith(() => e2eExpect(bytes(1, 2)).not.toEqual(bytes(1, 2)), /not to equal/);
  });

  it('truthy, falsy, null, undefined, and defined', () => {
    e2eExpect(1).toBeTruthy();
    e2eExpect(0).not.toBeTruthy();
    e2eExpect('').toBeFalsy();
    e2eExpect(null).toBeNull();
    e2eExpect(undefined).not.toBeNull();
    e2eExpect(undefined).toBeUndefined();
    e2eExpect(null).toBeDefined();
    failsWith(() => e2eExpect(0).toBeTruthy(), /^expected 0 to be truthy/);
    failsWith(() => e2eExpect(1).toBeFalsy(), /^expected 1 to be falsy/);
    failsWith(() => e2eExpect(undefined).toBeNull(), /^expected undefined to be null/);
    failsWith(() => e2eExpect(null).not.toBeNull(), /^expected value not to be null/);
    failsWith(() => e2eExpect(null).toBeUndefined(), /^expected null to be undefined/);
    failsWith(() => e2eExpect(undefined).not.toBeUndefined(), /^expected value not to be undefined/);
    failsWith(() => e2eExpect(undefined).toBeDefined(), /to be defined/);
  });

  it('toContain checks a substring or an equal item, and refuses a string matcher on a string', () => {
    e2eExpect('hello world').toContain('world');
    e2eExpect([{ a: 1 }]).toContain({ a: 1 });
    e2eExpect(new Set(['x'])).toContain('x');
    failsWith(() => e2eExpect([1]).toContain(9), /to contain/);
    failsWith(() => e2eExpect(42 as unknown as string).toContain(1), /string or collection/);
    failsWith(() => e2eExpect('abc').toContain(e2eExpect.stringContaining('a')), /requires a string/);
  });

  it('toMatch takes a substring or a regexp, refuses a predicate, and tests a global or sticky regexp the same way each time', () => {
    e2eExpect('order #42').toMatch('#42');
    e2eExpect('order #42').toMatch(/#\d+/);
    failsWith(() => e2eExpect('abc').toMatch(/xyz/), /to match/);
    const predicate = ((text: string) => text === 'xyz') as unknown as RegExp;
    vexpect(() => e2eExpect('abc').toMatch(predicate)).toThrow(vexpect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    const global = /done/g;
    e2eExpect('done').toMatch(global);
    e2eExpect('done').toMatch(global);
    failsWith(() => e2eExpect('done').not.toMatch(global), /not to match/);
    const sticky = /done/y;
    e2eExpect('done').toMatch(sticky);
    e2eExpect('done').toMatch(sticky);
  });

  it('numeric comparisons include the bound only when inclusive, and keep a bigint value or bound', () => {
    e2eExpect(5).toBeGreaterThan(4);
    e2eExpect(4).toBeGreaterThanOrEqual(4);
    e2eExpect(4).toBeLessThanOrEqual(4);
    failsWith(() => e2eExpect(4).toBeGreaterThan(4), /greater than 4/);
    failsWith(() => e2eExpect(4).toBeLessThan(4), /less than 4/);
    failsWith(() => e2eExpect(4).not.toBeLessThanOrEqual(4), /not to be less than or equal/);
    failsWith(() => e2eExpect('x' as unknown as number).toBeGreaterThan(2), /requires a number/);
    e2eExpect(5).toBeGreaterThan(3n as unknown as number);
    failsWith(() => e2eExpect(5).not.toBeGreaterThan(3n as unknown as number), /not to be greater than 3/);
    e2eExpect(10n).toBeGreaterThan(5);
    e2eExpect(10n).toBeGreaterThanOrEqual(10n as unknown as number);
    failsWith(() => e2eExpect(1n).toBeLessThan(1n as unknown as number), /expected 1 to be less than 1/);
  });

  it('keeps the custom message when a value matcher precondition fails, negated and resolved too', async () => {
    const cases: [() => void, RegExp][] = [
      [() => e2eExpect(null as unknown as object, 'order response').toMatchObject({ ok: true }), /^order response: toMatchObject requires an object, got null$/],
      [() => e2eExpect({ ok: true }, 'order response').toMatchObject(null as unknown as object), /^order response: toMatchObject takes an object to match against, got null$/],
      [() => e2eExpect(null as unknown as string, 'items').toHaveLength(1), /^items: toHaveLength requires a value with a numeric length, got null$/],
      [() => e2eExpect({} as unknown as string, 'items').toHaveLength(1), /^items: toHaveLength requires a value with a numeric length, got \{\}$/],
      [() => e2eExpect({ a: 1 }, 'payload').toHaveProperty(''), /^payload: toHaveProperty takes a dotted path or an array of keys, got ""$/],
      [() => e2eExpect('abc', 'banner').toContain(e2eExpect.stringContaining('a')), /^banner: toContain on a string requires a string, got /],
      [() => e2eExpect(42 as unknown as string, 'tags').toContain('a'), /^tags: toContain requires a string or collection, got 42$/],
      [() => e2eExpect(42 as unknown as unknown[], 'tags').toContainEqual('a'), /^tags: toContainEqual requires a collection, got 42$/],
      [() => e2eExpect(42 as unknown as () => void, 'handler').toThrow(), /^handler: toThrow requires a function, got 42$/],
      [() => e2eExpect(42 as unknown as string, 'heading').toMatch(/ok/), /^heading: toMatch requires a string, got 42$/],
      [() => e2eExpect('60' as unknown as number, 'total').toBeCloseTo(60), /^total: toBeCloseTo requires a number, got "60"$/],
      [() => e2eExpect(60, 'total').toBeCloseTo(60, -1), /^total: toBeCloseTo digits must be a non-negative integer, got -1$/],
      [() => e2eExpect('x' as unknown as number, 'score').toBeGreaterThan(2), /^score: toBeGreaterThan requires a number, got "x"$/],
      [() => e2eExpect(null as unknown as object, 'order response').not.toMatchObject({ ok: true }), /^order response: toMatchObject requires an object, got null$/],
    ];
    for (const [run, pattern] of cases) failsWith(run, pattern);
    await vexpect(
      e2eExpect(Promise.resolve(null as unknown as object), 'order response').resolves.toMatchObject({ ok: true }),
    ).rejects.toMatchObject({
      code: 'ASSERTION_FAILED',
      message: 'order response: toMatchObject requires an object, got null',
    });
  });

  it('toBeCloseTo follows the half-unit rule of the last kept digit', () => {
    e2eExpect(59.996).toBeCloseTo(60);
    e2eExpect(Number.POSITIVE_INFINITY).toBeCloseTo(Number.POSITIVE_INFINITY);
    e2eExpect(59.9).toBeCloseTo(60, 0);
    failsWith(() => e2eExpect(59.99).toBeCloseTo(60), /close to 60 \(2 digits\)/);
    failsWith(() => e2eExpect(60).not.toBeCloseTo(60), /not to be close/);
    failsWith(() => e2eExpect(60).toBeCloseTo(60, -1), /non-negative integer/);
    failsWith(() => e2eExpect('60' as unknown as number).toBeCloseTo(60), /requires a number/);
  });

  it('refuses an expected value that is not a number, so the negated form cannot pass', () => {
    const missing = undefined as unknown as number;
    refuses(() => e2eExpect(500).not.toBeGreaterThan(missing), 'toBeGreaterThan expected must be a number, got undefined');
    refuses(() => e2eExpect(0.3).not.toBeCloseTo(missing), 'toBeCloseTo expected must be a number, got undefined');
    refuses(() => e2eExpect([1, 2, 3]).not.toHaveLength(missing), 'toHaveLength expected must be a non-negative integer, got undefined');
    refuses(() => e2eExpect('ab').not.toHaveLength(1.5), 'toHaveLength expected must be a non-negative integer, got 1.5');
  });

  it('toBeOK passes on a 2xx status and fails on the statuses around it, negated too', () => {
    e2eExpect(response(200)).toBeOK();
    e2eExpect(response(299)).toBeOK();
    e2eExpect(response(199)).not.toBeOK();
    e2eExpect(response(300)).not.toBeOK();
    failsWith(() => e2eExpect(response(199)).toBeOK(), /^expected a 2xx status, got 199 from https:\/\/api\.test\/orders$/);
    failsWith(() => e2eExpect(response(300)).toBeOK(), /^expected a 2xx status, got 300 from/);
    failsWith(() => e2eExpect(response(200)).not.toBeOK(), /^expected a status outside 2xx, got 200 from https:\/\/api\.test\/orders$/);
    failsWith(() => e2eExpect(response(299)).not.toBeOK(), /^expected a status outside 2xx, got 299 from/);
  });

  it('toBeOK names the origin and path of the response URL, never its credentials, query, or fragment', () => {
    failsWith(
      () => e2eExpect(response(500, 'https://user:pass@api.test/orders/7?token=t0ken#frag')).toBeOK(),
      /^expected a 2xx status, got 500 from https:\/\/api\.test\/orders\/7$/,
    );
    failsWith(() => e2eExpect(response(500, 'data:text/plain,t0ken')).toBeOK(), /^expected a 2xx status, got 500$/);
    failsWith(() => e2eExpect(response(404), 'the order exists').toBeOK(), /^the order exists: expected a 2xx status, got 404 from/);
  });

  it('toBeOK refuses a value that is not a response by its kind, negated too', () => {
    const cases: [unknown, string][] = [
      [200, 'a number'],
      [null, 'null'],
      [{ status: 200 }, 'an object without a numeric status and a string url'],
    ];
    for (const [value, kind] of cases) {
      const refused = new RegExp(`^toBeOK requires a response, got ${kind}$`);
      failsWith(() => e2eExpect(value as never as WebResponse).toBeOK(), refused);
      failsWith(() => e2eExpect(value as never as WebResponse).not.toBeOK(), refused);
    }
  });

  it('toBeOK refusing a look-alike prints neither its URL nor its fields, keeps the message, and reads no getter', () => {
    let bodyReads = 0;
    let urlReads = 0;
    const lookalike = {
      status: '500',
      get url() {
        urlReads += 1;
        throw new Error('the url getter ran');
      },
      get body() {
        bodyReads += 1;
        return 'secret body';
      },
    };
    failsWith(
      () => e2eExpect(lookalike as never as WebResponse, 'lookup').not.toBeOK(),
      /^lookup: toBeOK requires a response, got an object without a numeric status and a string url$/,
    );
    vexpect([urlReads, bodyReads]).toEqual([0, 0]);
    const tokenUrl = { status: '500', url: 'https://api.test/orders?token=t0ken' };
    failsWith(() => e2eExpect(tokenUrl as never as WebResponse).toBeOK(), /^toBeOK requires a response, got an object without a numeric status and a string url$/);
  });

  it('toMatchObject matches a subset recursively, arrays element-wise, and refuses a non-object', () => {
    const order = { id: 7, customer: { name: 'Ada', email: 'ada@example.test' }, lines: [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 2 }] };
    e2eExpect(order).toMatchObject({ customer: { name: 'Ada' } });
    e2eExpect(order).toMatchObject({ lines: [{ sku: 'a' }, { sku: 'b' }] });
    failsWith(() => e2eExpect(order).toMatchObject({ lines: [{ sku: 'a' }] }), /to match object/);
    failsWith(() => e2eExpect(order).toMatchObject({ missing: 1 }), /to match object/);
    failsWith(() => e2eExpect(order).not.toMatchObject({ id: 7 }), /not to match object/);
    failsWith(() => e2eExpect(7 as unknown as object).toMatchObject({}), /requires an object/);
    failsWith(() => e2eExpect({}).toMatchObject(null as unknown as object), /takes an object/);
  });

  it('toMatchObject matches symbol-keyed properties as a subset too', () => {
    const or = Symbol.for('op.or');
    const where = { status: 'paid', [or]: [{ id: 1, total: 5 }, { id: 2 }] };
    e2eExpect({ where }).toMatchObject({ where: { [or]: [{ id: 1 }, { id: 2 }] } });
    e2eExpect(where).not.toMatchObject({ [or]: [{ id: 3 }, { id: 2 }] });
    e2eExpect({}).not.toMatchObject({ [or]: [] });
    e2eExpect({ where: {} }).not.toMatchObject({ where: { [or]: [] } });
    const tree = (extra = {}): Record<PropertyKey, unknown> => { const node: Record<PropertyKey, unknown> = { ...extra }; node[or] = [node]; return node; };
    e2eExpect(tree({ label: 'root' })).toMatchObject(tree());
    e2eExpect({ wrap: { [or]: [{ [or]: [1] }] } }).not.toMatchObject({ wrap: tree() });
    const parented = (extra = {}): Record<PropertyKey, unknown> => { const node: Record<PropertyKey, unknown> = { ...extra }; node.child = { [or]: node }; return node; };
    e2eExpect(parented({ label: 'root' })).toMatchObject(parented());
  });

  it('toMatchObject prints differing Map and Set entries', () => {
    failsWith(() => e2eExpect(new Map([['sku', 1]])).toMatchObject(new Map([['sku', 2]])), /'sku' => 1.*to match object.*'sku' => 2/);
    failsWith(
      () => e2eExpect({ tags: new Set(['paid']) }).toMatchObject({ tags: new Set(['shipped']) }),
      /Set\(1\) \{ 'paid' \}.*to match object.*Set\(1\) \{ 'shipped' \}/,
    );
  });

  it('toMatchObject compares a RegExp by source and flags, and a URL by its href', () => {
    const route = { path: /cart/i, method: 'GET' };
    e2eExpect(route).toMatchObject({ path: /cart/i });
    e2eExpect(route).not.toMatchObject({ path: /cart/ });
    e2eExpect({ rules: [{ path: null }] }).not.toMatchObject({ rules: [{ path: /cart/i }] });
    e2eExpect({ status: 'paid' }).not.toMatchObject({ status: /^paid$/ });
    const link = { href: new URL('https://shop.test/cart'), label: 'Cart' };
    e2eExpect(link).toMatchObject({ href: new URL('https://shop.test/cart') });
    e2eExpect(link).not.toMatchObject({ href: new URL('https://shop.test/checkout') });
    e2eExpect({ links: [{ href: null }] }).not.toMatchObject({ links: [{ href: new URL('https://shop.test/cart') }] });
    e2eExpect({ href: 'https://shop.test/cart' }).not.toMatchObject({ href: new URL('https://shop.test/cart') });
  });

  it('toMatchObject compares a keyless Date, boxed number or boolean, URLSearchParams, Headers, FormData, ArrayBuffer or DataView as toEqual does', () => {
    const form = (name: string): FormData => { const data = new FormData(); data.set('name', name); return data; };
    const pairs: [same: () => object, other: object][] = [
      [() => runInNewContext('new Date(0)') as Date, new Date(1)],
      [() => new Number(3), new Number(4)],
      [() => new Boolean(false), new Boolean(true)],
      [() => new URLSearchParams('page=2'), new URLSearchParams('page=3')],
      [() => new Headers({ accept: 'text/html' }), new Headers({ accept: 'text/plain' })],
      [() => form('Ada'), form('Bob')],
      [() => bytes(1, 2), bytes(1, 3)],
      [() => view([1, 2]), view([1, 3])],
    ];
    for (const [same, other] of pairs) {
      e2eExpect({ value: same(), extra: 1 }).toMatchObject({ value: same() });
      e2eExpect({ value: other }).not.toMatchObject({ value: same() });
      e2eExpect({ byKey: new Map([['a', other]]) }).not.toMatchObject({ byKey: new Map([['a', same()]]) });
      e2eExpect({ list: [null] }).not.toMatchObject({ list: [same()] });
    }
    e2eExpect({ body: bytes(1, 2) }).not.toMatchObject({ body: bytes(1, 2, 3) });
    e2eExpect({ body: view([1, 2]) }).not.toMatchObject({ body: view([1, 2, 3]) });
    e2eExpect({ query: { page: '2' } }).not.toMatchObject({ query: new URLSearchParams('page=2') });
    e2eExpect({ tag: 1, extra: true }).toMatchObject(Object.assign(new Number(3), { tag: 1 }));
    e2eExpect({ value: { other: 1 } }).toMatchObject({ value: {} });
    class Receipt { total(): number { return 1; } }
    e2eExpect({ id: 1 }).toMatchObject(new Receipt());
  });

  it('toHaveLength reads a numeric length', () => {
    e2eExpect('abc').toHaveLength(3);
    e2eExpect({ length: 4 }).toHaveLength(4);
    failsWith(() => e2eExpect([1, 2]).toHaveLength(3), /^expected \[1,2\] to have length 3, got 2$/);
    failsWith(() => e2eExpect('ab').not.toHaveLength(2), /not to have length 2/);
    failsWith(() => e2eExpect(42).toHaveLength(2), /numeric length/);
    failsWith(() => e2eExpect({}).toHaveLength(0), /numeric length/);
  });

  it('toHaveProperty walks a dotted or array path, optionally checking the value', () => {
    const user = { name: 'Ada', address: { city: 'London', 'zip.code': 'N1' }, tags: ['a', 'b'], none: undefined };
    e2eExpect(user).toHaveProperty('address.city', 'London');
    e2eExpect(user).toHaveProperty(['address', 'zip.code'], 'N1');
    e2eExpect(user).toHaveProperty(['tags', 1], 'b');
    e2eExpect({ packages: { '': { name: 'app' } } }).toHaveProperty(['packages', '', 'name'], 'app');
    e2eExpect(user).toHaveProperty('none');
    e2eExpect(user).toHaveProperty('none', undefined);
    e2eExpect(user).not.toHaveProperty('name', 'Bob');
    failsWith(() => e2eExpect(user).toHaveProperty('address.street'), /to have property "address.street"$/);
    failsWith(() => e2eExpect(user).toHaveProperty('name', 'Bob'), /expected property "name" of .* to equal "Bob", got "Ada"/);
    failsWith(() => e2eExpect(user).toHaveProperty('age', 3), /to have property "age" equal to 3/);
    failsWith(() => e2eExpect(user).not.toHaveProperty('name'), /not to have property "name"/);
    failsWith(() => e2eExpect(user).not.toHaveProperty('name', 'Ada'), /not to equal "Ada"/);
    failsWith(() => e2eExpect(user).toHaveProperty(''), /dotted path/);
    failsWith(() => e2eExpect(null).toHaveProperty('a'), /to have property "a"/);
    const buffers = { body: bytes(1, 2), view: view([1, 2]) };
    e2eExpect(buffers).toHaveProperty('body', bytes(1, 2));
    e2eExpect(buffers).toHaveProperty('view', view([1, 2]));
    e2eExpect(buffers).not.toHaveProperty('body', bytes(1, 3));
    e2eExpect(buffers).not.toHaveProperty('view', view([1, 3]));
    failsWith(() => e2eExpect(buffers).toHaveProperty('body', bytes(1, 3)), /to equal/);
    failsWith(() => e2eExpect(buffers).toHaveProperty('body', bytes(1, 2, 3)), /to equal/);
  });

  it('toHaveProperty reads a primitive on the path through its wrapper, as Jest does', () => {
    const tag = { label: 'abc', count: 3, none: null };
    e2eExpect(tag).toHaveProperty('label.length', 3);
    e2eExpect(tag).toHaveProperty(['label', 0], 'a');
    e2eExpect(tag).not.toHaveProperty('label.3');
    e2eExpect(tag).toHaveProperty('count.toFixed');
    e2eExpect('abc').toHaveProperty('length', 3);
    e2eExpect(tag).toHaveProperty('none', null);
    failsWith(() => e2eExpect(tag).toHaveProperty('none.length'), /to have property "none.length"$/);
  });
});

describe('asymmetric matchers', () => {
  it('match by their rule and read by their description in a failure', () => {
    e2eExpect(1n).toEqual(e2eExpect.any(BigInt));
    e2eExpect(0).toEqual(e2eExpect.anything());
    e2eExpect(null).not.toEqual(e2eExpect.anything());
    e2eExpect([3, 1, 2]).toEqual(e2eExpect.arrayContaining([1, 2]));
    e2eExpect('order #42').toEqual(e2eExpect.stringMatching('#42'));
    failsWith(() => e2eExpect('1').toEqual(e2eExpect.any(Number)), /to equal Any<Number>$/);
    failsWith(() => e2eExpect(undefined).toEqual(e2eExpect.anything()), /to equal Anything$/);
    failsWith(() => e2eExpect({ a: 1 }).toEqual(e2eExpect.objectContaining({ b: 1 })), /ObjectContaining/);
    failsWith(() => e2eExpect('hello').toEqual(e2eExpect.stringContaining('world')), /StringContaining "world"/);
  });

  it('reuses expect.stringMatching across fields with a global or sticky pattern', () => {
    for (const pattern of [/paid/g, /paid/y]) {
      pattern.lastIndex = 2;
      const paid = e2eExpect.stringMatching(pattern);
      e2eExpect({ before: 'paid', after: 'paid' }).toEqual({ before: paid, after: paid });
      vexpect(pattern.lastIndex).toBe(2);
    }
    e2eExpect('unpaid').not.toEqual(e2eExpect.stringMatching(/paid/y));
  });

  it('are honoured inside every structural matcher', () => {
    const payload = { id: 'usr_1', tags: ['a', 'b'], profile: { name: 'Ada', age: 36 } };
    e2eExpect(payload).toEqual({
      id: e2eExpect.stringMatching(/^usr_/),
      tags: e2eExpect.arrayContaining(['b']),
      profile: e2eExpect.objectContaining({ name: e2eExpect.any(String) }),
    });
    e2eExpect(payload).toMatchObject({ profile: { age: e2eExpect.any(Number) } });
    e2eExpect([{ id: 1 }, { id: 2 }]).toContain(e2eExpect.objectContaining({ id: 2 }));
    failsWith(() => e2eExpect(payload).toMatchObject({ profile: { age: e2eExpect.any(String) } }), /to match object/);
    failsWith(() => e2eExpect([{ id: 1 }]).toContain(e2eExpect.objectContaining({ id: 2 })), /to contain/);
    failsWith(() => e2eExpect(payload).toHaveProperty('profile.age', e2eExpect.any(String)), /to equal Any<String>, got 36/);
  });
});

describe('toMatchSchema', () => {
  const User = z.object({ id: z.number(), email: z.email(), role: z.enum(['admin', 'member']).default('member') });

  it('returns the schema output for a matching value, defaults applied', () => {
    vexpect(e2eExpect<unknown>({ id: 1, email: 'ada@example.com' }).toMatchSchema(User)).toEqual({ id: 1, email: 'ada@example.com', role: 'member' });
  });

  it('fails listing every issue by its path', () => {
    failsWith(
      () => e2eExpect<unknown>([{ id: 1, email: 'ada@example.com' }, { id: '2', email: 'nope' }]).toMatchSchema(z.array(User)),
      /to match the schema:\n- 1\.id: .+\n- 1\.email: /,
    );
    failsWith(() => e2eExpect<unknown>(null, 'GET /users').toMatchSchema(User), /^GET \/users: expected null to match the schema:\n- /);
  });

  it('negates, returning nothing', () => {
    vexpect(e2eExpect<unknown>({ id: 'x' }).not.toMatchSchema(User)).toBeUndefined();
    failsWith(() => e2eExpect<unknown>({ id: 1, email: 'ada@example.com' }).not.toMatchSchema(User), /not to match the schema/);
  });

  it('refuses a value that is no Standard Schema, and a schema that validates asynchronously', () => {
    vexpect(() => e2eExpect<unknown>({}).toMatchSchema({} as never)).toThrow(
      vexpect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'toMatchSchema schema must implement Standard Schema v1' }),
    );
    const Async = z.string().refine(async () => true);
    vexpect(() => e2eExpect<unknown>('x').toMatchSchema(Async)).toThrow(
      vexpect.objectContaining({ code: 'INVALID_ARGUMENT', message: vexpect.stringContaining('validates asynchronously') }),
    );
  });
});

describe('toEqual and toStrictEqual fast path edge cases', () => {
  it('rejects sparse arrays whose extra own property matches the array length', () => {
    const sparse: unknown[] = [];
    sparse.length = 1;
    const sparseWithMeta = Object.assign(sparse, { meta: 1 });
    failsWith(() => e2eExpect(sparseWithMeta).toEqual([undefined]), /to equal/);
    failsWith(() => e2eExpect(sparseWithMeta).toStrictEqual([undefined]), /to strictly equal/);
  });

  it('rejects an array whose extra own property is masked by a non-enumerable index', () => {
    const masked = Object.assign(Object.defineProperty([1], 0, { enumerable: false }), { meta: 1 });
    failsWith(() => e2eExpect(masked).toEqual([1]), /to equal/);
    failsWith(() => e2eExpect(masked).toStrictEqual([1]), /to strictly equal/);
  });

  it('toStrictEqual compares an own constructor key by identity, as a type', () => {
    failsWith(() => e2eExpect({ constructor: { name: 'x' } }).toStrictEqual({ constructor: { name: 'x' } }), /to strictly equal/);
  });

  it('leaves getters and proxies to the full comparison, so a value that changes between reads cannot pass', () => {
    let reads = 0;
    const changing = { get id() { return ++reads === 1 ? 'bad' : 42; } };
    failsWith(() => e2eExpect(changing).toStrictEqual({ id: e2eExpect.any(Number) }), /to strictly equal/);
    e2eExpect(new Proxy({ id: 1 }, { get: (target, key) => (key === 'id' ? 2 : Reflect.get(target, key)) })).toEqual({ id: 2 });
  });

  it('short-circuits identical references on deep shared DAGs and bounds work on distinct DAGs', () => {
    const dag = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { value: 1 };
      for (let i = 0; i < depth; i += 1) node = { left: node, right: node };
      return node;
    };
    const shared = dag(31);
    e2eExpect(shared).toEqual(shared);
    e2eExpect(shared).toStrictEqual(shared);
    e2eExpect({ payload: dag(30), version: 1 }).not.toEqual({ payload: dag(30), version: 2 });
    e2eExpect({ payload: dag(30), version: 1 }).not.toStrictEqual({ payload: dag(30), version: 2 });
  });

  it('rejects cyclic graphs that rejoin the same reference at different depths', () => {
    const a: Record<string, unknown> = {};
    a['self'] = a;
    const b = { self: { self: a } };
    failsWith(() => e2eExpect(a).toEqual(b), /to equal/);
    failsWith(() => e2eExpect(a).toStrictEqual(b), /to strictly equal/);
  });
});
